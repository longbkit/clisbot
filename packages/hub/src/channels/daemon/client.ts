import { randomUUID } from "node:crypto";
import { createProjectGitClient } from "./project-git.js";
import type { InboundMessage } from "../plane/types.js";
import {
  channelMessageId,
  type ChannelOperationTicketResolver,
  type ChannelOperationSource,
  type ChannelSystemOperation,
} from "./session-operation.js";
import { TrustedDaemonClient } from "./ws-client.js";
import { EnrolledDaemonClient } from "./enrolled-client.js";
import { hostHasCreateSlot, withHostCreateSlot } from "./create-gate.js";
import { agentMessageRejection } from "./agent-request-refusal.js";
import {
  createMemorySteerTargets,
  resolveSteerTurn,
  TurnStillRunningError,
  runningTurnOf,
  sendNamingSteerTurn,
  type SteerTargetStore,
} from "./steer-target.js";
import { HostRefusedFileError, stageInboundFiles, type InboundFileHost } from "./inbound-files.js";
import { DaemonRpcRefusedError } from "./session-protocol.js";
import type { DaemonSessionChannel } from "../../daemons/protocol.js";
import { discoverLocalDaemon, type DaemonDiscoveryResult } from "./discovery.js";
import type { HostTimelineSubscription } from "./host-timeline-subscription.js";
import type {
  AgentPermissionResponse,
  AgentSnapshot,
  CreateAgentConfig,
  CreateAgentOptions,
  CreateWorkspaceInput,
  DaemonServerInfo,
  ProviderModel,
  ProviderMode,
  AgentProfile,
  AgentCommand,
  AgentConfigApply,
  TextAttachment,
} from "./types.js";

// The channel control plane's one code path to a daemon, for both forms
// (plan §14.7): the embedded form connects over loopback; the team/remote form
// pairs over the relay with the same session wire. Host file reads use the
// additive channel.file.read RPC, gated by the Host feature advertisement.

/**
 * The two calls that wait on a provider process rather than on the daemon. The
 * daemon allows a run 60 s to start (`AGENT_RUN_START_TIMEOUT_MS` in
 * `server/agent/agent-prompt.ts`) and a create boots the same provider, so the
 * default 30 s gave up on work the daemon then finished: a turn that ran after
 * the Hub reported it failed, an Agent created with nobody bound to it. Both
 * stay above the daemon's budget; a Host that is gone fails at once regardless.
 */
const PROVIDER_START_RPC_TIMEOUT_MS = 90_000;

export interface ChannelDaemonClientOptions {
  /** The daemon target host:port. Loopback form. */
  host?: string;
  /** The daemon home (pid lock lookup root). Loopback form. */
  home?: string;
  /** An explicit trusted-client URL (relay-paired leg). */
  url?: string;
  /** Ordered daemon socket candidates (direct then relay), resolved per-daemon
   * from the daemon's ConnectionOffer. Takes precedence over `url` and loopback
   * discovery; the reconnect loop rotates + fails over across them. */
  urls?: readonly string[];
  /** The daemon password (carried as the `clisbot.bearer.` WS subprotocol).
   * The supervisor defaults this from the `CLISBOT_PASSWORD` env var. */
  password?: string;
  clientId?: string;
  resolveSessionOperationTicket?: ChannelOperationTicketResolver;
  /** Where a Steer's turn is recorded per message (`steer-target.ts`); in memory when absent. */
  steerTargets?: SteerTargetStore;
  /** The account's inbound-media downloads dir: files under it go to the Host (`inbound-files.ts`). */
  inboundFilesDir?: string | undefined;
  /** Mint the managed-access `accessTicket` for this account's `hello`, called
   * per (re)connect. Returns `undefined` when the daemon is not in `external`
   * mode (trusted session, as today). Built by
   * `createChannelAccessTicketResolver`; absent → never ticketed. */
  resolveAccessTicket?: () => Promise<string | undefined>;
  /** The daemon's public key (base64), from its ConnectionOffer — required to
   * open the relay-E2EE tunnel for a relay candidate. */
  daemonPublicKeyB64?: string;
  rpcTimeoutMs?: number;
  /** Agent stream frames (`agent_stream`): one event per attached agent. */
  onStream?: (payload: { agentId: string; event: unknown; seq?: number }) => void;
  /** Agent snapshot updates (`agent_update`). */
  onAgentUpdate?: (agent: unknown) => void;
  /** Subagent wire frames (`agent.provider_subagents.update`), the
   * `provider_subagents`-gated child descriptors + timeline. */
  onSubagentUpdate?: (frame: unknown) => void;
  /** Observe the trusted session's state. `disconnected` includes an explicit
   * stop; the reconnect loop re-fires `connected` on recovery. */
  onStateChange?: (state: "connected" | "disconnected") => void;
  /** Fired when a full candidate cycle fails to connect — the loud failure that
   * replaces the silent `channel daemon disconnected` loop. */
  onConnectFailure?: (info: {
    candidates: readonly string[];
    attempts: number;
    lastError?: string;
  }) => void;
}

