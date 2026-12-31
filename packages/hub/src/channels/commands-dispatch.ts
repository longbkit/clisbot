import { ChannelPlacementCommands } from "./commands-placement.js";
import {
  placementRouteFingerprint,
  placementTarget,
  resolvePlacementConfiguration,
} from "./placement-selection.js";
import { runExtensionCommand } from "./commands-extension.js";
import { runFollowUpCommand } from "./commands-follow-up.js";
import { APPROVAL_PRIVILEGES } from "../access/contract.js";
import type { ChannelStore } from "../db/channels.js";
import type { CompiledChannelAccount, CompiledRoute } from "./config/compile.js";
import type { DaemonConnection } from "./daemon/client.js";
import type { AgentSnapshot, CreateAgentConfig } from "./daemon/types.js";
import type { ChannelPlaneDeps, InboundMessage } from "./plane/types.js";
import { applyRouteAutoAccept, deriveBindingKey, routePosition } from "./bindings/index.js";
import {
  channelCommandAccess,
  commandRefusalText,
  channelCommandSpec,
  textCommandHelpText,
  type ChannelTextCommand,
} from "./commands.js";
import {
  commandAccessRequest,
  channelSessionLinks,
  channelSessionLinkText,
} from "./commands-context.js";
import {
  callerChatLines,
  callerSeesSession,
  helpLinkGuide,
  meText,
  resolveCommandCaller,
  type CommandCaller,
} from "./commands-caller.js";
import { linkCommandText } from "./commands-link.js";
import {
  runConfigurationCommand,
  resolveConversationConfiguration,
  validateAgentConfigurationAuthority,
} from "./commands-config.js";
import type { ChannelLifecycleCommands, LifecycleCommandContext } from "./commands-lifecycle.js";
import {
  followUpActionChangesState,
  parseFollowUpArguments,
} from "./commands-follow-up-arguments.js";
import { promoteRouteDefault, routeDefaultText } from "./commands-route-default.js";
import type { AgentControls } from "./config/agent-controls.js";
import { outboundAttachesTool } from "./config/enums.js";

export interface CommandDispatcherDependencies {
  plane: ChannelPlaneDeps;
  daemon: DaemonConnection;
  store: ChannelStore;
  lifecycle: ChannelLifecycleCommands;
  pendingApprovals(agentId: string): number;
  dispatchPrompt(context: LifecycleCommandContext, prompt: string): Promise<boolean>;
}
export interface CommandResult {
  handled: boolean;
  detail: string;
}

/** Platform commands target the route's execution owner after one Access check. */
export class ChannelCommandDispatcher {
  private readonly placement: ChannelPlacementCommands;
  constructor(private readonly deps: CommandDispatcherDependencies) {
    this.placement = new ChannelPlacementCommands({
      ...deps,
      baseConfig: (context) => this.baseConfig(context),
      authorizeConfiguration: (input) => this.authorizeConfiguration(input),
    });
  }

  async handle(
    command: ChannelTextCommand,
    context: LifecycleCommandContext,
  ): Promise<CommandResult> {
    const refusal = await this.authorize(command, context);
    if (refusal) {
      await context.post(refusal);
      return { handled: false, detail: refusal };
    }
    if (!context.message.externalMessageId || !isMutation(command))
      return this.executeAuthorized(command, context);
    const key = {
      organizationId: this.deps.plane.organizationId,
      channel: context.message.channel,
      accountId: context.account.accountId,
      externalConversationId: context.message.conversation.rootConversationId,
    };
    const receipt = await this.deps.store.access.beginCommand(
      key,
      context.message.externalMessageId,
      command.name,
    );
    if (!receipt.claimed) {
      const detail =
        receipt.status === "pending"
          ? pendingCommandText(command.name)
          : `/${command.name} was already processed for this message.`;
      await context.post(detail).catch(() => false);
      return { handled: true, detail: "duplicate command consumed" };
    }
    const result = await this.executeAuthorized(command, context);
    await this.deps.store.access.completeCommand(key, context.message.externalMessageId, result);
    return result;
  }

