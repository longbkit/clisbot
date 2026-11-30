import { hostInputQueueEnabled } from "./input-queue/feature.js";
import { createDaemonDeviceAuthority, createDeviceRuntimeAccess } from "./device-access/runtime.js";
import { fenceQuickChatsFromGit } from "./quick-chats/quick-chat-folders.js";
import { controlHostLocalWeb, resumeHostLocalServices } from "./hub/local-web.js";
import { startHostLocalHub } from "./hub/local-start.js";
import { localCliEntrypoint } from "./local-cli.js";
import { readHostTailscale, setUpHostTailscale } from "./network/host-tailscale.js";
import { createPublishedConnectionOffer } from "./device-access/connection-offer.js";
import { assertNotBotProjectRoot } from "./bots/bot-project-root.js";
import { recoverStoredSessionAuthorship } from "./agent/session-storage/recover-session-authorship.js";
import { isColdAgentRecord } from "./agent/agent-cold-storage.js";
import type { DeferredAuthorshipProbes } from "./agent/session-storage/deferred-authorship-probes.js";
import { deleteSessionDirectory } from "./file-upload/session-files.js";
import { startSessionFileMaintenance } from "./file-upload/session-file-maintenance.js";
import { FileAgentTimelineStore } from "./agent/session-storage/file-agent-timeline-store.js";
import { unarchiveWorkspaceAgents } from "./workspace-archive-service.js";
import { createRestartRecovery } from "./agent/restart-recovery/index.js";
import { sendPromptToAgent, unarchiveAgentState } from "./agent/agent-prompt.js";
import { createChangeRequestWatches } from "./agent/change-request-watches/index.js";
import {
  createIdleRuntimeCleanup,
  DEFAULT_IDLE_RUNTIME_PERIOD_MS,
} from "./agent/idle-runtime-cleanup/index.js";
import {
  createFinishSubscriptions,
  createFinishObservation,
  createJsonFinishSubscriptionStore,
} from "./agent/finish-subscriptions/index.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import type { PluginRegistries } from "@clisbot/protocol/plugin-registry";
import { describeHookWorkspace } from "./plugins/lifecycle/index.js";
import express from "express";
import { mountDeviceAccess } from "./device-access/http.js";
import { createServer as createHTTPServer, type IncomingMessage, type ServerResponse } from "http";
import { constants, existsSync, unlinkSync } from "fs";
import { open, rm, stat } from "fs/promises";
import { randomUUID } from "node:crypto";
import { getHostName } from "./host-name.js";
import path from "node:path";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { Logger } from "pino";
import { z } from "zod";
import { HUB_CHANNEL_CLIENT_CAPABILITIES } from "@clisbot/protocol/client-capabilities";
import { DEFAULT_RELAY_ENDPOINT } from "@clisbot/protocol/daemon-endpoints";
import { DEFAULT_APP_BASE_URL } from "@clisbot/protocol/connection-offer";
import { getAgentProviderDefinition } from "@clisbot/protocol/provider-manifest";
import { createBranchChangeRouteHandler } from "./script-route-branch-handler.js";

export type ListenTarget =
  | { type: "tcp"; host: string; port: number }
  | { type: "socket"; path: string }
  | { type: "pipe"; path: string };

function resolveBoundListenTarget(
  listenTarget: ListenTarget,
  httpServer: ReturnType<typeof createHTTPServer>,
): ListenTarget {
  if (listenTarget.type !== "tcp") {
    return listenTarget;
  }

  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("HTTP server did not expose a TCP address after listening");
  }

  return {
    type: "tcp",
    host: listenTarget.host,
    port: address.port,
  };
}

// Matches a Windows drive-letter path like C:\ or D:\
const WINDOWS_DRIVE_RE = /^[A-Za-z]:\\/;

export function parseListenString(listen: string): ListenTarget {
  // 1. Windows named pipes: \\.\pipe\... or pipe://...
  if (listen.startsWith("\\\\.\\pipe\\") || listen.startsWith("pipe://")) {
    return {
      type: "pipe",
      path: listen.startsWith("pipe://") ? listen.slice("pipe://".length) : listen,
    };
  }
  // 2. Explicit unix:// prefix
  if (listen.startsWith("unix://")) {
    return { type: "socket", path: listen.slice(7) };
  }
  // 3. Reject Windows absolute drive paths — they are not Unix sockets
  if (WINDOWS_DRIVE_RE.test(listen)) {
    throw new Error(`Invalid listen string (Windows path is not a valid listen target): ${listen}`);
  }
  // 4. POSIX absolute path (/ or ~) — Unix socket
  if (listen.startsWith("/") || listen.startsWith("~")) {
    return { type: "socket", path: listen };
  }
  // 5. Pure numeric — TCP port on 127.0.0.1
  const trimmed = listen.trim();
  if (/^\d+$/.test(trimmed)) {
    const port = parseInt(trimmed, 10);
    return { type: "tcp", host: "127.0.0.1", port };
  }
  // 6. host:port — TCP
  if (listen.includes(":")) {
    const lastColonIdx = listen.lastIndexOf(":");
    const host = listen.slice(0, lastColonIdx);
    const portStr = listen.slice(lastColonIdx + 1);
    const parsedPort = parseInt(portStr, 10);
    if (!Number.isFinite(parsedPort)) {
      throw new Error(`Invalid port in listen string: ${listen}`);
    }
    const cleanHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    return { type: "tcp", host: cleanHost || "127.0.0.1", port: parsedPort };
  }
  throw new Error(`Invalid listen string: ${listen}`);
}

export function formatListenTarget(listenTarget: ListenTarget | null): string | null {
  if (!listenTarget) {
    return null;
  }
  if (listenTarget.type === "tcp") {
    return `${formatHostForHttpUrl(listenTarget.host)}:${listenTarget.port}`;
  }
  return listenTarget.path;
}

export async function fanOutReconciledWorkspaceUpdates(input: {
  sessions: Iterable<{
    syncWorkspaceGitObserversForExternalWorkspaceIds(workspaceIds: Iterable<string>): Promise<void>;
    emitWorkspaceUpdatesForExternalWorkspaceIds(workspaceIds: Iterable<string>): Promise<void>;
  }>;
  workspaceIds: readonly string[];
  logger: Pick<Logger, "warn">;
}): Promise<void> {
  await Promise.all(
    Array.from(input.sessions, async (session) => {
      try {
        await session.syncWorkspaceGitObserversForExternalWorkspaceIds(input.workspaceIds);
      } catch (error) {
        input.logger.warn(
          { err: error },
          "Failed to sync workspace Git observers after reconciliation",
        );
      }
      try {
        await session.emitWorkspaceUpdatesForExternalWorkspaceIds(input.workspaceIds);
      } catch (error) {
        input.logger.warn({ err: error }, "Failed to emit workspace updates after reconciliation");
      }
    }),
  );
}

import { VoiceAssistantWebSocketServer, isDaemonOriginAllowed } from "./websocket-server.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import { createWorkspaceLabelService } from "./workspace-labels/index.js";
import { createChangeRequestRouter } from "../services/change-request-router.js";
import { createForgeService } from "../services/forge-registry.js";
import { createForgeResolver } from "../services/forge-resolver.js";
import { createGitHubService } from "../services/github-service.js";
import { createClisbotWorktree as createRegisteredClisbotWorktree } from "./clisbot-worktree-service.js";
import { createWorkspaceProvisioningService } from "./session/workspace-provisioning/workspace-provisioning-service.js";
import { createClisbotWorktreeWorkflow } from "./worktree-session.js";
import { DownloadTokenStore } from "./file-download/token-store.js";
import { formatAttachmentContentDisposition } from "./file-download/content-disposition.js";
import type { OpenAiSpeechProviderConfig } from "./speech/providers/openai/config.js";
import type { LocalSpeechProviderConfig } from "./speech/providers/local/config.js";
import type { RequestedSpeechProviders } from "./speech/speech-types.js";
import { createSpeechService } from "./speech/speech-runtime.js";
import { createSpeechSettingsOwner } from "./speech/speech-settings.js";
import { AgentManager } from "./agent/agent-manager.js";
import { AgentStorage } from "./agent/agent-storage.js";
import { attachAgentStoragePersistence } from "./persistence-hooks.js";
import { createAgentMcpServer } from "./agent/mcp-server.js";
import {
  createClisbotToolCatalog,
  createClisbotAgentToolManifest,
  type ClisbotToolHostDependencies,
} from "./agent/tools/clisbot-tools.js";
import type { ClisbotToolRuntimeContext } from "./agent/tools/types.js";
import { createAgentProviderRuntime } from "./agent/provider-runtime.js";
import { PROVIDER_BACKGROUND_REFRESH_INTERVAL_MS } from "./agent/provider-refresh-schedule.js";
import { bootstrapWorkspaceRegistries } from "./workspace-registry-bootstrap.js";
import { WorkspaceReconciliationService } from "./workspace-reconciliation-service.js";
import {
  FileBackedProjectRegistry,
  FileBackedWorkspaceRegistry,
  type WorkspaceArchiveContext,
} from "./workspace-registry.js";
import { CheckoutDiffManager } from "./checkout-diff-manager.js";
import { ScheduleService } from "./schedule/service.js";
import { createScheduleModeResolver } from "./schedule/schedule-mode.js";
import { startChatRuntime } from "./chats/chat-runtime.js";
import { createBotServiceFromConfig } from "./bots/index.js";
import {
  createConnectorsDaemon,
  mountConnectorRelayBodyParser,
} from "./connectors/connectors-daemon.js";
import { connectorChatHooks } from "./connectors/connector-chats.js";
import { DaemonConfigStore, type MutableDaemonConfig } from "./daemon-config-store.js";
import { createOrchestrationSkills } from "./orchestration-skills/index.js";
import {
  resolveReloadableConfig,
  type ResolvedDaemonSettings,
  type CliConfigOverrides,
} from "./config.js";
import { resolveClisbotToolPolicy } from "./agent/clisbot-tool-policy.js";
import { resolveTerminalProfiles } from "@clisbot/protocol/terminal-profiles";
import { BrowserToolsBroker } from "./browser-tools/broker.js";
import { DaemonConfigBrowserToolsPolicy } from "./browser-tools/policy.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";
import { resolveWorkspaceIdForPath } from "./resolve-workspace-id-for-path.js";
import { assertProjectCwdPlacement } from "./managed-access/resource-authorizer.js";
import {
  archiveByScope,
  archivePersistedWorkspaceRecord,
  killTerminalsForWorkspace,
  type ActiveWorkspaceRef,
} from "./workspace-archive-service.js";
import { WorkspaceArchiveOperations } from "./workspace-archive-operations.js";
import { setupAutoArchiveOnMerge } from "./auto-archive-on-merge/index.js";
import { wrapSessionMessage, type SessionOutboundMessage } from "./messages.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import { startWorkerTerminalManager } from "../terminal/worker-terminal-manager.js";
import { applyTerminalAgentHookSetting } from "../terminal/agent-hooks/terminal-agent-hook-setting.js";
import { loadOrCreateDaemonKeyPair } from "./daemon-keypair.js";
import { createRelayRuntime, type RelayRuntime } from "./relay-runtime.js";
import { admitSecuredRelaySocket } from "./websocket/secure-relay-ingress.js";
import type { PushNotificationSender } from "./push/index.js";
import { getOrCreateServerId } from "./server-id.js";
import { resolveDaemonVersion } from "./daemon-version.js";
import type { AgentClient, AgentProvider, ProviderSnapshotEntry } from "./agent/agent-sdk-types.js";
import {
  GLOBAL_PROVIDER_SNAPSHOT_KEY,
  type ProviderSnapshotTransition,
} from "./agent/provider-snapshot-manager.js";
import {
  AgentResidencyConfigSchema,
  type AgentResidencyConfig,
} from "@clisbot/protocol/agent-residency";
import type {
  AgentProfile,
  AgentSkillSelection,
  FirstAgentContext,
  PluginSource,
  TerminalProfile,
} from "@clisbot/protocol/messages";
import type {
  AgentProviderRuntimeSettingsMap,
  ProviderOverride,
} from "./agent/provider-launch-config.js";
import { type PersistedConfig } from "./persisted-config.js";
import { createServiceProxySubsystem, type ServiceProxySubsystem } from "./service-proxy.js";
import { releaseWorkspaceServicePortPlan } from "./workspace-service-port-registry.js";
import { ScriptHealthMonitor } from "./script-health-monitor.js";
import { createScriptStatusEmitter } from "./script-status-projection.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import { createWorkspaceScriptsService } from "./session/workspace-scripts/workspace-scripts-service.js";
import {
  assertWorkspaceAutomationAllowedForWorkspace,
  isCheckoutUntrusted,
} from "./workspace-automation-gate.js";
import { spawnWorkspaceScript } from "./worktree-bootstrap.js";
import {
  createManagedProcessRegistry,
  createSystemManagedProcessTable,
  type ManagedProcessRegistry,
} from "./managed-processes/managed-processes.js";
import { terminateWithTreeKill } from "../utils/tree-kill.js";
import { withTimeout } from "../utils/promise-timeout.js";
import { isHostnameAllowed, type HostnamesConfig } from "./hostnames.js";
import {
  createRequireBearerMiddleware,
  classifyAgentMcpRequestAuthority,
  isDirectLoopbackHttpRequest,
  isLoopbackSocketAddress,
  type DaemonAuthConfig,
} from "./auth.js";
import { deleteLocalCredential, writeLocalCredential } from "./local-credential.js";
import { createWebUiMiddleware } from "./web-ui.js";
import { createHubHttpProxy } from "./hub/http-proxy.js";
import { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createGitMutationService } from "./session/git-mutation/git-mutation-service.js";
import { workspaceIdsOnCheckout } from "./workspace-directory.js";
import { configureGitProcessPolicy } from "../utils/run-git-command.js";
import { resolveGitProcessPolicy } from "../utils/git-process-scheduler.js";
import { resolveFirstAgentPromptTitle } from "./agent/create-agent-title.js";
import {
  createAgentCommand,
  type CreateAgentCommandDependencies,
} from "./agent/create-agent/create.js";
import { archiveAgentCommand, cancelAgentRunCommand } from "./agent/lifecycle-command.js";
import { CreateAgentLifecycleDispatch } from "./agent/create-agent-lifecycle-dispatch.js";
import {
  HubRelationshipController,
  type HubRelationshipClock,
  type HubRelationshipRetryPolicy,
} from "./hub/relationship-controller.js";
import {
  DirectHubRelationshipRemote,
  type HubAgentConfigurationCatalog,
  type HubRelationshipRemote,
} from "./hub/relationship-remote.js";
import { DaemonExecutions } from "./hub/daemon-executions.js";
import { PluginService } from "./plugins/index.js";
import { BuiltinPluginLoader } from "./plugins/builtin/index.js";
import { ManagedPluginSources } from "./plugins/managed-source.js";