export interface CreateAgentResult {
  agentId: string;
  agent: AgentSnapshot;
}

export interface DaemonConnection {
  listGitBranches?(projectId: string): Promise<import("./types.js").BranchSnapshot[]>;
  listGitWorktrees?(
    projectId: string,
  ): Promise<import("@clisbot/protocol/messages").GitWorktreeSummary[]>;
  inspectGitWorktree?(
    projectId: string,
    path: string,
  ): Promise<import("@clisbot/protocol/messages").GitWorktreeInspection>;
  fetchGitRemote?(projectId: string, remote: string, source: InboundMessage): Promise<string>;
  /** Project placement confirmed by the daemon for this exact Agent/Workspace. */
  getAgentProject?(agent: AgentSnapshot): Promise<import("./types.js").ProjectSnapshot | undefined>;
  listProjects?(): Promise<import("./types.js").ProjectSnapshot[]>;
  listWorkspaces?(projectId: string): Promise<import("./types.js").WorkspaceSnapshot[]>;
  listBranches?(cwd: string, query?: string): Promise<import("./types.js").BranchSnapshot[]>;
  discovery: DaemonDiscoveryResult;
  /** Resolves when the trusted session is established (daemon `server_info` seen). */
  waitForConnected(timeoutMs?: number): Promise<void>;
  createAgent(config: CreateAgentConfig, options?: CreateAgentOptions): Promise<CreateAgentResult>;
  /** Would a create start now? `false` = the Host is busy starting other sessions. */
  hasFreeCreateSlot(): boolean;
  /** Create the workspace a channel session will land in, so the daemon names
   * it from the first request (`workspace-organization.ts`). */
  createWorkspace(
    input: CreateWorkspaceInput,
    options?: { source?: InboundMessage },
  ): Promise<{ workspaceId: string }>;
  sendAgentMessage(
    agentId: string,
    text: string,
    options?: {
      steer?: boolean;
      attachments?: TextAttachment[];
      source?: InboundMessage;
      messageId?: string;
      /** Deliver only while the agent is idle, as its next prompt: a running
       * agent fails the call with `TurnStillRunningError` and nothing is sent. */
      whenIdle?: boolean;
    },
  ): Promise<void>;
  /** Interrupt the active turn without creating a replacement turn. */
  cancelAgent(agentId: string): Promise<void>;
  respondToAgentPermission(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
    options?: {
      source?: InboundMessage;
      systemOperation?: ChannelSystemOperation;
      responseId?: string;
    },
  ): Promise<void>;
  readChannelFile?(input: {
    agentId: string;
    capabilityHash: string;
    path: string;
    maxBytes: number;
  }): AsyncIterable<Buffer>;
  listAgents(): Promise<AgentSnapshot[]>;
  isAgentInProject(agent: AgentSnapshot, projectId: string): Promise<boolean>;
  getServerInfo(): DaemonServerInfo | undefined;
  listAvailableProviders(): Promise<{ provider: string; available: boolean }[]>;
  listProviderModels(provider: string, cwd?: string): Promise<ProviderModel[]>;
  listProviderModes(provider: string, cwd?: string): Promise<ProviderMode[]>;
  listAgentProfiles(): Promise<AgentProfile[]>;
  listCommands(agentId: string): Promise<AgentCommand[]>;
  setAgentModel(agentId: string, modelId: string | null): Promise<void>;
  setAgentThinkingOption(agentId: string, thinkingOptionId: string | null): Promise<void>;
  setAgentMode(agentId: string, modeId: string): Promise<void>;
  applyAgentConfig(agentId: string, config: AgentConfigApply): Promise<void>;
  buildAgentForkContext(
    agentId: string,
  ): Promise<{ attachment: TextAttachment | null; itemCount: number }>;

  setTimelineSubscription(agentIds: readonly string[]): Promise<void>;
  /** Stop the socket. In-flight RPCs reject; streams stop. */
  stop(): void;
}