  private async executeAuthorized(
    command: ChannelTextCommand,
    context: LifecycleCommandContext,
  ): Promise<CommandResult> {
    try {
      if (command.name === "help") return this.reply(context, await this.help(context), "help");
      if (command.name === "link")
        return this.reply(context, linkCommandText(context.message.channel, command.value), "link");
      if (command.name === "me") {
        const caller = await this.callerOf(context);
        return this.reply(
          context,
          await meText({ plane: this.deps.plane, ...context, caller }),
          "me",
        );
      }
      if (command.name === "status")
        return this.reply(context, await this.status(context), "status");
      if (command.name === "followup") return this.followUp(command.value, context);
      if (context.route.target.kind === "workflow") return this.workflow(command, context);
      if (
        command.name === "project" ||
        command.name === "workspace" ||
        command.name === "branch" ||
        command.name === "worktree"
      ) {
        return this.reply(context, await this.placement.run(command, context));
      }
      const lifecycle = await this.deps.lifecycle.handle(command, context);
      if (lifecycle) return lifecycle;
      if (command.name === "routedefault" || command.name === "promoteroutedefault")
        return this.routeDefault(command, context);
      if (["agent", "provider", "model", "effort", "permission"].includes(command.name)) {
        return this.configuration(
          command as Parameters<typeof runConfigurationCommand>[0]["command"],
          context,
        );
      }
      if (command.name === "skill" || command.name === "command")
        return this.extension(command, context);
      return this.session(command, context);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Command failed.";
      await context.post(detail);
      return { handled: false, detail };
    }
  }

  private async authorize(
    command: ChannelTextCommand,
    context: LifecycleCommandContext,
  ): Promise<string | undefined> {
    if (context.route.target.kind === "workflow" && channelCommandSpec(command.name).directOnly) {
      return `/${command.name} is not available on an automation route.`;
    }
    if (context.route.target.kind === "workflow") return undefined;
    // /resume is checked against the actual destination, inside the lifecycle handler.
    if (command.name === "resume") return undefined;
    const privilege = channelCommandAccess(command);
    if (privilege === "public" || privilege === "chat") return undefined;
    const { plane } = this.deps;
    const request = commandAccessRequest(
      plane,
      context.message,
      context.account,
      context.route,
      privilege,
      context.accessTarget,
    );
    // Changing a Route is authority over the account, not over a Project.
    const allowed =
      privilege === "channel.manage"
        ? (await plane.commandAccess?.authorizeChannelAccountManagement?.(request)) !== undefined
        : (await plane.commandAccess?.authorizeChannelPrivilege(request))?.allowed === true;
    if (!allowed) return commandRefusalText(`/${command.name}`, privilege);
    return undefined;
  }

  /**
   * What a new session in this conversation runs: the Route's configuration
   * with its configuration and placement selections. An explicit destination
   * is checked again against this sender before creating another session.
   */
  async resolveConfig(
    context: LifecycleCommandContext,
    capability?: import("./plane/types.js").ChannelReplyAgentCapability,
  ): Promise<CreateAgentConfig> {
    const selection = await this.deps.store.access.findConversationSelection(
      this.selectionKey(context),
    );
    const route = context.selectionRoute ?? context.route;
    const target = this.deps.plane.resolveAgentAccessTarget(
      route.target as Extract<typeof route.target, { kind: "agent" }>,
    );
    const config = await resolvePlacementConfiguration({
      config: resolveConversationConfiguration(
        this.routeConfig(context, undefined, capability),
        selection,
      ),
      selection,
      account: context.account,
      route,
      target,
      daemon: this.deps.daemon,
    });
    if (selection?.selectedPlacement && route.defaults.workspace?.commands !== false) {
      const result = await this.authorizeConfiguration({
        ...context,
        config,
        accessTarget: placementTarget(selection.selectedPlacement),
      });
      if (!result.allowed)
        throw new Error(result.reason ?? "The selected Project is no longer authorized.");
    }
    return config;
  }