const MCP_DEBUG_BATCH_LIMIT = 10;
const MCP_DEBUG_SECRET = "[redacted]";
const DOWNLOAD_OPEN_FLAGS =
  process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;

function formatHostForHttpUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function resolveAgentMcpClientHost(host: string): string {
  if (host === "0.0.0.0") {
    return "127.0.0.1";
  }
  if (host === "::" || host === "[::]") {
    return "::1";
  }
  return host;
}

function createAgentMcpBaseUrl(listenTarget: ListenTarget | null): string | null {
  if (!listenTarget || listenTarget.type !== "tcp") {
    return null;
  }
  const host = resolveAgentMcpClientHost(listenTarget.host);
  return new URL(
    "/mcp/agents",
    `http://${formatHostForHttpUrl(host)}:${listenTarget.port}`,
  ).toString();
}

function createTerminalActivityUrl(listenTarget: ListenTarget | null): string | null {
  if (!listenTarget || listenTarget.type !== "tcp") {
    return null;
  }
  const host = resolveAgentMcpClientHost(listenTarget.host);
  return new URL(
    "/api/terminal-activity",
    `http://${formatHostForHttpUrl(host)}:${listenTarget.port}`,
  ).toString();
}

const TerminalActivityReportSchema = z.object({
  terminalId: z.string().min(1),
  token: z.string().min(1),
  state: z.enum(["running", "idle", "needs-input"]),
});

const TERMINAL_ACTIVITY_STATE_MAP = {
  running: "working",
  idle: "idle",
  "needs-input": "attention",
} as const;

export function createTerminalActivityRouteHandler(
  terminalManager: TerminalManager,
): express.RequestHandler {
  return async (req, res) => {
    if (!isLoopbackSocketAddress(req.socket.remoteAddress)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const parsed = TerminalActivityReportSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid terminal activity report" });
      return;
    }

    const validation = terminalManager.validateTerminalActivityToken(
      parsed.data.terminalId,
      parsed.data.token,
    );
    if (validation !== "valid") {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    try {
      const updated = await terminalManager.setTerminalActivity(
        parsed.data.terminalId,
        TERMINAL_ACTIVITY_STATE_MAP[parsed.data.state],
      );
      if (!updated) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      res.status(204).end();
    } catch {
      res.status(500).json({ error: "Failed to update terminal activity" });
    }
  };
}

function describeMcpRequest(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { shape: value === null ? "null" : typeof value };
  }
  const request = value as Record<string, unknown>;
  return {
    shape: "request",
    ...(typeof request.jsonrpc === "string" ? { jsonrpc: request.jsonrpc } : {}),
    ...(typeof request.method === "string" ? { method: request.method } : {}),
    hasId: "id" in request,
    hasParams: "params" in request,
  };
}

function describeMcpDebugPayload(value: unknown): Record<string, unknown> {
  if (!Array.isArray(value)) return describeMcpRequest(value);
  const sampled = value.slice(0, MCP_DEBUG_BATCH_LIMIT).map(describeMcpRequest);
  return {
    shape: "batch",
    count: value.length,
    sampled,
    ...(sampled.length < value.length ? { skipped: value.length - sampled.length } : {}),
  };
}

export type ClisbotOpenAIConfig = OpenAiSpeechProviderConfig;
export type ClisbotLocalSpeechConfig = LocalSpeechProviderConfig;

export interface ClisbotSpeechSttLanguages {
  dictation: string;
  voice: string;
}

export interface ClisbotSpeechConfig {
  providers: RequestedSpeechProviders;
  // Where local models live, whether or not a feature currently uses the local provider.
  localModelsDir: string;
  sttLanguages?: ClisbotSpeechSttLanguages;
  local?: ClisbotLocalSpeechConfig;
}

export type DaemonLifecycleIntent =
  | {
      type: "shutdown";
      clientId: string;
      requestId: string;
      reason: string;
      keepTerminals: boolean;
    }
  | {
      type: "restart";
      clientId: string;
      requestId: string;
      reason: string;
      keepTerminals: boolean;
    };

export interface ClisbotDaemonConfig {
  listen: string;
  clisbotHome: string;
  daemonVersion?: string;
  desktopManaged?: boolean;
  worktreesRoot?: string;
  corsAllowedOrigins: string[];
  allowedHosts?: HostnamesConfig;
  hostnames?: HostnamesConfig;
  trustedProxies?: true | string[];
  mcpEnabled?: boolean;
  mcpInjectIntoAgents?: boolean;
  /**
   * `daemon.mcp.allowAnonymous`: admit tokenless Agent MCP callers on a no-password daemon.
   * Off by default; never honoured under external managed access or for proxied requests.
   */
  mcpAllowAnonymous?: boolean;
  usageEnabled?: boolean;
  browserToolsEnabled?: boolean;
  git?: {
    maxProcessesPerSecond: number;
    maxProcessConcurrency: number;
  };
  autoArchiveAfterMerge?: boolean;
  enableTerminalAgentHooks?: boolean;
  appendSystemPrompt?: string;
  terminalProfiles?: TerminalProfile[];
  agentProfiles?: AgentProfile[];
  skillSelection?: AgentSkillSelection;
  pluginsEnabled?: boolean;
  plugins?: Record<string, PluginSource>;
  pluginRegistries?: PluginRegistries;
  pluginRegistryUrl?: string;
  staticDir: string;
  mcpDebug: boolean;
  isDev?: boolean;
  agentClients: Partial<Record<AgentProvider, AgentClient>>;
  agentStoragePath: string;
  agentSessionStorage?: boolean;
  agentColdStorage?: import("./agent/agent-cold-storage.js").AgentColdStorageConfig;
  hostInputQueue?: boolean;
  relayEnabled?: boolean;
  relayEnabledMutable?: boolean;
  relayRequireProtectedSecurity?: boolean;
  relayEndpoint?: string;
  relayPublicEndpoint?: string;
  relayUseTls?: boolean;
  relayPublicUseTls?: boolean;
  directEndpoint?: string;
  directUseTls?: boolean;
  serviceProxy?: {
    publicBaseUrl: string | null;
    standaloneListen: string | null;
  };
  webUi?: {
    enabled: boolean;
    distDir: string | null;
  };
  hubHttpProxyUrl?: string | undefined;
  appBaseUrl?: string;
  auth?: DaemonAuthConfig;
  devicePairingEnabled?: boolean;
  managedAccessMode?: import("@clisbot/protocol/managed-access").ManagedAccessMode;
  bots?: import("./bots/bots-config.js").BotsConfig;
  connectors?: import("./connectors/connectors-config.js").ConnectorsConfig;
  openai?: ClisbotOpenAIConfig;
  speech?: ClisbotSpeechConfig;
  voiceLlmProvider?: AgentProvider | null;
  voiceLlmProviderExplicit?: boolean;
  voiceLlmModel?: string | null;
  dictationFinalTimeoutMs?: number;
  downloadTokenTtlMs?: number;
  agentProviderSettings?: AgentProviderRuntimeSettingsMap;
  idleRuntimeCleanup?: boolean;
  /** Idle windows and the resident-runtime cap (`agents.residency`), applied live. */
  agentResidency?: AgentResidencyConfig;
  resumeOnStartup?: boolean;
  resumePrompt?: string;
  providerCatalogRefreshTimeoutMs?: number;
  /** Default idle window before an agent's certified-idle provider session closes; 0 disables. */
  closeIdleSessionsAfterMs?: number;
  /** Hub socket keepalive; env `CLISBOT_HUB_SOCKET_PING_INTERVAL_MS` / `..._STALE_TIMEOUT_MS`. */
  hubSocketPingIntervalMs?: number;
  hubSocketStaleTimeoutMs?: number;
  metadataGeneration?: {
    providers?: Array<{
      provider: string;
      model?: string;
      thinkingOptionId?: string;
    }>;
  };
  providerOverrides?: Record<string, ProviderOverride>;
  log?: PersistedConfig["log"];
  onLifecycleIntent?: (intent: DaemonLifecycleIntent) => void;
  pushNotificationSender?: PushNotificationSender;
  managedProcesses?: ManagedProcessRegistry;
  configReload?: {
    env: NodeJS.ProcessEnv;
    cli?: CliConfigOverrides;
    overrideControlledPaths: string[];
    relayEnabledFallback: boolean;
    startupPersisted: PersistedConfig;
  };
}

export interface ClisbotDaemon {
  config: ClisbotDaemonConfig;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  terminalManager: TerminalManager;
  serviceProxy: ServiceProxySubsystem;
  scriptRuntimeStore: WorkspaceScriptRuntimeStore;
  browserToolsBroker: BrowserToolsBroker;
  start(): Promise<void>;
  /** Stops the daemon. Terminals keep running for the next daemon only with keepTerminals. */
  stop(options?: { keepTerminals?: boolean }): Promise<void>;
  getListenTarget(): ListenTarget | null;
  getServerId(): string;
}

export interface ClisbotDaemonDependencies {
  builtinPlugins?: BuiltinPluginLoader;
  lazyTerminalWorker?: boolean;
  hubRelationshipRemote?: HubRelationshipRemote;
  hubRelationshipClock?: HubRelationshipClock;
  hubRelationshipRetryPolicy?: HubRelationshipRetryPolicy;
  createHubDaemonId?: () => string;
  serverFeatureOverrides?: {
    daemonStatusRpc?: boolean;
    relayConfig?: boolean;
  };
}

function resolveBuiltinPluginLoader(dependencies: ClisbotDaemonDependencies): BuiltinPluginLoader {
  return dependencies.builtinPlugins ?? new BuiltinPluginLoader();
}

function createBootstrapManagedProcessRegistry(
  config: Pick<ClisbotDaemonConfig, "clisbotHome" | "managedProcesses">,
  logger: Logger,
): ManagedProcessRegistry {
  if (config.managedProcesses) {
    return config.managedProcesses;
  }

  return createManagedProcessRegistry({
    clisbotHome: config.clisbotHome,
    processTable: createSystemManagedProcessTable(),
    terminateProcess: terminateWithTreeKill,
    logger,
  });
}

async function reconcileManagedProcessLedger(
  managedProcesses: ManagedProcessRegistry,
  logger: Logger,
): Promise<void> {
  const reapResult = await managedProcesses.reapStale();
  if (reapResult.checked > 0 || reapResult.errors.length > 0) {
    logger.info(reapResult, "Managed helper process ledger reconciled");
  }
}

function mountWebUi(app: express.Application, config: ClisbotDaemonConfig, logger: Logger): void {
  app.use(
    createWebUiMiddleware({
      enabled: config.webUi?.enabled ?? false,
      distDir: config.webUi?.distDir ?? null,
      label: getHostName(),
      hubEnabled: Boolean(config.hubHttpProxyUrl),
      logger,
    }),
  );
}

function resolveExpressTrustProxySetting(config: ClisbotDaemonConfig): true | string[] {
  return config.trustedProxies ?? ["loopback"];
}

function initialManagedAccessConfig(
  config: Pick<ClisbotDaemonConfig, "managedAccessMode">,
): MutableDaemonConfig["managedAccess"] {
  return { mode: config.managedAccessMode ?? "off" };
}

export function createHubAgentConfigurationCatalog(
  entries: readonly ProviderSnapshotEntry[],
): HubAgentConfigurationCatalog {
  return {
    providers: entries
      .filter((entry) => entry.enabled && entry.status === "ready")
      .map((entry) => ({
        id: entry.provider,
        label: entry.label ?? entry.provider,
        defaultModeId: entry.defaultModeId ?? null,
        modes: (entry.modes ?? []).map((mode) => hubAgentMode(entry.provider, mode)),
        models: (entry.models ?? [])
          .filter((model) => model.isSelectable !== false)
          .map((model) => ({
            id: model.id,
            label: model.label,
            thinkingOptions: (model.thinkingOptions ?? []).map((option) => ({
              id: option.id,
              label: option.label,
            })),
          })),
      })),
  };
}