export interface EnrolledChannelDaemonOptions {
  /** Where a Steer's turn is recorded per message (`steer-target.ts`); in memory when absent. */
  steerTargets?: SteerTargetStore;
  /** The account's inbound-media downloads dir: files under it go to the Host (`inbound-files.ts`). */
  inboundFilesDir?: string | undefined;
  /** This Host's live session channel, or `undefined` while it is away. */
  resolveChannel: () => DaemonSessionChannel | undefined;
  /** Session frames from this Host, across its reconnects. */
  subscribe: (handler: (message: Record<string, unknown>) => void) => () => void;
  /** Host connection transitions, so `waitForConnected` can be released. */
  onHostConnected?: (handler: () => void) => () => void;
  /** The Host's socket went: in-flight calls on it are failed at once. */
  onHostDisconnected?: (handler: () => void) => () => void;
  onStateChange?: (state: "connected" | "disconnected") => void;
  /** What the Host is called in logs and errors (its slug or id). */
  hostLabel: string;
  /** The Host's id. Labels repeat across organizations; the create gate must not. */
  hostId: string;
  rpcTimeoutMs?: number;
  resolveSessionOperationTicket?: ChannelOperationTicketResolver;
  onStream?: (payload: { agentId: string; event: unknown; seq?: number }) => void;
  onAgentUpdate?: (agent: AgentSnapshot) => void;
  onSubagentUpdate?: (frame: unknown) => void;
  /**
   * The timeline set every account on this Host's socket shares
   * (`host-timeline-subscription.ts`): `clientKey` names this account in it.
   * Absent = this connection's set is the socket's whole set.
   */
  timeline?: { shared: HostTimelineSubscription; clientKey: string };
}

/** What the facade needs of a transport. `ws-client.ts` dials the daemon;
 * `enrolled-client.ts` rides the socket the Host already holds. */