  private async baseConfig(context: LifecycleCommandContext): Promise<CreateAgentConfig> {
    const selection = await this.deps.store.access.findConversationSelection(
      this.selectionKey(context),
    );
    return resolveConversationConfiguration(this.routeConfig(context), selection);
  }

  /** What the Route starts for this conversation, before the conversation's own choice. */
  routeConfig(
    context: LifecycleCommandContext,
    override?: { agentControls: AgentControls | undefined },
    capability?: import("./plane/types.js").ChannelReplyAgentCapability,
  ): CreateAgentConfig {
    const { message, account, route } = context;
    if (route.target.kind !== "agent") throw new Error("A direct route is required.");
    const { agentControls: _controls, ...routeDefaults } = route.defaults;
    const defaults = {
      ...(override === undefined ? route.defaults : routeDefaults),
      ...(override?.agentControls === undefined ? {} : { agentControls: override.agentControls }),
      ...(capability === undefined && outboundAttachesTool(route.defaults.outbound.path)
        ? { outbound: { ...route.defaults.outbound, path: "relay" as const } }
        : {}),
    };
    return this.deps.plane.resolveAgentSpec(
      route.target,
      defaults,
      {
        channel: message.channel,
        accountId: account.accountId,
        ...deriveBindingKey(message, route),
      },
      capability,
    );
  }

  async authorizeConfiguration(input: {
    message: InboundMessage;
    account: CompiledChannelAccount;
    route: CompiledRoute;
    config: CreateAgentConfig;
    accessTarget?: import("./plane/types.js").ChannelAgentAccessTarget;
  }): Promise<{ allowed: boolean; reason?: string }> {
    const request = commandAccessRequest(
      this.deps.plane,
      input.message,
      input.account,
      input.route,
      "agent.create",
      input.accessTarget ??
        (input.route.target.kind === "agent"
          ? {
              ...this.deps.plane.resolveAgentAccessTarget(input.route.target),
              ...(input.config.projectId ? { projectId: input.config.projectId } : {}),
            }
          : undefined),
    );
    if (
      !(
        await this.deps.plane.commandAccess?.authorizeChannelPrivilege({
          ...request,
          privilege: "project.use",
        })
      )?.allowed
    )
      return { allowed: false, reason: "The destination Project needs project.use." };
    if (!(await this.deps.plane.commandAccess?.authorizeChannelPrivilege(request))?.allowed)
      return {
        allowed: false,
        reason: "Creating an Agent needs agent.create in the destination Project.",
      };
    if (
      createsWorktree(input.config) &&
      !(
        await this.deps.plane.commandAccess?.authorizeChannelPrivilege({
          ...request,
          privilege: "workspace.create",
        })
      )?.allowed
    )
      return {
        allowed: false,
        reason: "Creating a worktree needs workspace.create in the destination Project.",
      };
    const access = await this.deps.plane.commandAccess?.resolveChannelAgentConfigurations(request);
    if (!access) return { allowed: false, reason: "Agent configuration access is unavailable." };
    const checks = await Promise.all(
      APPROVAL_PRIVILEGES.map((privilege) =>
        this.deps.plane.commandAccess?.authorizeChannelPrivilege({ ...request, privilege }),
      ),
    );
    try {
      await validateAgentConfigurationAuthority(
        this.deps.daemon,
        applyRouteAutoAccept(input.config, input.route),
        access,
        checks.every((entry) => entry?.allowed),
        (
          await this.deps.plane.commandAccess?.authorizeChannelPrivilege({
            ...request,
            privilege: "agent.fast.use",
          })
        )?.allowed === true,
      );
      return { allowed: true };
    } catch (error) {
      return {
        allowed: false,
        reason: error instanceof Error ? error.message : "Agent configuration was refused.",
      };
    }
  }