function hubAgentMode(
  providerId: string,
  mode: NonNullable<ProviderSnapshotEntry["modes"]>[number],
): NonNullable<HubAgentConfigurationCatalog["providers"][number]["modes"]>[number] {
  const projected: NonNullable<HubAgentConfigurationCatalog["providers"][number]["modes"]>[number] =
    {
      id: mode.id,
      label: mode.label,
    };
  const isUnattended = classifyHubAgentMode(providerId, mode.id, mode.isUnattended);
  if (isUnattended !== undefined) projected.isUnattended = isUnattended;
  return projected;
}

function configuredServiceProxyPublicBaseUrl(config: ClisbotDaemonConfig): string | null {
  return config.serviceProxy?.publicBaseUrl ?? null;
}

function classifyHubAgentMode(
  providerId: string,
  modeId: string,
  runtimeClassification: boolean | undefined,
): boolean | undefined {
  if (runtimeClassification !== undefined) return runtimeClassification;
  try {
    const mode = getAgentProviderDefinition(providerId).modes.find(({ id }) => id === modeId);
    return mode === undefined ? undefined : mode.isUnattended === true;
  } catch {
    return undefined;
  }
}

function createInitialRelayConfig(config: ResolvedDaemonSettings): MutableDaemonConfig["relay"] {
  return {
    enabled: config.relayEnabled ?? true,
    requireProtectedSecurity: config.relayRequireProtectedSecurity ?? false,
  };
}

function resolveReloadEnv(config: ClisbotDaemonConfig): NodeJS.ProcessEnv {
  return config.configReload?.env ?? process.env;
}

function initialAgentResidency(
  config: ResolvedDaemonSettings,
): Pick<MutableDaemonConfig, "residency"> {
  return config.agentResidency ? { residency: config.agentResidency } : {};
}

function createInitialMutableDaemonConfig(config: ResolvedDaemonSettings): MutableDaemonConfig {
  const providers = config.providerOverrides ?? {};

  const initialConfig: MutableDaemonConfig = {
    relay: createInitialRelayConfig(config),
    mcp: {
      enabled: config.mcpEnabled ?? true,
      injectIntoAgents: config.mcpInjectIntoAgents ?? true,
    },
    ...(config.hostnames !== undefined ? { hostnames: config.hostnames } : {}),
    cors: { allowedOrigins: config.corsAllowedOrigins },
    trustedProxies: config.trustedProxies ?? ["loopback"],
    git: config.git ?? resolveGitProcessPolicy({ env: process.env }),
    app: { baseUrl: config.appBaseUrl ?? DEFAULT_APP_BASE_URL },
    ...(config.providerCatalogRefreshTimeoutMs !== undefined
      ? { catalogRefreshTimeoutMs: config.providerCatalogRefreshTimeoutMs }
      : {}),
    usage: { enabled: config.usageEnabled !== false },
    browserTools: { enabled: config.browserToolsEnabled ?? false },
    providers,
    metadataGeneration: {
      providers: config.metadataGeneration?.providers ?? [],
    },
    autoArchiveAfterMerge: config.autoArchiveAfterMerge ?? false,
    enableTerminalAgentHooks: config.enableTerminalAgentHooks ?? false,
    idleRuntimeCleanup: config.idleRuntimeCleanup !== false,
    ...initialAgentResidency(config),
    resumeOnStartup: config.resumeOnStartup === true,
    resumePrompt: config.resumePrompt ?? "Resume working.",
    appendSystemPrompt: config.appendSystemPrompt ?? "",
    pluginsEnabled: config.pluginsEnabled ?? false,
    plugins: config.plugins ?? {},
    managedAccess: initialManagedAccessConfig(config),
    skills: { selection: config.skillSelection },
  };

  if (config.terminalProfiles !== undefined) {
    initialConfig.terminalProfiles = config.terminalProfiles;
  }

  if (config.agentProfiles !== undefined) {
    initialConfig.agentProfiles = config.agentProfiles;
  }

  return initialConfig;
}

/**
 * All the durable-session-storage wiring in one place, so `createClisbotDaemon` carries a single
 * branch for the feature instead of one per injection point.
 */
function createSessionStorageWiring(
  config: { agentSessionStorage?: boolean },
  agentStorage: AgentStorage,
) {
  const timelineStorage = new FileAgentTimelineStore((agentId) =>
    agentStorage.getSessionDirectory(agentId),
  );
  // Keep the selected backend after rollout; disabling authorship does not stop journal writes.
  const durable = config.agentSessionStorage === true || agentStorage.hasSessionLayout;
  return {
    timelineStorage,
    durable,
    agentManagerOptions: {
      agentSessionStorage: config.agentSessionStorage === true,
      durableTimelineReader: timelineStorage,
      ...(durable ? { durableTimelineStore: timelineStorage } : {}),
    },
  };
}