export interface ChannelDaemonSocket {
  readonly serverInfo: Record<string, unknown> | undefined;
  call(requestType: string, fields: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  send(message: Record<string, unknown>): Promise<void>;
  waitForConnected(timeoutMs?: number): Promise<void>;
  stop(): void;
}

/**
 * Drive a Host over the connection it already holds to the Hub. This is the
 * path for an ordinary (private) Host: nothing dials in, and the Hub is the
 * server for that socket, so a Host that is away is known rather than guessed
 * (`enrolled-client.ts`).
 */
export function connectEnrolledChannelDaemon(
  options: EnrolledChannelDaemonOptions,
): DaemonConnection {
  const socket = new EnrolledDaemonClient({
    resolveChannel: options.resolveChannel,
    subscribe: options.subscribe,
    ...(options.onHostConnected === undefined ? {} : { onHostConnected: options.onHostConnected }),
    ...(options.onHostDisconnected === undefined
      ? {}
      : { onHostDisconnected: options.onHostDisconnected }),
    ...(options.onStateChange === undefined ? {} : { onStateChange: options.onStateChange }),
    ...(options.rpcTimeoutMs === undefined ? {} : { rpcTimeoutMs: options.rpcTimeoutMs }),
    ...(options.onStream === undefined ? {} : { onStream: options.onStream }),
    ...(options.onAgentUpdate === undefined
      ? {}
      : {
          onAgentUpdate: (value: unknown) => {
            const agent = normalizeAgentSnapshot(value);
            if (agent !== undefined) options.onAgentUpdate?.(agent);
          },
        }),
    ...(options.onSubagentUpdate === undefined
      ? {}
      : { onSubagentUpdate: options.onSubagentUpdate }),
  });
  socket.connect();
  const timeline = options.timeline;
  if (timeline === undefined) {
    return createFacade(
      socket,
      { url: options.hostLabel, source: "enrolled" },
      options.resolveSessionOperationTicket,
      options.hostId,
      { steerTargets: options.steerTargets, inboundFilesDir: options.inboundFilesDir },
    );
  }
  const write = (agentIds: readonly string[]) => writeTimelineSubscription(socket, agentIds);
  // A reconnected Host holds no set: the old socket's went with it.
  const releaseResend = options.onHostConnected?.(() => {
    void timeline.shared.resend(write).catch(() => undefined);
  });
  const facade = createFacade(
    socket,
    { url: options.hostLabel, source: "enrolled" },
    options.resolveSessionOperationTicket,
    options.hostId,
    { steerTargets: options.steerTargets, inboundFilesDir: options.inboundFilesDir },
  );
  return {
    ...facade,
    setTimelineSubscription: (agentIds) => timeline.shared.set(timeline.clientKey, agentIds, write),
    stop: () => {
      releaseResend?.();
      timeline.shared.forget(timeline.clientKey);
      facade.stop();
    },
  };
}

/**
 * The connection for an account with no Route: there is no Host to reach, so
 * nothing is dialed and every call fails at once as a Host that is away.
 */
export function connectNoHostChannelDaemon(): DaemonConnection {
  return connectEnrolledChannelDaemon({
    hostLabel: "no Host (no Route)",
    hostId: "",
    resolveChannel: () => undefined,
    subscribe: () => () => undefined,
  });
}

/**
 * Open one trusted-client connection to a daemon. The `url` option serves the
 * relay-paired team/remote leg; otherwise the loopback target is discovered from
 * the pid lock / default port.
 */
export function connectChannelDaemon(options: ChannelDaemonClientOptions = {}): DaemonConnection {
  let discovery: DaemonDiscoveryResult;
  let candidates: readonly string[];
  if (options.urls !== undefined && options.urls.length > 0) {
    candidates = options.urls;
    discovery = { url: options.urls[0] as string, source: "env" };
  } else if (options.url !== undefined) {
    candidates = [options.url];
    discovery = { url: options.url, source: "env" };
  } else {
    discovery = discoverLocalDaemon({ host: options.host, home: options.home });
    candidates = [discovery.url];
  }
  const socket = new TrustedDaemonClient({
    url: discovery.url,
    urls: candidates,
    ...(options.onConnectFailure !== undefined
      ? { onConnectFailure: options.onConnectFailure }
      : {}),
    ...(options.password !== undefined ? { password: options.password } : {}),
    ...(options.clientId !== undefined ? { clientId: options.clientId } : {}),
    ...(options.resolveAccessTicket !== undefined
      ? { resolveAccessTicket: options.resolveAccessTicket }
      : {}),
    ...(options.daemonPublicKeyB64 !== undefined
      ? { daemonPublicKeyB64: options.daemonPublicKeyB64 }
      : {}),
    ...(options.rpcTimeoutMs !== undefined ? { rpcTimeoutMs: options.rpcTimeoutMs } : {}),
    ...(options.onStream !== undefined ? { onStream: options.onStream } : {}),
    ...(options.onAgentUpdate !== undefined
      ? {
          onAgentUpdate: (value: unknown) => {
            const agent = normalizeAgentSnapshot(value);
            if (agent !== undefined) options.onAgentUpdate?.(agent);
          },
        }
      : {}),
    ...(options.onSubagentUpdate !== undefined
      ? { onSubagentUpdate: options.onSubagentUpdate }
      : {}),
    ...(options.onStateChange !== undefined ? { onStateChange: options.onStateChange } : {}),
  });
  socket.connect();
  return createFacade(socket, discovery, options.resolveSessionOperationTicket, undefined, {
    steerTargets: options.steerTargets,
    inboundFilesDir: options.inboundFilesDir,
  });
}

const AGENT_PAGE_LIMIT = 200;
/** A guard, not a product limit: 5 000 agents on one Host is a leak to look at. */
const AGENT_PAGE_CEILING = 25;

/**
 * Every agent on the Host, across pages. The daemon answers one page of 200 by
 * default, and orphan recovery, command lookups and the running-turn check all
 * search this list: reading only the first page made an agent past it invisible.
 */
async function fetchAllAgents(socket: ChannelDaemonSocket): Promise<AgentSnapshot[]> {
  const agents: AgentSnapshot[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < AGENT_PAGE_CEILING; page += 1) {
    const payload = asRecord(
      await socket.call("fetch_agents_request", {
        page: { limit: AGENT_PAGE_LIMIT, ...(cursor === undefined ? {} : { cursor }) },
      }),
    );
    const entries = Array.isArray(payload?.["entries"]) ? payload["entries"] : [];
    for (const entry of entries) {
      const value = asRecord(entry);
      const agent = normalizeAgentSnapshot(value?.["agent"]);
      const projectId = asRecord(value?.["project"])?.["projectKey"];
      if (agent && typeof projectId === "string") agent.projectId = projectId;
      if (agent !== undefined) agents.push(agent);
    }
    const pageInfo = asRecord(payload?.["pageInfo"]);
    const next = pageInfo?.["nextCursor"];
    if (pageInfo?.["hasMore"] !== true || typeof next !== "string" || next === "") break;
    cursor = next;
  }
  return agents;
}

function createFacade(
  socket: ChannelDaemonSocket,
  discovery: DaemonDiscoveryResult,
  resolveIdentity?: ChannelOperationTicketResolver,
  /** Which Host's create gate this connection counts against. */
  hostKey: string = discovery.url,
  extras: {
    steerTargets?: SteerTargetStore | undefined;
    inboundFilesDir?: string | undefined;
  } = {},
): DaemonConnection {
  const steerTargets = extras.steerTargets ?? createMemorySteerTargets();
  const inboundFiles: InboundFileHost = {
    get canWrite() {
      return asRecord(socket.serverInfo?.["features"])?.["channelFileWrite"] === true;
    },
    write: async (chunk) => {
      const answer = await socket.call("channel.file.write.request", chunk).catch((error) => {
        throw error instanceof DaemonRpcRefusedError
          ? new HostRefusedFileError(error.message)
          : error;
      });
      const result = asRecord(answer);
      const { receivedBytes, path } = result ?? {};
      if (typeof receivedBytes !== "number" || (path !== null && typeof path !== "string"))
        throw new Error("Invalid Host file write response");
      return { receivedBytes, path };
    },
  };
  const identify = async (
    type: string,
    payload: Record<string, unknown>,
    source?: ChannelOperationSource,
  ) => {
    if (
      !source ||
      !resolveIdentity ||
      asRecord(socket.serverInfo?.["features"])?.["agentSessionStorage"] !== true
    )
      return payload;
    return {
      ...payload,
      sessionOperationTicket: await resolveIdentity({ type, ...payload }, source),
    };
  };
  return {
    discovery,
    ...createProjectGitClient(socket, identify),
    waitForConnected: (timeoutMs) => socket.waitForConnected(timeoutMs),
    hasFreeCreateSlot: () => hostHasCreateSlot(hostKey),
    async *readChannelFile(input) {
      if (asRecord(socket.serverInfo?.["features"])?.["channelFileRead"] !== true) {
        throw new Error("Update this Host to send local files to channels");
      }
      let offset = 0;
      let version: string | undefined;
      while (true) {
        const result = asRecord(
          await socket.call("channel.file.read.request", {
            ...input,
            offset,
            ...(version === undefined ? {} : { version }),
          }),
        );
        if (
          typeof result?.["data"] !== "string" ||
          typeof result["size"] !== "number" ||
          typeof result["version"] !== "string"
        )
          throw new Error("Invalid Host file response");
        const bytes = Buffer.from(result["data"], "base64");
        if (
          result["size"] > input.maxBytes ||
          offset + bytes.length > result["size"] ||
          (version !== undefined && version !== result["version"])
        ) {
          throw new Error("Host file changed or exceeds the channel upload limit");
        }
        version = result["version"];
        offset += bytes.length;
        if (bytes.length) yield bytes;
        if (offset === result["size"]) return;
        if (!bytes.length) throw new Error("Incomplete Host file transfer");
      }
    },
    createAgent: async (config, options) => {
      const request = await identify(
        "create_agent_request",
        createAgentPayload(config, options),
        options?.source,
      );
      return mapCreatedAgent(
        await withHostCreateSlot(hostKey, () =>
          socket.call("create_agent_request", request, PROVIDER_START_RPC_TIMEOUT_MS),
        ),
      );
    },
    listProjects: async () => {
      const payload = asRecord(await socket.call("project.list.request", {}));
      if (typeof payload?.["error"] === "string") throw new Error(payload["error"]);
      return (payload?.["projects"] ?? []) as import("./types.js").ProjectSnapshot[];
    },
    getAgentProject: async (agent) => {
      if (!agent.workspaceId) return undefined;
      const payload = checkedPayload(
        await socket.call("fetch_agent_request", { agentId: agent.id }),
      );
      const current = asRecord(payload["agent"]);
      const projectId = asRecord(payload["project"])?.["projectKey"];
      if (
        current?.["id"] !== agent.id ||
        current["workspaceId"] !== agent.workspaceId ||
        typeof projectId !== "string"
      )
        return undefined;
      const projects = checkedPayload(await socket.call("project.list.request", {}))["projects"];
      return Array.isArray(projects)
        ? (projects as import("./types.js").ProjectSnapshot[]).find(
            (p) => p.projectId === projectId,
          )
        : undefined;
    },
    listWorkspaces: async (projectId) => {
      const entries: import("./types.js").WorkspaceSnapshot[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const payload = asRecord(
          await socket.call("fetch_workspaces_request", {
            filter: { projectId },
            sort: [
              { key: "activity_at", direction: "desc" },
              { key: "name", direction: "asc" },
            ],
            page: { limit: 200, ...(cursor ? { cursor } : {}) },
          }),
        );
        if (!Array.isArray(payload?.["entries"]))
          throw new Error("Host did not report Workspaces.");
        for (const entry of payload["entries"]) {
          const value = entry as import("./types.js").WorkspaceSnapshot & {
            gitRuntime?: { currentBranch?: string | null };
          };
          entries.push({
            ...value,
            workspaceDirectory: value.workspaceDirectory ?? value.projectRootPath,
            ...(value.gitRuntime?.currentBranch ? { branch: value.gitRuntime.currentBranch } : {}),
          });
        }
        const page = asRecord(payload["pageInfo"]);
        cursor =
          page?.["hasMore"] === true && typeof page["nextCursor"] === "string"
            ? page["nextCursor"]
            : undefined;
        if (cursor && seen.has(cursor)) throw new Error("Host repeated a Workspace cursor.");
        if (cursor) seen.add(cursor);
      } while (cursor);
      return entries;
    },
    listBranches: async (cwd, query) => {
      if (asRecord(socket.serverInfo?.["features"])?.["branchSuggestionPaging"] !== true)
        throw new Error("Update this Host to support paginated branch discovery.");
      const entries: import("./types.js").BranchSnapshot[] = [];
      for (let offset = 0; ; offset += 200) {
        const payload = asRecord(
          await socket.call("branch_suggestions_request", { cwd, query, limit: 200, offset }),
        );
        if (typeof payload?.["error"] === "string") throw new Error(payload["error"]);
        const page = payload?.["branchDetails"] as
          | import("./types.js").BranchSnapshot[]
          | undefined;
        if (!page) throw new Error("Host did not report branches.");
        entries.push(...page);
        if (page.length < 200) return entries;
      }
    },
    createWorkspace: async (input, options) =>
      workspaceIdFromResponse(
        await socket.call(
          "workspace.create.request",
          await identify(
            "workspace.create.request",
            createWorkspacePayload(input),
            options?.source,
          ),
        ),
      ),
    sendAgentMessage: async (agentId, received, options) => {
      const text = await stageInboundFiles(received, {
        agentId,
        downloadsDir: extras.inboundFilesDir,
        host: inboundFiles,
      });
      const steer = options?.steer !== false;
      const messageId = options?.source
        ? (options.messageId ?? channelMessageId(options.source))
        : undefined;
      const namesTurn =
        steer && asRecord(socket.serverInfo?.["features"])?.["hostInputQueue"] === true;
      // A queued prompt never steers: it goes only while the agent is idle.
      if (options?.whenIdle === true) await requireIdle(socket, agentId);
      const expectedTurnId = namesTurn
        ? await resolveSteerTurn(steerTargets, agentId, messageId, () =>
            options?.whenIdle === true ? Promise.resolve(null) : readRunningTurn(socket, agentId),
          )
        : null;
      const request = await identify(
        "send_agent_message_request",
        {
          agentId,
          text,
          ...(messageId === undefined ? {} : { messageId }),
          ...(options?.attachments === undefined ? {} : { attachments: options.attachments }),
          activeTurnBehavior: steer ? "steer" : "interrupt",
          ...(expectedTurnId === null ? {} : { expectedTurnId }),
        },
        options?.source,
      );
      const deliver = async () => {
        const result = asRecord(
          await socket.call("send_agent_message_request", request, PROVIDER_START_RPC_TIMEOUT_MS),
        );
        if (result?.["accepted"] === false) {
          const error = result["error"];
          throw agentMessageRejection(typeof error === "string" ? error : undefined);
        }
      };
      if (namesTurn)
        await sendNamingSteerTurn(steerTargets, agentId, messageId, expectedTurnId, deliver);
      else await deliver();
    },
    cancelAgent: (agentId) =>
      socket.call("cancel_agent_request", { agentId }).then((payload) => {
        const p = asRecord(payload);
        if (p !== undefined && typeof p["error"] === "string" && p["error"] !== "") {
          throw new Error(p["error"]);
        }
        return undefined;
      }),
    respondToAgentPermission: async (agentId, requestId, response, options) =>
      socket.send({
        type: "agent_permission_response",
        ...(await identify(
          "agent_permission_response",
          {
            agentId,
            requestId,
            response,
            responseId: options?.responseId ?? randomUUID(),
          },
          options?.systemOperation ?? options?.source,
        )),
      }),
    listAgents: () => fetchAllAgents(socket),
    isAgentInProject: (agent, projectId) => isAgentInProject(socket, agent, projectId),
    getServerInfo: () => socket.serverInfo as DaemonServerInfo | undefined,
    listAvailableProviders: () =>
      listField(socket, "list_available_providers_request", {}, "providers"),
    listProviderModels: (provider, cwd) =>
      listField(socket, "list_provider_models_request", { provider, cwd }, "models"),
    listProviderModes: (provider, cwd) =>
      listField(socket, "list_provider_modes_request", { provider, cwd }, "modes"),
    listAgentProfiles: async () => {
      const payload = checkedPayload(await socket.call("get_daemon_config_request", {}));
      const config = asRecord(payload["config"]);
      return Array.isArray(config?.["agentProfiles"])
        ? (config["agentProfiles"] as AgentProfile[])
        : [];
    },
    listCommands: (agentId) => listField(socket, "list_commands_request", { agentId }, "commands"),
    setAgentModel: (agentId, modelId) =>
      mutate(socket, "set_agent_model_request", { agentId, modelId }),
    setAgentThinkingOption: (agentId, thinkingOptionId) =>
      mutate(socket, "set_agent_thinking_request", { agentId, thinkingOptionId }),
    setAgentMode: (agentId, modeId) =>
      mutate(socket, "set_agent_mode_request", { agentId, modeId }),
    applyAgentConfig: (agentId, config) =>
      mutate(socket, "agent.config.apply.request", { agentId, config }),
    buildAgentForkContext: async (agentId) => {
      if (
        socket.serverInfo?.["features"] === undefined ||
        asRecord(socket.serverInfo["features"])?.["agentForkContext"] !== true
      ) {
        throw new Error("This daemon does not support agent fork context.");
      }
      const payload = checkedPayload(await socket.call("agent.fork_context.request", { agentId }));
      const attachment = payload["attachment"];
      if (
        attachment !== null &&
        (asRecord(attachment)?.["type"] !== "text" ||
          typeof asRecord(attachment)?.["text"] !== "string")
      )
        throw new Error("Invalid fork context attachment.");
      return {
        attachment: attachment as TextAttachment | null,
        itemCount: Number(payload["itemCount"]),
      };
    },
    setTimelineSubscription: (agentIds) => writeTimelineSubscription(socket, agentIds),
    stop: () => socket.stop(),
  };
}

/** Replace the set of agents whose streams this socket receives. */
function writeTimelineSubscription(
  socket: ChannelDaemonSocket,
  agentIds: readonly string[],
): Promise<void> {
  return socket
    .call("agent.timeline.set_subscription.request", {
      agentIds: [...agentIds],
      // The plane only relays output; an idle channel agent may be closed
      // and is resumed by the next message.
      keepsAgentsResident: false,
    })
    .then(() => undefined);
}

function mapCreatedAgent(payload: unknown): CreateAgentResult {
  const p = asRecord(payload);
  const agent = normalizeAgentSnapshot(p?.["agent"]);
  if (agent === undefined) {
    throw new Error("daemon did not report the created agent");
  }
  return { agentId: agent.id, agent };
}

function withTitle(config: CreateAgentConfig, title?: string): CreateAgentConfig {
  if (title === undefined) return config;
  return { ...config, title };
}

function createWorkspacePayload(input: CreateWorkspaceInput) {
  return {
    source:
      input.kind === "worktree"
        ? {
            kind: "worktree",
            cwd: input.cwd,
            projectId: input.projectId,
            action: "branch-off",
            ...(input.baseRef ? { refName: input.baseRef } : {}),
            ...(input.branchName ? { branchName: input.branchName } : {}),
          }
        : {
            kind: "directory",
            path: input.cwd,
            ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          },
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
    ...(input.firstAgentContext === undefined
      ? {}
      : {
          firstAgentContext: {
            ...(input.firstAgentContext.prompt === undefined
              ? {}
              : { prompt: input.firstAgentContext.prompt }),
            ...(input.firstAgentContext.attachments === undefined
              ? {}
              : { attachments: input.firstAgentContext.attachments }),
          },
        }),
  };
}

function workspaceIdFromResponse(payload: unknown): { workspaceId: string } {
  const result = asRecord(payload);
  const error = result?.["error"];
  if (typeof error === "string" && error !== "") throw new Error(error);
  const workspaceId = asRecord(result?.["workspace"])?.["id"];
  if (typeof workspaceId !== "string")
    throw new Error("daemon did not report the created workspace");
  return { workspaceId };
}

function createAgentPayload(config: CreateAgentConfig, options?: CreateAgentOptions) {
  const { projectId, worktree, workspaceId: selectedWorkspaceId, ...sessionConfig } = config;
  const workspaceId = selectedWorkspaceId ?? options?.workspaceId;
  return {
    config: withTitle(sessionConfig, options?.title),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(options?.clientMessageId ? { clientMessageId: options.clientMessageId } : {}),
    ...(options?.initialPrompt === undefined ? {} : { initialPrompt: options.initialPrompt }),
    ...(options?.attachments === undefined ? {} : { attachments: options.attachments }),
    ...(options?.autoArchive === undefined ? {} : { autoArchive: options.autoArchive }),
    ...(options?.labels === undefined ? {} : { labels: options.labels }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(worktree === undefined ? {} : { worktree }),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

/** Normalize the existing wire snapshot once, for create, list, and push updates. */
function normalizeAgentSnapshot(value: unknown): AgentSnapshot | undefined {
  const source = asRecord(value);
  if (typeof source?.["id"] !== "string") return undefined;
  const agent = { ...source } as unknown as AgentSnapshot;
  // The wire snapshot carries workspaceId; Project authority is the separate placement.
  delete agent.projectId;
  const mode = "currentModeId" in source ? source["currentModeId"] : source["modeId"];
  const thinking =
    "effectiveThinkingOptionId" in source
      ? source["effectiveThinkingOptionId"]
      : source["thinkingOptionId"];
  delete agent.modeId;
  delete agent.model;
  delete agent.thinkingOptionId;
  if (typeof mode === "string") agent.modeId = mode;
  if (typeof source["model"] === "string") agent.model = source["model"];
  if (typeof thinking === "string") agent.thinkingOptionId = thinking;
  if (Array.isArray(source["features"])) {
    agent.featureValues = Object.fromEntries(
      source["features"].flatMap((entry: unknown) => {
        const feature = asRecord(entry);
        return typeof feature?.["id"] === "string" && "value" in feature
          ? [[feature["id"], feature["value"]]]
          : [];
      }),
    );
  }
  const usage = asRecord(source["lastUsage"]);
  for (const key of ["contextWindowUsedTokens", "contextWindowMaxTokens"] as const) {
    const tokens = usage?.[key] ?? source[key];
    if (typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0) agent[key] = tokens;
    else delete agent[key];
  }
  return agent;
}

/** Workspace descriptors, not cwd or a synthetic snapshot projectId, prove Project membership. */
async function isAgentInProject(
  socket: ChannelDaemonSocket,
  agent: AgentSnapshot,
  projectId: string,
): Promise<boolean> {
  if (!agent.workspaceId) return false;
  const cursors = new Set<string>();
  let cursor: string | undefined;
  while (true) {
    const payload = checkedPayload(
      await socket.call("fetch_workspaces_request", {
        filter: { projectId },
        page: { limit: 200, ...(cursor === undefined ? {} : { cursor }) },
      }),
    );
    const entries = Array.isArray(payload["entries"]) ? payload["entries"] : [];
    if (
      entries.some((value: unknown) => {
        const workspace = asRecord(value);
        return (
          workspace !== undefined &&
          workspace["id"] === agent.workspaceId &&
          workspace["projectId"] === projectId
        );
      })
    )
      return true;
    const page = asRecord(payload["pageInfo"]);
    if (page?.["hasMore"] !== true) return false;
    const next = page["nextCursor"];
    if (typeof next !== "string" || next === "" || cursors.has(next))
      throw new Error("Invalid daemon workspace pagination.");
    cursors.add(next);
    cursor = next;
  }
}

/**
 * Fail with `TurnStillRunningError`, sending nothing, while the agent runs a
 * turn. A snapshot that names an active turn counts as running whatever its
 * status says: the Host refuses a Steer naming no turn while it holds one.
 */
async function requireIdle(socket: ChannelDaemonSocket, agentId: string): Promise<void> {
  const payload = asRecord(await socket.call("fetch_agent_request", { agentId }));
  const agent = asRecord(payload?.["agent"]);
  if (agent?.["status"] === "running" || asRecord(agent?.["activeTurn"]) !== undefined) {
    throw new TurnStillRunningError(agentId);
  }
}

/** The turn a Steer names on a Host with the input queue (`steer-target.ts`). */
async function readRunningTurn(socket: ChannelDaemonSocket, agentId: string) {
  const payload = asRecord(await socket.call("fetch_agent_request", { agentId }));
  return runningTurnOf(asRecord(payload?.["agent"]));
}

function checkedPayload(value: unknown): Record<string, unknown> {
  const payload = asRecord(value);
  if (payload === undefined) throw new Error("Invalid daemon response.");
  if (typeof payload["error"] === "string" && payload["error"] !== "")
    throw new Error(payload["error"]);
  if (payload["accepted"] === false) throw new Error("Daemon rejected configuration change.");
  return payload;
}
async function listField<T>(
  socket: ChannelDaemonSocket,
  type: string,
  fields: Record<string, unknown>,
  key: string,
): Promise<T[]> {
  const payload = checkedPayload(await socket.call(type, fields, 90_000));
  return Array.isArray(payload[key]) ? (payload[key] as T[]) : [];
}
async function mutate(
  socket: ChannelDaemonSocket,
  type: string,
  fields: Record<string, unknown>,
): Promise<void> {
  const payload = checkedPayload(await socket.call(type, fields));
  if (payload["accepted"] !== true) throw new Error("Daemon did not accept configuration change.");
}