  async authorizeResume(agent: AgentSnapshot, context: LifecycleCommandContext): Promise<boolean> {
    const config = await this.baseConfig(context);
    const target = await this.agentTarget(agent, context).catch(() => undefined);
    if (!target) return false;
    context = { ...context, accessTarget: target };
    const request = commandAccessRequest(
      this.deps.plane,
      context.message,
      context.account,
      context.route,
      "agent.interact",
      context.accessTarget,
    );
    if (!(await this.deps.plane.commandAccess?.authorizeChannelPrivilege(request))?.allowed)
      return false;
    if (!(await this.mayUseLiveMode(agent, context))) return false;
    return (
      await this.authorizeConfiguration({
        ...context,
        config: snapshotConfiguration(config, agent),
      })
    ).allowed;
  }

  async agentTarget(agent: AgentSnapshot, context: LifecycleCommandContext) {
    if (context.route.target.kind !== "agent") throw new Error("A direct Route is required.");
    const host = this.deps.plane.resolveAgentAccessTarget(context.route.target);
    const project = await this.deps.daemon.getAgentProject?.(agent);
    if (!project) throw new Error("The session's Project is unavailable.");
    return { ...host, projectId: project.projectId, projectRoot: project.projectRootPath };
  }

  async synchronizePlacement(agent: AgentSnapshot, context: LifecycleCommandContext) {
    if (context.route.defaults.workspace?.commands === false) return;
    const target = await this.agentTarget(agent, context);
    if (!target.projectId || !target.projectRoot) return;
    await this.deps.store.access.setConversationSelection(this.selectionKey(context), {
      selectedPlacement: {
        projectId: target.projectId,
        projectRoot: target.projectRoot,
        ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
        daemonReference: target.daemonReference,
        routePosition: routePosition(context.account, context.route),
        routeFingerprint: placementRouteFingerprint(context.route),
      },
      selectedBy: context.message.senderIdentity,
    });
  }

  async resolveSourceConfig(
    context: LifecycleCommandContext,
    capability?: import("./plane/types.js").ChannelReplyAgentCapability,
  ) {
    const selection = await this.deps.store.access.findConversationSelection(
      this.selectionKey(context),
    );
    if (!selection?.selectedPlacement || context.route.defaults.workspace?.commands === false)
      return this.resolveConfig(context, capability);
    const source = (await this.deps.daemon.listAgents()).find((a) => a.id === context.agentId);
    if (!source) throw new Error("The source session is unavailable.");
    const base = resolveConversationConfiguration(
      this.routeConfig(context, undefined, capability),
      selection,
    );
    const { projectId: _project, workspaceId: _workspace, worktree: _worktree, ...rest } = base;
    const accessTarget = await this.agentTarget(source, context);
    const config: CreateAgentConfig = {
      ...rest,
      cwd: source.cwd,
      projectId: accessTarget.projectId,
      ...(source.workspaceId ? { workspaceId: source.workspaceId } : {}),
    };
    const result = await this.authorizeConfiguration({ ...context, config, accessTarget });
    if (!result.allowed)
      throw new Error(result.reason ?? "The source Project is no longer authorized.");
    return config;
  }

  async authorizeFork(context: LifecycleCommandContext): Promise<void> {
    const selection = await this.deps.store.access.findConversationSelection(
      this.selectionKey(context),
    );
    if (!selection?.selectedPlacement || context.route.defaults.workspace?.commands === false)
      return;
    if (!context.agentId) throw new Error("No bound session to fork.");
    const agent = (await this.deps.daemon.listAgents()).find((a) => a.id === context.agentId);
    if (!agent) throw new Error("The source session is unavailable.");
    const target = await this.agentTarget(agent, context);
    const request = commandAccessRequest(
      this.deps.plane,
      context.message,
      context.account,
      context.route,
      "agent.interact",
      target,
    );
    if (!(await this.deps.plane.commandAccess?.authorizeChannelPrivilege(request))?.allowed)
      throw new Error("Forking context needs agent.interact in the source Project.");
  }