export async function createClisbotDaemon(
  config: ClisbotDaemonConfig,
  rootLogger: Logger,
  dependencies: ClisbotDaemonDependencies = {},
): Promise<ClisbotDaemon> {
  configureGitProcessPolicy(config.git ?? resolveGitProcessPolicy({ env: process.env }));
  const logger = rootLogger.child({ module: "bootstrap" });
  const obsoleteTimelineDirectory = path.join(config.clisbotHome, "agent-timelines");
  await rm(obsoleteTimelineDirectory, { recursive: true, force: true }).catch((error) => {
    logger.warn(
      { err: error, path: obsoleteTimelineDirectory },
      "Failed to remove obsolete agent timeline data",
    );
  });
  const bootstrapStart = performance.now();
  const elapsed = () => `${(performance.now() - bootstrapStart).toFixed(0)}ms`;
  const daemonVersion = config.daemonVersion ?? resolveDaemonVersion(import.meta.url);
  const initialMutableConfig = createInitialMutableDaemonConfig(config);
  const speechService = createSpeechService({
    logger,
    openaiConfig: config.openai,
    speechConfig: config.speech,
  });
  logger.info({ elapsed: elapsed() }, "Speech service created");
  const daemonConfigStore = new DaemonConfigStore(
    config.clisbotHome,
    initialMutableConfig,
    logger,
    {
      relayEnabledMutable: config.relayEnabledMutable ?? true,
      startupPersisted: config.configReload?.startupPersisted,
      speech: createSpeechSettingsOwner({
        clisbotHome: config.clisbotHome,
        env: resolveReloadEnv(config),
        speechService,
      }),
      reloadSource: {
        resolve: (persisted) => {
          const reloaded = resolveReloadableConfig(persisted, {
            env: resolveReloadEnv(config),
            cli: config.configReload?.cli,
            relayEnabledFallback: config.configReload?.relayEnabledFallback,
          });
          return {
            mutable: createInitialMutableDaemonConfig(reloaded),
            overrideControlledPaths: reloaded.overrideControlledPaths,
          };
        },
      },
    },
  );
  const orchestrationSkills = createOrchestrationSkills(daemonConfigStore);
  void orchestrationSkills.autoUpdate().catch((error) => {
    logger.error({ err: error }, "Failed to maintain orchestration skills at startup");
  });
  const browserToolsPolicy = new DaemonConfigBrowserToolsPolicy(daemonConfigStore);
  const browserToolsBroker = new BrowserToolsBroker({});
  const pluginRuntime: PluginService = new PluginService(logger, daemonConfigStore, daemonVersion, {
    usageAgents: {
      hasAgent: (id) => agentManager.getAgent(id) !== null,
      usageSession: (id) => agentManager.usageSession(id),
      providerId: (id) => agentManager.getAgent(id)?.provider,
      resolveLaunch: (provider) => providerSnapshotManager.resolveUsageLaunch(provider),
      isProviderActive: (provider, options) =>
        providerSnapshotManager.isProviderActiveForUsage(provider, options),
    },
    managedSources: new ManagedPluginSources(config.clisbotHome, {
      registries: config.pluginRegistries,
      defaultUrl: config.pluginRegistryUrl,
    }),
    builtinPlugins: resolveBuiltinPluginLoader(dependencies),
    settingsDirectory: path.join(config.clisbotHome, "plugin-settings"),
  });

  const serverId = getOrCreateServerId(config.clisbotHome, { logger });
  const daemonKeyPair = await loadOrCreateDaemonKeyPair(config.clisbotHome, logger);
  const managedProcesses = createBootstrapManagedProcessRegistry(config, logger);
  // Reconcile the helper-process ledger in the background so it never blocks the
  // daemon from coming up; terminating a live leftover can take a few seconds.
  // Best-effort, so a failure is logged here rather than crashing startup.
  void reconcileManagedProcessLedger(managedProcesses, logger).catch((error) => {
    logger.warn({ err: error }, "Failed to reconcile managed helper process ledger");
  });
  let relayRuntime: RelayRuntime | null = null;

  const staticDir = config.staticDir;
  const downloadTokenTtlMs = config.downloadTokenTtlMs ?? 60000;

  const downloadTokenStore = new DownloadTokenStore({
    ttlMs: downloadTokenTtlMs,
  });

  // Capability token authenticating the daemon's own agents to the loopback
  // Agent MCP endpoint (/mcp/agents). Random per daemon run, injected only into
  // local agent configs and the daemon's own MCP client — never sent to remote
  // clients — so it cannot be replayed off-box. This lets the injected MCP
  // authenticate even when the daemon password is set via the app (hash only,
  // no plaintext available). Mirrors the /api/files/download capability-token
  // pattern.
  const agentMcpAuthToken = randomUUID();

  const listenTarget = parseListenString(config.listen);

  const app = express();
  app.set("trust proxy", resolveExpressTrustProxySetting(config));
  daemonConfigStore.onFieldChange("trustedProxies", (value) => {
    app.set("trust proxy", value ?? ["loopback"]);
  });
  let boundListenTarget: ListenTarget | null = null;
  let workspaceRegistry: FileBackedWorkspaceRegistry | null = null;
  const terminalManager = await startWorkerTerminalManager({
    clisbotHome: config.clisbotHome,
    clisbotVersion: daemonVersion,
    logger,
    getTerminalActivityUrl: () => createTerminalActivityUrl(boundListenTarget),
    eagerLaunch: !dependencies.lazyTerminalWorker,
  });
  applyTerminalAgentHookSetting({ store: daemonConfigStore, logger });

  const serviceProxyPublicBaseUrl = configuredServiceProxyPublicBaseUrl(config);
  const serviceProxy = createServiceProxySubsystem({
    logger,
    publicBaseUrl: serviceProxyPublicBaseUrl,
  });
  const scriptRuntimeStore = new WorkspaceScriptRuntimeStore();
  const workspaceSetupRuntime = new WorkspaceSetupRuntime();
  const workspaceArchiveOperations = new WorkspaceArchiveOperations();
  let configuredHostnames = config.hostnames ?? config.allowedHosts;
  let appBaseUrl = config.appBaseUrl ?? DEFAULT_APP_BASE_URL;
  daemonConfigStore.onFieldChange("hostnames", (value) => {
    configuredHostnames = value as HostnamesConfig | undefined;
  });
  daemonConfigStore.onFieldChange("app.baseUrl", (value) => {
    appBaseUrl = typeof value === "string" ? value : DEFAULT_APP_BASE_URL;
  });
  let wsServer: VoiceAssistantWebSocketServer | null = null;
  let serviceProxyListenTarget: ListenTarget | null = null;
  const scriptHealthMonitor = new ScriptHealthMonitor({
    serviceProxy,
    onChange: createScriptStatusEmitter({
      sessions: () =>
        wsServer?.listSessions().map((session) => ({
          emit: (message) => session.emitServerMessage(message),
        })) ?? [],
      serviceProxy,
      runtimeStore: scriptRuntimeStore,
      daemonPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
      resolveWorkspaceDirectory: async (workspaceId) =>
        (await workspaceRegistry?.get(workspaceId))?.cwd ?? null,
      logger,
      serviceProxyPublicBaseUrl,
    }),
  });
  const handleBranchChange = createBranchChangeRouteHandler({
    serviceProxy,
    onRoutesChanged: (workspaceId) => {
      scriptHealthMonitor.invalidateWorkspace(workspaceId);
    },
    logger,
  });

  // Service proxy classifies service hosts before daemon auth/route fallthrough.
  // Registered service hosts proxy directly; known service namespaces without a
  // route return 404 and never reach daemon APIs.
  app.use(serviceProxy.middleware());

  // Host allowlist / DNS rebinding protection (vite-like semantics).
  // For non-TCP (unix sockets), skip host validation.
  if (listenTarget.type === "tcp") {
    app.use((req, res, next) => {
      const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
      if (!isHostnameAllowed(hostHeader, configuredHostnames)) {
        res.status(403).json({ error: "Invalid Host header" });
        return;
      }
      next();
    });
  }

  // CORS - allow same-origin + configured origins
  const fixedAllowedOrigins = [
    // Packaged desktop renderers use the custom clisbot:// protocol scheme.
    "clisbot://app",
    // For TCP, add localhost variants
    ...(listenTarget.type === "tcp"
      ? [
          `http://${listenTarget.host}:${listenTarget.port}`,
          `http://localhost:${listenTarget.port}`,
          `http://127.0.0.1:${listenTarget.port}`,
        ]
      : []),
  ];
  const allowedOrigins = new Set([...config.corsAllowedOrigins, ...fixedAllowedOrigins]);
  daemonConfigStore.onFieldChange("cors.allowedOrigins", (value) => {
    allowedOrigins.clear();
    for (const origin of [...((value as string[] | undefined) ?? []), ...fixedAllowedOrigins]) {
      allowedOrigins.add(origin);
    }
  });

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && isDaemonOriginAllowed(origin, req.headers.host ?? null, allowedOrigins)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-Clisbot-Device-Proof",
      );
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // Local, harmless, and token-gated; deliberately skips daemon auth.
  app.post(
    "/api/terminal-activity",
    express.json(),
    createTerminalActivityRouteHandler(terminalManager),
  );

  // Serve the bundled browser web UI when enabled. Mounted after service-proxy
  // classification and host/CORS handling, but before daemon bearer auth, so
  // static app files load without the daemon password while API/WebSocket calls
  // remain protected.
  const hubHttpProxy = createHubHttpProxy(config.hubHttpProxyUrl);
  app.use(hubHttpProxy.middleware);
  mountWebUi(app, config, logger);

  let localCredential: string | null = null;
  const deviceAuthority = createDaemonDeviceAuthority(
    config.devicePairingEnabled,
    config.clisbotHome,
    serverId,
  );
  const daemonAuth = { ...config.auth, deviceAuthority, localCredential: () => localCredential };
  mountDeviceAccess({
    app,
    authority: deviceAuthority,
    localCredential: () => localCredential,
    managedAccessRequired: () =>
      (config.managedAccessMode ?? "off") === "external" && hubRelationships.requiresTickets(),
    revokeSessions: async (id) => {
      await wsServer?.revokeDeviceSessions(id);
    },
  });
  app.use(
    createRequireBearerMiddleware(daemonAuth, (context) => {
      logger.warn(context, "Rejected HTTP request with invalid daemon password");
    }),
  );

  // Before the default parser, which would refuse a large Connector call (connector-relay.ts).
  mountConnectorRelayBodyParser(app, config.connectors);
  app.use(express.json());

  // Serve static files from public directory
  app.use("/public", express.static(staticDir));

  // Health check endpoint
  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  app.get("/api/status", (_req, res) => {
    res.json({
      status: "server_info",
      serverId,
      hostname: getHostName(),
      version: daemonVersion,
      listen: formatListenTarget(boundListenTarget ?? listenTarget),
    });
  });

  const handleFileDownload = async (req: express.Request, res: express.Response): Promise<void> => {
    const token =
      typeof req.query.token === "string" && req.query.token.trim().length > 0
        ? req.query.token.trim()
        : null;

    if (!token) {
      res.status(400).json({ error: "Missing download token" });
      return;
    }

    const entry = downloadTokenStore.consumeToken(token);
    if (!entry) {
      res.status(403).json({ error: "Invalid or expired token" });
      return;
    }

    let fileHandle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fileHandle = await open(entry.absolutePath, DOWNLOAD_OPEN_FLAGS);
      const fileStats = await fileHandle.stat();
      if (res.destroyed) {
        return;
      }
      if (!fileStats.isFile()) {
        res.status(404).json({ error: "File not found" });
        return;
      }

      res.setHeader("Content-Type", entry.mimeType);
      res.setHeader("Content-Disposition", formatAttachmentContentDisposition(entry.fileName));
      res.setHeader("Content-Length", fileStats.size.toString());

      const stream = fileHandle.createReadStream();
      fileHandle = null;
      res.once("close", () => stream.destroy());
      stream.on("error", (err) => {
        logger.error({ err }, "Failed to stream download");
        if (!res.headersSent) {
          res.status(500).json({ error: "Failed to read file" });
        } else {
          res.end();
        }
      });
      stream.pipe(res);
    } catch (err) {
      logger.error({ err }, "Failed to download file");
      if (!res.headersSent) {
        res.status(404).json({ error: "File not found" });
      }
    } finally {
      await fileHandle?.close().catch(() => undefined);
    }
  };

  app.get("/api/files/download", (req, res) => {
    void handleFileDownload(req, res);
  });

  const httpServer = createHTTPServer(app);

  // Script proxy WebSocket upgrade handler — must be registered before the
  // VoiceAssistantWebSocketServer attaches its own "upgrade" listener so that
  // script-bound upgrades are forwarded first. The handler is a no-op for
  // requests that don't match a registered script route.
  httpServer.on("upgrade", serviceProxy.upgradeHandler({ passthroughUnknown: true }));
  httpServer.on("upgrade", hubHttpProxy.upgrade);

  if (config.serviceProxy?.standaloneListen) {
    serviceProxyListenTarget = parseListenString(config.serviceProxy.standaloneListen);
  }

  const agentStorage = new AgentStorage(config.agentStoragePath, logger, {
    sessionLayout: config.agentSessionStorage === true,
    removeSessionData: (_id, directory) => deleteSessionDirectory(directory),
    coldStorage: config.agentColdStorage,
  });
  await agentStorage.initialize();
  const stopSessionFileMaintenance = startSessionFileMaintenance({
    agentRoot: config.agentStoragePath,
    temporaryRoot: config.clisbotHome,
    chatRoot: path.join(config.clisbotHome, "chats"),
    onError: (err, directory) =>
      logger.warn({ err, directory }, "Session draft maintenance failed"),
  });
  const sessionStorage = createSessionStorageWiring(config, agentStorage);
  const projectRegistry = new FileBackedProjectRegistry(
    path.join(config.clisbotHome, "projects", "projects.json"),
    logger,
  );
  workspaceRegistry = new FileBackedWorkspaceRegistry(
    path.join(config.clisbotHome, "projects", "workspaces.json"),
    logger,
  );
  const workspaceLabelService = createWorkspaceLabelService({
    clisbotHome: config.clisbotHome,
    workspaceRegistry,
  });
  const github = createGitHubService();
  // Before any git read or agent launch, so a Quick chat folder never resolves to an outer repo.
  fenceQuickChatsFromGit(config.clisbotHome);
  const forgeResolver = createForgeResolver({
    createService: (forge) => (forge === "github" ? github : createForgeService(forge)),
  });
  const workspaceGitService = new WorkspaceGitServiceImpl({
    logger,
    clisbotHome: config.clisbotHome,
    worktreesRoot: config.worktreesRoot,
    deps: {
      forgeResolver,
    },
  });
  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  workspaceGitService.onSnapshotUpdated((snapshot) => workspaceRuntimeStore.set(snapshot));
  workspaceRegistry.subscribeToMutations(async (mutation) => {
    if (mutation.kind === "remove" && mutation.workspace) {
      const cwd = path.resolve(mutation.workspace.cwd);
      const workspaces = await workspaceRegistry.listActive();
      const hasActiveWorkspace = workspaces.some(
        (workspace) => !workspace.archivedAt && path.resolve(workspace.cwd) === cwd,
      );
      if (!hasActiveWorkspace) workspaceRuntimeStore.remove(cwd);
    }
    if (mutation.kind === "archive" && mutation.workspace) {
      pluginRuntime.emit("workspace.archive.after", {
        workspace: describeHookWorkspace(mutation.workspace),
      });
    }
  });
  const workspaceProvisioning = createWorkspaceProvisioningService({
    assertProjectDirectory: (cwd) =>
      assertNotBotProjectRoot(cwd, config.bots?.enabled ? config.bots.root : undefined),
    unarchiveWorkspaceAgents: (request) =>
      unarchiveWorkspaceAgents({
        ...request,
        agentStorage,
        unarchiveAgent: (id) => unarchiveAgentState(agentStorage, agentManager, id),
        sessionLogger: logger,
      }),
    lifecycle: pluginRuntime,
    serverId,
    projectRegistry,
    workspaceRegistry,
    workspaceGitService,
    isDirectory: async (target) => (await stat(target).catch(() => null))?.isDirectory() ?? false,
    logger,
  });
  const agentProviderRuntime = await createAgentProviderRuntime({
    clisbotHome: config.clisbotHome,
    logger,
    snapshotManager: {
      refreshTimeoutMs: config.providerCatalogRefreshTimeoutMs,
      runtimeSettings: config.agentProviderSettings,
      providerOverrides: config.providerOverrides,
      workspaceGitService,
      managedProcesses,
      isDev: config.isDev === true,
      extraClients: config.agentClients,
      backgroundRefresh: { intervalMs: PROVIDER_BACKGROUND_REFRESH_INTERVAL_MS },
    },
  });
  const providerSnapshotManager = agentProviderRuntime.snapshotManager;
  daemonConfigStore.onFieldChange("catalogRefreshTimeoutMs", (value) => {
    providerSnapshotManager.setRefreshTimeoutMs(typeof value === "number" ? value : undefined);
  });
  daemonConfigStore.onFieldChange("git.maxProcessesPerSecond", () => {
    const git = daemonConfigStore.get().git;
    if (git) configureGitProcessPolicy(git);
  });
  daemonConfigStore.onFieldChange("git.maxProcessConcurrency", () => {
    const git = daemonConfigStore.get().git;
    if (git) configureGitProcessPolicy(git);
  });
  const initialAgentManagerState = providerSnapshotManager.getAgentManagerProviderState();
  const agentManager = new AgentManager({
    serverId,
    pluginLifecycle: pluginRuntime,
    pluginAgentTools: pluginRuntime,
    clients: initialAgentManagerState.clients,
    providerDefinitions: initialAgentManagerState.providerDefinitions,
    registry: agentStorage,
    ...sessionStorage.agentManagerOptions,
    appendSystemPrompt: config.appendSystemPrompt,
    closeIdleSessionsAfterMs: config.closeIdleSessionsAfterMs,
    resolveProviderIdleSessionCloseMs: (provider) =>
      config.providerOverrides?.[provider]?.closeIdleSessionsAfterMs,
    onWorkspaceStateMayHaveChanged: ({ cwd }) => {
      workspaceGitService.onWorkspaceStateMayHaveChanged(cwd);
    },
    mcpAuthToken: agentMcpAuthToken,
    resolveClisbotToolPolicy: (provider) =>
      resolveClisbotToolPolicy(provider, daemonConfigStore.get().providers),
    logger,
  });
  const syncPluginProviders = () => {
    agentManager.updateProviderRegistry(
      providerSnapshotManager.replacePluginProviders(pluginRuntime.getProviderRegistrations()),
    );
  };
  const unsubscribePluginProviders =
    pluginRuntime.subscribeProviderRegistrations(syncPluginProviders);

  const unsubscribePluginSessionChanges = pluginRuntime.subscribeSessionOpenChanges(() => {
    agentManager.invalidatePluginSessions();
  });

  const detachAgentStoragePersistence = attachAgentStoragePersistence(
    logger,
    agentManager,
    agentStorage,
  );
  const restartRecovery = createRestartRecovery({
    storage: agentStorage,
    settings: () => ({
      enabled: daemonConfigStore.get().resumeOnStartup === true,
      prompt: daemonConfigStore.get().resumePrompt ?? "Resume working.",
    }),
    eligible: async (record) =>
      !record.workspaceId || !(await workspaceRegistry?.get(record.workspaceId))?.archivedAt,
    dispatch: (agentId, prompt) => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return sendPromptToAgent({
        agentMessages: wsServer.agentMessages,
        agentId,
        prompt,
        agentManager,
        agentStorage,
        logger,
        unarchive: false,
      });
    },
    report: (agentId, err) => logger.error({ agentId, err }, "Agent restart recovery failed"),
  });
  // Storage was initialized above (Clisbot initializes it before session storage wiring).
  // prepareStartup replaces the former closeStaleAgentRecords repair of interrupted shutdowns.
  await restartRecovery.prepareStartup();
  const deferredAuthorshipProbes = await recoverAuthorshipAtStartup(
    logger,
    agentStorage,
    sessionStorage,
    agentManager,
  );
  logger.info({ elapsed: elapsed() }, "Agent storage initialized");
  await bootstrapWorkspaceRegistries({
    serverId,
    clisbotHome: config.clisbotHome,
    agentStorage,
    projectRegistry,
    workspaceRegistry,
    workspaceGitService,
    logger,
  });
  await workspaceLabelService.initialize();
  logger.info({ elapsed: elapsed() }, "Workspace registries bootstrapped");
  const teardownArchivedWorkspaceRuntime = (workspaceId: string): void => {
    scriptRuntimeStore.removeForWorkspace(workspaceId);
    releaseWorkspaceServicePortPlan(workspaceId);
  };
  const workspaceReconciliation = new WorkspaceReconciliationService({
    serverId,
    projectRegistry,
    workspaceRegistry,
    logger,
    workspaceGitService,
    onProjectUpdate: (update) => wsServer?.publishProjectUpdate(update),
    onWorkspaceArchived: teardownArchivedWorkspaceRuntime,
    onWorkspacesChanged: async (workspaceIds) => {
      await fanOutReconciledWorkspaceUpdates({
        sessions: wsServer?.listSessions() ?? [],
        workspaceIds,
        logger,
      });
    },
  });
  await workspaceReconciliation.start();
  void workspaceReconciliation.reconcileNow().catch((error) => {
    logger.warn({ err: error }, "Initial workspace reconciliation failed");
  });
  const checkoutDiffManager = new CheckoutDiffManager({
    logger,
    clisbotHome: config.clisbotHome,
    workspaceGitService,
    workspaceRuntimeStore,
  });
  const archiveWorkspaceRecordExternal = async (
    workspaceId: string,
    context?: WorkspaceArchiveContext,
    archivedAt?: string,
  ) => {
    const existingWorkspace = await archivePersistedWorkspaceRecord({
      workspaceId,
      workspaceRegistry,
      context,
      archivedAt,
    });
    if (!existingWorkspace || existingWorkspace.archivedAt) return;
    teardownArchivedWorkspaceRuntime(workspaceId);
  };
  // external path→workspace adapter, not ownership: archive-by-path requests that
  // arrive with a worktree path and no workspaceId (old clients / CLI).
  const findWorkspaceIdForCwdExternal = async (cwd: string): Promise<string | null> => {
    // Explicit archive administration must prefer an archived exact match to an active ancestor.
    return resolveWorkspaceIdForPath(cwd, await workspaceRegistry.listAll());
  };
  const ensureWorkspaceForCreateExternal = async (
    cwd: string,
    firstAgentContext?: FirstAgentContext,
    projectId?: string,
    context?: { background?: boolean; callerWorkspaceId?: string },
  ): Promise<string> => {
    const workspace = await workspaceProvisioning.createWorkspaceForDirectory(
      cwd,
      resolveFirstAgentPromptTitle(firstAgentContext),
      projectId,
      context,
    );
    if (firstAgentContext) {
      workspaceAutoName.scheduleForDirectory({
        workspaceId: workspace.workspaceId,
        cwd: workspace.cwd,
        firstAgentContext,
      });
    }
    return workspace.workspaceId;
  };
  const listActiveWorkspacesExternal = async (): Promise<ActiveWorkspaceRef[]> => {
    const workspaces = await workspaceRegistry.listActive();
    return workspaces
      .filter((workspace) => !workspace.archivedAt)
      .map((workspace) => ({
        workspaceId: workspace.workspaceId,
        cwd: workspace.cwd,
        kind: workspace.kind,
        worktreeRoot: workspace.worktreeRoot,
        isClisbotOwnedWorktree: workspace.isClisbotOwnedWorktree,
        mainRepoRoot: workspace.mainRepoRoot,
        worktreeManagerPluginId: workspace.worktreeManagerPluginId,
        untrustedSource: workspace.untrustedSource,
      }));
  };
  const markWorkspaceArchiving = (workspaceIds: Iterable<string>, archivingAt: string) =>
    workspaceArchiveOperations.markArchiving(workspaceIds, archivingAt);
  const clearWorkspaceArchiving = (workspaceIds: Iterable<string>) =>
    workspaceArchiveOperations.clearArchiving(workspaceIds);
  const emitWorkspaceUpdatesExternal = async (workspaceIds: Iterable<string>) => {
    await wsServer?.publishWorkspaceUpdates(workspaceIds);
  };
  const ensureWorkspaceForCreateAndBroadcastExternal = async (
    cwd: string,
    firstAgentContext?: FirstAgentContext,
    projectId?: string,
    context?: { background?: boolean; callerWorkspaceId?: string },
  ): Promise<string> => {
    const workspaceId = await ensureWorkspaceForCreateExternal(
      cwd,
      firstAgentContext,
      projectId,
      context,
    );
    await emitWorkspaceUpdatesExternal([workspaceId]);
    return workspaceId;
  };
  const emitWorkspaceUpdateForCwdExternal = async (cwd: string) => {
    const workspaceIds = workspaceIdsOnCheckout(await workspaceRegistry.listActive(), cwd);
    await emitWorkspaceUpdatesExternal(workspaceIds);
  };
  const emitExternalSessionMessage = (message: SessionOutboundMessage) => {
    wsServer?.broadcast(wrapSessionMessage(message));
  };
  const workspaceAutoName = new WorkspaceAutoName({
    agentManager,
    workspaceRegistry,
    workspaceGitService,
    providerSnapshotManager,
    readDaemonConfig: () => ({
      metadataGeneration: daemonConfigStore.get().metadataGeneration,
    }),
    gitMutation: createGitMutationService({
      workspaceGitService,
      logger,
    }),
    emitWorkspaceUpdateForCwd: emitWorkspaceUpdateForCwdExternal,
    emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
      await emitWorkspaceUpdatesExternal([workspaceId]);
    },
    logger,
  });

  setupAutoArchiveOnMerge({
    clisbotHome: config.clisbotHome,
    clisbotWorktreesBaseRoot: config.worktreesRoot,
    worktreeManagers: pluginRuntime,
    workspaceArchiveOperations,
    daemonConfigStore,
    workspaceGitService,
    github,
    agentManager,
    agentStorage,
    terminalManager,
    logger,
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    getWorkspace: (workspaceId) => workspaceRegistry.get(workspaceId),
    isCheckoutUntrusted: (checkoutPath) => isCheckoutUntrusted(workspaceRegistry, checkoutPath),
    listActiveWorkspaces: listActiveWorkspacesExternal,
    getAutoArchivedChangeRequestUrl: async (workspaceId) =>
      (await workspaceRegistry.get(workspaceId))?.autoArchivedChangeRequestUrl ?? null,
    archiveWorkspaceRecord: archiveWorkspaceRecordExternal,
    markWorkspaceArchiving,
    clearWorkspaceArchiving,
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
  });

  const createClisbotWorktreeForTools = async (
    input: Parameters<typeof createClisbotWorktreeWorkflow>[1],
    serviceOptions?: Parameters<typeof createClisbotWorktreeWorkflow>[2],
  ) => {
    return createClisbotWorktreeWorkflow(
      {
        clisbotHome: config.clisbotHome,
        worktreesRoot: config.worktreesRoot,
        createClisbotWorktree: async (workflowInput, workflowOptions) => {
          return createRegisteredClisbotWorktree(workflowInput, {
            lifecycle: pluginRuntime,
            worktreeManagers: pluginRuntime,
            github,
            ...(workflowOptions?.resolveDefaultBranch
              ? {
                  resolveDefaultBranch: workflowOptions.resolveDefaultBranch,
                }
              : {}),
            workspaceGitService,
            workspaceProvisioning,
          });
        },
        warmWorkspaceGitData: async (workspace) => {
          await Promise.all(
            wsServer
              ?.listSessions()
              .map((session) => session.warmWorkspaceGitDataForWorkspace(workspace)) ?? [],
          );
        },
        autoNameWorkspaceBranchForFirstAgent: (autoNameInput) =>
          workspaceAutoName.scheduleForWorktree(autoNameInput),
        emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
          await emitWorkspaceUpdatesExternal([workspaceId]);
        },
        cacheWorkspaceSetupSnapshot: () => {},
        startWorkspaceSetup: (workspaceId, operation) =>
          workspaceSetupRuntime.start(workspaceId, operation),
        assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
        emit: emitExternalSessionMessage,
        sessionLogger: logger,
        terminalManager,
        serviceProxy,
        scriptRuntimeStore,
        getDaemonTcpPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
        getDaemonTcpHost: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
        serviceProxyPublicBaseUrl,
        onScriptsChanged: null,
      },
      input,
      serviceOptions,
    );
  };

  const createAgentCommandDependencies: CreateAgentCommandDependencies = {
    agentManager,
    agentStorage,
    logger,
    clisbotHome: config.clisbotHome,
    worktreesRoot: config.worktreesRoot,
    terminalManager,
    providerSnapshotManager,
    createClisbotWorktree: createClisbotWorktreeForTools,
    ensureWorkspaceForCreate: ensureWorkspaceForCreateAndBroadcastExternal,
  };
  const createAgent = (input: Parameters<typeof createAgentCommand>[1]) =>
    createAgentCommand(createAgentCommandDependencies, input);
  const archiveWorkspaceByIdExternal = (workspaceId: string, requestId: string) =>
    archiveByScope(
      {
        clisbotHome: config.clisbotHome,
        clisbotWorktreesBaseRoot: config.worktreesRoot,
        worktreeManagers: pluginRuntime,
        workspaceArchiveOperations,
        github,
        workspaceGitService,
        agentManager,
        agentStorage,
        findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
        listActiveWorkspaces: listActiveWorkspacesExternal,
        getWorkspace: (workspaceIdToGet) => workspaceRegistry.get(workspaceIdToGet),
        archiveWorkspaceRecord: (workspaceIdToArchive, archivedAt) =>
          archiveWorkspaceRecordExternal(workspaceIdToArchive, undefined, archivedAt),
        emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
        markWorkspaceArchiving,
        clearWorkspaceArchiving,
        killTerminalsForWorkspace: (workspaceIdToKill) =>
          killTerminalsForWorkspace({ terminalManager, sessionLogger: logger }, workspaceIdToKill),
        stopWorkspaceSetup: (workspaceIdToStop) => workspaceSetupRuntime.stop(workspaceIdToStop),
        assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
        isCheckoutUntrusted: (checkoutPath) => isCheckoutUntrusted(workspaceRegistry, checkoutPath),
        sessionLogger: logger,
      },
      { scope: { kind: "workspace", workspaceId }, requestId },
    );
  const hubAgentLifecycle = new CreateAgentLifecycleDispatch({
    clisbotHome: config.clisbotHome,
    worktreesRoot: config.worktreesRoot,
    worktreeManagers: pluginRuntime,
    workspaceArchiveOperations,
    getWorkspace: (workspaceId) => workspaceRegistry.get(workspaceId),
    isCheckoutUntrusted: (checkoutPath) => isCheckoutUntrusted(workspaceRegistry, checkoutPath),
    agentManager,
    agentStorage,
    github,
    workspaceGitService,
    createClisbotWorktreeWorkflow: createClisbotWorktreeForTools,
    archiveAgentForClose: (agentId) =>
      archiveAgentCommand({ agentManager, agentStorage, logger }, agentId),
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    listActiveWorkspaces: listActiveWorkspacesExternal,
    archiveWorkspaceRecord: (workspaceId) => archiveWorkspaceRecordExternal(workspaceId),
    emit: emitExternalSessionMessage,
    emitAgentRemove: async () => undefined,
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    markWorkspaceArchiving,
    clearWorkspaceArchiving,
    killTerminalsForWorkspace: (workspaceId) =>
      killTerminalsForWorkspace({ terminalManager, sessionLogger: logger }, workspaceId),
    logger,
  });
  const remoteAgentHostAuthorityListeners = new Set<() => void>();
  const hubRelationships = new HubRelationshipController({
    clisbotHome: config.clisbotHome,
    hostname: getHostName(),
    serverId,
    daemonPublicKey: daemonKeyPair.publicKeyB64,
    logger,
    remote:
      dependencies.hubRelationshipRemote ??
      new DirectHubRelationshipRemote({
        socketPingIntervalMs: config.hubSocketPingIntervalMs,
        socketStaleTimeoutMs: config.hubSocketStaleTimeoutMs,
        logger,
      }),
    clock: dependencies.hubRelationshipClock,
    retryPolicy: dependencies.hubRelationshipRetryPolicy,
    createDaemonId: dependencies.createHubDaemonId,
    attachSocket: async (socket, options) => {
      if (!wsServer) throw new Error("WebSocket server is not running");
      await wsServer.attachExternalSocket(
        socket,
        { transport: "hub", hubDaemonId: options.daemonId },
        {
          principalId: options.principalId,
          permissions: options.permissions,
          hubExecutionAgents: options.agents,
        },
        options.sessionProtocol === "legacy"
          ? {
              type: "hello",
              clientId: `hub:${options.daemonId}`,
              clientType: "hub",
              protocolVersion: 1,
              capabilities: HUB_CHANNEL_CLIENT_CAPABILITIES,
            }
          : undefined,
      );
    },
    updateAttachedPermissions: (principalId, permissions) => {
      if (!wsServer) throw new Error("WebSocket server is not running");
      wsServer.updatePrincipalPermissions(principalId, permissions);
    },
    createExecutionAgents: (daemonId, hubOrigin) =>
      new DaemonExecutions({
        agentMessages: () => {
          if (!wsServer) throw new Error("Daemon is not accepting agent messages");
          return wsServer.agentMessages;
        },
        daemonId,
        hubOrigin,
        agentManager,
        agentStorage,
        createAgent,
        assertProjectSourcePlacement: (cwd, projectId) =>
          assertProjectCwdPlacement(cwd, projectId, projectRegistry, workspaceRegistry),
        resolveWorkspaceProjectId: async (workspaceId) =>
          (await workspaceRegistry.get(workspaceId))?.projectId,
        interruptAgent: (agentId) => cancelAgentRunCommand({ agentManager, logger }, agentId),
        archiveWorkspace: archiveWorkspaceByIdExternal,
        logger,
        cleanupFailedCreate: (input) =>
          hubAgentLifecycle.cleanupCreatedWorktreeAfterFailedAgentCreate(input),
      }),
    listProjects: async () => {
      const agentConfigurationCatalog = createHubAgentConfigurationCatalog(
        providerSnapshotManager.getSnapshot().records.map(({ entry }) => entry),
      );
      // Names only: the Access form offers profiles by name, never their commands.
      const terminalProfileCatalog = resolveTerminalProfiles(
        daemonConfigStore.get().terminalProfiles,
      ).map(({ id, name }) => ({ id, name }));
      const bots = (await botService?.list()) ?? [];
      return (await projectRegistry.list())
        .filter((project) => project.archivedAt === null)
        .map((project) => {
          const bot = bots.find((candidate) => candidate.projectId === project.projectId);
          const entry: import("./hub/relationship-remote.js").HubProject = {
            projectId: project.projectId,
            name: project.customName ?? project.displayName,
            agentConfigurationCatalog,
            terminalProfileCatalog,
          };
          // COMPAT(clisbot-bot-project-marker): older Hubs omit this optional metadata.
          if (bot) entry.bot = { id: bot.id, kind: bot.kind };
          return entry;
        });
    },
    getConnectionOffer: () =>
      createPublishedConnectionOffer(
        config,
        daemonConfigStore.get().relay?.enabled,
        serverId,
        daemonKeyPair.publicKeyB64,
        daemonConfigStore.get().relay?.requireProtectedSecurity === true,
      ),
    getManagedAccessMode: () => daemonConfigStore.get().managedAccess.mode,
    // Joining or leaving a Hub changes whether `external` asks for tickets. Deferred so a
    // `hub connect` reply reaches its client before that session is closed for lacking one.
    onRecordChange: () =>
      setImmediate(() => {
        wsServer?.refreshManagedAccessEnforcement();
        for (const listener of remoteAgentHostAuthorityListeners) listener();
      }),
  });
  const stopHubProjectMutationPublishing =
    projectRegistry.subscribeToMutations?.(() => {
      void hubRelationships.publishProjects().catch((error: unknown) => {
        logger.warn({ err: error }, "Failed to replace Hub Project catalog after mutation");
      });
    }) ?? (() => {});
  let hubProviderCatalogPublishTimer: ReturnType<typeof setTimeout> | null = null;
  const publishHubProviderCatalog = (transition: ProviderSnapshotTransition) => {
    if (transition.current.cwd !== GLOBAL_PROVIDER_SNAPSHOT_KEY) return;
    if (hubProviderCatalogPublishTimer !== null) clearTimeout(hubProviderCatalogPublishTimer);
    hubProviderCatalogPublishTimer = setTimeout(() => {
      hubProviderCatalogPublishTimer = null;
      void hubRelationships.publishProjects().catch((error: unknown) => {
        logger.warn({ err: error }, "Failed to replace Hub Agent configuration catalog");
      });
    }, 250);
    hubProviderCatalogPublishTimer.unref?.();
  };
  providerSnapshotManager.on("change", publishHubProviderCatalog);
  const stopHubTerminalProfilePublishing = daemonConfigStore.onFieldChange(
    "terminalProfiles",
    () => {
      void hubRelationships.publishProjects().catch((error: unknown) => {
        logger.warn({ err: error }, "Failed to replace Hub Terminal profile catalog");
      });
    },
  );
  const stopHubProjectPublishing = () => {
    stopHubProjectMutationPublishing();
    stopHubTerminalProfilePublishing();
    providerSnapshotManager.off("change", publishHubProviderCatalog);
    if (hubProviderCatalogPublishTimer !== null) {
      clearTimeout(hubProviderCatalogPublishTimer);
      hubProviderCatalogPublishTimer = null;
    }
  };

  const createScheduleLocalWorkspaceExternal = async (input: {
    cwd: string;
    firstAgentContext: FirstAgentContext;
  }) => {
    const workspace = await workspaceProvisioning.createWorkspaceForDirectory(
      input.cwd,
      resolveFirstAgentPromptTitle(input.firstAgentContext),
    );
    workspaceAutoName.scheduleForDirectory({
      workspaceId: workspace.workspaceId,
      cwd: workspace.cwd,
      firstAgentContext: input.firstAgentContext,
    });
    await emitWorkspaceUpdatesExternal([workspace.workspaceId]);
    return workspace;
  };
  const createScheduleClisbotWorktreeExternal = async (input: {
    cwd: string;
    firstAgentContext: FirstAgentContext;
  }) => {
    const result = await createClisbotWorktreeForTools({
      cwd: input.cwd,
      firstAgentContext: input.firstAgentContext,
    });
    await emitWorkspaceUpdatesExternal([result.workspace.workspaceId]);
    return result;
  };
  const archiveScheduleWorkspaceExternal = async (workspaceId: string) => {
    await archiveByScope(
      {
        clisbotHome: config.clisbotHome,
        clisbotWorktreesBaseRoot: config.worktreesRoot,
        worktreeManagers: pluginRuntime,
        workspaceArchiveOperations,
        github,
        workspaceGitService,
        agentManager,
        agentStorage,
        findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
        listActiveWorkspaces: listActiveWorkspacesExternal,
        getWorkspace: (workspaceIdToGet) => workspaceRegistry.get(workspaceIdToGet),
        archiveWorkspaceRecord: (workspaceIdToArchive, archivedAt) =>
          archiveWorkspaceRecordExternal(workspaceIdToArchive, undefined, archivedAt),
        emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
        markWorkspaceArchiving,
        clearWorkspaceArchiving,
        killTerminalsForWorkspace: (workspaceIdToKill) =>
          killTerminalsForWorkspace(
            {
              terminalManager,
              sessionLogger: logger,
            },
            workspaceIdToKill,
          ),
        stopWorkspaceSetup: (workspaceIdToStop) => workspaceSetupRuntime.stop(workspaceIdToStop),
        assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
        isCheckoutUntrusted: (checkoutPath) => isCheckoutUntrusted(workspaceRegistry, checkoutPath),
        sessionLogger: logger,
      },
      {
        scope: { kind: "workspace", workspaceId },
        requestId: "schedule-run-finish",
      },
    );
  };
  const scheduleService = new ScheduleService({
    clisbotHome: config.clisbotHome,
    logger,
    agentManager,
    agentStorage,
    createAgent,
    createDirectoryWorkspace: createScheduleLocalWorkspaceExternal,
    createClisbotWorktreeWorkspace: createScheduleClisbotWorktreeExternal,
    archiveWorkspace: archiveScheduleWorkspaceExternal,
    findWorkspace: async (workspaceId) => (await workspaceRegistry?.get(workspaceId)) ?? null,
    resolveScheduleModeId: createScheduleModeResolver(providerSnapshotManager, logger),
  });
  await scheduleService.start();

  const changeRequestWatches = createChangeRequestWatches({
    router: createChangeRequestRouter({ forgeResolver }),
    backgroundWork: agentManager,
    clisbotHome: config.clisbotHome,
    logger,
    isActive: async (agentId) => {
      const record = await agentStorage.get(agentId);
      return record ? !record.archivedAt : Boolean(agentManager.getAgent(agentId));
    },
    messages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
  });

  agentManager.setAgentArchivedCallback(async (agentId) => {
    await changeRequestWatches
      .archive(agentId)
      .catch((err) =>
        logger.warn({ err, agentId }, "Could not remove archived agent's change request watches"),
      );
    try {
      await scheduleService.completeForAgent(agentId);
    } catch (error) {
      logger.warn({ err: error, agentId }, "Failed to complete schedules for archived agent");
    }
  });
  logger.info({ elapsed: elapsed() }, "Schedule service initialized");
  // Clisbot Bots (docs/features/bots-and-chats/README.md, D10): null keeps the daemon upstream-equivalent.
  const botService = createBotServiceFromConfig(config.bots, {
    clisbotHome: config.clisbotHome,
    listCache: agentStorage.coldStorage !== undefined,
    logger,
    projectRegistry,
    workspaceRegistry,
    findOrCreateProjectForDirectory: (cwd) =>
      workspaceProvisioning.findOrCreateProjectForDirectory(cwd),
    createWorkspaceForDirectory: (cwd, title, projectId) =>
      workspaceProvisioning.createWorkspaceForDirectory(cwd, title, projectId),
    emitWorkspaceUpdates: emitWorkspaceUpdatesExternal,
    archiveWorkspace: archiveScheduleWorkspaceExternal,
    isProviderAvailable: (provider) =>
      providerSnapshotManager
        .getSnapshot()
        .records.some(({ entry }) => entry.provider === provider && entry.enabled),
  });
  const chatRuntime = await startChatRuntime(
    botService,
    {
      rootDir: path.join(config.clisbotHome, "chats"),
      agentMessages: () => {
        if (!wsServer) throw new Error("Daemon is not accepting agent messages");
        return wsServer.agentMessages;
      },
      agentManager,
      agentStorage,
      createAgent,
      durableTimelineStore: sessionStorage.agentManagerOptions.durableTimelineStore,
      queueEnabled: hostInputQueueEnabled(config),
      schedules: scheduleService,
      logger,
    },
    () => hubRelationships.publishProjects(),
  );
  const chatService = chatRuntime.service;
  scheduleService.attachChats(chatService);
  // Clisbot Connectors (docs/features/connectors/README.md); flag off keeps the daemon upstream-equivalent.
  const connectors = createConnectorsDaemon({
    config: config.connectors,
    clisbotHome: config.clisbotHome,
    logger,
    botService,
    agentManager,
    projectRegistry,
    workspaceRegistry,
    browserToolsEnabled: () => browserToolsPolicy.isEnabled(),
    ...connectorChatHooks(chatService, agentManager),
  });
  logger.info({ elapsed: elapsed() }, "Loading persisted agent registry");
  // Startup loads persisted agent history once before restoring the registry.
  const persistedRecords = await agentStorage.listAll();
  logger.info(
    { elapsed: elapsed() },
    `Agent registry loaded (${persistedRecords.length} record${persistedRecords.length === 1 ? "" : "s"}); agents will initialize on demand`,
  );
  logger.info(
    "Voice mode configured for agent-scoped resume flow (no dedicated voice assistant provider)",
  );
  logger.info({ elapsed: elapsed() }, "Preparing voice and MCP runtime");

  // `external` is also the personal Host default; enforcement begins only after
  // Hub enrollment, matching WebSocket admission rather than the raw mode alone.
  const canUseRemoteAgentHosts = () =>
    !(
      daemonConfigStore.get().managedAccess.mode === "external" &&
      hubRelationships.requiresTickets()
    );
  const onRemoteAgentHostAuthorityChange = (listener: () => void) => {
    remoteAgentHostAuthorityListeners.add(listener);
    const unsubscribe = daemonConfigStore.onFieldChange("managedAccess.mode", listener);
    return () => {
      unsubscribe();
      remoteAgentHostAuthorityListeners.delete(listener);
    };
  };
  const finishSubscriptions = createFinishSubscriptions({
    store: createJsonFinishSubscriptionStore(config.clisbotHome),
    serverId,
    logger,
    messages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    callerIsActive: async (agentId) => {
      const record = await agentStorage.get(agentId);
      return record ? !record.archivedAt : Boolean(agentManager.getAgent(agentId));
    },
    ...createFinishObservation({
      canUseRemoteHosts: canUseRemoteAgentHosts,
      onRemoteAuthorityChange: onRemoteAgentHostAuthorityChange,
      agentManager,
      agentStorage,
      waitForResume: restartRecovery.waitForResume,
      serverId,
      logger,
      messages: () => {
        if (!wsServer) throw new Error("Daemon is not accepting agent messages");
        return wsServer.agentMessages;
      },
      hosts: () => {
        if (!wsServer) throw new Error("Daemon is not accepting host operations");
        return wsServer.toolHosts();
      },
    }),
  });

  // Both idle collectors (upstream's runtime cleanup and Clisbot's idle-session reaper) keep a
  // session that still owes a finish notification or a queued agent message.
  const hasPendingAgentDelivery = (agentId: string) =>
    finishSubscriptions.hasPendingForCaller(agentId) ||
    (wsServer?.agentMessages.hasPending(agentId) ?? false);
  agentManager.setPendingAgentDeliveryProbe(hasPendingAgentDelivery);
  const idleRuntimeCleanup = createIdleRuntimeCleanup({
    enabled: daemonConfigStore.get().idleRuntimeCleanup !== false,
    runtimes: () => agentManager.getRuntimeCleanupCandidates(),
    isProtected: hasPendingAgentDelivery,
    logger,
  });

  const unsubscribeIdleRuntimeCleanup = connectIdleRuntimeCleanupConfig(
    daemonConfigStore,
    idleRuntimeCleanup,
  );
  const unsubscribeAgentResidency = connectAgentResidencyConfig(daemonConfigStore, {
    agentManager,
    idleRuntimeCleanup,
    legacyIdleCloseMs: config.closeIdleSessionsAfterMs,
  });

  const createAgentToolHostDependencies = (
    runtime: ClisbotToolRuntimeContext,
  ): ClisbotToolHostDependencies => ({
    changeRequestWatches,
    finishSubscriptions: () => finishSubscriptions,
    canUseRemoteHosts: canUseRemoteAgentHosts,
    agentMessages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    serverId,
    hosts: () => {
      if (!wsServer) throw new Error("Daemon is not accepting host operations");
      return wsServer.toolHosts();
    },
    agentManager,
    agentStorage,
    terminalManager,
    getDaemonTcpPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
    scheduleService,
    providerSnapshotManager,
    daemonConfigStore,
    github,
    workspaceGitService,
    worktreeManagers: pluginRuntime,
    workspaceArchiveOperations,
    isCheckoutUntrusted: (checkoutPath) => isCheckoutUntrusted(workspaceRegistry, checkoutPath),
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    listActiveWorkspaces: listActiveWorkspacesExternal,
    archiveWorkspaceRecord: (workspaceId, archivedAt) =>
      archiveWorkspaceRecordExternal(workspaceId, undefined, archivedAt),
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    workspaceRegistry,
    projectRegistry,
    createDirectoryWorkspace: async (cwd, title, projectId, context) => {
      const workspace = await workspaceProvisioning.createWorkspaceForDirectory(
        cwd,
        title,
        projectId,
        context,
      );
      await emitWorkspaceUpdatesExternal([workspace.workspaceId]);
      return workspace;
    },
    workspaceScripts: createWorkspaceScriptsService({
      serviceProxy,
      scriptRuntimeStore,
      terminalManager,
      workspaceRegistry,
      projectRegistry,
      workspaceRuntimeStore,
      getDaemonTcpPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
      getDaemonTcpHost: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
      serviceProxyPublicBaseUrl,
      resolveScriptHealth: (hostname) => scriptHealthMonitor.getHealthForHostname(hostname),
      logger,
      emit: (message) => wsServer?.broadcast(wrapSessionMessage(message)),
      publishStatusUpdate: (message) => wsServer?.publishScriptStatusUpdate(message),
      spawnWorkspaceScript,
      assertAutomationAllowed: (workspaceId) =>
        assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, workspaceId),
      getGlobalServicePorts: () => daemonConfigStore.readServicePorts(),
    }),
    markWorkspaceArchiving,
    clearWorkspaceArchiving,
    ensureWorkspaceForCreate: createAgentCommandDependencies.ensureWorkspaceForCreate,
    createClisbotWorktree: createAgentCommandDependencies.createClisbotWorktree,
    browserToolsEnabled: runtime.browserToolsEnabled ?? browserToolsPolicy.isEnabled(),
    browserToolsBroker,
    clisbotToolPolicy:
      runtime.clisbotToolPolicy ??
      (runtime.callerAgentId
        ? agentManager.getClisbotToolPolicy(runtime.callerAgentId)
        : undefined),
    clisbotHome: config.clisbotHome,
    worktreesRoot: config.worktreesRoot,
    callerAgentId: runtime.callerAgentId,
    hostAuthority: runtime.hostAuthority,
    enableVoiceTools: runtime.enableVoiceTools,
    voiceOnly: runtime.voiceOnly,
    resolveSpeakHandler: (agentId) => wsServer?.resolveVoiceSpeakHandler(agentId) ?? null,
    resolveCallerContext: (agentId) => wsServer?.resolveVoiceCallerContext(agentId) ?? null,
    logger,
  });
  const createAgentToolCatalog = (runtime: ClisbotToolRuntimeContext) =>
    createClisbotToolCatalog(createAgentToolHostDependencies(runtime));
  const setAgentProviderToolsEnabled = (enabled: boolean) => {
    agentProviderRuntime.setClisbotToolCatalog(
      enabled ? createClisbotAgentToolManifest(createAgentToolHostDependencies({})) : null,
    );
  };
  agentManager.setClisbotToolCatalogFactory(createAgentToolCatalog);
  agentManager.setClisbotToolsEnabled(config.mcpInjectIntoAgents !== false);
  setAgentProviderToolsEnabled(config.mcpEnabled !== false && config.mcpInjectIntoAgents !== false);

  let mcpEnabled = config.mcpEnabled ?? true;
  let agentMcpBaseUrl: string | null = null;
  {
    const agentMcpRoute = "/mcp/agents";

    // Stateless serving: createMcpHandler builds a fresh server per request and
    // serves both protocol eras — modern 2026-07-28 (per-request envelope) and
    // 2025-era clients through its stateless legacy fallback. No per-session
    // state is retained between requests, matching the previous
    // `sessionIdGenerator: undefined` transport.
    const createAgentMcpSession = async (
      callerAgentId: string | undefined,
      hostAuthority: NonNullable<ClisbotToolRuntimeContext["hostAuthority"]>,
    ) => {
      // Clisbot Connectors: the Project's and the session's tool choices, read on every request.
      const access = callerAgentId
        ? await connectors.agentToolAccess(callerAgentId, {
            policy: agentManager.getClisbotToolPolicy(callerAgentId),
            browserTools: browserToolsPolicy.isEnabled(),
          })
        : undefined;
      const agentMcpServer = await createAgentMcpServer(
        createAgentToolHostDependencies({
          callerAgentId,
          hostAuthority,
          clisbotToolPolicy: access?.policy,
          browserToolsEnabled: access?.browserTools,
        }),
      );

      const handler = createMcpHandler(() => agentMcpServer, {
        legacy: "stateless",
        onerror: (err: Error) => {
          logger.error({ err }, "Agent MCP transport error");
        },
      });
      return { handler };
    };

    const runAgentMcpRequest = async (
      req: express.Request,
      res: express.Response,
    ): Promise<void> => {
      if (!mcpEnabled) {
        res.status(404).json({ error: "Agent MCP endpoint disabled" });
        return;
      }
      // This route is exempt from the global daemon-password middleware (and so from
      // managed access), so it authenticates here: the injected capability token or a
      // valid daemon password. A no-password daemon rejects tokenless callers unless
      // `daemon.mcp.allowAnonymous` is set; otherwise anyone reaching a reverse proxy in
      // front of a loopback daemon would get its terminals and agents.
      const hostAuthority = await classifyAgentMcpRequestAuthority({
        password: config.auth?.password,
        devicePairingEnabled: config.devicePairingEnabled,
        allowAnonymous: config.mcpAllowAnonymous,
        managedAccessMode: daemonConfigStore.get().managedAccess.mode,
        directLoopback: isDirectLoopbackHttpRequest(req),
        capabilityToken: agentMcpAuthToken,
        authorizationHeader: req.header("authorization"),
      });
      if (hostAuthority === "rejected") {
        logger.warn(
          {
            method: req.method,
            ip: req.ip,
            remoteAddress: req.socket.remoteAddress,
            hasToken: req.header("authorization") !== undefined,
          },
          "Rejected Agent MCP request without a valid credential",
        );
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      if (config.mcpDebug) {
        logger.debug(
          {
            method: req.method,
            url: req.originalUrl,
            sessionId: req.header("mcp-session-id"),
            authorization: req.header("authorization") ? MCP_DEBUG_SECRET : undefined,
            body: describeMcpDebugPayload(req.body),
          },
          "Agent MCP request",
        );
      }
      try {
        // Stateless: GET (standalone SSE) and DELETE (session termination) have no
        // meaning without sessions. The MCP client tolerates 405 on the GET stream
        // and never issues a DELETE because it is never handed a session id.
        if (req.method !== "POST") {
          res.status(405).json({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Method not allowed",
            },
            id: null,
          });
          return;
        }
        const callerAgentIdRaw = req.query.callerAgentId;
        let callerAgentId: string | undefined;
        if (typeof callerAgentIdRaw === "string") {
          callerAgentId = callerAgentIdRaw;
        } else if (Array.isArray(callerAgentIdRaw) && typeof callerAgentIdRaw[0] === "string") {
          callerAgentId = callerAgentIdRaw[0];
        }
        const { handler } = await createAgentMcpSession(callerAgentId, hostAuthority);
        try {
          // express.json() already consumed the stream, so hand the parsed body over.
          await toNodeHandler(handler)(
            req as unknown as IncomingMessage,
            res as unknown as ServerResponse,
            req.body,
          );
        } finally {
          await handler.close();
        }
      } catch (err) {
        logger.error({ err }, "Failed to handle Agent MCP request");
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: "Internal MCP server error",
            },
            id: null,
          });
        }
      }
    };

    const handleAgentMcpRequest: express.RequestHandler = (req, res) => {
      void runAgentMcpRequest(req, res);
    };

    app.post(agentMcpRoute, handleAgentMcpRequest);
    app.get(agentMcpRoute, handleAgentMcpRequest);
    app.delete(agentMcpRoute, handleAgentMcpRequest);
    logger.info({ route: agentMcpRoute, enabled: mcpEnabled }, "Agent MCP route mounted");
    if (config.mcpAllowAnonymous) {
      logger.warn(
        { route: agentMcpRoute },
        "daemon.mcp.allowAnonymous is set: tokenless direct-loopback Agent MCP callers are admitted while managed access is not external",
      );
    }
    connectors.mountRelay(app);
  }

  logger.info({ elapsed: elapsed() }, "Bootstrap complete, ready to start listening");

  const start = async () => {
    let mainStarted = false;
    try {
      localCredential = await writeLocalCredential(config.clisbotHome);
      if (serviceProxyListenTarget) {
        const boundServiceProxyTarget = await serviceProxy.startStandalone({
          listenTarget: serviceProxyListenTarget,
        });
        serviceProxyListenTarget = boundServiceProxyTarget;
        logger.info(
          {
            listen: formatListenTarget(serviceProxyListenTarget),
            publicBaseUrl: serviceProxyPublicBaseUrl,
            elapsed: elapsed(),
          },
          "Service proxy listening",
        );
      }

      // Start main HTTP server
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          httpServer.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          httpServer.off("error", onError);
          mainStarted = true;
          // eslint-disable-next-line complexity -- Preserve the upstream startup sequence while wiring optional services.
          const logAndResolve = async () => {
            boundListenTarget = resolveBoundListenTarget(listenTarget, httpServer);
            const mcpBaseUrl = createAgentMcpBaseUrl(boundListenTarget);
            // Keep the endpoint available for Projects that opt in over the Host default.
            // AgentManager's launch policy decides which sessions receive it.
            agentMcpBaseUrl = mcpEnabled ? mcpBaseUrl : null;
            agentManager.setMcpBaseUrl(agentMcpBaseUrl);
            connectors.setListenUrl(mcpBaseUrl);
            agentManager.setClisbotToolsEnabled(mcpEnabled && config.mcpInjectIntoAgents !== false);
            daemonConfigStore.onFieldChange("mcp.enabled", (value) => {
              mcpEnabled = value !== false;
              const inject = daemonConfigStore.get().mcp.injectIntoAgents !== false;
              agentManager.setMcpBaseUrl(mcpEnabled ? mcpBaseUrl : null);
              agentManager.setClisbotToolsEnabled(mcpEnabled && inject);
              setAgentProviderToolsEnabled(mcpEnabled && inject);
            });
            daemonConfigStore.onFieldChange("mcp.injectIntoAgents", (value) => {
              agentManager.setClisbotToolsEnabled(mcpEnabled && value !== false);
              setAgentProviderToolsEnabled(mcpEnabled && value !== false);
            });
            daemonConfigStore.onFieldChange("appendSystemPrompt", (value) => {
              agentManager.setAppendSystemPrompt(typeof value === "string" ? value : "");
            });
            const relayEnabled = config.relayEnabled ?? true;
            const relayEndpoint = config.relayEndpoint ?? DEFAULT_RELAY_ENDPOINT;
            const relayPublicEndpoint = config.relayPublicEndpoint ?? relayEndpoint;
            const relayUseTls = config.relayUseTls ?? relayEndpoint === DEFAULT_RELAY_ENDPOINT;
            const relayPublicUseTls = config.relayPublicUseTls ?? relayUseTls;
            if (boundListenTarget.type === "tcp") {
              logger.info(
                {
                  host: boundListenTarget.host,
                  port: boundListenTarget.port,
                  authRequired: !!config.auth?.password,
                  elapsed: elapsed(),
                },
                `Server listening on http://${boundListenTarget.host}:${boundListenTarget.port}`,
              );
            } else {
              logger.info(
                {
                  path: boundListenTarget.path,
                  authRequired: !!config.auth?.password,
                  elapsed: elapsed(),
                },
                `Server listening on ${boundListenTarget.path}`,
              );
            }
            if (config.auth?.password) {
              logger.info("Daemon password authentication enabled");
            }

            wsServer = new VoiceAssistantWebSocketServer(
              httpServer,
              logger,
              serverId,
              agentManager,
              agentStorage,
              downloadTokenStore,
              config.clisbotHome,
              daemonConfigStore,
              mcpBaseUrl,
              {
                getAllowedOrigins: () => allowedOrigins,
                encryptedDirectKey: config.devicePairingEnabled ? daemonKeyPair.keyPair : undefined,
                shouldHandleUpgrade: (request) => !hubHttpProxy.handlesUpgrade(request),
                getHostnames: () => configuredHostnames,
                daemonStatusRpc: dependencies.serverFeatureOverrides?.daemonStatusRpc,
                relayConfig: dependencies.serverFeatureOverrides?.relayConfig,
                startPaused: true,
                hostInputQueue: hostInputQueueEnabled(config),
                managedAccess: {
                  mode: config.managedAccessMode ?? "off",
                  resolver: {
                    resolve: ({ accessTicket, clientId }) =>
                      hubRelationships.consumeAccessTicket({
                        accessTicket,
                        clientId,
                      }),
                    refresh: (leaseId) => hubRelationships.refreshAccessLease(leaseId),
                    requiresTickets: () => hubRelationships.requiresTickets(),
                  },
                },
              },
              workspaceAutoName,
              workspaceRuntimeStore,
              daemonAuth,
              speechService,
              terminalManager,
              {
                finalTimeoutMs: config.dictationFinalTimeoutMs,
              },
              daemonVersion,
              (intent) => {
                try {
                  config.onLifecycleIntent?.(intent);
                } catch (error) {
                  logger.error({ err: error, intent }, "Failed to handle daemon lifecycle intent");
                }
              },
              projectRegistry,
              workspaceRegistry,
              scheduleService,
              checkoutDiffManager,
              serviceProxy,
              scriptRuntimeStore,
              handleBranchChange,
              () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
              () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
              (hostname) => scriptHealthMonitor.getHealthForHostname(hostname),
              workspaceGitService,
              github,
              config.pushNotificationSender,
              providerSnapshotManager,
              {
                listen: formatListenTarget(boundListenTarget ?? listenTarget),
                worktreesRoot: config.worktreesRoot,
                get appBaseUrl() {
                  return appBaseUrl;
                },
                desktopManaged: config.desktopManaged === true,
                devicePairingEnabled: config.devicePairingEnabled,
                devices: createDeviceRuntimeAccess(deviceAuthority, () => wsServer),
                localWeb: localCliEntrypoint()
                  ? (action) => controlHostLocalWeb(config.clisbotHome, action)
                  : undefined,
                startLocalHub:
                  config.devicePairingEnabled && localCliEntrypoint()
                    ? (options) => startHostLocalHub(config.clisbotHome, options)
                    : undefined,
                hostTailscale:
                  config.devicePairingEnabled && localCliEntrypoint()
                    ? {
                        read: () => readHostTailscale(config.clisbotHome),
                        setUp: (options) => setUpHostTailscale(config.clisbotHome, options),
                      }
                    : undefined,
                getRelayConfig: () => ({
                  ...(relayRuntime?.getConfig() ?? {
                    enabled: daemonConfigStore.get().relay?.enabled ?? relayEnabled,
                    endpoint: relayEndpoint,
                    publicEndpoint: relayPublicEndpoint,
                    useTls: relayUseTls,
                    publicUseTls: relayPublicUseTls,
                  }),
                  requireProtectedSecurity:
                    daemonConfigStore.get().relay?.requireProtectedSecurity === true,
                }),
              },
              serviceProxyPublicBaseUrl,
              browserToolsBroker,
              hubRelationships,
              workspaceSetupRuntime,
              pluginRuntime,
              orchestrationSkills,
              workspaceLabelService,
              botService ?? undefined,
              chatService,
              connectors.service ?? undefined,
              workspaceArchiveOperations,
            );
            pluginRuntime.bindClisbotSessionHost(wsServer);
            const timelineViewers = wsServer;
            agentManager.setAgentTimelineViewedProbe((agentId) =>
              timelineViewers
                .listSessions()
                .some((session) => session.isViewingAgentTimeline(agentId)),
            );
            await pluginRuntime.start();
            providerSnapshotManager.settlePluginProviders();
            restartRecovery.resumePending();
            await finishSubscriptions.start();
            await changeRequestWatches.start();
            wsServer.beginAcceptingConnections();
            const relaySecurityLogger = logger.child({ module: "relay-security" });
            relayRuntime = createRelayRuntime({
              config: {
                enabled: relayEnabled,
                endpoint: relayEndpoint,
                publicEndpoint: relayPublicEndpoint,
                useTls: relayUseTls,
                publicUseTls: relayPublicUseTls,
              },
              logger,
              attachSocket: (ws, metadata) =>
                admitSecuredRelaySocket(
                  ws,
                  {
                    daemonKeyPair: daemonKeyPair.keyPair,
                    logger: relaySecurityLogger,
                    requireProtectedMode: () =>
                      daemonConfigStore.get().relay?.requireProtectedSecurity === true,
                  },
                  async (secured) => {
                    if (!wsServer) throw new Error("WebSocket server is not ready");
                    await wsServer.attachExternalSocket(secured.socket, {
                      ...metadata,
                      transport: "relay",
                      securityMode: secured.securityMode,
                      encrypted: true,
                    });
                  },
                ),
              serverId,
            });
            daemonConfigStore.onFieldChange("relay.enabled", (value) => {
              relayRuntime?.setEnabled(value === true);
              void hubRelationships.publishConnectionOffer().catch((error: unknown) => {
                logger.warn({ err: error }, "Failed to replace Hub Connection Offer");
              });
            });
            daemonConfigStore.onFieldChange("relay.requireProtectedSecurity", () => {
              void hubRelationships.publishConnectionOffer().catch((error: unknown) => {
                logger.warn(
                  { err: error },
                  "Failed to replace Hub Connection Offer after endpoint security change",
                );
              });
            });
            daemonConfigStore.onFieldChange("managedAccess.mode", () => {
              void hubRelationships.publishConnectionOffer().catch((error: unknown) => {
                logger.warn(
                  { err: error },
                  "Failed to replace Hub Connection Offer after managed access change",
                );
              });
            });
            await hubRelationships.start();
          };

          logAndResolve().then(resolve, reject);
        };
        httpServer.once("error", onError);
        httpServer.once("listening", onListening);

        if (listenTarget.type === "tcp") {
          httpServer.listen(listenTarget.port, listenTarget.host);
        } else {
          if (listenTarget.type === "socket" && existsSync(listenTarget.path)) {
            unlinkSync(listenTarget.path);
          }
          httpServer.listen(listenTarget.path);
        }
      });

      // Start speech service after listening so synchronous Sherpa native
      // model loading doesn't block the server from accepting connections.
      speechService.start();
      scriptHealthMonitor.start();
      void deferredAuthorshipProbes?.drain((agentId, probe) =>
        sessionStorage.timelineStorage.exclusive(agentId, probe),
      );
    } catch (error) {
      stopHubProjectPublishing();
      localCredential = null;
      await deleteLocalCredential(config.clisbotHome);
      unsubscribePluginProviders();
      unsubscribePluginSessionChanges();
      await pluginRuntime.stopAllPlugins().catch(() => undefined);
      await serviceProxy.stopStandalone().catch(() => undefined);
      await agentProviderRuntime.shutdown().catch(() => undefined);
      if (mainStarted) {
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
      throw error;
    }
  };

  const stop = async (options?: { keepTerminals?: boolean }) => {
    const keepTerminals = options?.keepTerminals === true;
    let terminalShutdownError: unknown = null;
    await stopSessionFileMaintenance();
    stopHubProjectPublishing();
    localCredential = null;
    await deleteLocalCredential(config.clisbotHome);
    // Stop tracking plugin provider registrations before anything tears plugins
    // down, so plugin shutdown cannot withdraw a provider from under an agent
    // that is still open. Plugins themselves stop after agent closure below.
    unsubscribePluginProviders();
    deferredAuthorshipProbes?.stop();
    unsubscribePluginSessionChanges();
    await hubRelationships.stop();
    workspaceReconciliation.dispose();
    scriptHealthMonitor.stop();
    unsubscribeIdleRuntimeCleanup();
    unsubscribeAgentResidency();
    await idleRuntimeCleanup.close();
    // Freeze both ingress and registration before taking the agent closure snapshot.
    wsServer?.prepareForShutdown();
    await changeRequestWatches.close();
    await finishSubscriptions.close();
    await wsServer?.agentMessages.close();
    agentManager.prepareForShutdown();
    await restartRecovery.captureRunningAgents();
    await closeAllAgents(logger, agentManager);
    await withTimeout({
      promise: pluginRuntime.drainEvents(),
      timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
      label: "drain plugin lifecycle events",
    }).catch((error) => logger.warn({ err: error }, "Plugin lifecycle events did not finish"));
    let shutdownFlushTimedOut = false;
    await withTimeout({
      promise: agentManager.flushForShutdown(),
      timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
      label: "flush agent shutdown tasks",
    }).catch((error) => {
      shutdownFlushTimedOut = true;
      logger.warn({ err: error }, "Agent shutdown tasks did not finish before provider shutdown");
    });
    detachAgentStoragePersistence();
    await agentStorage.flush().catch(() => undefined);
    await agentProviderRuntime.shutdown();
    if (shutdownFlushTimedOut) {
      await withTimeout({
        promise: agentManager.flushForShutdown(),
        timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
        label: "flush agent shutdown tasks after provider shutdown",
      }).catch((error) =>
        logger.warn({ err: error }, "Agent shutdown tasks did not finish after provider shutdown"),
      );
      await agentStorage.flush().catch(() => undefined);
    }
    await pluginRuntime.stopAllPlugins();
    try {
      if (keepTerminals) {
        await terminalManager.detach();
        logger.info("Terminals left running for the next daemon");
      } else {
        await terminalManager.closeTerminals();
      }
    } catch (error) {
      // Finish the rest of the shutdown, then report it: the supervisor and `daemon stop`
      // retry the cleanup from the record the reaper kept.
      terminalShutdownError = error;
      logger.error({ err: error }, "Terminal shutdown failed");
    }
    await speechService.stop();
    await chatRuntime.stop();
    await scheduleService.stop().catch(() => undefined);
    await connectors.stop();
    await relayRuntime?.stop().catch(() => undefined);
    if (wsServer) {
      await wsServer.close();
    }
    forgeResolver.dispose();
    await serviceProxy.stopStandalone();
    // Force-drop remaining sockets so httpServer.close() resolves promptly.
    // We've already closed wsServer (which sent ws-layer close frames) and
    // stopped every other service, so anything still attached is a TCP
    // socket whose higher-level shutdown hasn't fully released it (e.g.
    // upgraded WS sockets in the closing handshake, or HTTP keep-alive
    // sockets in CLOSE_WAIT). closeIdleConnections() does not catch
    // upgraded sockets, so we use closeAllConnections() here.
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
    // Clean up socket files
    if (listenTarget.type === "socket" && existsSync(listenTarget.path)) {
      unlinkSync(listenTarget.path);
    }
    if (terminalShutdownError) {
      throw terminalShutdownError;
    }
  };

  scheduleSavedLocalServices(config.clisbotHome, logger);

  return {
    config,
    agentManager,
    agentStorage,
    terminalManager,
    serviceProxy,
    scriptRuntimeStore,
    browserToolsBroker,
    start,
    stop,
    getListenTarget: () => boundListenTarget,
    getServerId: () => serverId,
  };
}

/** Warm records are probed now; cold ones wait for their first history open or the drain. */
async function recoverAuthorshipAtStartup(
  logger: Logger,
  agentStorage: AgentStorage,
  sessionStorage: { durable: boolean; timelineStorage: FileAgentTimelineStore },
  agentManager: AgentManager,
): Promise<DeferredAuthorshipProbes | null> {
  if (!sessionStorage.durable) return null;
  const coldStorage = agentStorage.coldStorage;
  const startedAt = Date.now();
  const probes = await recoverStoredSessionAuthorship(
    agentStorage,
    sessionStorage.timelineStorage,
    agentManager,
    coldStorage && {
      isCold: (record) => isColdAgentRecord(record, coldStorage, startedAt),
      logger,
    },
  );
  if (probes)
    logger.info({ deferred: probes.size }, "Cold agent records deferred their authorship probe");
  return probes;
}

/**
 * Closing an agent asks its provider to close the session and waits for the
 * answer. A provider that never answers must not hold the daemon open, so a
 * close that outlives this deadline is abandoned; `agentProviderRuntime`
 * shutdown runs next and rejects the request that was still pending.
 */
const AGENT_CLOSE_TIMEOUT_MS = 5_000;

async function closeAllAgents(logger: Logger, agentManager: AgentManager): Promise<void> {
  const agents = agentManager.listAgents({ includeInternal: true });
  await Promise.all(
    agents.map(async (agent) => {
      try {
        await withTimeout({
          promise: agentManager.closeAgent(agent.id),
          timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
          label: `close agent ${agent.id}`,
        });
      } catch (err) {
        logger.error({ err, agentId: agent.id }, "Failed to close agent");
      }
    }),
  );
}