  private async mayUseLiveMode(
    agent: AgentSnapshot,
    context: LifecycleCommandContext,
  ): Promise<boolean> {
    return agent.modeId !== undefined || (await this.canSuppressApprovals(context));
  }

  private async canSuppressApprovals(context: LifecycleCommandContext): Promise<boolean> {
    const request = commandAccessRequest(
      this.deps.plane,
      context.message,
      context.account,
      context.route,
      "agent.interact",
      context.accessTarget,
    );
    const checks = await Promise.all(
      APPROVAL_PRIVILEGES.map((privilege) =>
        this.deps.plane.commandAccess?.authorizeChannelPrivilege({ ...request, privilege }),
      ),
    );
    return checks.every((entry) => entry?.allowed);
  }

  private selectionKey({ message, account, route }: LifecycleCommandContext) {
    return {
      organizationId: this.deps.plane.organizationId,
      channel: message.channel,
      accountId: account.accountId,
      ...deriveBindingKey(message, route),
    };
  }

  private async configuration(
    command: Parameters<typeof runConfigurationCommand>[0]["command"],
    context: LifecycleCommandContext,
  ): Promise<CommandResult> {
    const response = await runConfigurationCommand(await this.configurationInput(command, context));
    if (response.selection) {
      await this.deps.store.access.setConversationSelection(this.selectionKey(context), {
        ...response.selection,
        selectedBy: context.message.senderIdentity,
      });
    }
    return this.reply(
      context,
      response.remint && context.agentId
        ? `${response.text} Provider staged; /new starts fresh, /fork carries this conversation's context.`
        : response.text,
    );
  }

  private async nextAccessTarget(context: LifecycleCommandContext) {
    const selection = await this.deps.store.access.findConversationSelection(
      this.selectionKey(context),
    );
    if (!selection?.selectedPlacement || context.route.defaults.workspace?.commands === false)
      return undefined;
    return placementTarget(selection.selectedPlacement);
  }

  private async configurationInput(
    command: Parameters<typeof runConfigurationCommand>[0]["command"],
    context: LifecycleCommandContext,
  ): Promise<Parameters<typeof runConfigurationCommand>[0]> {
    const boundAgent = context.agentId
      ? (await this.deps.daemon.listAgents()).find((entry) => entry.id === context.agentId)
      : undefined;
    const base = await this.baseConfig(context);
    const agent =
      boundAgent && (!command.value?.trim() || boundAgent.provider === base.provider)
        ? boundAgent
        : undefined;
    // Live configuration belongs to the bound session even if the next choice expired.
    const config = agent ? snapshotConfiguration(base, agent) : await this.resolveConfig(context);
    const target = agent ? context.accessTarget : await this.nextAccessTarget(context);
    const request = commandAccessRequest(
      this.deps.plane,
      context.message,
      context.account,
      context.route,
      "agent.interact",
      target,
    );
    const access = await this.deps.plane.commandAccess?.resolveChannelAgentConfigurations(request);
    if (!access) throw new Error("Agent configuration access is unavailable.");
    await this.requireLiveModeForEdit(command, agent, context);
    const fastAccess = await this.deps.plane.commandAccess?.authorizeChannelPrivilege({
      ...request,
      privilege: "agent.fast.use",
    });
    return {
      command,
      daemon: this.deps.daemon,
      nextConfiguration: base,
      config: agent ? snapshotConfiguration(config, agent) : config,
      ...(boundAgent
        ? {
            agentId: boundAgent.id,
            activeProvider: boundAgent.provider,
            activeConfiguration: snapshotConfiguration(config, boundAgent),
          }
        : {}),
      access,
      canSuppressApprovals: await this.canSuppressApprovals(context),
      canUseFastMode: fastAccess?.allowed === true,
    };
  }

  private async requireLiveModeForEdit(
    command: Parameters<typeof runConfigurationCommand>[0]["command"],
    agent: AgentSnapshot | undefined,
    context: LifecycleCommandContext,
  ): Promise<void> {
    if (
      !agent ||
      !command.value?.trim() ||
      command.name === "permission" ||
      /^(list|search)(?:\s|$)/iu.test(command.value)
    )
      return;
    if (await this.mayUseLiveMode(agent, context)) return;
    throw new Error(
      "The current session mode is unavailable. Select an explicit /permission mode before changing its configuration.",
    );
  }

  private async followUp(
    value: string | undefined,
    context: LifecycleCommandContext,
  ): Promise<CommandResult> {
    const { plane, store } = this.deps;
    const result = await runFollowUpCommand({ plane, store, context, value });
    const replied = await this.reply(context, result.text, "followup");
    // Reply first: applying the revision can replace this account's plane.
    if (result.published) plane.routeDefaults?.apply();
    return replied;
  }

  private async routeDefault(
    command: Extract<ChannelTextCommand, { name: "routedefault" | "promoteroutedefault" }>,
    context: LifecycleCommandContext,
  ): Promise<CommandResult> {
    const deps = {
      plane: this.deps.plane,
      store: this.deps.store,
      routeConfig: this.routeConfig.bind(this),
      conversationConfig: this.conversationConfig.bind(this),
      selectionKey: this.selectionKey.bind(this),
    };
    if (command.name === "routedefault")
      return this.reply(context, await routeDefaultText(deps, context), "routedefault");
    const result = await promoteRouteDefault(deps, context, command.value);
    const replied = await this.reply(context, result.text, "promoteroutedefault");
    // Reply first: applying the revision can replace this account's plane.
    if (result.published) this.deps.plane.routeDefaults?.apply();
    return replied;
  }

  /** The conversation's own choice, else its live session, else what the Route starts. */
  private async conversationConfig(context: LifecycleCommandContext): Promise<CreateAgentConfig> {
    const selection = await this.deps.store.access.findConversationSelection(
      this.selectionKey(context),
    );
    const route = this.routeConfig(context);
    if (selection?.selectedProvider != null || selection?.selectedModel != null)
      return resolveConversationConfiguration(route, selection);
    const agent = context.agentId
      ? (await this.deps.daemon.listAgents()).find((entry) => entry.id === context.agentId)
      : undefined;
    return agent === undefined ? route : snapshotConfiguration(route, agent);
  }

  private async extension(
    command: Extract<ChannelTextCommand, { name: "skill" | "command" }>,
    context: LifecycleCommandContext,
  ): Promise<CommandResult> {
    const response = await runExtensionCommand({
      command,
      daemon: this.deps.daemon,
      ...(context.agentId ? { agentId: context.agentId } : {}),
      store: this.deps.store.access,
      key: this.selectionKey(context),
      senderIdentity: context.message.senderIdentity,
      canManageCommands:
        (
          await this.deps.plane.commandAccess?.authorizeChannelPrivilege(
            commandAccessRequest(
              this.deps.plane,
              context.message,
              context.account,
              context.route,
              "approval.config",
              context.accessTarget,
            ),
          )
        )?.allowed === true,
    });
    if (response.prompt !== undefined) {
      const handled = await this.deps.dispatchPrompt(context, response.prompt);
      return {
        handled,
        detail: handled ? "Command sent to the agent." : "The agent did not accept the command.",
      };
    }
    return this.reply(context, response.text ?? "No commands available.");
  }