function scheduleSavedLocalServices(home: string, logger: Pick<Logger, "warn">): void {
  if (!localCliEntrypoint()) return;
  const timer = setTimeout(() => {
    void resumeHostLocalServices(home).catch((error: unknown) =>
      logger.warn({ err: error }, "Saved local services could not resume"),
    );
  }, 1000);
  timer.unref();
}

/**
 * `agents.residency`, applied live: the certified-idle close window, the idle
 * runtime collector's window and the resident-runtime cap. An unset field is
 * its default; `agents.closeIdleSessionsAfterMs` stays the close window's
 * default until `idleCloseMinutes` is set.
 */
export function connectAgentResidencyConfig(
  store: DaemonConfigStore,
  owners: {
    agentManager: Pick<AgentManager, "setResidency">;
    idleRuntimeCleanup: Pick<ReturnType<typeof createIdleRuntimeCleanup>, "setIdlePeriodMs">;
    legacyIdleCloseMs: number | undefined;
  },
): () => void {
  const apply = (value: unknown) => {
    const residency = AgentResidencyConfigSchema.optional().parse(value) ?? {};
    owners.agentManager.setResidency({
      idleCloseMs:
        residency.idleCloseMinutes !== undefined
          ? residency.idleCloseMinutes * 60_000
          : (owners.legacyIdleCloseMs ?? 0),
      maxResidentRuntimes: residency.maxResidentRuntimes,
    });
    owners.idleRuntimeCleanup.setIdlePeriodMs(
      residency.idleRuntimeCleanupMinutes !== undefined
        ? residency.idleRuntimeCleanupMinutes * 60_000
        : DEFAULT_IDLE_RUNTIME_PERIOD_MS,
    );
  };
  apply(store.get().residency);
  return store.onFieldChange("residency", apply);
}

export function connectIdleRuntimeCleanupConfig(
  store: DaemonConfigStore,
  cleanup: Pick<ReturnType<typeof createIdleRuntimeCleanup>, "setEnabled">,
): () => void {
  cleanup.setEnabled(store.get().idleRuntimeCleanup !== false);
  return store.onFieldChange("idleRuntimeCleanup", (value) => cleanup.setEnabled(value !== false));
}