  private async session(
    command: ChannelTextCommand,
    context: LifecycleCommandContext,
  ): Promise<CommandResult> {
    if (!context.agentId)
      return this.reply(context, "No agent session is bound to this conversation yet.");
    if (command.name === "stop") {
      this.deps.lifecycle.forget(context.agentId);
      await this.deps.daemon.cancelAgent(context.agentId);
      return this.reply(context, "Stop requested — the running turn is being interrupted.");
    }
    const agent = (await this.deps.daemon.listAgents()).find(
      (entry) => entry.id === context.agentId,
    );
    if (!agent) return this.reply(context, "The bound agent is unavailable.");
    const links = channelSessionLinks(
      this.deps.daemon.getServerInfo?.()?.serverId,
      agent.id,
      this.deps.plane.appWebUrl,
    );
    const link = links ? channelSessionLinkText(links) : undefined;
    if (command.name === "cowork")
      return this.reply(context, link ?? "The host has not provided a session link yet.", "cowork");
    return this.reply(context, `/${command.name} is unavailable.`);
  }

  /** The caller the plane resolved before answering, or resolved here. */
  private async callerOf(context: LifecycleCommandContext): Promise<CommandCaller> {
    return (
      context.caller ??
      (await resolveCommandCaller({
        plane: this.deps.plane,
        store: this.deps.store.access,
        ...context,
      }))
    );
  }

  private async help(context: LifecycleCommandContext): Promise<string> {
    const caller = await this.callerOf(context);
    return textCommandHelpText(
      context.route.target.kind,
      helpLinkGuide(this.deps.plane, caller, context.message),
    );
  }

  /** `/status`: this chat for anyone, the session for an admitted Hub Member. */
  private async status(context: LifecycleCommandContext): Promise<string> {
    const caller = await this.callerOf(context);
    const { message, route, account } = context;
    const lines = callerChatLines(caller, message, { route, account });
    if (!caller.admitted) return lines.join("\n");
    if (!callerSeesSession(caller)) return [...lines, await this.busyLine(context)].join("\n");
    return [...lines, await this.sessionText(context)].join("\n");
  }

  /** What an admitted guest may know about the session: whether it is working. */
  private async busyLine(context: LifecycleCommandContext): Promise<string> {
    if (context.route.target.kind === "workflow" || !context.agentId) {
      return "Bot: no session in this chat yet.";
    }
    const agent = (await this.deps.daemon.listAgents()).find(({ id }) => id === context.agentId);
    return agent?.status === "running" ? "Bot: working on a reply." : "Bot: idle.";
  }

  private async sessionText(context: LifecycleCommandContext): Promise<string> {
    if (context.route.target.kind === "workflow") return this.workflowRuns(context);
    if (!context.agentId) return "No agent session is bound to this conversation yet.";
    const agent = (await this.deps.daemon.listAgents()).find(({ id }) => id === context.agentId);
    if (!agent) return "The bound agent is unavailable.";
    const links = channelSessionLinks(
      this.deps.daemon.getServerInfo?.()?.serverId,
      agent.id,
      this.deps.plane.appWebUrl,
    );
    return this.sessionLines(agent, links ? channelSessionLinkText(links) : undefined);
  }

  private sessionLines(agent: AgentSnapshot, link?: string): string {
    const used = agent.contextWindowUsedTokens;
    const max = agent.contextWindowMaxTokens;
    return [
      `Agent: ${agent.title || agent.id} (${agent.provider})`,
      `Session: ${agent.id}`,
      `Status: ${agent.status}`,
      `Model: ${agent.model ?? "default"}`,
      `Working directory: ${agent.cwd}`,
      ...(typeof used === "number" && typeof max === "number" && max > 0
        ? [`Context left: ${Math.max(0, max - used)} / ${max} tokens`]
        : []),
      `Pending approvals: ${this.deps.pendingApprovals(agent.id)}`,
      ...(link ? [link] : []),
    ].join("\n");
  }

  private async workflow(
    command: ChannelTextCommand,
    context: LifecycleCommandContext,
  ): Promise<CommandResult> {
    if (command.name === "stop") {
      if (!this.deps.plane.cancelWorkflowRuns)
        throw new Error("Automation cancellation is unavailable.");
      const count = await this.deps.plane.cancelWorkflowRuns(this.workflowRunScope(context));
      return this.reply(context, `Stop requested for ${count} active automation run(s).`);
    }
    return this.reply(context, await this.workflowRuns(context), command.name);
  }

  private async workflowRuns(context: LifecycleCommandContext): Promise<string> {
    if (!this.deps.plane.readWorkflowRuns) throw new Error("Automation status is unavailable.");
    const runs = await this.deps.plane.readWorkflowRuns(this.workflowRunScope(context));
    return workflowRunsText(runs, this.deps.plane.appWebUrl);
  }

  private workflowRunScope(context: LifecycleCommandContext) {
    const { message, route } = context;
    if (route.target.kind !== "workflow") throw new Error("An automation route is required.");
    const key = deriveBindingKey(message, route);
    return {
      organizationId: this.deps.plane.organizationId,
      bindingKey: JSON.stringify([
        message.channel,
        message.accountId,
        key.externalConversationId,
        key.externalThreadId,
      ]),
      workflowName: route.target.workflow,
    };
  }

  private async reply(
    context: LifecycleCommandContext,
    text: string,
    detail = "command reply",
  ): Promise<CommandResult> {
    const handled = await context.post(text);
    return { handled, detail: handled ? detail : `${detail} reply not delivered` };
  }
}

function pendingCommandText(name: string) {
  if (name === "workspace" || name === "project")
    return `An earlier /${name} attempt is in progress or was interrupted. Use /${name} to inspect the result before retrying with a new message.`;
  return "An earlier attempt is in progress or was interrupted. Inspect the session before retrying with a new message.";
}

function createsWorktree(config: CreateAgentConfig): boolean {
  return config.worktree !== undefined && config.workspaceId === undefined;
}

function isMutation(command: ChannelTextCommand): boolean {
  if (command.name === "branch")
    return command.value !== undefined && !/^(list|search)(?:\s|$)/iu.test(command.value);
  if (["help", "me", "status", "cowork", "routedefault", "worktree"].includes(command.name))
    return false;
  if (command.name === "project" || command.name === "workspace")
    return command.value !== undefined && !/^(list|search|show)(?:\s|$)/iu.test(command.value);
  if (command.name === "followup")
    return followUpActionChangesState(parseFollowUpArguments(command.value));
  if (
    ["agent", "provider", "model", "effort", "permission", "skill", "command"].includes(
      command.name,
    )
  ) {
    return command.value !== undefined && !/^(list|search)(?:\s|$)/iu.test(command.value);
  }
  return true;
}

function snapshotConfiguration(base: CreateAgentConfig, agent: AgentSnapshot): CreateAgentConfig {
  const {
    model: _model,
    thinkingOptionId: _thinking,
    modeId: _mode,
    featureValues: _features,
    projectId: _project,
    workspaceId: _workspace,
    worktree: _worktree,
    ...location
  } = base;
  return {
    ...location,
    provider: agent.provider,
    cwd: agent.cwd,
    ...(agent.projectId ? { projectId: agent.projectId } : {}),
    ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
    ...(agent.model === undefined ? {} : { model: agent.model }),
    ...(agent.thinkingOptionId === undefined ? {} : { thinkingOptionId: agent.thinkingOptionId }),
    ...(agent.modeId === undefined ? {} : { modeId: agent.modeId }),
    ...(agent.featureValues === undefined ? {} : { featureValues: agent.featureValues }),
  };
}

function workflowRunsText(
  runs: import("../workflows/channel-status.js").ChannelWorkflowRunSummary[],
  appWebUrl?: string,
): string {
  if (runs.length === 0) return "No active automation runs in this conversation.";
  return runs
    .map((run) =>
      [
        `Run: ${run.id} (${run.status})`,
        ...run.steps.map((step) => {
          const links = step.agentId
            ? channelSessionLinks(step.serverId, step.agentId, appWebUrl)
            : undefined;
          return `${step.id}: ${step.status}${links ? `\n${channelSessionLinkText(links)}` : ""}`;
        }),
      ].join("\n"),
    )
    .join("\n\n");
}
