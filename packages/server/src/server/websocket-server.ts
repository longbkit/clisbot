import { AgentInputQueues } from "./input-queue/agent-runtime.js";
import { QuickStartStore } from "./quick-starts/store.js";
import { quickChatsRoot } from "./quick-chats/quick-chat-folders.js";
import {
  isDefinitiveAdmissionDenial,
  MANAGED_ACCESS_REBIND_CLOSE_CODE,
  MANAGED_ACCESS_REBIND_REASON,
  MANAGED_ACCESS_UNAVAILABLE_CLOSE_CODE,
  MANAGED_ACCESS_UNAVAILABLE_REASON,
  MANAGED_SESSION_SUPERSEDED_CLOSE_CODE,
  MANAGED_SESSION_SUPERSEDED_REASON,
} from "@clisbot/protocol/managed-access";
import type { SessionActor } from "@clisbot/protocol/session-authorship";
import {
  ChunkedTransport,
  ChunkedTransportProtocolError,
} from "@clisbot/protocol/chunked-transport";
import { type WorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import {
  createAgentMessageDelivery,
  type AgentMessageDelivery,
} from "./agent/agent-messages/index.js";
import {
  sendPreparedPromptToAgent,
  waitForAgentRunStartWithTimeout,
} from "./agent/agent-prompt.js";
import { createToolHosts } from "./agent/host-operations/index.js";
import { HOST_ROUTE_OPCODE } from "@clisbot/protocol/binary-frames/index";
import { DaemonLinkEndpoint, VirtualHostSocket } from "./connected-hosts/index.js";
import { ConnectedHosts } from "./connected-hosts/index.js";
import { stat } from "node:fs/promises";
import {
  createWorkspaceBaseBranchService,
  type WorkspaceBaseBranchService,
} from "./session/workspace-base-branch/service.js";
import type { CreationSnapshot } from "@clisbot/protocol/messages";
import { CreationService } from "./creation/index.js";
import { MessageReceipts } from "./message-receipts/index.js";
import { WebSocket, WebSocketServer } from "ws";
import type { IncomingMessage, Server as HTTPServer } from "http";
import type { Duplex } from "node:stream";
import { isAbsolute, join, relative, resolve as resolvePath } from "path";
import { getHostName } from "./host-name.js";
import { randomUUID } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { AgentManager, AgentMetricsSnapshot } from "./agent/agent-manager.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import type pino from "pino";
import type { ProjectRegistry, WorkspaceRegistry } from "./workspace-registry.js";
import type { ProjectUpdate } from "./workspace-reconciliation-service.js";
import type { ScheduleService } from "./schedule/service.js";
import type { CheckoutDiffManager, CheckoutDiffMetrics } from "./checkout-diff-manager.js";
import {
  toWireDaemonConfig,
  type DaemonConfigStore,
  type MutableDaemonConfig,
} from "./daemon-config-store.js";
import {
  type ServerInfoStatusPayload,
  type ScriptStatusUpdateMessage,
  type SessionOutboundMessage,
  type WSHelloMessage,
  type WSInboundMessage,
  WSInboundMessageSchema,
  type ServerCapabilityState,
  type ServerCapabilities,
  type WSOutboundMessage,
  wrapSessionMessage,
} from "./messages.js";
import { asUint8Array, decodeBinaryFrame } from "@clisbot/protocol/binary-frames/index";
import type { TerminalActivity } from "@clisbot/protocol/terminal-activity";
import { MAX_WEBSOCKET_MESSAGE_BYTES } from "@clisbot/protocol/websocket-message-limit";
import type { HostnamesConfig } from "./hostnames.js";
import { isHostnameAllowed } from "./hostnames.js";
import {
  Session,
  type SessionLifecycleIntent,
  type SessionOptions,
  type SessionRuntimeMetrics,
} from "./session.js";
import type { HubRelationshipManagement } from "./hub/relationship-controller.js";
import { WorkspaceSetupObservation } from "./workspace-setup-observation.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import { WorkspaceArchiveOperations } from "./workspace-archive-operations.js";

function resolveWorkspaceArchiveOperations(
  operations: WorkspaceArchiveOperations | undefined,
): WorkspaceArchiveOperations {
  return operations ?? new WorkspaceArchiveOperations();
}
import type { HubExecutionAgents } from "./hub/daemon-executions.js";
import type { AgentProvider } from "./agent/agent-sdk-types.js";
import { ProviderSnapshotManager } from "./agent/provider-snapshot-manager.js";
import { attachMutableProviderConfigOwner } from "./agent/mutable-provider-config-owner.js";
import type {
  WorkspaceGitRuntimeSnapshot,
  WorkspaceGitService,
  WorkspaceGitServiceMetrics,
} from "./workspace-git-service.js";
import type { GitCommandRuntimeMetricsSnapshot } from "../utils/git-command-runtime-metrics.js";
import { snapshotGitCommandRuntimeMetrics } from "../utils/run-git-command.js";
import { createPluginClientId, isPluginClientId } from "./plugins/plugin-session-identity.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import { deriveProjectSlug } from "./workspace-git-metadata.js";
import {
  createPushNotifications,
  type PushNotifications,
  type LeaseConfirmation,
  type PushNotificationSender,
} from "./push/index.js";
import type { ScriptHealthState } from "./script-health-monitor.js";
import type { ServiceProxySubsystem } from "./service-proxy.js";
import type { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import type { SpeechReadinessSnapshot, SpeechService } from "./speech/speech-runtime.js";
import type { VoiceCallerContext, VoiceSpeakHandler } from "./voice-types.js";
import {
  agentNotificationEvidence,
  allowsAgentNotification,
  allowsTerminalNotification,
  planAttentionAudience,
  type AttentionAudiencePlan,
  type AttentionClient,
} from "./push/attention-audience.js";
import { terminalLaunchOf } from "./managed-access/terminal-launches.js";
import { NotificationFollowStore } from "./push/follow-store.js";
import { LeaseVerifier } from "./push/lease-verifier.js";
import { HubLeaseRefusedError } from "./hub/relationship-remote.js";
import { notificationReaderKey } from "@clisbot/protocol/notification-audience";
import {
  isPushEligibleAttentionReason,
  type ClientPresenceState,
} from "./agent-attention-policy.js";
import {
  buildAgentAttentionNotificationPayload,
  findLatestPermissionRequest,
} from "@clisbot/protocol/agent-attention-notification";
import { createGitHubService } from "../services/github-service.js";
import type { ForgeService } from "../services/forge-service.js";
import {
  extractHttpBearerToken,
  extractWsBearerProtocol,
  extractWsBearerToken,
  isBearerTokenValidAsync,
  type DaemonAuthConfig,
} from "./auth.js";
import { resolveSessionAdmission } from "./session-admission-auth.js";
import {
  buildDeviceAccessServerFeatures,
  getHubLocalStartStatus,
} from "./device-access/server-features.js";
import { attachEncryptedSocket } from "./relay-transport.js";
import {
  WebSocketRuntimeMetricsWindow,
  type WebSocketRuntimeCounters,
  type WebSocketRuntimeDiagnosticSnapshot,
} from "./websocket/runtime-metrics.js";
import { getProcessMemoryDiagnostics, getProcessUptimeSeconds } from "./process-diagnostics.js";
import {
  CLIENT_SHUTDOWN_RPC_REASON,
  normalizeClientRestartRpcReason,
} from "./lifecycle-reasons.js";
import { CLIENT_CAPS } from "@clisbot/protocol/client-capabilities";

import type { SecurityMode } from "@clisbot/relay/e2ee";
import type { BrowserToolsBroker } from "./browser-tools/broker.js";
import type { DaemonRuntimeConfig } from "./session/daemon/daemon-session.js";
import { DirectorySyncService } from "./directory-sync/index.js";
import {
  OWNER_PERMISSIONS,
  SessionAuthorization,
  type DaemonPermission,
} from "./authorization/index.js";
import { grantAllowsTerminalLaunch } from "./managed-access/terminal-access.js";
import type { WorkspaceLabelService } from "./workspace-labels/index.js";
import type { ChatService } from "./chats/chat-service.js";
import type { BotService } from "./bots/index.js";
import type { ConnectorService } from "./connectors/connector-service.js";
import {
  APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS,
  ApplicationSocketLease,
  MAX_PHYSICAL_SOCKET_BUFFERED_BYTES,
  outboundFrameByteLength,
  physicalSocketHasCapacity,
  sendBoundedPhysicalFrameAndWait,
  sendBoundedPhysicalFrame,
} from "./websocket/physical-socket.js";
import type {
  ManagedAccessAdmission,
  ManagedAccessAdmissionResolver,
  ManagedAccessMode,
  ProjectAuthorization,
  ProjectPrivilege,
  SessionResourceAuthorization,
} from "./managed-access/types.js";

const WS_CLOSE_DAEMON_AUTH_FAILED = 4401;

export interface ExternalSocketMetadata {
  transport: "direct" | "relay" | "hub";
  encrypted?: boolean;
  externalSessionKey?: string;
  relayConnectionId?: string;
  /** Negotiated endpoint security for relay-carried sockets. */
  securityMode?: SecurityMode;
  hubDaemonId?: string;
}

export interface SessionAdmission {
  localOperator?: boolean;
  deviceCredential?: { backendId: string; credentialId: string };
  actor?: SessionActor;
  principalId: string;
  permissions: readonly DaemonPermission[];
  projects?: ReadonlyMap<string, ProjectAuthorization>;
  daemonPrivileges?: ReadonlySet<ProjectPrivilege>;
  resourceMode?: "daemon" | "projects";
  leaseId?: string;
  leaseExpiresAt?: number;
  hubExecutionAgents?: HubExecutionAgents;
}

interface PendingConnection {
  encrypted: boolean;
  connectionLogger: pino.Logger;
  helloTimeout: ReturnType<typeof setTimeout> | null;
  identity: WebSocketConnectionIdentity;
  admission: SessionAdmission | null;
  authenticating: boolean;
}

interface WebSocketConnectionIdentity {
  connectionId: string;
  transport: "direct" | "relay" | "hub";
  peer: "loopback" | "local_ipc" | "external";
  browserOrigin: boolean;
  host?: string;
  origin?: string;
  userAgent?: string;
  remoteAddress?: string;
  relayConnectionId?: string;
  securityMode?: SecurityMode;
  hubDaemonId?: string;
  clientId?: string;
  sessionId?: string;
  appVersion?: string;
}

interface WebSocketServerConfig {
  encryptedDirectKey?: import("@clisbot/relay/e2ee").KeyPair;
  shouldHandleUpgrade?: (request: IncomingMessage) => boolean;
  allowedOrigins?: Set<string>;
  hostnames?: HostnamesConfig;
  getAllowedOrigins?: () => Set<string>;
  getHostnames?: () => HostnamesConfig | undefined;
  daemonStatusRpc?: boolean;
  hostInputQueue?: boolean;
  relayConfig?: boolean;
  startPaused?: boolean;
  managedAccess?: {
    mode: ManagedAccessMode;
    resolver?: ManagedAccessAdmissionResolver;
  };
}

function resolveManagedAccessConfig(
  configured: WebSocketServerConfig["managedAccess"],
): NonNullable<WebSocketServerConfig["managedAccess"]> {
  const managedAccess = configured ?? { mode: "off" as const };
  if (managedAccess.mode === "external" && managedAccess.resolver === undefined) {
    throw new Error("Managed access external mode requires an admission resolver");
  }
  return managedAccess;
}

type WebSocketRuntimeMetrics = SessionRuntimeMetrics & CheckoutDiffMetrics;
interface GitRuntimeMetrics {
  commands: GitCommandRuntimeMetricsSnapshot;
  workspaceService: WorkspaceGitServiceMetrics;
}
type WebSocketRuntimeDiagnosticPayload = WebSocketRuntimeDiagnosticSnapshot<
  WebSocketRuntimeMetrics,
  AgentMetricsSnapshot,
  GitRuntimeMetrics
>;
type WebSocketRuntimeMetricsLogPayload = Omit<WebSocketRuntimeDiagnosticPayload, "collectedAt">;

type TerminalAttentionReason = "finished" | "needs_input";

function resolveTerminalAttentionReason(input: {
  attentionReason?: TerminalActivity["attentionReason"];
  previousState: "working" | "idle" | "attention" | null;
  state: "working" | "idle" | "attention" | null;
}): TerminalAttentionReason | null {
  if (input.attentionReason === "finished") return "finished";
  if (input.attentionReason === "needs_input") return "needs_input";
  if (input.state === "attention") return "needs_input";
  if (input.previousState === "working" && input.state === "idle") return "finished";
  return null;
}

function terminalAttentionTitle(reason: TerminalAttentionReason): string {
  return reason === "needs_input" ? "Terminal needs input" : "Terminal finished";
}

function createFallbackWorkspaceGitSnapshot(cwd: string): WorkspaceGitRuntimeSnapshot {
  return {
    cwd,
    git: {
      isGit: false,
      repoRoot: null,
      mainRepoRoot: null,
      currentBranch: null,
      remoteUrl: null,
      isClisbotOwnedWorktree: false,
      isDirty: null,
      baseRef: null,
      aheadBehind: null,
      upstreamRef: null,
      aheadOfOrigin: null,
      behindOfOrigin: null,
      upstreamState: "none",
      hasRemote: false,
      firstPushRemote: null,
      diffStat: null,
    },
    forge: {
      featuresEnabled: false,
      authState: "no_remote",
      pullRequest: null,
      error: null,
    },
  };
}

function createFallbackWorkspaceGitService(): WorkspaceGitService {
  return {
    registerWorkspace: () => ({
      unsubscribe: () => {},
    }),
    onSnapshotUpdated: () => ({
      unsubscribe: () => {},
    }),
    getCheckout: async (cwd: string) => ({
      cwd,
      isGit: false,
      currentBranch: null,
      remoteUrl: null,
      worktreeRoot: null,
      isClisbotOwnedWorktree: false,
      mainRepoRoot: null,
    }),
    getSnapshot: async (cwd: string) => createFallbackWorkspaceGitSnapshot(cwd),
    resolveForge: async () => null,
    getCheckoutDiff: async () => ({ diff: "" }),
    validateBranchRef: async () => ({ kind: "not-found" }),
    hasLocalBranch: async () => false,
    suggestBranchesForCwd: async () => [],
    listStashes: async () => [],
    listWorktrees: async () => [],
    invalidateWorktrees: () => {},
    getProjectSlug: async (cwd: string) => {
      const snapshot = createFallbackWorkspaceGitSnapshot(cwd);
      return deriveProjectSlug(cwd, snapshot.git.isGit ? snapshot.git.remoteUrl : null);
    },
    resolveRepoRoot: async (cwd: string) => cwd,
    resolveDefaultBranch: async () => "main",
    resolveRepoRemoteUrl: async () => null,
    refresh: async () => {},
    requestWorkingTreeWatch: async () => ({
      repoRoot: null,
      unsubscribe: () => {},
    }),
    scheduleRefreshForCwd: () => {},
    onWorkspaceStateMayHaveChanged: () => {},
    invalidateForge: () => {},
    getMetrics: () => ({
      workspaceTargetCount: 0,
      workspaceListenerCount: 0,
      repositoryTargetCount: 0,
      repositoryWorkspaceLinkCount: 0,
      workingTreeWatchTargetCount: 0,
      workingTreeWatchListenerCount: 0,
      workspaceObservationSetupInFlightCount: 0,
      workingTreeWatchSetupInFlightCount: 0,
      workspaceRefreshInFlightCount: 0,
      workspaceRefreshQueuedCount: 0,
      workspaceRefreshAdmissionActiveCount: 0,
      workspaceRefreshAdmissionPendingCount: 0,
      workspaceObservationSetupAdmissionActiveCount: 0,
      workspaceObservationSetupAdmissionPendingCount: 0,
      fetchInFlightCount: 0,
      snapshotUpdatedListenerCount: 0,
      watcherErrorCallbackCount: 0,
      fileObserver: {
        activeObservationCount: 0,
        nativeHandleCount: 0,
        nativeTrackedFileCount: 0,
        pendingEventCount: 0,
        pendingReconciliationWorkCount: 0,
        pendingClassificationCount: 0,
        reconciliationInFlightCount: 0,
        reconciliationCount: 0,
        scopedReconciliationCount: 0,
        fullReconciliationCount: 0,
        reconciliationFailureCount: 0,
        observerFailureCount: 0,
        directoryLimitFailureCount: 0,
        nativeEventCount: 0,
        nativeChangeEventCount: 0,
        nativeRenameEventCount: 0,
        nativePathlessEventCount: 0,
        nativeClassificationCount: 0,
        nativeShallowScanCount: 0,
        lastReconciliationDurationMs: 0,
        maxReconciliationDurationMs: 0,
      },
    }),
    dispose: async () => {},
  };
}

function createNoopProjectRegistry(): ProjectRegistry {
  return {
    initialize: async () => {},
    existsOnDisk: async () => true,
    list: async () => [],
    get: async () => null,
    getOrCreateActiveByRoot: async (input) => ({
      projectId: "prj_noop",
      rootPath: input.rootPath,
      kind: input.kind,
      displayName: input.displayName,
      projectKey: input.projectKey ?? null,
      customName: null,
      customIconRevision: null,
      createdAt: input.timestamp,
      updatedAt: input.timestamp,
      archivedAt: null,
    }),
    upsert: async () => {},
    update: async () => null,
    archive: async () => {},
    remove: async () => {},
  };
}

function createNoopWorkspaceRegistry(): WorkspaceRegistry {
  return {
    initialize: async () => {},
    existsOnDisk: async () => true,
    listAll: async () => [],
    listActive: async () => [],
    get: async () => null,
    update: async () => null,
    upsert: async () => {},
    archive: async () => false,
    remove: async () => {},
  };
}

function toServerCapabilityState(params: {
  state: SpeechReadinessSnapshot["dictation"];
  reason: string;
}): ServerCapabilityState {
  const { state, reason } = params;
  return {
    enabled: state.enabled,
    reason,
  };
}

function resolveCapabilityReason(params: {
  state: SpeechReadinessSnapshot["dictation"];
  readiness: SpeechReadinessSnapshot;
}): string {
  const { state, readiness } = params;
  if (state.available) {
    return "";
  }

  if (readiness.voiceFeature.reasonCode === "model_download_in_progress") {
    const baseMessage = readiness.voiceFeature.message.trim();
    if (baseMessage.includes("Try again in a few minutes")) {
      return baseMessage;
    }
    return `${baseMessage} Try again in a few minutes.`;
  }

  return state.message;
}

function buildServerCapabilities(params: {
  readiness: SpeechReadinessSnapshot | null;
}): ServerCapabilities | undefined {
  const readiness = params.readiness;
  if (!readiness) {
    return undefined;
  }
  return {
    voice: {
      dictation: toServerCapabilityState({
        state: readiness.dictation,
        reason: resolveCapabilityReason({
          state: readiness.dictation,
          readiness,
        }),
      }),
      voice: toServerCapabilityState({
        state: readiness.realtimeVoice,
        reason: resolveCapabilityReason({
          state: readiness.realtimeVoice,
          readiness,
        }),
      }),
    },
  };
}

function areServerCapabilitiesEqual(
  current: ServerCapabilities | undefined,
  next: ServerCapabilities | undefined,
): boolean {
  return JSON.stringify(current ?? null) === JSON.stringify(next ?? null);
}

function bufferFromWsData(data: Buffer | ArrayBuffer | Buffer[] | string): Buffer {
  if (typeof data === "string") return Buffer.from(data, "utf8");
  if (Array.isArray(data)) {
    return Buffer.concat(
      data.map((item) => (Buffer.isBuffer(item) ? item : Buffer.from(item as ArrayBuffer))),
    );
  }
  if (Buffer.isBuffer(data)) return data;
  return Buffer.from(data);
}

function managedAuthoritySignature(
  admission: Pick<
    SessionAdmission,
    "permissions" | "projects" | "daemonPrivileges" | "resourceMode"
  >,
): string {
  const projects = [...(admission.projects?.entries() ?? [])]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([projectId, authorization]) => ({
      projectId,
      privileges: [...authorization.privileges].sort(),
      agentConfigurations: authorization.agentConfigurations
        .map((configuration) => ({
          providerId: configuration.providerId,
          modelIds: configuration.modelIds === "*" ? "*" : [...configuration.modelIds].sort(),
          thinkingOptionIds:
            configuration.thinkingOptionIds === "*"
              ? "*"
              : [...configuration.thinkingOptionIds].sort(),
        }))
        .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    }));
  return JSON.stringify({
    permissions: [...admission.permissions].sort(),
    resourceMode: admission.resourceMode ?? "daemon",
    projects,
    daemonPrivileges: [...(admission.daemonPrivileges ?? [])].sort(),
  });
}

/**
 * A second live window of the same client, admitted with the same authority, joins the session as
 * one more socket, as ordinary sessions do. Replacing it instead closes the other window, which
 * reconnects and replaces this one in turn.
 */
function sharesLiveManagedSession(
  existing: SessionConnection,
  pending: Pick<PendingConnection, "admission">,
): boolean {
  return (
    existing.sockets.size > 0 &&
    existing.managedAuthoritySignature !== null &&
    pending.admission !== null &&
    existing.managedAuthoritySignature === managedAuthoritySignature(pending.admission)
  );
}

export interface WebSocketLike {
  maxFrameBytes?: number;
  supportsConcurrentWrites?: boolean;
  readyState: number;
  bufferedAmount?: number;
  send: (
    data: string | Uint8Array | ArrayBuffer,
    callback?: (error?: Error) => void,
  ) => void | Promise<void>;
  close: (code?: number, reason?: string) => void;
  terminate?: () => void;
  on: (event: "message" | "close" | "error", listener: (...args: unknown[]) => void) => void;
  once: (event: "close" | "error", listener: (...args: unknown[]) => void) => void;
}

interface SessionConnectionBase {
  deviceCredentialId: string | null;
  hubExecutionAgents?: HubExecutionAgents;
  permissionCeiling?: readonly DaemonPermission[];
  session: Session;
  principalId: string;
  sessionKey: string;
  clientId: string;
  appVersion: string | null;
  clientCapabilities: Record<string, unknown> | null;
  connectionLogger: pino.Logger;
  sockets: Set<WebSocketLike>;
  managedLeaseId: string | null;
  managedAuthoritySignature: string | null;
  managedLeaseExpiryTimeout: ReturnType<typeof setTimeout> | null;
  managedLeaseRefreshTimeout: ReturnType<typeof setTimeout> | null;
  /** The last lease refresh could not reach the Hub (network, timeout, 5xx), as opposed to a denial. */
  managedLeaseRefreshUnreachable: boolean;
  requiresManagedAccessInExternalMode: boolean;
}

interface ReconnectableSessionConnection extends SessionConnectionBase {
  lifecycle: "reconnectable";
  externalDisconnectCleanupTimeout: ReturnType<typeof setTimeout> | null;
}

interface PluginSessionConnection extends SessionConnectionBase {
  lifecycle: "ephemeral-plugin";
  pluginId: string;
}

type SessionConnection = ReconnectableSessionConnection | PluginSessionConnection;

interface SocketSessionOptions {
  localHubOperator?: boolean;
  accountActor?: SessionActor;
  /** The paired device this connection was admitted with. */
  pushDeviceId?: string;
  sourceId?: string;
  clientId: string;
  appVersion: string | null;
  clientCapabilities: Record<string, unknown> | null;
  permissions: readonly DaemonPermission[];
  resourceAuthorization?: SessionResourceAuthorization;
  connectionLogger: pino.Logger;
  onMessage: (message: SessionOutboundMessage) => void;
  onMessageToSource?: (source: object, message: SessionOutboundMessage) => void | Promise<void>;
  onBinaryMessage?: (frame: Uint8Array) => void;
  onBinaryMessageToSource?: (source: object, frame: Uint8Array) => Promise<void>;
  getTransportBufferedAmount?: (source?: object) => number | null;
  onLifecycleIntent?: (intent: SessionLifecycleIntent) => void;
  hubExecutionAgents?: HubExecutionAgents;
  hubRelationships?: HubRelationshipManagement;
}

interface ClosePhysicalSocketParams {
  ws: WebSocketLike;
  logMessage: string;
  logFields?: Record<string, unknown>;
}

const SLOW_REQUEST_THRESHOLD_MS = 500;
const EXTERNAL_SESSION_DISCONNECT_GRACE_MS = 90_000;
const HELLO_TIMEOUT_MS = 15_000;
const WS_CLOSE_HELLO_TIMEOUT = 4001;
const WS_CLOSE_INVALID_HELLO = 4002;
const WS_CLOSE_INCOMPATIBLE_PROTOCOL = 4003;
const WS_CLOSE_SERVER_SHUTDOWN = 1001;
const WS_CLOSE_MANAGED_ACCESS_REVOKED = 4403;
const WS_PROTOCOL_VERSION = 1;
const WS_RUNTIME_METRICS_FLUSH_MS = 30_000;
const OWNER_SESSION_ADMISSION: SessionAdmission = {
  principalId: "owner",
  permissions: OWNER_PERMISSIONS,
};

export class MissingDaemonVersionError extends Error {
  constructor() {
    super("VoiceAssistantWebSocketServer requires a non-empty daemonVersion.");
    this.name = "MissingDaemonVersionError";
  }
}

interface RequiredWebSocketServices {
  scheduleService: ScheduleService;
  checkoutDiffManager: CheckoutDiffManager;
}

function requireWebSocketServices(params: {
  scheduleService?: ScheduleService;
  checkoutDiffManager?: CheckoutDiffManager;
}): RequiredWebSocketServices {
  const { scheduleService, checkoutDiffManager } = params;
  if (!scheduleService) {
    throw new Error("VoiceAssistantWebSocketServer requires a schedule service.");
  }
  if (!checkoutDiffManager) {
    throw new Error("VoiceAssistantWebSocketServer requires a checkout diff manager.");
  }
  return { scheduleService, checkoutDiffManager };
}

/**
 * WebSocket server that only accepts sockets + parses/forwards messages to the session layer.
 */
export class VoiceAssistantWebSocketServer {
  private readonly logger: pino.Logger;
  private readonly wss: WebSocketServer;
  private readonly hostLinks = new Map<WebSocketLike, DaemonLinkEndpoint>();
  private readonly pendingConnections: Map<WebSocketLike, PendingConnection> = new Map();
  private readonly sessions: Map<WebSocketLike, SessionConnection> = new Map();
  private readonly socketIdentities: Map<WebSocketLike, WebSocketConnectionIdentity> = new Map();
  private readonly externalSessionsByKey: Map<string, ReconnectableSessionConnection> = new Map();
  private readonly pluginSocketIds = new WeakMap<WebSocketLike, string>();
  private readonly pluginSocketCleanup = new WeakMap<WebSocketLike, () => void>();
  private readonly serverId: string;
  private readonly daemonVersion: string;
  private readonly daemonRuntimeConfig: DaemonRuntimeConfig | undefined;
  private readonly agentManager: AgentManager;
  private readonly agentStorage: AgentStorage;
  private readonly messageReceipts: MessageReceipts;
  private readonly inputQueues: AgentInputQueues;
  readonly agentMessages: AgentMessageDelivery;
  private readonly creationService: CreationService;
  private readonly projectRegistry: ProjectRegistry;
  private readonly workspaceRegistry: WorkspaceRegistry;
  private readonly workspaceBaseBranch: WorkspaceBaseBranchService;
  private readonly workspaceLabelService: WorkspaceLabelService | null;
  private readonly scheduleService: ScheduleService;
  private readonly checkoutDiffManager: CheckoutDiffManager;
  private readonly github: ForgeService;
  private readonly workspaceGitService: WorkspaceGitService;
  private readonly workspaceAutoName: WorkspaceAutoName;
  private readonly downloadTokenStore: DownloadTokenStore;
  private readonly clisbotHome: string;
  private readonly quickStartStore: QuickStartStore;
  private readonly connectedHosts: ConnectedHosts;

  toolHosts() {
    return createToolHosts(this.connectedHosts);
  }
  private readonly passwordHash: string | undefined;
  private readonly credentialSource: DaemonAuthConfig | undefined;
  private readonly revokedDevicePrincipals = new Set<string>();
  private managedAccessGeneration = 0;
  private readonly worktreesRoot: string | undefined;
  private readonly daemonConfigStore: DaemonConfigStore;
  private readonly pushNotifications: PushNotifications;
  private readonly pushNotificationSender: PushNotificationSender;
  private readonly notificationFollows: NotificationFollowStore;
  // Per agent, the unread finish (by its attention timestamp) that a notification was delivered for.
  private readonly notifiedUnreadFinishAt = new Map<string, number>();
  private readonly mcpBaseUrl: string | null;
  private speech!: SpeechService | null;
  private terminalManager!: TerminalManager | null;
  private serviceProxy!: ServiceProxySubsystem | null;
  private scriptRuntimeStore!: WorkspaceScriptRuntimeStore | null;
  private getDaemonTcpPort!: (() => number | null) | null;
  private getDaemonTcpHost!: (() => string | null) | null;
  private serviceProxyPublicBaseUrl!: string | null;
  private resolveScriptHealth!: ((hostname: string) => ScriptHealthState | null) | null;
  private dictation!: {
    finalTimeoutMs?: number;
  } | null;
  private readonly voiceSpeakHandlers = new Map<string, VoiceSpeakHandler>();
  private readonly voiceCallerContexts = new Map<string, VoiceCallerContext>();
  private readonly workspaceSetupObservation = new WorkspaceSetupObservation();
  private readonly workspaceSetupRuntime: WorkspaceSetupRuntime;
  // One lane per workspace and per checkout across the daemon, so archive, undo, and restore
  // from any client or background caller coordinate through one boundary.
  private readonly workspaceArchiveOperations: WorkspaceArchiveOperations;
  private readonly providerSnapshotManager: ProviderSnapshotManager;
  private onLifecycleIntent!: ((intent: SessionLifecycleIntent) => void) | null;
  private onBranchChanged!:
    | ((workspaceId: string, oldBranch: string | null, newBranch: string | null) => void)
    | null;
  private serverCapabilities: ServerCapabilities | undefined;
  private readonly runtimeMetrics = new WebSocketRuntimeMetricsWindow();
  private lastRuntimeMetricsSnapshot: WebSocketRuntimeDiagnosticPayload | null = null;
  private runtimeMetricsInterval: ReturnType<typeof setInterval> | null = null;
  private applicationSocketLeaseInterval: ReturnType<typeof setInterval> | null = null;
  private readonly applicationSocketLease = new ApplicationSocketLease<WebSocketLike>();
  private eventLoopDelayMonitor: ReturnType<typeof monitorEventLoopDelay> | null = null;
  private unsubscribeSpeechReadiness: (() => void) | null = null;
  private unsubscribeDaemonConfigChange: (() => void) | null = null;
  private unsubscribeTerminalActivity: (() => void) | null = null;
  private readonly browserToolsBroker: BrowserToolsBroker | null;
  private readonly hubRelationships: HubRelationshipManagement | null;
  /** Bounded Hub requests confirming leases; notifications sent together share one per lease. */
  private readonly leaseVerifier = new LeaseVerifier<ManagedAccessAdmission>();
  private connectionLifecycle: "starting" | "accepting" | "stopping" = "accepting";
  private readonly advertiseDaemonStatusRpc: boolean;
  private readonly advertiseRelayConfig: boolean;
  private readonly directorySync = new DirectorySyncService();
  private readonly pluginRuntime: SessionOptions["pluginRuntime"];
  private readonly orchestrationSkills: SessionOptions["orchestrationSkills"];
  private managedAccess: NonNullable<WebSocketServerConfig["managedAccess"]>;

  private async validateCompletedCreation(snapshot: CreationSnapshot): Promise<void> {
    if (snapshot.workspace && snapshot.kind === "workspace") {
      const workspace = await this.workspaceRegistry.get(snapshot.workspace.id);
      if (!workspace) throw new Error("Previously created workspace no longer exists");
      const directory = await stat(workspace.cwd).catch(() => null);
      if (!directory?.isDirectory())
        throw Object.assign(new Error(`Directory not found: ${workspace.cwd}`), {
          code: "directory_not_found",
        });
    }
    if (
      snapshot.agentId &&
      !this.agentManager.getAgent(snapshot.agentId) &&
      !(await this.agentStorage.get(snapshot.agentId))
    ) {
      throw new Error("Previously created agent no longer exists");
    }
  }

  constructor(
    server: HTTPServer,
    logger: pino.Logger,
    serverId: string,
    agentManager: AgentManager,
    agentStorage: AgentStorage,
    downloadTokenStore: DownloadTokenStore,
    clisbotHome: string,
    daemonConfigStore: DaemonConfigStore,
    mcpBaseUrl: string | null,
    wsConfig: WebSocketServerConfig,
    workspaceAutoName: WorkspaceAutoName,
    private readonly workspaceRuntimeStore: WorkspaceRuntimeStore,
    auth?: DaemonAuthConfig,
    speech?: SpeechService | null,
    terminalManager?: TerminalManager | null,
    dictation?: {
      finalTimeoutMs?: number;
    },
    daemonVersion?: string,
    onLifecycleIntent?: (intent: SessionLifecycleIntent) => void,
    projectRegistry?: ProjectRegistry,
    workspaceRegistry?: WorkspaceRegistry,
    scheduleService?: ScheduleService,
    checkoutDiffManager?: CheckoutDiffManager,
    serviceProxy?: ServiceProxySubsystem | null,
    scriptRuntimeStore?: WorkspaceScriptRuntimeStore | null,
    onBranchChanged?: (
      workspaceId: string,
      oldBranch: string | null,
      newBranch: string | null,
    ) => void,
    getDaemonTcpPort?: () => number | null,
    getDaemonTcpHost?: () => string | null,
    resolveScriptHealth?: (hostname: string) => ScriptHealthState | null,
    workspaceGitService?: WorkspaceGitService,
    github?: ForgeService,
    pushNotificationSender?: PushNotificationSender,
    providerSnapshotManager?: ProviderSnapshotManager,
    daemonRuntimeConfig?: DaemonRuntimeConfig,
    serviceProxyPublicBaseUrl?: string | null,
    browserToolsBroker?: BrowserToolsBroker | null,
    hubRelationships?: HubRelationshipManagement | null,
    workspaceSetupRuntime: WorkspaceSetupRuntime = new WorkspaceSetupRuntime(),
    pluginRuntime?: SessionOptions["pluginRuntime"],
    orchestrationSkills?: SessionOptions["orchestrationSkills"],
    workspaceLabelService?: WorkspaceLabelService,
    private readonly botService?: BotService,
    private readonly chatService?: ChatService,
    private readonly connectorService?: ConnectorService,
    workspaceArchiveOperations?: WorkspaceArchiveOperations,
  ) {
    this.logger = logger.child({ module: "websocket-server" });
    this.workspaceSetupRuntime = workspaceSetupRuntime;
    this.workspaceArchiveOperations = resolveWorkspaceArchiveOperations(workspaceArchiveOperations);
    this.advertiseDaemonStatusRpc = wsConfig.daemonStatusRpc !== false;
    this.advertiseRelayConfig = wsConfig.relayConfig !== false;
    this.connectionLifecycle = wsConfig.startPaused === true ? "starting" : "accepting";
    this.serverId = serverId;
    if (typeof daemonVersion !== "string" || daemonVersion.trim().length === 0) {
      throw new MissingDaemonVersionError();
    }
    this.daemonVersion = daemonVersion.trim();
    this.credentialSource = auth;
    this.daemonRuntimeConfig = daemonRuntimeConfig;
    this.browserToolsBroker = browserToolsBroker ?? null;
    this.hubRelationships = hubRelationships ?? null;
    this.pluginRuntime = pluginRuntime;
    this.orchestrationSkills = orchestrationSkills;
    this.managedAccess = resolveManagedAccessConfig(wsConfig.managedAccess);
    this.agentManager = agentManager;
    this.agentStorage = agentStorage;
    this.agentMessages = createAgentMessageDelivery({
      tryRunOutOfBand: (request, onAccepted) =>
        agentManager.tryRunOutOfBand(
          request.recipientId,
          request.prompt,
          { clientMessageId: request.messageIds[0] },
          onAccepted,
        ),
      isRunning: (agentId) => agentManager.hasInFlightRun(agentId),
      canSteer: (agentId) => agentManager.canSteer(agentId),
      hasPendingPermission: (agentId) => agentManager.hasPendingPermissions(agentId),
      subscribe: (notify) =>
        agentManager.subscribe(
          (event) => {
            if (event.type === "agent_state") notify(event.agent.id);
          },
          { replayState: false },
        ),
      onStop: (notify) => agentManager.onStop(notify),
      dispatch: async (batch) => {
        const dispatch = await sendPreparedPromptToAgent({
          agentManager,
          agentStorage,
          agentId: batch.recipientId,
          prompt: batch.prompt,
          activeTurnBehavior: batch.activeTurnBehavior,
          idleOnly: batch.idleOnly,
          admit: batch.admit,
          sessionMode: batch.sessionMode,
          clearPendingPermissions: batch.clearPendingPermissions,
          unarchive: batch.unarchive,
          runOptions: { clientMessageId: batch.messageIds[0] },
          logger: this.logger,
        });
        if (dispatch.disposition === "turn_started")
          await waitForAgentRunStartWithTimeout(agentManager, batch.recipientId, dispatch.started);
        return dispatch.disposition;
      },
      awaitStart: (agentId, started) =>
        waitForAgentRunStartWithTimeout(agentManager, agentId, started),
      onError: (err, batch) =>
        this.logger.error(
          { err, agentId: batch.recipientId, messageIds: batch.messageIds },
          "Agent message batch dispatch failed",
        ),
    });
    this.messageReceipts = new MessageReceipts(join(clisbotHome, "agent-requests"));
    this.inputQueues = new AgentInputQueues({
      agentMessages: () => this.agentMessages,
      manager: agentManager,
      storage: agentStorage,
      logger: this.logger,
      enabled: wsConfig.hostInputQueue !== false,
    });
    this.creationService = new CreationService(
      join(clisbotHome, "creations"),
      this.logger.child({ module: "creation" }),
      (snapshot) => this.validateCompletedCreation(snapshot),
      join(clisbotHome, "agent-requests"),
    );
    this.projectRegistry = projectRegistry ?? createNoopProjectRegistry();
    this.workspaceRegistry = workspaceRegistry ?? createNoopWorkspaceRegistry();
    this.workspaceLabelService = workspaceLabelService ?? null;
    const requiredServices = requireWebSocketServices({
      scheduleService,
      checkoutDiffManager,
    });
    this.scheduleService = requiredServices.scheduleService;
    this.checkoutDiffManager = requiredServices.checkoutDiffManager;
    this.github = github ?? createGitHubService();
    this.workspaceGitService = workspaceGitService ?? createFallbackWorkspaceGitService();
    this.worktreesRoot = daemonRuntimeConfig?.worktreesRoot;
    this.workspaceBaseBranch = createWorkspaceBaseBranchService({
      clisbotHome,
      worktreesRoot: this.worktreesRoot,
      workspaceRegistry: this.workspaceRegistry,
      workspaceGitService: this.workspaceGitService,
    });
    this.workspaceAutoName = workspaceAutoName;
    this.downloadTokenStore = downloadTokenStore;
    this.clisbotHome = clisbotHome;
    this.quickStartStore = new QuickStartStore(join(clisbotHome, "quick-starts", "catalog.json"));
    this.connectedHosts = new ConnectedHosts(clisbotHome, { serverId, label: getHostName() });
    this.passwordHash = auth?.password;
    this.daemonConfigStore = daemonConfigStore;
    this.mcpBaseUrl = mcpBaseUrl;
    this.assignOptionalServices({
      speech,
      terminalManager,
      dictation,
      onLifecycleIntent,
      serviceProxy,
      scriptRuntimeStore,
      onBranchChanged,
      getDaemonTcpPort,
      getDaemonTcpHost,
      serviceProxyPublicBaseUrl,
      resolveScriptHealth,
    });
    if (!providerSnapshotManager) {
      throw new Error("providerSnapshotManager is required");
    }
    this.providerSnapshotManager = providerSnapshotManager;
    this.serverCapabilities = buildServerCapabilities({
      readiness: this.speech?.getReadiness() ?? null,
    });
    this.unsubscribeSpeechReadiness =
      this.speech?.onReadinessChange((snapshot) => {
        this.publishSpeechReadiness(snapshot);
      }) ?? null;
    const unsubscribeProviderConfig = attachMutableProviderConfigOwner({
      store: this.daemonConfigStore,
      providerSnapshotManager: this.providerSnapshotManager,
      updateProviderRegistry: (state) => this.agentManager.updateProviderRegistry(state),
    });
    const unsubscribeManagedAccess = this.daemonConfigStore.onFieldChange(
      "managedAccess.mode",
      (value) => {
        if (value === "off" || value === "external") this.applyManagedAccessMode(value);
      },
    );
    const unsubscribeChange = this.daemonConfigStore.onChange((config) => {
      this.broadcastDaemonConfigChanged(config);
    });
    this.unsubscribeDaemonConfigChange = () => {
      unsubscribeProviderConfig();
      unsubscribeManagedAccess();
      unsubscribeChange();
    };

    const pushLogger = this.logger.child({ module: "push" });
    this.pushNotifications = createPushNotifications({
      logger: pushLogger,
      filePath: join(clisbotHome, "push-tokens.json"),
    });
    this.pushNotificationSender = pushNotificationSender ?? this.pushNotifications;
    this.notificationFollows = new NotificationFollowStore(
      pushLogger,
      join(clisbotHome, "notification-follows.json"),
    );

    this.agentManager.setAgentAttentionCallback((params) => {
      void this.broadcastAgentAttention(params).catch((err) => {
        this.logger.warn({ err, agentId: params.agentId }, "Failed to broadcast agent attention");
      });
    });

    this.wss = this.createWebSocketServer(server, wsConfig, auth);
    this.startRuntimeMetricsInterval();
    this.startApplicationSocketLeaseInterval();

    this.logger.info("WebSocket server initialized on /ws");
  }

  private assignOptionalServices(params: {
    speech: SpeechService | null | undefined;
    terminalManager: TerminalManager | null | undefined;
    dictation: { finalTimeoutMs?: number } | undefined;
    onLifecycleIntent: ((intent: SessionLifecycleIntent) => void) | undefined;
    serviceProxy: ServiceProxySubsystem | null | undefined;
    scriptRuntimeStore: WorkspaceScriptRuntimeStore | null | undefined;
    onBranchChanged:
      | ((workspaceId: string, oldBranch: string | null, newBranch: string | null) => void)
      | undefined;
    getDaemonTcpPort: (() => number | null) | undefined;
    getDaemonTcpHost: (() => string | null) | undefined;
    serviceProxyPublicBaseUrl: string | null | undefined;
    resolveScriptHealth: ((hostname: string) => ScriptHealthState | null) | undefined;
  }): void {
    this.speech = params.speech ?? null;
    this.terminalManager = params.terminalManager ?? null;
    if (this.terminalManager) {
      this.unsubscribeTerminalActivity = this.terminalManager.subscribeTerminalActivity((event) => {
        const reason = resolveTerminalAttentionReason({
          attentionReason: event.activity?.attentionReason,
          previousState: event.previous?.state ?? null,
          state: event.activity?.state ?? null,
        });
        if (!reason) {
          return;
        }
        void this.broadcastTerminalAttention({
          terminalId: event.terminalId,
          cwd: event.cwd,
          ...(event.workspaceId ? { workspaceId: event.workspaceId } : {}),
          terminalName: event.name,
          reason,
        }).catch((err) => {
          this.logger.warn(
            { err, terminalId: event.terminalId },
            "Failed to broadcast terminal attention",
          );
        });
      });
    }
    this.dictation = params.dictation ?? null;
    this.onLifecycleIntent = params.onLifecycleIntent ?? null;
    this.serviceProxy = params.serviceProxy ?? null;
    this.scriptRuntimeStore = params.scriptRuntimeStore ?? null;
    this.onBranchChanged = params.onBranchChanged ?? null;
    this.getDaemonTcpPort = params.getDaemonTcpPort ?? null;
    this.getDaemonTcpHost = params.getDaemonTcpHost ?? null;
    this.serviceProxyPublicBaseUrl = params.serviceProxyPublicBaseUrl ?? null;
    this.resolveScriptHealth = params.resolveScriptHealth ?? null;
  }

  private createWebSocketServer(
    server: HTTPServer,
    wsConfig: WebSocketServerConfig,
    auth: DaemonAuthConfig | undefined,
  ): WebSocketServer {
    const password = auth?.password;
    const wss = new WebSocketServer({
      noServer: true,
      path: "/ws",
      maxPayload: MAX_WEBSOCKET_MESSAGE_BYTES,
      handleProtocols: (protocols) =>
        wsConfig.encryptedDirectKey && protocols.has("clisbot.e2ee.v1")
          ? "clisbot.e2ee.v1"
          : selectWebSocketProtocol(protocols, password),
      verifyClient: ({ req }, callback) => {
        this.verifyWsUpgrade(
          req,
          wsConfig.getAllowedOrigins?.() ?? wsConfig.allowedOrigins ?? new Set(),
          wsConfig.getHostnames?.() ?? wsConfig.hostnames,
          callback,
        );
      },
    });
    const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (wsConfig.shouldHandleUpgrade?.(request) === false) return;
      wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
    };
    server.on("upgrade", upgrade);
    wss.once("close", () => server.off("upgrade", upgrade));
    wss.on("connection", (ws, request) => {
      if (wsConfig.encryptedDirectKey && ws.protocol === "clisbot.e2ee.v1") {
        void attachEncryptedSocket(
          ws,
          wsConfig.encryptedDirectKey,
          this.logger,
          (socket, metadata) => this.attachSocket(socket, request, metadata),
          { transport: "direct", encrypted: true },
        );
        return;
      }
      void this.attachAuthenticatedSocket(ws, request, password);
    });
    return wss;
  }

  private startRuntimeMetricsInterval(): void {
    this.eventLoopDelayMonitor = monitorEventLoopDelay({ resolution: 10 });
    this.eventLoopDelayMonitor.enable();
    const runtimeMetricsInterval = setInterval(() => {
      this.flushRuntimeMetrics();
    }, WS_RUNTIME_METRICS_FLUSH_MS);
    this.runtimeMetricsInterval = runtimeMetricsInterval;
    (runtimeMetricsInterval as unknown as { unref?: () => void }).unref?.();
  }

  private startApplicationSocketLeaseInterval(): void {
    const interval = setInterval(() => {
      for (const ws of this.applicationSocketLease.listExpired()) {
        this.closePhysicalSocket({
          ws,
          logMessage: "Closing physical WebSocket with expired application lease",
        });
      }
    }, APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS);
    this.applicationSocketLeaseInterval = interval;
    (interval as unknown as { unref?: () => void }).unref?.();
  }

  // Main-loop stall visibility: terminal frames and agent traffic share one event
  // loop, so delay percentiles here are the ground truth for "the daemon is busy".
  private snapshotEventLoopDelay(): {
    p50Ms: number;
    p99Ms: number;
    maxMs: number;
  } | null {
    const monitor = this.eventLoopDelayMonitor;
    if (!monitor) {
      return null;
    }
    const toMs = (nanoseconds: number): number => Math.round(nanoseconds / 1e5) / 10;
    const snapshot = {
      p50Ms: toMs(monitor.percentile(50)),
      p99Ms: toMs(monitor.percentile(99)),
      maxMs: toMs(monitor.max),
    };
    monitor.reset();
    return snapshot;
  }

  private verifyWsUpgrade(
    req: IncomingMessage,
    allowedOrigins: Set<string>,
    hostnames: HostnamesConfig | undefined,
    callback: (res: boolean, code?: number, message?: string) => void,
  ): void {
    if (this.connectionLifecycle !== "accepting") {
      callback(false, 503, "Server not ready");
      return;
    }

    const requestMetadata = extractSocketRequestMetadata(req);
    const origin = requestMetadata.origin;
    const requestHost = requestMetadata.host ?? null;
    if (requestHost && !isHostnameAllowed(requestHost, hostnames)) {
      this.incrementRuntimeCounter("hostRejected");
      this.logger.warn(
        { ...requestMetadata, host: requestHost },
        "Rejected connection from disallowed host",
      );
      callback(false, 403, "Host not allowed");
      return;
    }
    if (!origin || isDaemonOriginAllowed(origin, requestHost, allowedOrigins)) {
      callback(true);
    } else {
      this.incrementRuntimeCounter("originRejected");
      this.logger.warn({ ...requestMetadata, origin }, "Rejected connection from origin");
      callback(false, 403, "Origin not allowed");
    }
  }

  private async attachAuthenticatedSocket(
    ws: WebSocket,
    request: IncomingMessage,
    password: string | undefined,
  ): Promise<void> {
    // Header validation is asynchronous. Buffer frames until the socket has a
    // pending hello handler so an eager client cannot lose its first message.
    ws.pause();
    try {
      // COMPAT(headerAuth): added in v0.9.1, remove after 2027-03-24.
      const protocol = extractWsBearerProtocol(request.headers["sec-websocket-protocol"]);
      const token =
        extractHttpBearerToken(request.headers.authorization) ?? extractWsBearerToken(protocol);
      const hasHeaderCredential = token !== null;
      if (!this.credentialSource?.deviceAuthority && password && hasHeaderCredential) {
        const requestMetadata = extractSocketRequestMetadata(request);
        const isAuthorized = await isBearerTokenValidAsync({ password, token });
        if (!isAuthorized) {
          const reason = "Incorrect password";
          this.logger.warn(
            { ...requestMetadata, hasToken: true },
            "Rejected WebSocket connection with invalid daemon password",
          );
          ws.close(WS_CLOSE_DAEMON_AUTH_FAILED, reason);
          return;
        }
      }

      await this.attachSocket(
        ws,
        request,
        undefined,
        false,
        !this.credentialSource?.deviceAuthority && hasHeaderCredential
          ? OWNER_SESSION_ADMISSION
          : null,
      );
    } finally {
      ws.resume();
    }
  }

  public broadcast(message: WSOutboundMessage): void {
    // External setup producers (MCP and schedules) publish once, including when no
    // clients are connected. Session-owned observers perform the source routing.
    if (message.type === "session" && message.message.type === "workspace_setup_progress") {
      const { workspaceId, subscriptionId: _subscriptionId, ...snapshot } = message.message.payload;
      this.workspaceSetupObservation.publish(workspaceId, snapshot);
      return;
    }
    if (message.type === "session") {
      for (const connection of new Set(this.sessions.values())) {
        connection.session.publish(message.message);
      }
      return;
    }
    this.sendMessageToSockets(this.sessions.keys(), message);
  }

  public listSessions(): Session[] {
    return Array.from(
      new Set(
        [...this.sessions.values(), ...this.externalSessionsByKey.values()].map(
          (connection) => connection.session,
        ),
      ),
    );
  }

  public async publishWorkspaceUpdates(workspaceIds: Iterable<string>): Promise<void> {
    const ids = Array.from(workspaceIds);
    await Promise.all(
      this.listSessions().map(async (session) => {
        try {
          await session.emitWorkspaceUpdatesForExternalWorkspaceIds(ids);
        } catch (error) {
          this.logger.warn({ err: error }, "Failed to publish workspace updates");
        }
      }),
    );
  }

  public publishProjectUpdate(update: ProjectUpdate): void {
    for (const session of this.listSessions()) {
      void session
        .emitProjectUpdate(update)
        .catch((error) => this.logger.warn({ err: error }, "Failed to publish project update"));
    }
  }

  public publishScriptStatusUpdate(message: ScriptStatusUpdateMessage): void {
    for (const session of this.listSessions()) {
      session.emitServerMessage(message);
    }
  }

  public publishSpeechReadiness(readiness: SpeechReadinessSnapshot | null): void {
    this.updateServerCapabilities(buildServerCapabilities({ readiness }));
  }

  public updateServerCapabilities(capabilities: ServerCapabilities | null | undefined): void {
    const next = capabilities ?? undefined;
    if (areServerCapabilitiesEqual(this.serverCapabilities, next)) {
      return;
    }
    this.serverCapabilities = next;
    this.broadcastCapabilitiesUpdate();
  }

  public async attachExternalSocket(
    ws: WebSocketLike,
    metadata?: ExternalSocketMetadata,
    admission: SessionAdmission | null = null,
    initialHello?: WSHelloMessage,
  ): Promise<void> {
    if (metadata?.transport === "relay") {
      this.incrementRuntimeCounter("relayExternalSocketAttached");
    }
    await this.attachSocket(ws, undefined, metadata, false, admission, initialHello);
  }

  public async attachPluginSocket(
    pluginId: string,
    ws: WebSocketLike,
  ): Promise<{ closed: Promise<void> }> {
    if (this.connectionLifecycle === "stopping") {
      throw new Error(`Cannot attach plugin session while shutting down: ${pluginId}`);
    }
    let resolve: () => void = () => undefined;
    const closed = new Promise<void>((finish) => {
      resolve = finish;
    });
    this.pluginSocketIds.set(ws, pluginId);
    this.pluginSocketCleanup.set(ws, resolve);
    try {
      await this.attachSocket(ws, undefined, undefined, true, OWNER_SESSION_ADMISSION);
    } catch (error) {
      this.pluginSocketIds.delete(ws);
      this.finishPluginSocketCleanup(ws);
      throw error;
    }
    return { closed };
  }

  public updatePrincipalPermissions(
    principalId: string,
    permissions: readonly DaemonPermission[],
  ): void {
    for (const [socket, link] of this.hostLinks) {
      if (this.sessions.get(socket)?.principalId === principalId) {
        link.close("permission_denied");
        this.hostLinks.delete(socket);
      }
    }
    for (const pending of this.pendingConnections.values()) {
      if (pending.admission?.principalId === principalId) {
        pending.admission = { ...pending.admission, permissions };
      }
    }
    for (const connection of new Set(this.externalSessionsByKey.values())) {
      if (connection.principalId === principalId) {
        connection.session.setPermissions(
          connection.permissionCeiling
            ? permissions.filter((permission) => connection.permissionCeiling!.includes(permission))
            : permissions,
        );
      }
    }
    this.broadcastCapabilitiesUpdate();
  }

  public prepareForShutdown(): void {
    this.connectionLifecycle = "stopping";
  }

  public async revokeDeviceSessions(deviceId: string): Promise<void> {
    const principalId = `device:${deviceId}`;
    this.revokedDevicePrincipals.add(principalId);
    // An offline revoked device has no connection to close; its push tokens go too.
    try {
      this.pushNotifications.revokeDevice(deviceId);
    } catch (error) {
      this.logger.warn({ err: error, deviceId }, "Failed to revoke a device's push subscriptions");
    }
    for (const [socket, pending] of this.pendingConnections) {
      if (
        pending.admission?.principalId !== principalId &&
        pending.admission?.deviceCredential?.credentialId !== deviceId
      )
        continue;
      this.clearPendingConnection(socket);
      socket.close(WS_CLOSE_DAEMON_AUTH_FAILED, "Device revoked");
    }
    const connections = new Set([
      ...this.sessions.values(),
      ...this.externalSessionsByKey.values(),
    ]);
    await Promise.all(
      [...connections]
        .filter((c) => c.principalId === principalId || c.deviceCredentialId === deviceId)
        .map((c) =>
          this.closeManagedConnection(c, "Device revoked", { code: WS_CLOSE_DAEMON_AUTH_FAILED }),
        ),
    );
  }

  public deviceSessions(deviceId: string): { clientId: string; connected: boolean }[] {
    return [...new Set([...this.sessions.values(), ...this.externalSessionsByKey.values()])]
      .filter(
        (connection) =>
          connection.principalId === `device:${deviceId}` ||
          connection.deviceCredentialId === deviceId,
      )
      .map((connection) => ({
        clientId: connection.clientId,
        connected: connection.sockets.size > 0,
      }));
  }

  public beginAcceptingConnections(): void {
    if (this.connectionLifecycle === "starting") {
      this.connectionLifecycle = "accepting";
    }
  }

  public async close(): Promise<void> {
    this.prepareForShutdown();
    await this.inputQueues.stop();
    await this.agentMessages.close();
    await this.connectedHosts.close();
    this.unsubscribeSpeechReadiness?.();
    this.unsubscribeSpeechReadiness = null;
    this.unsubscribeDaemonConfigChange?.();
    this.unsubscribeDaemonConfigChange = null;
    this.unsubscribeTerminalActivity?.();
    this.unsubscribeTerminalActivity = null;
    if (this.runtimeMetricsInterval) {
      clearInterval(this.runtimeMetricsInterval);
      this.runtimeMetricsInterval = null;
    }
    if (this.applicationSocketLeaseInterval) {
      clearInterval(this.applicationSocketLeaseInterval);
      this.applicationSocketLeaseInterval = null;
    }
    this.applicationSocketLease.clear();
    this.flushRuntimeMetrics({ final: true });
    this.eventLoopDelayMonitor?.disable();
    this.eventLoopDelayMonitor = null;

    const uniqueConnections = new Set<SessionConnection>([
      ...this.sessions.values(),
      ...this.externalSessionsByKey.values(),
    ]);

    const pendingSockets = new Set<WebSocketLike>(this.pendingConnections.keys());
    for (const pending of this.pendingConnections.values()) {
      if (pending.helloTimeout) {
        clearTimeout(pending.helloTimeout);
        pending.helloTimeout = null;
      }
    }

    const cleanupPromises: Promise<void>[] = [];
    for (const connection of uniqueConnections) {
      if (connection.lifecycle === "reconnectable" && connection.externalDisconnectCleanupTimeout) {
        clearTimeout(connection.externalDisconnectCleanupTimeout);
        connection.externalDisconnectCleanupTimeout = null;
      }

      cleanupPromises.push(Promise.resolve(connection.session.cleanup()));
      for (const ws of connection.sockets) {
        cleanupPromises.push(
          new Promise<void>((resolve) => {
            // WebSocket.CLOSED = 3
            if (ws.readyState === 3) {
              resolve();
              return;
            }
            ws.once("close", () => resolve());
            ws.close();
          }),
        );
      }
    }

    for (const ws of pendingSockets) {
      cleanupPromises.push(
        new Promise<void>((resolve) => {
          if (ws.readyState === 3) {
            resolve();
            return;
          }
          ws.once("close", () => resolve());
          ws.close();
        }),
      );
    }

    await Promise.all(cleanupPromises);
    this.providerSnapshotManager.destroy();
    await this.checkoutDiffManager.dispose();
    await this.workspaceGitService.dispose();
    this.pendingConnections.clear();
    this.sessions.clear();
    this.socketIdentities.clear();
    this.externalSessionsByKey.clear();
    this.wss.close();
  }

  private sendToClient(ws: WebSocketLike, message: WSOutboundMessage): void {
    this.sendMessageToSockets([ws], message, true);
  }

  private sendMessageToSockets(
    sockets: Iterable<WebSocketLike>,
    message: WSOutboundMessage,
    reportRejection = false,
  ): void {
    const prepared = this.prepareJsonDelivery(sockets, message, reportRejection);
    if (!prepared) return;
    for (const ws of prepared.sockets) {
      this.sendFrameToClient(ws, prepared.payload, prepared.bytes, () => {
        this.runtimeMetrics.recordOutboundMessage(message, ws.bufferedAmount);
      });
    }
  }

  private prepareJsonDelivery(
    sockets: Iterable<WebSocketLike>,
    message: WSOutboundMessage,
    reportRejection: boolean,
  ): { sockets: WebSocketLike[]; payload: string; bytes: number } | null {
    const writableSockets = [...sockets].filter((ws) => {
      if (
        message.type === "session" &&
        this.sessions.get(ws)?.session.delivery.permits(ws, message.message) !== true
      ) {
        this.incrementRuntimeCounter("applicationJsonRejected");
        // Legacy broadcasts intentionally exclude modern sockets. Targeted failures are bugs.
        if (reportRejection)
          this.logger.warn(
            {
              messageType: message.message.type,
              status:
                message.message.type === "status" ? message.message.payload.status : undefined,
            },
            "ws_application_delivery_denied",
          );
        return false;
      }
      return this.ensureOutboundCapacity(ws, 0);
    });
    if (writableSockets.length === 0) {
      return null;
    }

    let payload: string;
    try {
      payload = JSON.stringify(message);
    } catch (err) {
      this.logger.warn({ err }, "ws_serialize_failed");
      return null;
    }

    return { sockets: writableSockets, payload, bytes: outboundFrameByteLength(payload) };
  }

  private sendHelloResponse(
    ws: WebSocketLike,
    session: Session,
    hello: WSHelloMessage,
    deviceCredential?: SessionAdmission["deviceCredential"],
  ): void {
    // The peer learns our support from this ordinary response before receiving chunks.
    this.sendToClient(ws, this.createServerInfoMessage(session, deviceCredential));
    this.chunkedSocket(ws).enabled = hello.capabilities?.[CLIENT_CAPS.binaryChunkingV1] === true;
  }

  private readonly chunkedSockets = new WeakMap<WebSocketLike, ChunkedTransport>();

  private chunkedSocket(ws: WebSocketLike): ChunkedTransport {
    let transport = this.chunkedSockets.get(ws);
    if (!transport) {
      transport = new ChunkedTransport({
        frameBytes: ws.maxFrameBytes ?? 32 * 1024 * 1024,
        supportsConcurrentWrites: ws.supportsConcurrentWrites,
        onFailure: (err) =>
          this.closePhysicalSocket({
            ws,
            logMessage: "Closing physical WebSocket after outbound framing failure",
            logFields: { err },
          }),
        send: (frame, waitForDrain) => {
          const params = {
            socket: ws,
            frame,
            onHighWater: () => this.closeAtOutboundHighWater(ws),
          };
          if (waitForDrain)
            return sendBoundedPhysicalFrameAndWait(params).then((sent) => {
              if (!sent) throw new Error("Source is closed");
              return undefined;
            });
          if (!sendBoundedPhysicalFrame(params)) throw new Error("Source is closed");
        },
        deliver: (frame) =>
          this.handleRawMessage(ws, typeof frame === "string" ? frame : Buffer.from(frame)),
      });
      this.chunkedSockets.set(ws, transport);
    }
    return transport;
  }

  private socketBufferedAmount(ws: WebSocketLike): number | null {
    const queued = this.chunkedSockets.get(ws)?.queuedByteLength ?? 0;
    if (typeof ws.bufferedAmount === "number") return ws.bufferedAmount + queued;
    return queued > 0 ? queued : null;
  }

  private sendSocketFrame(
    ws: WebSocketLike,
    frame: string | Uint8Array,
    bytes: number,
    waitForDrain = false,
  ): Promise<void> {
    const transport = this.chunkedSocket(ws);
    const admittedBytes = transport.isWriting
      ? bytes
      : Math.min(bytes, ws.maxFrameBytes ?? 32 * 1024 * 1024);
    if (!this.ensureOutboundCapacity(ws, admittedBytes))
      return Promise.reject(new Error("Source is closed"));
    return transport.send(frame, { waitForDrain, byteLength: bytes });
  }

  private async sendMessageToClientAndWait(
    ws: WebSocketLike,
    message: WSOutboundMessage,
  ): Promise<void> {
    const prepared = this.prepareJsonDelivery([ws], message, true);
    if (!prepared) throw new Error("Source message delivery unavailable");
    try {
      await this.sendSocketFrame(ws, prepared.payload, prepared.bytes, true);
      this.runtimeMetrics.recordOutboundMessage(message, ws.bufferedAmount);
    } catch (err) {
      this.logger.warn({ err }, "ws_send_failed");
      throw err;
    }
  }

  private sendBinaryToClient(ws: WebSocketLike, frame: Uint8Array, reportRejection = true): void {
    if (!this.sessions.get(ws)?.session.delivery.permitsBinary(ws, frame)) {
      this.incrementRuntimeCounter("applicationBinaryRejected");
      if (reportRejection)
        this.logger.warn({ bytes: frame.byteLength }, "ws_application_binary_delivery_denied");
      return;
    }
    this.sendFrameToClient(ws, frame, outboundFrameByteLength(frame), () => {
      this.runtimeMetrics.recordOutboundBinaryFrame(ws.bufferedAmount);
    });
  }

  private async sendBinaryToClientAndWait(ws: WebSocketLike, frame: Uint8Array): Promise<void> {
    if (!this.sessions.get(ws)?.session.delivery.permitsBinary(ws, frame)) {
      this.incrementRuntimeCounter("applicationBinaryRejected");
      this.logger.warn({ bytes: frame.byteLength }, "ws_application_binary_delivery_denied");
      return;
    }
    try {
      await this.sendSocketFrame(ws, frame, frame.byteLength, true);
      this.runtimeMetrics.recordOutboundBinaryFrame(ws.bufferedAmount);
    } catch (err) {
      this.logger.warn({ err }, "ws_send_failed");
      throw err;
    }
  }

  private sendFrameToClient(
    ws: WebSocketLike,
    frame: string | Uint8Array,
    frameBytes: number,
    recordSent: () => void,
  ): void {
    try {
      void this.sendSocketFrame(ws, frame, frameBytes).then(recordSent, (err) => {
        this.logger.warn({ err }, "ws_send_failed");
      });
    } catch (err) {
      this.logger.warn({ err }, "ws_send_failed");
    }
  }

  private ensureOutboundCapacity(ws: WebSocketLike, frameBytes: number): boolean {
    if (ws.readyState !== 1) return false;
    if (
      physicalSocketHasCapacity(
        { bufferedAmount: this.socketBufferedAmount(ws) ?? undefined },
        frameBytes,
      )
    )
      return true;

    this.closeAtOutboundHighWater(ws);
    return false;
  }

  private closeAtOutboundHighWater(ws: WebSocketLike): void {
    this.closePhysicalSocket({
      ws,
      logMessage: "Closing physical WebSocket at outbound high-water mark",
      logFields: {
        bufferedAmount: ws.bufferedAmount,
        maxBufferedBytes: MAX_PHYSICAL_SOCKET_BUFFERED_BYTES,
      },
    });
  }

  private closePhysicalSocket(params: ClosePhysicalSocketParams): void {
    const { ws, logMessage, logFields } = params;
    this.applicationSocketLease.release(ws);
    if (ws.readyState !== 1) {
      return;
    }
    const identity = this.socketIdentities.get(ws);
    this.logger.warn(
      {
        ...(identity ? toConnectionLogFields(identity) : {}),
        ...logFields,
      },
      logMessage,
    );
    try {
      // A close frame queues behind application data, so it cannot enforce a
      // hard memory cutoff. Production transports expose terminate().
      if (ws.terminate) {
        ws.terminate();
      } else {
        ws.close();
      }
    } catch (err) {
      this.logger.warn(
        { err, ...(identity ? toConnectionLogFields(identity) : {}) },
        "ws_close_failed",
      );
    }
  }

  private sendToConnection(connection: SessionConnection, message: WSOutboundMessage): void {
    this.sendMessageToSockets(connection.sockets, message);
  }

  private sendBinaryToConnection(connection: SessionConnection, frame: Uint8Array): void {
    for (const ws of connection.sockets) {
      this.sendBinaryToClient(ws, frame, false);
    }
  }

  private async attachSocket(
    ws: WebSocketLike,
    request?: unknown,
    metadata?: ExternalSocketMetadata,
    allowDuringStartup = false,
    admission: SessionAdmission | null = null,
    initialHello?: WSHelloMessage,
  ): Promise<void> {
    if (
      this.connectionLifecycle === "stopping" ||
      (this.connectionLifecycle === "starting" && !allowDuringStartup)
    ) {
      try {
        ws.close(WS_CLOSE_SERVER_SHUTDOWN, "Server shutting down");
      } catch {
        // ignore close errors
      }
      return;
    }

    const requestMetadata = extractSocketRequestMetadata(request);
    const identity = createWebSocketConnectionIdentity(requestMetadata, metadata);
    this.socketIdentities.set(ws, identity);
    const connectionLogger = this.logger.child(toConnectionLogFields(identity));

    const pending: PendingConnection = {
      encrypted: metadata?.encrypted === true,
      connectionLogger,
      helloTimeout: null,
      identity,
      admission,
      authenticating: false,
    };
    const timeout = setTimeout(() => {
      if (this.pendingConnections.get(ws) !== pending) {
        return;
      }
      pending.helloTimeout = null;
      this.pendingConnections.delete(ws);
      pending.connectionLogger.warn(
        { ...toConnectionLogFields(identity), timeoutMs: HELLO_TIMEOUT_MS },
        "Closing connection due to missing hello",
      );
      try {
        ws.close(WS_CLOSE_HELLO_TIMEOUT, "Hello timeout");
      } catch {
        // ignore close errors
      }
    }, HELLO_TIMEOUT_MS);
    pending.helloTimeout = timeout;
    (timeout as unknown as { unref?: () => void }).unref?.();

    this.pendingConnections.set(ws, pending);
    this.incrementRuntimeCounter("connectedAwaitingHello");
    this.bindSocketHandlers(ws);

    pending.connectionLogger.info(
      {
        ...toConnectionLogFields(identity),
        totalPendingConnections: this.pendingConnections.size,
      },
      "Client connected; awaiting hello",
    );
    if (initialHello) await this.handleHelloSafely({ ws, message: initialHello, pending });
  }

  private createSessionConnection(params: {
    ws: WebSocketLike;
    clientId: string;
    appVersion: string | null;
    clientCapabilities: Record<string, unknown> | null;
    connectionLogger: pino.Logger;
    lifecycle: { kind: "reconnectable" } | { kind: "ephemeral-plugin"; pluginId: string };
    admission: SessionAdmission;
    requiresManagedAccessInExternalMode: boolean;
  }): SessionConnection {
    const {
      ws,
      clientId,
      appVersion,
      clientCapabilities,
      connectionLogger,
      lifecycle,
      admission,
      requiresManagedAccessInExternalMode,
    } = params;
    let connection: SessionConnection | null = null;

    const session = this.createSocketSession({
      clientId,
      appVersion,
      clientCapabilities,
      permissions: admission.permissions,
      accountActor: admission.actor,
      pushDeviceId: admission.deviceCredential?.credentialId,
      localHubOperator:
        !!this.credentialSource?.deviceAuthority &&
        (admission.localOperator === true ||
          (!!admission.deviceCredential && admission.leaseId === undefined)),
      ...(admission.resourceMode !== undefined &&
      admission.projects !== undefined &&
      admission.leaseId !== undefined &&
      admission.leaseExpiresAt !== undefined
        ? {
            resourceAuthorization: {
              resourceMode: admission.resourceMode,
              projects: admission.projects,
              ...(admission.daemonPrivileges === undefined
                ? {}
                : { daemonPrivileges: admission.daemonPrivileges }),
              leaseId: admission.leaseId,
              leaseExpiresAt: admission.leaseExpiresAt,
            },
          }
        : {}),
      sourceId:
        lifecycle.kind === "ephemeral-plugin"
          ? `plugin:${lifecycle.pluginId}`
          : admission.principalId,
      connectionLogger,
      onMessage: (msg) => {
        if (!connection) {
          return;
        }
        this.sendToConnection(connection, wrapSessionMessage(msg));
      },
      onMessageToSource: async (source, msg) => {
        if (!connection || !connection.sockets.has(source as WebSocketLike)) {
          return;
        }
        await this.sendMessageToClientAndWait(source as WebSocketLike, wrapSessionMessage(msg));
      },
      onBinaryMessage: (frame) => {
        if (!connection) {
          return;
        }
        this.sendBinaryToConnection(connection, frame);
      },
      onBinaryMessageToSource: async (source, frame) => {
        if (!connection || !connection.sockets.has(source as WebSocketLike)) {
          throw new Error("File transfer source socket is no longer attached");
        }
        await this.sendBinaryToClientAndWait(source as WebSocketLike, frame);
      },
      getTransportBufferedAmount: (source) => {
        if (!connection) {
          return null;
        }
        if (source) return this.socketBufferedAmount(source as WebSocketLike);
        // Relay-attached sockets are a WebSocketLike that doesn't expose
        // bufferedAmount. Return null when no socket gives a signal so the
        // terminal fallback can't mistake "no signal" for "client keeping up";
        // a direct ws reports its real buffered bytes (0 when drained).
        let maxBuffered: number | null = null;
        for (const socket of connection.sockets) {
          const buffered = this.socketBufferedAmount(socket);
          if (buffered !== null) maxBuffered = Math.max(maxBuffered ?? 0, buffered);
        }
        return maxBuffered;
      },
      onLifecycleIntent: (intent) => {
        this.onLifecycleIntent?.(intent);
      },
      hubExecutionAgents: admission.hubExecutionAgents,
      hubRelationships: this.hubRelationships ?? undefined,
    });

    const base: SessionConnectionBase = {
      deviceCredentialId: admission.deviceCredential?.credentialId ?? null,
      session,
      principalId: admission.principalId,
      hubExecutionAgents: admission.hubExecutionAgents,
      sessionKey: sessionConnectionKey(admission.principalId, clientId),
      clientId,
      appVersion,
      clientCapabilities,
      connectionLogger,
      sockets: new Set([ws]),
      managedLeaseId: admission.leaseId ?? null,
      managedAuthoritySignature:
        admission.leaseId === undefined ? null : managedAuthoritySignature(admission),
      managedLeaseExpiryTimeout: null,
      managedLeaseRefreshTimeout: null,
      managedLeaseRefreshUnreachable: false,
      requiresManagedAccessInExternalMode,
    };
    connection =
      lifecycle.kind === "ephemeral-plugin"
        ? { ...base, lifecycle: "ephemeral-plugin", pluginId: lifecycle.pluginId }
        : { ...base, lifecycle: "reconnectable", externalDisconnectCleanupTimeout: null };
    if (admission.leaseId !== undefined && admission.leaseExpiresAt !== undefined) {
      this.scheduleManagedLease(connection, admission.leaseExpiresAt);
    }
    session.updateClientCapabilities(clientCapabilities, ws, appVersion);
    return connection;
  }

  private createSocketSession(options: SocketSessionOptions): Session {
    return new Session({
      connectedHosts: this.connectedHosts,
      getConnectedHostBufferedAmount: () => {
        let total = 0;
        for (const socket of this.sessions.keys()) {
          if (socket instanceof VirtualHostSocket) continue;
          const buffered = this.socketBufferedAmount(socket);
          if (buffered === null) return null;
          total += buffered;
        }
        return total;
      },
      sourceId: options.sourceId,
      browserToolsBroker: this.browserToolsBroker,
      clientId: options.clientId,
      localHubOperator: options.localHubOperator,
      accountActor: options.accountActor,
      appVersion: options.appVersion,
      clientCapabilities: options.clientCapabilities,
      permissions: options.permissions,
      ...(options.resourceAuthorization === undefined
        ? {}
        : { resourceAuthorization: options.resourceAuthorization }),
      onMessage: options.onMessage,
      onMessageToSource: options.onMessageToSource,
      onBinaryMessage: options.onBinaryMessage,
      onBinaryMessageToSource: options.onBinaryMessageToSource,
      getTransportBufferedAmount: options.getTransportBufferedAmount,
      onLifecycleIntent: options.onLifecycleIntent,
      logger: options.connectionLogger.child({ module: "session" }),
      publishWorkspaceArchiveUpdates: (workspaceIds) => this.publishWorkspaceUpdates(workspaceIds),
      onWorkspaceRecovered: async (workspace) => {
        await Promise.all(
          this.listSessions().map((activeSession) =>
            activeSession.refreshRecoveredWorkspaceForExternalMutation(workspace),
          ),
        );
      },
      publishScriptStatusUpdate: (message) => this.publishScriptStatusUpdate(message),
      downloadTokenStore: this.downloadTokenStore,
      pushNotifications: this.pushNotifications,
      notificationFollows: this.notificationFollows,
      pushDeviceId: options.pushDeviceId,
      onFollowsChanged: (readerKey) => this.publishFollowsChanged(readerKey),
      clisbotHome: this.clisbotHome,
      worktreesRoot: this.worktreesRoot,
      agentManager: this.agentManager,
      agentStorage: this.agentStorage,
      messageReceipts: this.messageReceipts,
      inputQueues: this.inputQueues,
      agentMessages: this.agentMessages,
      creationService: this.creationService,
      projectRegistry: this.projectRegistry,
      workspaceRegistry: this.workspaceRegistry,
      workspaceBaseBranch: this.workspaceBaseBranch,
      workspaceLabelService: this.workspaceLabelService ?? undefined,
      botService: this.botService,
      quickStartStore: this.quickStartStore,
      chatService: this.chatService,
      connectorService: this.connectorService,
      directorySync: this.directorySync,
      scheduleService: this.scheduleService,
      checkoutDiffManager: this.checkoutDiffManager,
      github: this.github,
      workspaceGitService: this.workspaceGitService,
      workspaceRuntimeStore: this.workspaceRuntimeStore,
      workspaceAutoName: this.workspaceAutoName,
      daemonConfigStore: this.daemonConfigStore,
      pluginRuntime: this.pluginRuntime,
      orchestrationSkills: this.orchestrationSkills,
      mcpBaseUrl: this.mcpBaseUrl,
      stt: () => this.speech?.resolveStt() ?? null,
      sttLanguage: this.speech?.resolveSttLanguage() ?? "en",
      tts: () => this.speech?.resolveTts() ?? null,
      speechModels: this.speech,
      terminalManager: this.terminalManager,
      providerSnapshotManager: this.providerSnapshotManager,
      hubExecutionAgents: options.hubExecutionAgents,
      hubRelationships: options.hubRelationships,
      serviceProxy: this.serviceProxy ?? undefined,
      scriptRuntimeStore: this.scriptRuntimeStore ?? undefined,
      workspaceSetupObservation: this.workspaceSetupObservation,
      workspaceSetupRuntime: this.workspaceSetupRuntime,
      workspaceArchiveOperations: this.workspaceArchiveOperations,
      onBranchChanged: this.onBranchChanged ?? undefined,
      getDaemonTcpPort: this.getDaemonTcpPort ?? undefined,
      getDaemonTcpHost: this.getDaemonTcpHost ?? undefined,
      serviceProxyPublicBaseUrl: this.serviceProxyPublicBaseUrl,
      resolveScriptHealth: this.resolveScriptHealth ?? undefined,
      voice: {
        turnDetection: () => this.speech?.resolveTurnDetection() ?? null,
      },
      voiceBridge: {
        registerVoiceSpeakHandler: (agentId, handler) => {
          if (this.voiceSpeakHandlers.has(agentId))
            throw new Error("Voice mode is already active for this agent");
          this.voiceSpeakHandlers.set(agentId, handler);
        },
        unregisterVoiceSpeakHandler: (agentId) => {
          this.voiceSpeakHandlers.delete(agentId);
        },
        registerVoiceCallerContext: (agentId, context) => {
          this.voiceCallerContexts.set(agentId, context);
        },
        unregisterVoiceCallerContext: (agentId) => {
          this.voiceCallerContexts.delete(agentId);
        },
      },
      dictation:
        this.dictation || this.speech
          ? {
              finalTimeoutMs: this.dictation?.finalTimeoutMs,
              stt: () => this.speech?.resolveDictationStt() ?? null,
              sttLanguage: this.speech?.resolveDictationSttLanguage() ?? "en",
              getSpeechReadiness: () => this.speech!.getReadiness(),
            }
          : undefined,
      serverId: this.serverId,
      daemonVersion: this.daemonVersion,
      daemonRuntimeConfig: this.daemonRuntimeConfig,
      getWebSocketRuntimeMetrics: () => this.lastRuntimeMetricsSnapshot,
    });
  }

  private clearPendingConnection(ws: WebSocketLike): PendingConnection | null {
    const pending = this.pendingConnections.get(ws);
    if (!pending) {
      return null;
    }
    if (pending.helloTimeout) {
      clearTimeout(pending.helloTimeout);
      pending.helloTimeout = null;
    }
    this.pendingConnections.delete(ws);
    return pending;
  }

  private async handleHello(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
  }): Promise<void> {
    const { ws, message, pending } = params;

    const managedAccessGeneration = this.managedAccessGeneration;
    if (message.protocolVersion < 1) {
      this.clearPendingConnection(ws);
      pending.connectionLogger.warn(
        {
          receivedProtocolVersion: message.protocolVersion,
          expectedProtocolVersion: WS_PROTOCOL_VERSION,
        },
        "Rejected hello due to protocol version mismatch",
      );
      await this.rejectHello(ws, message, "incompatible_protocol");
      return;
    }

    pending.authenticating = true;
    if (!pending.admission && !(await this.admitPendingHello(ws, message, pending))) return;

    const clientId = message.clientId.trim();
    if (clientId.length === 0) {
      this.clearPendingConnection(ws);
      pending.connectionLogger.warn("Rejected hello with empty clientId");
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
      } catch {
        // ignore close errors
      }
      return;
    }

    const pluginId = this.pluginSocketIds.get(ws);
    const expectedPluginClientId = pluginId ? createPluginClientId(pluginId) : null;
    if (
      (expectedPluginClientId !== null && clientId !== expectedPluginClientId) ||
      (expectedPluginClientId === null && isPluginClientId(clientId))
    ) {
      this.clearPendingConnection(ws);
      pending.connectionLogger.warn({ clientId }, "Rejected reserved plugin clientId");
      ws.close(WS_CLOSE_INVALID_HELLO, "Invalid plugin clientId");
      return;
    }

    const requiresManagedAccess = this.requiresManagedAccess(
      pending.identity,
      pluginId,
      pending.admission,
    );
    const resolveOptionalIdentity =
      this.agentManager.sessionStorageEnabled &&
      message.accessTicket !== undefined &&
      this.isManagedAccessSubject(pending.identity, pluginId, pending.admission);
    if (requiresManagedAccess || resolveOptionalIdentity) {
      const admitted = await this.admitManagedAccess({
        ws,
        message,
        pending,
        clientId,
        identityOnly: !requiresManagedAccess,
      });
      if (!admitted) return;
    }
    if (
      managedAccessGeneration !== this.managedAccessGeneration ||
      requiresManagedAccess !==
        this.requiresManagedAccess(pending.identity, pluginId, pending.admission)
    ) {
      this.rejectManagedAccess(ws, pending, "Managed access policy changed; reconnect");
      return;
    }
    this.completeHello({ ws, message, pending, clientId, pluginId });
  }

  private completeHello(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
    clientId: string;
    pluginId: string | undefined;
  }): void {
    const { ws, message, pending, clientId, pluginId } = params;

    this.clearPendingConnection(ws);
    let admitted = pending.admission;
    if (!admitted) throw new Error("Admitted hello has no session admission");
    if (message.sessionPermissions)
      admitted = {
        ...admitted,
        permissions: admitted.permissions.filter((permission) =>
          message.sessionPermissions!.includes(permission),
        ),
      };
    pending.admission = admitted;
    pending.identity.clientId = clientId;
    if (message.appVersion) {
      pending.identity.appVersion = message.appVersion;
    }
    const sessionKey = sessionConnectionKey(admitted.principalId, clientId);
    const existing = pluginId ? undefined : this.externalSessionsByKey.get(sessionKey);
    if (existing) {
      if (admitted.leaseId === undefined) {
        this.resumeSession({ ws, message, pending, existing });
        return;
      }
      this.continueManagedSession({ ws, message, pending, existing });
      return;
    }

    const connectionLogger = pending.connectionLogger.child({ clientId });
    this.incrementRuntimeCounter("helloNew");
    const connection = this.createSessionConnection({
      ws,
      clientId,
      appVersion: message.appVersion ?? null,
      clientCapabilities: message.capabilities ?? null,
      connectionLogger,
      lifecycle: pluginId ? { kind: "ephemeral-plugin", pluginId } : { kind: "reconnectable" },
      admission: admitted,
      requiresManagedAccessInExternalMode: this.isManagedAccessSubject(
        pending.identity,
        pluginId,
        admitted,
      ),
    });
    connection.permissionCeiling = message.sessionPermissions;
    connection.session.setRouted(message.routed === true);
    this.assignHostSource(connection, message, admitted.principalId, pluginId);
    this.sessions.set(ws, connection);
    if (connection.lifecycle === "reconnectable") {
      this.externalSessionsByKey.set(sessionKey, connection);
    }
    pending.identity.sessionId = connection.session.getSessionId();
    this.sendHelloResponse(ws, connection.session, message, admitted.deviceCredential);
    connection.connectionLogger.info(
      {
        ...toConnectionLogFields(pending.identity),
        resumed: false,
        totalSessions: this.sessions.size,
      },
      "Client connected via hello",
    );
  }

  private requiresManagedAccess(
    identity: WebSocketConnectionIdentity,
    pluginId: string | undefined,
    admission?: SessionAdmission | null,
  ): boolean {
    return (
      this.managedAccessEnforced() && this.isManagedAccessSubject(identity, pluginId, admission)
    );
  }

  /** `external` asks for tickets only once the daemon belongs to a Hub (hub-membership.ts). */
  private managedAccessEnforced(): boolean {
    return (
      this.managedAccess.mode === "external" &&
      (this.managedAccess.resolver?.requiresTickets?.() ?? true)
    );
  }

  /** Re-applies Managed Access after the daemon joined or left a Hub. */
  public refreshManagedAccessEnforcement(): void {
    if (this.managedAccess.mode !== "external") return;
    this.broadcastCapabilitiesUpdate();
    if (this.managedAccessEnforced()) this.closeTicketlessSessions();
  }

  private applyManagedAccessMode(mode: ManagedAccessMode): void {
    if (mode === "external" && this.managedAccess.resolver === undefined) {
      throw new Error("Managed access external mode requires an admission resolver");
    }
    const previous = this.managedAccess.mode;
    if (previous !== mode) this.managedAccessGeneration++;
    this.managedAccess = { ...this.managedAccess, mode };
    this.broadcastCapabilitiesUpdate();
    if (this.credentialSource?.deviceAuthority && previous === "external" && mode === "off") {
      for (const connection of new Set(this.externalSessionsByKey.values())) {
        if (connection.managedLeaseId !== null)
          void this.closeManagedConnection(
            connection,
            "Daemon device credentials are now required",
            { code: MANAGED_ACCESS_REBIND_CLOSE_CODE },
          );
      }
      return;
    }
    if (previous === "external" || !this.managedAccessEnforced()) return;
    this.closeTicketlessSessions();
  }

  private closeTicketlessSessions(): void {
    for (const connection of new Set(this.externalSessionsByKey.values())) {
      if (connection.requiresManagedAccessInExternalMode && connection.managedLeaseId === null) {
        void this.closeManagedConnection(connection, "Managed access is now required");
      }
    }
  }

  private isManagedAccessSubject(
    identity: WebSocketConnectionIdentity,
    pluginId: string | undefined,
    admission?: SessionAdmission | null,
  ): boolean {
    if (
      admission?.localOperator &&
      identity.transport === "direct" &&
      identity.peer === "loopback" &&
      !identity.browserOrigin
    )
      return false;
    return pluginId === undefined && identity.transport !== "hub" && identity.peer !== "local_ipc";
  }

  private async admitManagedAccess(params: {
    identityOnly?: boolean;
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
    clientId: string;
  }): Promise<boolean> {
    const { ws, message, pending, clientId } = params;
    const accessTicket = message.accessTicket;
    if (accessTicket === undefined) {
      this.rejectManagedAccess(ws, pending, "Managed access ticket required");
      return false;
    }
    const resolver = this.managedAccess.resolver;
    if (resolver === undefined) {
      this.rejectManagedAccess(ws, pending, "Managed access unavailable");
      return false;
    }
    try {
      const admission = await resolver.resolve({
        accessTicket,
        clientId,
        transport: pending.identity.transport as "direct" | "relay",
        peer: pending.identity.peer as "loopback" | "external",
      });
      if (this.pendingConnections.get(ws) !== pending) return false;
      if (params.identityOnly) {
        if (!pending.admission) throw new Error("Identity resolution requires session admission");
        pending.admission = { ...pending.admission, actor: admission.actor };
      } else {
        pending.admission = {
          ...admission,
          ...(pending.admission?.deviceCredential
            ? { deviceCredential: pending.admission.deviceCredential }
            : {}),
        };
      }
      return true;
    } catch (error) {
      if (!isDefinitiveAdmissionDenial(error)) {
        pending.connectionLogger.warn(
          { err: error },
          "Deferred hello because the Hub could not admit it; the client retries",
        );
        this.clearPendingConnection(ws);
        try {
          ws.close(MANAGED_ACCESS_UNAVAILABLE_CLOSE_CODE, MANAGED_ACCESS_UNAVAILABLE_REASON);
        } catch {
          // ignore close errors
        }
        return false;
      }
      pending.connectionLogger.warn(
        { err: error },
        "Rejected hello because managed access admission failed",
      );
      this.rejectManagedAccess(ws, pending, "Managed access denied");
      return false;
    }
  }

  private handleHelloSafely(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
  }): Promise<void> {
    return this.handleHello(params).catch((error: unknown) => {
      try {
        this.handleRawMessageError({
          ws: params.ws,
          data: "",
          error,
          log: params.pending.connectionLogger,
        });
      } catch {
        // The error reporter must not turn a connection failure into a process failure.
      } finally {
        try {
          params.ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
        } catch {
          // The transport may already be closed.
        }
      }
    });
  }

  private async admitPendingHello(
    ws: WebSocketLike,
    message: WSHelloMessage,
    pending: PendingConnection,
  ): Promise<boolean> {
    if (pending.admission) return true;
    try {
      const resolved = await resolveSessionAdmission({
        credential: message.auth,
        passwordHash: this.passwordHash,
        localCredential: this.credentialSource?.localCredential?.() ?? null,
        transport: pending.identity.transport === "relay" ? "relay" : "direct",
        deviceAuthority: this.credentialSource?.deviceAuthority,
        hello: message,
        allowManagedTicket: this.requiresManagedAccess(
          pending.identity,
          this.pluginSocketIds.get(ws),
        ),
        encrypted: pending.encrypted,
      });
      if (this.pendingConnections.get(ws) !== pending) return false;
      if (
        "rejection" in resolved ||
        this.revokedDevicePrincipals.has(resolved.admission.principalId)
      ) {
        this.clearPendingConnection(ws);
        await this.rejectHello(
          ws,
          message,
          "rejection" in resolved ? resolved.rejection : "incorrect_password",
        );
        return false;
      }
      pending.admission = resolved.admission;
      return true;
    } catch (error) {
      pending.connectionLogger.error({ err: error }, "Failed to resolve hello credential");
      if (this.pendingConnections.get(ws) === pending) {
        this.clearPendingConnection(ws);
        await this.rejectHello(ws, message, "incorrect_password");
      }
      return false;
    }
  }

  private rejectManagedAccess(ws: WebSocketLike, pending: PendingConnection, reason: string): void {
    this.clearPendingConnection(ws);
    pending.connectionLogger.warn("Rejected hello by managed access policy");
    try {
      ws.close(WS_CLOSE_DAEMON_AUTH_FAILED, reason);
    } catch {
      // ignore close errors
    }
  }

  private continueManagedSession(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
    existing: ReconnectableSessionConnection;
  }): void {
    const { ws, message, pending, existing } = params;
    if (existing.sockets.size > 0 && !sharesLiveManagedSession(existing, pending)) {
      this.closeConnectionSockets(
        existing,
        MANAGED_SESSION_SUPERSEDED_CLOSE_CODE,
        MANAGED_SESSION_SUPERSEDED_REASON,
      );
    }
    if (!pending.admission) throw new Error("Managed session requires admission");
    this.rebindManagedAdmission(existing, pending.admission);
    this.resumeSession({ ws, message, pending, existing });
  }

  private rebindManagedAdmission(connection: SessionConnection, admission: SessionAdmission): void {
    connection.deviceCredentialId = admission.deviceCredential?.credentialId ?? null;
    if (
      admission.leaseId === undefined ||
      admission.leaseExpiresAt === undefined ||
      admission.resourceMode === undefined ||
      admission.projects === undefined
    ) {
      return;
    }
    connection.managedLeaseId = admission.leaseId;
    connection.managedAuthoritySignature = managedAuthoritySignature(admission);
    connection.session.replaceManagedAdmission({
      permissions: admission.permissions,
      resourceAuthorization: {
        resourceMode: admission.resourceMode,
        projects: admission.projects,
        ...(admission.daemonPrivileges === undefined
          ? {}
          : { daemonPrivileges: admission.daemonPrivileges }),
        leaseId: admission.leaseId,
        leaseExpiresAt: admission.leaseExpiresAt,
      },
      ...(admission.actor === undefined ? {} : { actor: admission.actor }),
    });
    this.scheduleManagedLease(connection, admission.leaseExpiresAt);
  }

  private closeConnectionSockets(
    connection: SessionConnection,
    code: number,
    reason: string,
  ): void {
    // Close mutates the set via handleClientClose; iterate a snapshot.
    for (const socket of Array.from(connection.sockets)) {
      try {
        socket.close(code, reason);
      } catch {
        // handleClientClose remains authoritative if the transport close fails.
      }
    }
  }

  private async rejectHello(
    ws: WebSocketLike,
    hello: WSHelloMessage,
    reason: "password_required" | "incorrect_password" | "incompatible_protocol",
  ): Promise<void> {
    // Older clients discard unknown frames, then use the close code and reason.
    // They never send hello.auth, so avoid sending an unknown envelope to them.
    if (hello.auth || hello.capabilities?.[CLIENT_CAPS.helloRejection] === true) {
      try {
        await ws.send(JSON.stringify({ type: "hello.rejected", reason, accepts: ["password"] }));
      } catch {
        // The close reason remains the compatibility signal.
      }
    }
    const closeReason = {
      password_required: "Password required",
      incorrect_password: "Incorrect password",
      incompatible_protocol: "Incompatible protocol version",
    }[reason];
    try {
      ws.close(
        reason === "incompatible_protocol"
          ? WS_CLOSE_INCOMPATIBLE_PROTOCOL
          : WS_CLOSE_DAEMON_AUTH_FAILED,
        closeReason,
      );
    } catch {
      // Ignore a transport that closed while the rejection was sent.
    }
  }

  private resumeSession(params: {
    ws: WebSocketLike;
    message: WSHelloMessage;
    pending: PendingConnection;
    existing: ReconnectableSessionConnection;
  }): void {
    const { ws, message, pending, existing } = params;
    this.incrementRuntimeCounter("helloResumed");
    if (existing.externalDisconnectCleanupTimeout) {
      clearTimeout(existing.externalDisconnectCleanupTimeout);
      existing.externalDisconnectCleanupTimeout = null;
    }
    for (const socket of existing.sockets) {
      this.hostLinks.get(socket)?.close("permission_denied");
      this.hostLinks.delete(socket);
    }
    existing.permissionCeiling = message.sessionPermissions;
    existing.session.setPermissions(pending.admission!.permissions);
    existing.session.setRouted(message.routed === true);
    this.assignHostSource(existing, message, pending.admission!.principalId);
    const newAppVersion = message.appVersion ?? null;
    if (newAppVersion && newAppVersion !== existing.appVersion) {
      existing.appVersion = newAppVersion;
      existing.session.updateAppVersion(newAppVersion);
    }
    const newClientCapabilities = message.capabilities ?? null;
    // COMPAT(selectiveAgentTimeline): added in v0.1.106. Every capable resumed
    // hello resets membership before server_info so stale retained-session
    // state cannot leak. Remove after 2027-01-12.
    existing.session.updateClientCapabilities(newClientCapabilities, ws, newAppVersion);
    if (
      JSON.stringify(existing.clientCapabilities ?? null) !==
      JSON.stringify(newClientCapabilities ?? null)
    ) {
      existing.clientCapabilities = newClientCapabilities;
    }
    existing.sockets.add(ws);
    this.sessions.set(ws, existing);
    pending.identity.sessionId = existing.session.getSessionId();
    this.sendHelloResponse(ws, existing.session, message, pending.admission?.deviceCredential);
    pending.connectionLogger.info(
      {
        ...toConnectionLogFields(pending.identity),
        resumed: true,
        totalSessions: this.sessions.size,
      },
      "Client connected via hello",
    );
  }

  private getLocalHubStartStatus(session: Session) {
    return getHubLocalStartStatus({
      hasDeviceAuthority: Boolean(this.credentialSource?.deviceAuthority),
      hasLocalHubLauncher: Boolean(this.daemonRuntimeConfig?.startLocalHub),
      managedAccessRequired: this.managedAccessEnforced(),
      canStartLocalHub: session.canStartLocalHub(),
    });
  }

  private assignHostSource(
    connection: SessionConnection,
    hello: WSHelloMessage,
    principalId: string,
    pluginId?: string,
  ): void {
    if (pluginId) return;
    const producer = hello.producer;
    const sourceId =
      hello.routed && producer
        ? `route:${[principalId, producer.serverId, producer.sourceId].map(encodeURIComponent).join(":")}`
        : principalId;
    connection.session.setHostSource(sourceId);
  }

  private buildServerInfoStatusPayload(session: Session): ServerInfoStatusPayload {
    const localHubStartStatus = this.getLocalHubStartStatus(session);
    return {
      status: "server_info",
      protocolVersion: WS_PROTOCOL_VERSION,
      serverId: this.serverId,
      hostname: getHostName(),
      version: this.daemonVersion,
      sourceId: session.getHostSourceId(),
      permissions: session.getPermissions(),
      localHubStartStatus,
      ...(this.botService ? { botCreationAllowed: session.canCreateBot() } : {}),
      // COMPAT(desktopManaged): added in v0.1.X, remove optional parsing after 2027-01-16.
      desktopManaged: this.daemonRuntimeConfig?.desktopManaged === true,
      quickChatRoot: quickChatsRoot(this.clisbotHome),
      ...(this.serverCapabilities ? { capabilities: this.serverCapabilities } : {}),
      features: {
        localWeb: localWebAvailable(this.daemonRuntimeConfig, () => session.canStartLocalHub()),
        quickStarts: true,
        quickStartAutoSend: true,
        quickChat: session.canUseQuickChat(),
        ...buildDeviceAccessServerFeatures({
          localHubStartStatus,
          hasDeviceAuthority: Boolean(this.credentialSource?.deviceAuthority),
          hasHubRelationships: Boolean(this.hubRelationships),
          hasHostTailscale: Boolean(this.daemonRuntimeConfig?.hostTailscale),
          canStartLocalHub: () => session.canStartLocalHub(),
        }),
        ...(this.agentManager.sessionStorageEnabled ? { agentSessionStorage: true } : {}),
        ...(this.agentManager.sessionStorageReadable ? { agentSessionStorageRead: true } : {}),
        connectedHosts: true,
        hostMultiplexing: true,
        // COMPAT(relayProtectedSecurity): added in v0.13.0, remove gate after 2027-04-21.
        relayProtectedSecurity: true,
        // Clients wait for daemon config before listing usage when this is advertised.
        usageSetting: session.canReadDaemonConfig(),
        usageSources: true,
        providerInstallation: true,
        ownedSubscriptions: true,
        providerOptionControls: true,
        entityMetadata: true,
        diffSubscription: true,
        binaryChunkingV1: true,
        agentRequestReceipts: true,
        ...(this.inputQueues.enabled ? { hostInputQueue: true } : {}),
        // COMPAT(fullAutoAccept): added in v2.2.2, remove the gate after 2027-05-01.
        fullAutoAccept: true,
        workspaceRequestReceipts: true,
        creationLifecycle: true,
        hubAgentRpc: true,
        backgroundWorkspaces: true,
        // COMPAT(backgroundAgents): added in v0.15.0; remove gate after 2027-05-03.
        backgroundAgents: true,
        workspaceBaseBranch: true,
        // COMPAT(checkoutWorktreeList): added after v0.16.2, remove gate after 2027-11-19.
        checkoutWorktreeList: true,
        // COMPAT(worktreeRefActions): added after v0.16.2, remove gate after 2027-11-19.
        worktreeRefActions: true,
        // COMPAT(directorySync): added in v0.3.x, remove gate after 2027-02-12.
        directorySync: true,
        // COMPAT(workspaceLabels): added in v0.5.0, remove after 2027-08-14.
        ...(this.workspaceLabelService ? { workspaceLabels: true } : {}),
        // COMPAT(bots): Clisbot Bots, added in v0.9.2-fusion; remove the gate after 2027-03-31.
        // COMPAT(botTemplatePreview): a bot from an existing Project; added in v0.10.3-fusion,
        // remove the gate after 2027-04-08.
        ...(this.botService
          ? { bots: true, botTemplatePreview: true, chatProviderFork: true }
          : {}),
        // COMPAT(connectors): Clisbot Connectors, added in v0.10.2-fusion; remove the gate after 2027-06-30.
        ...(this.connectorService ? { connectors: true } : {}),
        // COMPAT(chatTools): a Chat's tools off list, added in v0.10.2-fusion; remove the gate after 2027-06-30.
        ...(this.connectorService && this.botService ? { chatTools: true } : {}),
        terminalCollection: true,
        // COMPAT(workspaceSetupRun): added in v0.7.3, remove gate after 2027-09-02.
        workspaceSetupRun: true,
        workspaceSetupObservation: true,
        workspaceSortTimes: true,
        // COMPAT(providersSnapshot): keep optional until all clients rely on snapshot flow.
        providersSnapshot: true,
        // COMPAT(providersSnapshotCwd): added in v0.3.2, remove gate after 2027-02-10.
        providersSnapshotCwd: true,
        // COMPAT(checkoutForgeSetAutoMerge): added in v0.2.0-beta.1. Remove the
        // feature gate and legacy fallback after 2027-01-17 once the supported
        // daemon floor is >= v0.2.0.
        checkoutForgeSetAutoMerge: true,
        // COMPAT(checkoutGithubSetAutoMerge): added in v0.1.75 and retained as
        // the fallback for checkoutForgeSetAutoMerge. Stop advertising it after
        // 2027-01-17 once supported floors are >= v0.2.0.
        checkoutGithubSetAutoMerge: true,
        // COMPAT(githubCheckDetails): added in v0.1.92 and retained as the
        // fallback for forgeCheckDetails. Stop advertising it after 2027-01-17
        // once supported floors are >= v0.2.0.
        githubCheckDetails: true,
        // COMPAT(forgeCheckDetails): added in v0.2.0-beta.1. Remove the feature
        // gate and legacy fallback after 2027-01-17 once the supported daemon
        // floor is >= v0.2.0.
        forgeCheckDetails: true,
        // COMPAT(forgeSearch): added in v0.2.0-beta.1. Remove the feature gate
        // and legacy fallback after 2027-01-17 once the supported daemon floor
        // is >= v0.2.0.
        forgeSearch: true,
        // COMPAT(daemonStatusRpc): added in v0.1.76, remove gate after 2026-11-18.
        ...(this.advertiseDaemonStatusRpc ? { daemonStatusRpc: true } : {}),
        // COMPAT(daemonConfigReload): added in v0.4.0, remove gate after 2027-02-14.
        daemonConfigReload: true,
        // COMPAT(speechSettings): added in v0.12.0, remove gate after 2027-04-18.
        speechSettings: true,
        // COMPAT(relayConfig): added in v0.2.6, remove gate after 2027-01-31.
        ...(this.advertiseRelayConfig ? { relayConfig: true } : {}),
        // COMPAT(pushTokenRevocation): added in v0.3.2, remove gate after 2027-02-10.
        pushTokenRevocation: true,
        // COMPAT(notificationScope): added after v2.2.2, remove gate after 2027-05-03.
        notificationScope: true,
        // COMPAT(notificationFollows): added after v2.2.2, remove gate after 2027-05-04.
        notificationFollows: true,
        // COMPAT(notificationNeedsScope): added after v2.2.2, remove gate after 2027-05-04.
        notificationNeedsScope: true,
        // COMPAT(plugins): added in v0.3.0, remove gate after 2027-08-07.
        plugins: true,
        pluginManagement: true,
        pluginGitManagement: true,
        pluginSourceInstallation: true,
        pluginSourceUpdates: true,
        // COMPAT(pluginRegistry): added in v0.16.0, remove gate after 2027-05-15.
        pluginRegistry: true,
        pluginLogs: true,
        ...(this.managedAccessEnforced()
          ? { managedAccessTickets: true, projectWorkspaceCreation: true }
          : {}),
        // COMPAT(terminalProfileGrants): launch by profileId and terminal.profile.list.
        terminalProfileGrants: true,
        // COMPAT(pluginThemes): added in v0.5.0, remove gate after 2027-08-20.
        pluginThemes: true,
        pluginSettings: true,
        pluginTimelineItems: true,
        // COMPAT(pluginSubscriptions): added in v0.15.0, remove gate after 2027-05-02.
        pluginSubscriptions: true,
        // COMPAT(skillManagement): added in v0.4.0, remove gate after 2027-08-16.
        skillManagement: true,
        // COMPAT(idleRuntimeCleanupSetting): added in v0.13.0, remove gate after 2027-04-26.
        idleRuntimeCleanupSetting: true,
        resumeOnStartupSetting: true,
        // COMPAT(terminalRestoreModes): added in v0.1.81, remove gate after 2026-11-23.
        "terminal-restore-modes": true,
        // COMPAT(terminalInputModeReplay): added in v0.2.6, remove gate after 2027-02-02.
        "terminal-input-mode-replay": true,
        // COMPAT(terminalSizeOwnership): added in v0.2.6, remove gate after 2027-02-02.
        "terminal-size-ownership": true,
        // COMPAT(terminalGraphemeWidths): added in v0.15.0, remove gate after 2027-05-01.
        "terminal-grapheme-widths": true,
        workspaceTerminals: true,
        // COMPAT(rewind): added in v0.1.X, drop the gate when floor >= v0.1.X.
        rewind: true,
        // COMPAT(agentTimelinePromptIndex): added in v0.2.X, drop the gate when floor >= v0.2.X.
        agentTimelinePromptIndex: true,
        // COMPAT(agentHistorySearch): added in v0.3.0, remove gate after 2027-02-07.
        agentHistorySearch: true,
        inboxFilters: true,
        // COMPAT(checkoutRefresh): added in v0.1.86, remove gate after 2026-11-29.
        checkoutRefresh: true,
        // COMPAT(workspaceMultiplicity): added in v0.1.97, drop the gate when floor >= v0.1.97
        workspaceMultiplicity: true,
        branchSuggestionPaging: true,
        projectGitCommands: true,
        // COMPAT(projectRemove): added in v0.1.97, drop the gate when floor >= v0.1.97.
        projectRemove: true,
        // COMPAT(projectAdd): added in v0.1.97, drop the gate when floor >= v0.1.97.
        projectAdd: true,
        // COMPAT(projectList): added in v0.2.4, drop the gate when floor >= v0.2.4.
        projectList: true,
        // COMPAT(projectSuggestions): added in v0.14.1, remove gate after 2027-05-01.
        projectSuggestions: true,
        // COMPAT(worktreeRestore): keep through 2027-01-11 for clients older than v0.1.105.
        worktreeRestore: true,
        // COMPAT(workspaceRecovery): added in v0.1.105, remove after 2027-01-11 once daemon floor >= v0.1.105.
        workspaceRecovery: true,
        // COMPAT(workspaceArchiveUndo): added in v0.15.3, remove gate after 2027-05-06.
        workspaceArchiveUndo: true,
        // COMPAT(workspaceFileEditing): added in v0.2.0, remove after 2027-01-18 once daemon floor >= v0.2.0.
        workspaceFileEditing: true,
        // COMPAT(fileByteWrites): added in v0.13.0, remove gate after 2027-04-20.
        fileByteWrites: true,
        // COMPAT(providerUsageList): added in v0.1.98, drop the gate when daemon floor >= v0.1.98.
        providerUsageList: true,
        // COMPAT(agentDetach): added in v0.1.98, remove gate after 2026-12-19 once daemon floor >= v0.1.98.
        agentDetach: true,
        // COMPAT(agentThinkingUpdate): added in v0.2.4, remove gate after 2027-01-28.
        agentThinkingUpdate: true,
        // COMPAT(daemonDiagnostics): added in v0.1.100, remove gate after 2026-12-25 once daemon floor >= v0.1.100.
        daemonDiagnostics: true,
        // COMPAT(daemonSelfUpdate): added in v0.1.93, remove gate after 2026-12-13.
        daemonSelfUpdate: this.daemonRuntimeConfig?.desktopManaged !== true,
        // COMPAT(terminalsSurviveRestart): added in v0.12.0, remove gate after 2027-04-21.
        terminalsSurviveRestart: true,
        // COMPAT(agentForkContext): added in v0.1.102, remove gate after 2026-12-28.
        agentForkContext: true,
        ...(this.hubRelationships?.status().daemonId != null
          ? { channelFileRead: true, channelFileWrite: true }
          : {}),
        // COMPAT(agentForkContextCursor): added in v0.1.108, remove gate after 2027-01-14.
        agentForkContextCursor: true,
        // COMPAT(providerSubagents): added in v0.1.107, remove gate after 2027-01-12.
        providerSubagents: true,
        // COMPAT(agentBackgroundWork): added after v0.11.0-beta.5, remove gate after 2027-04-06.
        agentBackgroundWork: true,
        // COMPAT(agentBackgroundWorkStop): added after v0.15.0, remove after 2027-05-03.
        agentBackgroundWorkStop: true,
        // COMPAT(projectedSubagentTimeline): added after v0.8.0, remove gates after 2027-03-14; retain advertisement.
        projectedSubagentTimeline: true,
        // COMPAT(wholeTurnTimeline): added after v0.13.2 upstream; Clisbot's durable session-storage
        // and in-memory reads both honor `wholeTurns` (session-storage/timeline-page.ts).
        wholeTurnTimeline: true,
        // COMPAT(providerSubagentNesting): added in v0.7, remove gate after 2027-03-04.
        providerSubagentNesting: true,
        // COMPAT(workspacePinning): added in v0.1.107, remove gate after 2027-01-12.
        workspacePinning: true,
        // COMPAT(workspaceMarkUnread): added in v0.5.0, remove after 2027-08-20.
        workspaceMarkUnread: true,
        // COMPAT(hubRelationship): added in v0.1.X, drop the gate when floor >= v0.1.X.
        hubRelationship: true,
        hubEnrollmentIdentity: true,
        // COMPAT(projectGithubClone): added in v0.1.108, remove gate after 2027-01-15.
        projectGithubClone: true,
        // COMPAT(workspaceGithubRepositorySearch): added in v0.1.108, remove gate after 2027-01-15.
        workspaceGithubRepositorySearch: true,
        // COMPAT(projectCreateDirectory): added in v0.1.108, remove gate after 2027-01-15.
        projectCreateDirectory: true,
        projectDirectoryBrowse: true,
        // COMPAT(commitsList): added in v0.1.110, remove gate after 2027-01-16.
        commitsList: true,
        // COMPAT(commitBaseClassification): added in v0.2.0, remove gate after 2027-01-23.
        commitBaseClassification: true,
        // COMPAT(providerRemoval): added in v0.1.105, drop the gate when floor >= v0.1.105.
        providerRemoval: true,
        hopliteProvider: this.providerSnapshotManager.supportsConfigRequiredProvider("hoplite"),
        // COMPAT(fxProvider): added after v0.15.3, remove after 2027-05-09 once host floor includes the bundled adapter.
        fxProvider: this.providerSnapshotManager.supportsConfigRequiredProvider("fx"),
        // COMPAT(gooseProvider): added in v0.17.0, remove after 2027-05-20 once host floor includes the bundled adapter.
        gooseProvider: this.providerSnapshotManager.supportsConfigRequiredProvider("goose"),
        // COMPAT(hermesProvider): added in v0.17.4, remove after 2027-05-23 once host floor includes the bundled adapter.
        hermesProvider: this.providerSnapshotManager.supportsConfigRequiredProvider("hermes"),
        // COMPAT(importSessionWorkspaceTarget): added in v0.1.110, remove gate after 2027-01-16.
        importSessionWorkspaceTarget: true,
        // COMPAT(importSessionSearch): added in v0.7.3, remove gate after 2027-03-02.
        importSessionSearch: true,
        // COMPAT(forgeProviders): added in v0.2.0-beta.1. Drop the gate after
        // 2027-01-17 once the supported daemon floor is >= v0.2.0.
        forgeProviders: true,
        // COMPAT(selectiveAgentTimeline): added in v0.1.106, remove after 2027-01-12.
        selectiveAgentTimeline: true,
        // COMPAT(timelineFreshnessCheck): added after v0.15.3, remove after 2027-05-09.
        timelineFreshnessCheck: true,
        explicitEventSubscriptions: true,
        // COMPAT(canonicalSubmittedPrompts): added in v0.2.6, remove gate after 2027-01-30.
        canonicalSubmittedPrompts: true,
        agentMessageProvenance: true,
        agentMessageBatching: true,
        // COMPAT(agentActiveTurnBehaviors): added in v0.17.2, remove gate after 2027-05-22.
        agentActiveTurnBehaviors: true,
        // COMPAT(stableProjectIdentity): added in v0.1.109, remove gate after 2027-01-15.
        stableProjectIdentity: true,
        // COMPAT(workspaceScriptManagement): added in v0.1.105, remove gate after 2027-01-10.
        workspaceScriptManagement: true,
        // COMPAT(projectCustomIcon): added in v0.2.0, remove after 2027-01-20.
        projectCustomIcon: true,
        // COMPAT(fsEntryOps): added in v0.3.0, remove gate after 2027-02-08.
        fsEntryOps: true,
        // COMPAT(fsEntryDuplicate): added in v0.3.0, remove gate after 2027-02-09.
        fsEntryDuplicate: true,
        // COMPAT(checkoutDiscardChanges): added in v0.3.0, remove gate after 2027-02-08.
        checkoutDiscardChanges: true,
        checkoutDiffAll: true,
        // COMPAT(agentProfiles): added in v0.3.2, remove gate after 2027-02-11.
        agentProfiles: true,
        // COMPAT(agentConfigApply): added in v0.3.2, remove gate after 2027-02-11.
        agentConfigApply: true,
        ...this.clisbotScheduleFeatures(),
        ...this.clisbotChatFeatures(),
      },
    };
  }

  private clisbotChatFeatures() {
    // COMPAT(chatToolDisplay): added in v2.0.4, remove gate after 2027-04-12.
    // A Bot's `display` and a group's `toolCallDisplay` patch; only with Bots and Chats.
    return this.botService && this.chatService ? { chatToolDisplay: true as const } : {};
  }

  private clisbotScheduleFeatures() {
    return {
      // COMPAT(scheduleExistingWorkspace): added in v0.10.3, remove gate after 2027-04-07.
      // A `new-agent` schedule may run each session in an existing workspace.
      scheduleExistingWorkspace: true,
      // COMPAT(scheduleChatDelivery): added in v0.10.3, remove gate after 2027-04-07.
      // A heartbeat on a Bot session may run through its Chat (`target.chatId`); only with Chats.
      ...(this.chatService ? { scheduleChatDelivery: true } : {}),
    } as const;
  }

  private createServerInfoMessage(
    session: Session,
    deviceCredential?: SessionAdmission["deviceCredential"],
  ): WSOutboundMessage {
    return {
      type: "session",
      message: {
        type: "status",
        payload: {
          ...this.buildServerInfoStatusPayload(session),
          ...(deviceCredential ? { deviceCredential } : {}),
        },
      },
    };
  }

  private createDaemonConfigChangedMessage(config: MutableDaemonConfig): WSOutboundMessage {
    return wrapSessionMessage({
      type: "status",
      payload: {
        status: "daemon_config_changed",
        config: toWireDaemonConfig(config),
      },
    });
  }

  private broadcastCapabilitiesUpdate(): void {
    for (const connection of new Set(this.sessions.values())) {
      if (
        ![...connection.sockets].some((socket) =>
          connection.session.wantsSourceEvent(socket, "status.server_info"),
        )
      )
        continue;
      connection.session.publish({
        type: "status",
        payload: this.buildServerInfoStatusPayload(connection.session),
      });
    }
  }

  private broadcastDaemonConfigChanged(config: MutableDaemonConfig): void {
    this.broadcast(this.createDaemonConfigChangedMessage(config));
  }

  private bindSocketHandlers(ws: WebSocketLike): void {
    ws.on("message", (...args: unknown[]) => {
      const data = args[0] as Buffer | ArrayBuffer | Buffer[] | string;
      try {
        this.chunkedSocket(ws).receive(typeof data === "string" ? data : bufferFromWsData(data));
      } catch (error) {
        if (!(error instanceof ChunkedTransportProtocolError)) throw error;
        ws.close(1002, "Invalid chunked transport");
      }
    });

    ws.on("close", async (...args: unknown[]) => {
      this.chunkedSockets.get(ws)?.close();
      const code = args[0];
      const reason = args[1];
      await this.detachSocket(ws, {
        code: typeof code === "number" ? code : undefined,
        reason,
      });
    });

    ws.on("error", async (...args: unknown[]) => {
      const error = args[0];
      const err = error instanceof Error ? error : new Error(String(error));
      const active = this.sessions.get(ws);
      const pending = this.pendingConnections.get(ws);
      const log = active?.connectionLogger ?? pending?.connectionLogger ?? this.logger;
      log.error({ err }, "Client error");
      await this.detachSocket(ws, { error: err });
    });
  }

  public resolveVoiceSpeakHandler(callerAgentId: string): VoiceSpeakHandler | null {
    return this.voiceSpeakHandlers.get(callerAgentId) ?? null;
  }

  public resolveVoiceCallerContext(callerAgentId: string): VoiceCallerContext | null {
    return this.voiceCallerContexts.get(callerAgentId) ?? null;
  }

  private async detachSocket(
    ws: WebSocketLike,
    details: {
      code?: number;
      reason?: unknown;
      error?: Error;
    },
  ): Promise<void> {
    this.hostLinks.get(ws)?.close();
    this.hostLinks.delete(ws);

    this.applicationSocketLease.release(ws);
    const identity = this.socketIdentities.get(ws);
    const identityFields = identity ? toConnectionLogFields(identity) : {};
    const pending = this.clearPendingConnection(ws);
    if (pending) {
      this.incrementRuntimeCounter("pendingDisconnected");
      pending.connectionLogger.info(
        {
          ...identityFields,
          code: details.code,
          reason: stringifyCloseReason(details.reason),
        },
        "Pending client disconnected",
      );
      this.socketIdentities.delete(ws);
      this.finishPluginSocketCleanup(ws);
      return;
    }

    const connection = this.sessions.get(ws);
    if (!connection) {
      if (identity) {
        this.logger.info(
          {
            ...identityFields,
            code: details.code,
            reason: stringifyCloseReason(details.reason),
          },
          "Client socket closed without active session",
        );
        this.socketIdentities.delete(ws);
      }
      this.finishPluginSocketCleanup(ws);
      return;
    }

    this.sessions.delete(ws);
    connection.sockets.delete(ws);
    connection.session.clearAgentTimelineSubscription(ws);
    this.socketIdentities.delete(ws);

    if (connection.sockets.size === 0) {
      if (connection.lifecycle === "ephemeral-plugin") {
        this.pluginSocketIds.delete(ws);
        await this.cleanupConnection(connection, "Plugin session disconnected");
        this.finishPluginSocketCleanup(ws);
        return;
      }
      if (connection.session.isRouted()) {
        await this.cleanupConnection(connection, "Routed session disconnected");
        return;
      }
      this.incrementRuntimeCounter("sessionDisconnectedWaitingReconnect");
      if (connection.externalDisconnectCleanupTimeout) {
        clearTimeout(connection.externalDisconnectCleanupTimeout);
      }
      const timeout = setTimeout(() => {
        if (connection.externalDisconnectCleanupTimeout !== timeout) {
          return;
        }
        connection.externalDisconnectCleanupTimeout = null;
        void this.cleanupConnection(connection, "Client disconnected (grace timeout)");
      }, EXTERNAL_SESSION_DISCONNECT_GRACE_MS);
      connection.externalDisconnectCleanupTimeout = timeout;

      connection.connectionLogger.info(
        {
          ...identityFields,
          code: details.code,
          reason: stringifyCloseReason(details.reason),
          reconnectGraceMs: EXTERNAL_SESSION_DISCONNECT_GRACE_MS,
        },
        "Client disconnected; waiting for reconnect",
      );
      return;
    }

    if (connection.sockets.size > 0) {
      this.incrementRuntimeCounter("sessionSocketDisconnectedAttached");
      connection.connectionLogger.info(
        {
          ...identityFields,
          remainingSockets: connection.sockets.size,
          code: details.code,
          reason: stringifyCloseReason(details.reason),
        },
        "Client socket disconnected; session remains attached",
      );
      return;
    }

    await this.cleanupConnection(connection, "Client disconnected");
    this.finishPluginSocketCleanup(ws);
  }

  private finishPluginSocketCleanup(ws: WebSocketLike): void {
    const resolve = this.pluginSocketCleanup.get(ws);
    if (!resolve) return;
    this.pluginSocketCleanup.delete(ws);
    resolve();
  }

  private async cleanupConnection(
    connection: SessionConnection,
    logMessage: string,
  ): Promise<void> {
    this.incrementRuntimeCounter("sessionCleanup");
    if (connection.lifecycle === "reconnectable" && connection.externalDisconnectCleanupTimeout) {
      clearTimeout(connection.externalDisconnectCleanupTimeout);
      connection.externalDisconnectCleanupTimeout = null;
    }
    if (connection.managedLeaseExpiryTimeout) {
      clearTimeout(connection.managedLeaseExpiryTimeout);
      connection.managedLeaseExpiryTimeout = null;
    }
    if (connection.managedLeaseRefreshTimeout) {
      clearTimeout(connection.managedLeaseRefreshTimeout);
      connection.managedLeaseRefreshTimeout = null;
    }

    for (const socket of connection.sockets) {
      this.sessions.delete(socket);
      this.socketIdentities.delete(socket);
    }
    connection.sockets.clear();
    if (connection.lifecycle === "reconnectable") {
      const existing = this.externalSessionsByKey.get(connection.sessionKey);
      if (existing === connection) {
        this.externalSessionsByKey.delete(connection.sessionKey);
      }
    }

    connection.connectionLogger.trace(
      { clientId: connection.clientId, totalSessions: this.sessions.size },
      logMessage,
    );
    await connection.session.cleanup();
  }

  public revokeManagedLeases(leaseIds: readonly string[]): number {
    const requested = new Set(leaseIds);
    // A device that is offline has no connection left to close, but its push token still
    // carries the lease. Until it renews, it gets only notifications that identify nothing.
    for (const leaseId of requested) {
      try {
        this.pushNotifications.markLeaseUnconfirmed(leaseId);
      } catch (error) {
        this.logger.warn({ err: error, leaseId }, "Failed to withhold a revoked push subscription");
      }
    }
    const connections = new Set<SessionConnection>([
      ...this.sessions.values(),
      ...this.externalSessionsByKey.values(),
    ]);
    let revoked = 0;
    for (const connection of connections) {
      if (connection.managedLeaseId === null || !requested.has(connection.managedLeaseId)) continue;
      revoked += 1;
      void this.closeManagedConnection(connection, "Managed access lease revoked");
    }
    return revoked;
  }

  private scheduleManagedLease(connection: SessionConnection, leaseExpiresAt: number): void {
    if (connection.managedLeaseExpiryTimeout) {
      clearTimeout(connection.managedLeaseExpiryTimeout);
    }
    if (connection.managedLeaseRefreshTimeout) {
      clearTimeout(connection.managedLeaseRefreshTimeout);
      connection.managedLeaseRefreshTimeout = null;
    }
    const remainingMs = Math.max(0, leaseExpiresAt - Date.now());
    const expiryTimeout = setTimeout(() => {
      if (connection.managedLeaseExpiryTimeout !== expiryTimeout) return;
      connection.managedLeaseExpiryTimeout = null;
      if (connection.managedLeaseRefreshUnreachable) {
        // The Hub never answered the renewal; nothing was revoked. The client keeps the Host and
        // reconnects with a fresh ticket once the Hub is reachable again.
        void this.closeManagedConnection(connection, MANAGED_ACCESS_UNAVAILABLE_REASON, {
          code: MANAGED_ACCESS_UNAVAILABLE_CLOSE_CODE,
        });
        return;
      }
      void this.closeManagedConnection(connection, "Managed access lease expired");
    }, remainingMs);
    expiryTimeout.unref?.();
    connection.managedLeaseExpiryTimeout = expiryTimeout;

    if (!this.managedAccess.resolver?.refresh || connection.managedLeaseId === null) return;
    const refreshDelayMs = Math.max(1_000, Math.floor(remainingMs * (2 / 3)));
    const refreshTimeout = setTimeout(() => {
      if (connection.managedLeaseRefreshTimeout !== refreshTimeout) return;
      connection.managedLeaseRefreshTimeout = null;
      void this.refreshManagedLease(connection, leaseExpiresAt);
    }, refreshDelayMs);
    refreshTimeout.unref?.();
    connection.managedLeaseRefreshTimeout = refreshTimeout;
  }

  private async refreshManagedLease(
    connection: SessionConnection,
    currentLeaseExpiresAt: number,
  ): Promise<void> {
    const leaseId = connection.managedLeaseId;
    const refresh = this.managedAccess.resolver?.refresh;
    if (leaseId === null || refresh === undefined) return;
    try {
      const admission = await refresh(leaseId);
      connection.managedLeaseRefreshUnreachable = false;
      if (connection.managedLeaseExpiryTimeout === null) return;
      if (
        admission.leaseId !== leaseId ||
        admission.principalId !== connection.principalId ||
        managedAuthoritySignature(admission) !== connection.managedAuthoritySignature
      ) {
        this.requestManagedAdmissionRebind(connection);
        return;
      }
      if (
        admission.leaseExpiresAt <= currentLeaseExpiresAt ||
        !connection.session.extendManagedLease(leaseId, admission.leaseExpiresAt)
      ) {
        connection.connectionLogger.warn(
          { leaseId },
          "Managed access refresh did not extend the lease",
        );
        return;
      }
      this.scheduleManagedLease(connection, admission.leaseExpiresAt);
    } catch (error) {
      if (isDefinitiveAdmissionDenial(error)) {
        connection.connectionLogger.warn({ err: error, leaseId }, "Hub refused the lease renewal");
        void this.closeManagedConnection(connection, "Managed access lease revoked");
        return;
      }
      connection.managedLeaseRefreshUnreachable = true;
      const remainingMs = currentLeaseExpiresAt - Date.now();
      connection.connectionLogger.warn({ err: error, leaseId }, "Managed access refresh failed");
      if (remainingMs <= 1_000 || connection.managedLeaseExpiryTimeout === null) return;
      const retryDelayMs = Math.max(1_000, Math.min(30_000, Math.floor(remainingMs / 4)));
      const retryTimeout = setTimeout(() => {
        if (connection.managedLeaseRefreshTimeout !== retryTimeout) return;
        connection.managedLeaseRefreshTimeout = null;
        void this.refreshManagedLease(connection, currentLeaseExpiresAt);
      }, retryDelayMs);
      retryTimeout.unref?.();
      connection.managedLeaseRefreshTimeout = retryTimeout;
    }
  }

  private requestManagedAdmissionRebind(connection: SessionConnection): void {
    connection.connectionLogger.info(
      { leaseId: connection.managedLeaseId },
      "Managed access authority changed; waiting for a new ticket",
    );
    if (connection.sockets.size === 0) return;
    this.closeConnectionSockets(
      connection,
      MANAGED_ACCESS_REBIND_CLOSE_CODE,
      MANAGED_ACCESS_REBIND_REASON,
    );
  }

  private async closeManagedConnection(
    connection: SessionConnection,
    reason: string,
    options: { code?: number } = {},
  ): Promise<void> {
    if (connection.managedLeaseId !== null) {
      try {
        // The device may simply be in the background; it renews when it reconnects.
        this.pushNotifications.markLeaseUnconfirmed(connection.managedLeaseId);
      } catch (error) {
        this.logger.warn(
          { err: error, leaseId: connection.managedLeaseId },
          "Failed to revoke managed push subscription",
        );
      }
    }
    for (const socket of connection.sockets) {
      this.hostLinks.get(socket)?.close("permission_denied");
      this.hostLinks.delete(socket);
      try {
        socket.close(options.code ?? WS_CLOSE_MANAGED_ACCESS_REVOKED, reason);
      } catch {
        // Cleanup below remains authoritative even if the transport close fails.
      }
    }
    await this.cleanupConnection(connection, reason);
  }

  private handleInvalidInboundMessage(args: {
    ws: WebSocketLike;
    parsed: unknown;
    parsedMessage: { success: false; error: { message: string } } & Record<string, unknown>;
    pendingConnection: PendingConnection | undefined;
    activeConnection: SessionConnection | undefined;
    log: pino.Logger;
  }): void {
    const { ws, parsed, parsedMessage, pendingConnection, activeConnection, log } = args;
    this.incrementRuntimeCounter("validationFailed");
    if (pendingConnection) {
      pendingConnection.connectionLogger.warn(
        { error: parsedMessage.error.message },
        "Rejected pending message before hello",
      );
      this.clearPendingConnection(ws);
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
      } catch {
        // ignore close errors
      }
      return;
    }

    const requestInfo = extractRequestInfoFromUnknownWsInbound(parsed);
    const isUnknownSchema =
      requestInfo?.requestId != null &&
      typeof parsed === "object" &&
      parsed != null &&
      "type" in parsed &&
      (parsed as { type?: unknown }).type === "session";

    log.warn(
      {
        clientId: activeConnection?.clientId,
        requestId: requestInfo?.requestId,
        requestType: requestInfo?.requestType,
        error: parsedMessage.error.message,
      },
      "WS inbound message validation failed",
    );

    activeConnection?.session.delivery.protocolFailure(ws, {
      ...requestInfo,
      error: isUnknownSchema
        ? `Unknown request, try upgrading the daemon (currently v${this.daemonVersion})`
        : `Invalid message: ${parsedMessage.error.message}`,
      code: isUnknownSchema ? "unknown_schema" : "invalid_message",
    });
  }

  private maybeHandleBinaryFrame(params: {
    ws: WebSocketLike;
    buffer: Buffer;
    activeConnection: SessionConnection | undefined;
    log: pino.Logger;
  }): boolean {
    const { ws, buffer, activeConnection, log } = params;
    const asBytes = asUint8Array(buffer);
    if (!asBytes) {
      return false;
    }
    const decodedFrame = decodeBinaryFrame(asBytes);
    if (asBytes[0] === HOST_ROUTE_OPCODE && !decodedFrame) {
      ws.close(1008, "Invalid host routing frame");
      return true;
    }
    if (decodedFrame?.kind === "host_route") {
      const link = this.hostLinks.get(ws);
      if (link && !activeConnection?.session.canUseConnectedHosts()) {
        link.close("permission_denied");
        this.hostLinks.delete(ws);
        return true;
      }
      if (link?.binary(decodedFrame.frame)) return true;
    }
    if (!decodedFrame) {
      return false;
    }
    if (!activeConnection) {
      this.incrementRuntimeCounter("binaryBeforeHelloRejected");
      log.warn("Rejected binary frame before hello");
      this.clearPendingConnection(ws);
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Session message before hello");
      } catch {
        // ignore close errors
      }
      return true;
    }
    void Promise.resolve(activeConnection.session.handleBinaryFrame(decodedFrame, ws)).catch(
      (error: unknown) => {
        this.handleRawMessageError({
          ws,
          data: buffer,
          error,
          log: activeConnection.connectionLogger,
        });
      },
    );
    return true;
  }

  private handlePendingConnectionMessage(params: {
    ws: WebSocketLike;
    message: WSInboundMessage;
    pendingConnection: PendingConnection;
  }): void {
    const { ws, message, pendingConnection } = params;
    if (message.type === "hello" && !pendingConnection.authenticating) {
      void this.handleHelloSafely({
        ws,
        message,
        pending: pendingConnection,
      });
      return;
    }

    pendingConnection.connectionLogger.warn(
      {
        messageType: message.type,
      },
      "Rejected pending message before hello",
    );
    this.incrementRuntimeCounter("pendingMessageRejectedBeforeHello");
    this.clearPendingConnection(ws);
    try {
      ws.close(WS_CLOSE_INVALID_HELLO, "Session message before hello");
    } catch {
      // ignore close errors
    }
  }

  private handleRawMessage(
    ws: WebSocketLike,
    data: Buffer | ArrayBuffer | Buffer[] | string,
  ): void {
    if (
      this.connectionLifecycle === "stopping" ||
      (this.connectionLifecycle === "starting" && !this.pluginSocketIds.has(ws))
    ) {
      return;
    }

    this.applicationSocketLease.renew(ws);

    const activeConnection = this.sessions.get(ws);
    const pendingConnection = this.pendingConnections.get(ws);
    const log =
      activeConnection?.connectionLogger ?? pendingConnection?.connectionLogger ?? this.logger;

    try {
      const buffer = bufferFromWsData(data);
      const binaryHandled = this.maybeHandleBinaryFrame({
        ws,
        buffer,
        activeConnection,
        log,
      });
      if (binaryHandled) {
        return;
      }

      const parsed = JSON.parse(buffer.toString());
      const parsedMessage = WSInboundMessageSchema.safeParse(parsed);
      if (!parsedMessage.success) {
        this.handleInvalidInboundMessage({
          ws,
          parsed,
          parsedMessage,
          pendingConnection,
          activeConnection,
          log,
        });
        return;
      }

      const message = parsedMessage.data;
      this.recordInboundMessageType(message.type);

      if (message.type === "ping" && activeConnection) {
        // A plugin socket is IPC to a child this daemon already supervises, not
        // an abandonable application socket.
        if (!this.pluginSocketIds.has(ws)) {
          this.applicationSocketLease.claim(ws);
        }
        this.sendToClient(ws, { type: "pong" });
        return;
      }

      if (pendingConnection) {
        this.handlePendingConnectionMessage({
          ws,
          message,
          pendingConnection,
        });
        return;
      }

      if (message.type === "recording_state") {
        return;
      }

      if (!activeConnection) {
        this.incrementRuntimeCounter("missingConnectionForMessage");
        this.logger.error("No connection found for websocket");
        return;
      }

      if (message.type === "hello") {
        this.incrementRuntimeCounter("unexpectedHelloOnActiveConnection");
        activeConnection.connectionLogger.warn("Received hello on active connection");
        try {
          ws.close(WS_CLOSE_INVALID_HELLO, "Unexpected hello");
        } catch {
          // ignore close errors
        }
        return;
      }

      if (message.type === "session") {
        void this.dispatchSessionMessage(ws, activeConnection, message).catch((error: unknown) => {
          this.handleRawMessageError({
            ws,
            data,
            error,
            log: activeConnection.connectionLogger,
          });
        });
      }
    } catch (error) {
      this.handleRawMessageError({ ws, data, error, log });
    }
  }

  private hostLink(ws: WebSocketLike, connection: SessionConnection): DaemonLinkEndpoint {
    let link = this.hostLinks.get(ws);
    if (!link) {
      link = new DaemonLinkEndpoint({
        identity: JSON.stringify([connection.principalId, connection.clientId]),
        permissions: () => connection.session.getPermissions(),
        routed: () => connection.session.isRouted(),
        bufferedAmount: () => this.socketBufferedAmount(ws),
        delivery: connection.session.delivery,
        admit: (socket, permissions) =>
          this.attachSocket(socket, undefined, undefined, false, {
            principalId: connection.principalId,
            permissions,
          }),
      });
      this.hostLinks.set(ws, link);
    }
    return link;
  }

  private async dispatchSessionMessage(
    ws: WebSocketLike,
    activeConnection: SessionConnection,
    message: Extract<WSInboundMessage, { type: "session" }>,
  ): Promise<void> {
    const link = this.hostLink(ws, activeConnection);
    if (link.handles(message.message)) {
      await activeConnection.session.delivery.request(ws, message.message, async () => {
        if (!activeConnection.session.allowsInbound(message.message)) {
          link.close("permission_denied");
          this.hostLinks.delete(ws);
          if ("requestId" in message.message && typeof message.message.requestId === "string")
            activeConnection.session.delivery.reply({
              type: "rpc_error",
              payload: {
                requestId: message.message.requestId,
                requestType: message.message.type,
                code: "permission_denied",
                error: "Connected hosts require unrestricted Host authority and tunnel.manage",
              },
            });
          return;
        }
        await link.dispatch(message.message);
      });
      return;
    }
    this.recordInboundSessionRequestType(message.message.type);
    if (message.message.type === "managed_access.lease.revoke.request") {
      const identity = this.socketIdentities.get(ws);
      if (
        identity?.transport !== "hub" ||
        !activeConnection.session.allowsInbound(message.message)
      ) {
        this.sendToClient(
          ws,
          wrapSessionMessage({
            type: "rpc_error",
            payload: {
              requestId: message.message.requestId,
              requestType: message.message.type,
              error: "Managed access lease revocation requires Hub authority",
              code: "access_denied",
            },
          }),
        );
        return;
      }
      const revokedCount = this.revokeManagedLeases(message.message.leaseIds);
      this.sendToClient(
        ws,
        wrapSessionMessage({
          type: "managed_access.lease.revoke.response",
          payload: { requestId: message.message.requestId, revokedCount },
        }),
      );
      return;
    }
    const controlRpc = getControlRpcLogInfo(message.message);
    if (controlRpc) {
      const identity = this.socketIdentities.get(ws);
      let connectionFields: Record<string, unknown>;
      if (identity) {
        connectionFields = toConnectionLogFields(identity);
      } else {
        connectionFields = { clientId: activeConnection.clientId };
      }
      activeConnection.connectionLogger.warn(
        {
          ...connectionFields,
          ...controlRpc,
        },
        "ws_control_rpc_received",
      );
    }
    const startMs = performance.now();
    await activeConnection.session.handleMessage(message.message, ws);
    const durationMs = performance.now() - startMs;
    this.recordRequestLatency(message.message.type, durationMs);

    if (durationMs >= SLOW_REQUEST_THRESHOLD_MS) {
      activeConnection.connectionLogger.warn(
        {
          requestType: message.message.type,
          durationMs: Math.round(durationMs),
          inflightRequests: activeConnection.session.getRuntimeMetrics().inflightRequests,
        },
        "ws_slow_request",
      );
    }
  }

  private handleRawMessageError(params: {
    ws: WebSocketLike;
    data: Buffer | ArrayBuffer | Buffer[] | string;
    error: unknown;
    log: pino.Logger;
  }): void {
    const { ws, data, error, log } = params;
    const err = error instanceof Error ? error : new Error(String(error));
    // Inbound frames can contain hello.auth.password or session secrets.
    log.error({ errorName: err.name }, "Failed to parse/handle message");

    if (this.pendingConnections.has(ws)) {
      this.clearPendingConnection(ws);
      try {
        ws.close(WS_CLOSE_INVALID_HELLO, "Invalid hello");
      } catch {
        // ignore close errors
      }
      return;
    }

    const requestInfo = extractRequestInfoFromUnknownWsInbound(
      this.decodeRawMessagePayloadForError(data),
    );
    this.sessions.get(ws)?.session.delivery.protocolFailure(ws, {
      ...requestInfo,
      error: `Invalid message: ${err.message}`,
      code: "invalid_message",
    });
  }

  private decodeRawMessagePayloadForError(data: Buffer | ArrayBuffer | Buffer[] | string): unknown {
    try {
      return JSON.parse(bufferFromWsData(data).toString());
    } catch {
      return null;
    }
  }

  private incrementRuntimeCounter(counter: keyof WebSocketRuntimeCounters): void {
    this.runtimeMetrics.incrementCounter(counter);
  }

  private recordInboundMessageType(type: string): void {
    this.runtimeMetrics.recordInboundMessage(type);
  }

  private recordInboundSessionRequestType(type: string): void {
    this.runtimeMetrics.recordInboundSessionRequest(type);
  }

  private recordRequestLatency(type: string, durationMs: number): void {
    this.runtimeMetrics.recordRequestLatency(type, durationMs);
  }

  private collectSessionRuntimeMetrics(): WebSocketRuntimeMetrics {
    const uniqueConnections = new Set<SessionConnection>(this.externalSessionsByKey.values());
    let terminalDirectorySubscriptionCount = 0;
    let terminalSubscriptionCount = 0;
    let workspaceGitWatchedDirectoryCount = 0;
    let workspaceGitWorkspaceRecordCount = 0;
    let workspaceGitSubscriptionCount = 0;
    let inflightRequests = 0;
    let peakInflightRequests = 0;

    for (const connection of uniqueConnections) {
      const sessionMetrics = connection.session.getRuntimeMetrics();
      terminalDirectorySubscriptionCount += sessionMetrics.terminalDirectorySubscriptionCount;
      terminalSubscriptionCount += sessionMetrics.terminalSubscriptionCount;
      workspaceGitWatchedDirectoryCount += sessionMetrics.workspaceGitWatchedDirectoryCount;
      workspaceGitWorkspaceRecordCount += sessionMetrics.workspaceGitWorkspaceRecordCount;
      workspaceGitSubscriptionCount += sessionMetrics.workspaceGitSubscriptionCount;
      inflightRequests += sessionMetrics.inflightRequests;
      peakInflightRequests = Math.max(peakInflightRequests, sessionMetrics.peakInflightRequests);
      connection.session.resetPeakInflight();
    }

    return {
      ...this.checkoutDiffManager.getMetrics(),
      terminalDirectorySubscriptionCount,
      terminalSubscriptionCount,
      workspaceGitWatchedDirectoryCount,
      workspaceGitWorkspaceRecordCount,
      workspaceGitSubscriptionCount,
      inflightRequests,
      peakInflightRequests,
    };
  }

  private flushRuntimeMetrics(options?: { final?: boolean }): void {
    const runtimeMetrics = this.runtimeMetrics.snapshotAndReset();
    const activeConnections = new Set<SessionConnection>(this.sessions.values()).size;
    const activeSockets = this.sessions.size;
    const pendingConnections = this.pendingConnections.size;
    const reconnectGraceSessions = [...this.externalSessionsByKey.values()].filter(
      (connection) =>
        connection.sockets.size === 0 && connection.externalDisconnectCleanupTimeout !== null,
    ).length;
    const sessionMetrics = this.collectSessionRuntimeMetrics();
    const agentSnapshot = this.agentManager.getMetricsSnapshot();
    const gitCommandMetrics = snapshotGitCommandRuntimeMetrics();
    const loggedMetrics = {
      windowMs: runtimeMetrics.windowMs,
      final: Boolean(options?.final),
      sessions: {
        activeConnections,
        externalSessionKeys: this.externalSessionsByKey.size,
        reconnectGraceSessions,
      },
      sockets: {
        activeSockets,
        pendingConnections,
      },
      counters: runtimeMetrics.counters,
      inboundMessageTypesTop: runtimeMetrics.inboundMessageTypesTop,
      inboundSessionRequestTypesTop: runtimeMetrics.inboundSessionRequestTypesTop,
      outboundMessageTypesTop: runtimeMetrics.outboundMessageTypesTop,
      outboundSessionMessageTypesTop: runtimeMetrics.outboundSessionMessageTypesTop,
      outboundAgentStreamTypesTop: runtimeMetrics.outboundAgentStreamTypesTop,
      outboundAgentStreamAgentsTop: runtimeMetrics.outboundAgentStreamAgentsTop,
      outboundBinaryFrameTypesTop: runtimeMetrics.outboundBinaryFrameTypesTop,
      bufferedAmount: runtimeMetrics.bufferedAmount,
      eventLoopDelay: this.snapshotEventLoopDelay(),
      uptimeSeconds: getProcessUptimeSeconds(),
      memory: getProcessMemoryDiagnostics(),
      runtime: sessionMetrics,
      latency: runtimeMetrics.latency,
      agents: agentSnapshot,
      git: {
        commands: gitCommandMetrics,
        workspaceService: this.workspaceGitService.getMetrics(),
      },
    } satisfies WebSocketRuntimeMetricsLogPayload;

    this.lastRuntimeMetricsSnapshot = {
      collectedAt: new Date().toISOString(),
      ...loggedMetrics,
    };
    this.logger.info(loggedMetrics, "ws_runtime_metrics");
  }

  private getClientActivityState(session: Session, source: object): ClientPresenceState {
    const activity = session.getClientActivity(source);
    if (!activity) {
      return {
        appVisible: false,
        focusedAgentId: null,
        focusedTerminalId: null,
        lastActivityAtMs: null,
      };
    }

    return {
      appVisible: activity.appVisible,
      focusedAgentId: activity.focusedAgentId,
      focusedTerminalId: activity.focusedTerminalId,
      lastActivityAtMs: activity.lastActivityAt.getTime(),
    };
  }

  private async broadcastAgentAttention(params: {
    agentId: string;
    provider: AgentProvider;
    reason: "finished" | "error" | "permission";
    attentionTimestamp: Date | null;
  }): Promise<void> {
    const agent = this.agentManager.getAgent(params.agentId);
    if (!agent?.workspaceId) {
      return;
    }
    const clientEntries: AttentionClient<WebSocketLike>[] = [];

    for (const [ws, connection] of this.sessions) {
      if (
        !connection.session.allowsNotificationAbout({ agentId: params.agentId }) ||
        (connection.session.delivery.isModern(ws)
          ? !connection.session.wantsSourceEvent(ws, "agent_attention_required")
          : !(await connection.session.subscribesToAgent(agent, ws)))
      )
        continue;
      clientEntries.push({
        client: ws,
        reader: connection.session.notificationReader(),
        state: this.getClientActivityState(connection.session, ws),
      });
    }

    const notificationEntries = clientEntries.filter(({ client: ws }) =>
      this.sessions.get(ws)?.session.wantsSourceNotification(ws, "agent_attention_required"),
    );
    const nowMs = Date.now();
    const assistantMessage = await this.agentManager.getLastAssistantMessage(params.agentId);
    const notification = buildAgentAttentionNotificationPayload({
      reason: params.reason,
      serverId: this.serverId,
      workspaceId: agent.workspaceId,
      agentId: params.agentId,
      assistantMessage,
      permissionRequest: findLatestPermissionRequest(agent.pendingPermissions),
    });

    const evidence = await agentNotificationEvidence(agent, async (agentId) => {
      return this.agentManager.getAgent(agentId) ?? (await this.agentStorage.get(agentId));
    });
    // A failure is in-app only, except for readers who asked to hear only what needs them.
    const pushable = isPushEligibleAttentionReason(params.reason);
    const plan = this.planOncePerUnreadFinish(
      params,
      planAttentionAudience({
        clients: notificationEntries,
        allows: allowsAgentNotification(
          evidence,
          params.reason === "finished" ? "update" : "needs",
          (reader) =>
            this.notificationFollows.isFollowing(
              notificationReaderKey(reader.actor),
              params.agentId,
            ),
        ),
        focusTarget: { kind: "agent", id: params.agentId },
        pushEligible: (reader) => pushable || reader.scope === "needs",
        nowMs,
      }),
    );

    const projectId = await this.projectIdForWorkspace(agent.workspaceId);
    void this.pushNotificationSender
      .send(notification, {
        ...(projectId === null ? {} : { projectId }),
        recipients: plan.pushRecipients,
        confirmLease: this.confirmLeaseFor(
          "agent_attention_required",
          (authorization) =>
            projectId !== null &&
            authorization.project(projectId)?.privileges.has("project.use") === true,
        ),
      })
      .catch((err) => {
        this.logger.warn({ err, agentId: params.agentId }, "Failed to send push notification");
      });

    for (const { client: ws } of clientEntries) {
      const shouldNotify = plan.inAppRecipients.has(ws);
      const timestamp = new Date().toISOString();
      const connection = this.sessions.get(ws);
      const attentionPayload = {
        agentId: params.agentId,
        reason: params.reason,
        timestamp,
        shouldNotify,
        notification,
      };
      const message = wrapSessionMessage(
        connection?.session.delivery.isModern(ws) ||
          connection?.session.supportsForSource(CLIENT_CAPS.selectiveAgentTimeline, ws)
          ? {
              type: "agent_attention_required",
              payload: attentionPayload,
            }
          : {
              type: "agent_stream",
              payload: {
                agentId: params.agentId,
                event: {
                  type: "attention_required",
                  provider: params.provider,
                  reason: params.reason,
                  timestamp,
                  shouldNotify,
                  notification,
                },
                timestamp,
              },
            },
      );

      if (message.type === "session" && this.sessions.get(ws)?.session.delivery.isModern(ws))
        this.sessions.get(ws)!.session.publishToSource(ws, message.message);
      else this.sendToClient(ws, message);
    }
  }

  // An agent can finish many times while its first finish is unread, for example when it
  // reacts to each event of a background task. The user hears about an unread finish once.
  // A finish that was not delivered, because the user had the agent on screen, does not count.
  private planOncePerUnreadFinish(
    params: { agentId: string; reason: string; attentionTimestamp: Date | null },
    plan: AttentionAudiencePlan<WebSocketLike>,
  ): AttentionAudiencePlan<WebSocketLike> {
    if (params.reason !== "finished" || params.attentionTimestamp === null) {
      return plan;
    }
    const unreadFinishAt = params.attentionTimestamp.getTime();
    if (this.notifiedUnreadFinishAt.get(params.agentId) === unreadFinishAt) {
      return { inAppRecipients: new Set(), pushRecipients: () => false };
    }
    const markNotified = () => this.notifiedUnreadFinishAt.set(params.agentId, unreadFinishAt);
    // Clisbot plans per reader: the finish counts once any reader is notified in the app or
    // any reader's token is selected for a push.
    if (plan.inAppRecipients.size > 0) markNotified();
    return {
      inAppRecipients: plan.inAppRecipients,
      pushRecipients: (reader) => {
        const selected = plan.pushRecipients(reader);
        if (selected) markNotified();
        return selected;
      },
    };
  }

  private async broadcastTerminalAttention(params: {
    terminalId: string;
    cwd: string;
    workspaceId?: string;
    terminalName: string;
    reason: TerminalAttentionReason;
  }): Promise<void> {
    const clientEntries: AttentionClient<WebSocketLike>[] = [];

    for (const [ws, connection] of this.sessions) {
      if (
        !connection.session.allowsNotificationAbout({ terminalId: params.terminalId }) ||
        (connection.session.delivery.isModern(ws)
          ? !connection.session.wantsSourceEvent(ws, "terminal_attention_required")
          : !(await connection.session.subscribesToTerminalDirectory(
              {
                cwd: params.cwd,
                ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
              },
              ws,
            )))
      ) {
        continue;
      }
      clientEntries.push({
        client: ws,
        reader: connection.session.notificationReader(),
        state: this.getClientActivityState(connection.session, ws),
      });
    }

    const notificationEntries = clientEntries.filter(({ client: ws }) =>
      this.sessions.get(ws)?.session.wantsSourceNotification(ws, "terminal_attention_required"),
    );
    const nowMs = Date.now();
    const workspaceId = params.workspaceId;

    const plan = planAttentionAudience({
      clients: notificationEntries,
      allows: allowsTerminalNotification(
        terminalLaunchOf(params.terminalId).createdBy,
        params.reason === "needs_input" ? "needs" : "update",
      ),
      focusTarget: { kind: "terminal", id: params.terminalId },
      pushEligible: () => true,
      nowMs,
    });

    const title = terminalAttentionTitle(params.reason);
    const body = params.terminalName;

    const projectId = await this.projectIdForWorkspace(workspaceId, params.cwd);
    void this.pushNotificationSender
      .send(
        {
          title,
          body,
          data: {
            serverId: this.serverId,
            terminalId: params.terminalId,
            cwd: params.cwd,
            ...(workspaceId ? { workspaceId } : {}),
          },
        },
        {
          ...(projectId === null ? {} : { projectId }),
          recipients: plan.pushRecipients,
          confirmLease: this.confirmLeaseFor(
            "terminal_attention_required",
            (authorization) =>
              projectId !== null &&
              grantAllowsTerminalLaunch(
                authorization.project(projectId),
                terminalLaunchOf(params.terminalId).profileId,
              ),
          ),
        },
      )
      .catch((err) => {
        this.logger.warn(
          { err, terminalId: params.terminalId },
          "Failed to send push notification",
        );
      });

    for (const { client: ws } of clientEntries) {
      const shouldNotify = plan.inAppRecipients.has(ws);
      const message = wrapSessionMessage({
        type: "terminal_attention_required",
        payload: {
          serverId: this.serverId,
          terminalId: params.terminalId,
          cwd: params.cwd,
          ...(workspaceId ? { workspaceId } : {}),
          reason: params.reason,
          title,
          body,
          shouldNotify,
        },
      });
      if (message.type === "session" && this.sessions.get(ws)?.session.delivery.isModern(ws))
        this.sessions.get(ws)!.session.publishToSource(ws, message.message);
      else this.sendToClient(ws, message);
    }
  }

  /** Every connection of the reader learns their follows changed, each filtered by its access. */
  private publishFollowsChanged(readerKey: string): void {
    const sessions = new Set<Session>();
    for (const connection of this.sessions.values()) sessions.add(connection.session);
    for (const session of sessions) {
      if (session.notificationReaderKey() !== readerKey) continue;
      void session.publishFollowsChanged().catch((err) => {
        this.logger.warn({ err }, "Failed to publish follow changes");
      });
    }
  }

  /**
   * Asks the Hub, now, for a lease's live grants (without extending it) and grants content only
   * when they let that device read this event: the same operation permission and resource rule
   * its connection would need, judged by the real authorization model. Hub link down, an older
   * Hub, a timeout or an error all mean "not granted": the device gets a notification that
   * identifies nothing. A 401 is the Hub refusing the lease.
   */
  private confirmLeaseFor(
    event: SessionOutboundMessage["type"],
    allowsResource: (authorization: SessionAuthorization) => boolean,
  ): (leaseId: string) => Promise<LeaseConfirmation> {
    return async (leaseId) => {
      const relationships = this.hubRelationships;
      const verify = relationships?.verifyAccessLease?.bind(relationships);
      if (!verify || relationships?.status().state !== "connected")
        return { granted: false, revoked: false };
      let authorization: SessionAuthorization;
      try {
        const admission = await this.leaseVerifier.verify(leaseId, verify);
        authorization = new SessionAuthorization(admission.permissions, admission);
      } catch (error) {
        return {
          granted: false,
          revoked: error instanceof HubLeaseRefusedError,
        };
      }
      const granted =
        authorization.allowsOutbound({ type: event } as SessionOutboundMessage) &&
        (!authorization.isResourceRestricted() || allowsResource(authorization));
      return granted ? { granted: true } : { granted: false, revoked: false };
    };
  }

  private async projectIdForWorkspace(
    workspaceId: string | undefined,
    cwd?: string,
  ): Promise<string | null> {
    let workspace: Awaited<ReturnType<WorkspaceRegistry["get"]>> | undefined = null;
    if (workspaceId) {
      workspace = await this.workspaceRegistry.get(workspaceId);
    } else if (cwd) {
      workspace = (await this.workspaceRegistry.listAll())
        .filter((candidate) => candidate.archivedAt === null)
        .sort((left, right) => right.cwd.length - left.cwd.length)
        .find((candidate) => isSameOrDescendantDirectory(candidate.cwd, cwd));
    }
    return workspace?.archivedAt === null ? workspace.projectId : null;
  }
}

interface SocketRequestMetadata {
  host?: string;
  origin?: string;
  userAgent?: string;
  remoteAddress?: string;
}

function createWebSocketConnectionIdentity(
  requestMetadata: SocketRequestMetadata,
  metadata: ExternalSocketMetadata | undefined,
): WebSocketConnectionIdentity {
  return {
    connectionId: `conn_${randomUUID().replaceAll("-", "")}`,
    transport: metadata?.transport ?? "direct",
    peer: resolveConnectionPeer(requestMetadata, metadata),
    browserOrigin: requestMetadata.origin !== undefined,
    ...(requestMetadata.host ? { host: requestMetadata.host } : {}),
    ...(requestMetadata.origin ? { origin: requestMetadata.origin } : {}),
    ...(requestMetadata.userAgent ? { userAgent: requestMetadata.userAgent } : {}),
    ...(requestMetadata.remoteAddress ? { remoteAddress: requestMetadata.remoteAddress } : {}),
    ...(metadata?.relayConnectionId ? { relayConnectionId: metadata.relayConnectionId } : {}),
    ...(metadata?.securityMode ? { securityMode: metadata.securityMode } : {}),
    ...(metadata?.hubDaemonId ? { hubDaemonId: metadata.hubDaemonId } : {}),
  };
}

function sessionConnectionKey(principalId: string, clientId: string): string {
  return JSON.stringify([principalId, clientId]);
}

function toConnectionLogFields(identity: WebSocketConnectionIdentity): Record<string, string> {
  return {
    connectionId: identity.connectionId,
    transport: identity.transport,
    peer: identity.peer,
    ...(identity.host ? { host: identity.host } : {}),
    ...(identity.origin ? { origin: identity.origin } : {}),
    ...(identity.userAgent ? { userAgent: identity.userAgent } : {}),
    ...(identity.remoteAddress ? { remoteAddress: identity.remoteAddress } : {}),
    ...(identity.relayConnectionId ? { relayConnectionId: identity.relayConnectionId } : {}),
    ...(identity.securityMode ? { securityMode: identity.securityMode } : {}),
    ...(identity.hubDaemonId ? { hubDaemonId: identity.hubDaemonId } : {}),
    ...(identity.clientId ? { clientId: identity.clientId } : {}),
    ...(identity.sessionId ? { sessionId: identity.sessionId } : {}),
    ...(identity.appVersion ? { appVersion: identity.appVersion } : {}),
  };
}

function resolveConnectionPeer(
  requestMetadata: SocketRequestMetadata,
  metadata: ExternalSocketMetadata | undefined,
): WebSocketConnectionIdentity["peer"] {
  if (metadata !== undefined) return "external";
  if (!requestMetadata.remoteAddress) return "local_ipc";
  if (!isLoopbackAddress(requestMetadata.remoteAddress)) return "external";
  return requestTargetsLoopback(requestMetadata) ? "loopback" : "external";
}

function isLoopbackAddress(address: string): boolean {
  const normalized = address.toLowerCase().replace(/^\[|\]$/gu, "");
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") return true;
  const ipv4 = normalized.startsWith("::ffff:") ? normalized.slice("::ffff:".length) : normalized;
  return ipv4.startsWith("127.");
}

function requestTargetsLoopback(metadata: SocketRequestMetadata): boolean {
  const host = metadata.host?.trim();
  if (host && !authorityTargetsLoopback(host)) return false;
  const origin = metadata.origin?.trim();
  if (origin) {
    try {
      const url = new URL(origin);
      if (
        (url.protocol === "http:" ||
          url.protocol === "https:" ||
          url.protocol === "ws:" ||
          url.protocol === "wss:") &&
        !hostnameTargetsLoopback(url.hostname)
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function authorityTargetsLoopback(authority: string): boolean {
  try {
    return hostnameTargetsLoopback(new URL(`http://${authority}`).hostname);
  } catch {
    return false;
  }
}

function hostnameTargetsLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || isLoopbackAddress(hostname);
}

function isSameOrDescendantDirectory(root: string, candidate: string): boolean {
  const relativePath = relative(resolvePath(root), resolvePath(candidate));
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

function extractSocketRequestMetadata(request: unknown): SocketRequestMetadata {
  if (!request || typeof request !== "object") {
    return {};
  }

  const record = request as {
    headers?: {
      host?: unknown;
      origin?: unknown;
      "user-agent"?: unknown;
    };
    url?: unknown;
    socket?: {
      remoteAddress?: unknown;
    };
  };

  const host = typeof record.headers?.host === "string" ? record.headers.host : undefined;
  const origin = typeof record.headers?.origin === "string" ? record.headers.origin : undefined;
  const userAgent =
    typeof record.headers?.["user-agent"] === "string" ? record.headers["user-agent"] : undefined;
  const remoteAddress =
    typeof record.socket?.remoteAddress === "string" ? record.socket.remoteAddress : undefined;

  return {
    ...(host ? { host } : {}),
    ...(origin ? { origin } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(remoteAddress ? { remoteAddress } : {}),
  };
}

interface HostAuthority {
  hostname: string;
  port: string | null;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function parseHostAuthority(host: string): HostAuthority | null {
  const trimmed = host.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end === -1) {
      return null;
    }
    const hostname = stripIpv6Brackets(trimmed.slice(0, end + 1)).toLowerCase();
    const rest = trimmed.slice(end + 1);
    if (!rest) {
      return { hostname, port: null };
    }
    if (!rest.startsWith(":")) {
      return null;
    }
    const port = rest.slice(1);
    return port ? { hostname, port } : null;
  }

  const firstColon = trimmed.indexOf(":");
  if (firstColon === -1) {
    return { hostname: trimmed.toLowerCase(), port: null };
  }
  if (trimmed.indexOf(":", firstColon + 1) !== -1) {
    return { hostname: trimmed.toLowerCase(), port: null };
  }
  const hostname = trimmed.slice(0, firstColon).toLowerCase();
  const port = trimmed.slice(firstColon + 1);
  return hostname && port ? { hostname, port } : null;
}

function defaultPortForOriginProtocol(protocol: string): string | null {
  if (protocol === "http:") {
    return "80";
  }
  if (protocol === "https:") {
    return "443";
  }
  return null;
}

function isLoopbackAlias(hostname: string): boolean {
  const normalized = stripIpv6Brackets(hostname).toLowerCase();
  if (normalized === "localhost" || normalized.endsWith(".localhost")) {
    return true;
  }
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") {
    return true;
  }
  return /^127(?:\.\d{1,3}){3}$/.test(normalized);
}

/**
 * Whether a page at `origin` may talk to the daemon reached at `requestHost`. The WebSocket
 * upgrade and the HTTP CORS check both use it, so a page that can connect can also fetch.
 */
export function isDaemonOriginAllowed(
  origin: string,
  requestHost: string | null,
  allowedOrigins: Set<string>,
): boolean {
  return (
    allowedOrigins.has("*") ||
    allowedOrigins.has(origin) ||
    isWebSocketSameOrigin(origin, requestHost)
  );
}

export function isWebSocketSameOrigin(
  origin: string | undefined,
  requestHost: string | null,
): boolean {
  if (!origin || !requestHost) {
    return false;
  }

  if (origin === `http://${requestHost}` || origin === `https://${requestHost}`) {
    return true;
  }

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  const originPort = originUrl.port || defaultPortForOriginProtocol(originUrl.protocol);
  if (!originPort) {
    return false;
  }

  const requestAuthority = parseHostAuthority(requestHost);
  if (!requestAuthority) {
    return false;
  }
  const requestPort = requestAuthority.port || defaultPortForOriginProtocol(originUrl.protocol);
  if (originPort !== requestPort) {
    return false;
  }

  return isLoopbackAlias(originUrl.hostname) && isLoopbackAlias(requestAuthority.hostname);
}

function selectWebSocketProtocol(
  protocols: Set<string>,
  password: string | undefined,
): string | false {
  if (!password) {
    return protocols.values().next().value ?? false;
  }

  for (const protocol of protocols) {
    const token = extractWsBearerToken(protocol);
    if (token !== null) {
      return protocol;
    }
  }

  return false;
}

function stringifyCloseReason(reason: unknown): string | null {
  if (typeof reason === "string") {
    return reason.length > 0 ? reason : null;
  }
  if (Buffer.isBuffer(reason)) {
    const text = reason.toString();
    return text.length > 0 ? text : null;
  }
  if (reason == null) {
    return null;
  }
  const text = String(reason);
  return text.length > 0 ? text : null;
}

function getControlRpcLogInfo(
  message: Extract<WSInboundMessage, { type: "session" }>["message"],
): { requestType: string; requestId: string; reason?: string } | null {
  if (message.type === "shutdown_server_request") {
    return {
      requestType: message.type,
      requestId: message.requestId,
      reason: CLIENT_SHUTDOWN_RPC_REASON,
    };
  }
  if (message.type === "restart_server_request") {
    const reason = normalizeClientRestartRpcReason(message.reason);
    return {
      requestType: message.type,
      requestId: message.requestId,
      reason,
    };
  }
  if (message.type === "daemon.update.request") {
    return {
      requestType: message.type,
      requestId: message.requestId,
      reason: "daemon_update",
    };
  }
  return null;
}

function extractRequestInfoFromUnknownWsInbound(
  payload: unknown,
): { requestId: string; requestType?: string } | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const record = payload as {
    type?: unknown;
    requestId?: unknown;
    message?: unknown;
  };

  // Session-wrapped messages
  if (record.type === "session" && record.message && typeof record.message === "object") {
    const msg = record.message as { requestId?: unknown; type?: unknown };
    if (typeof msg.requestId === "string") {
      return {
        requestId: msg.requestId,
        ...(typeof msg.type === "string" ? { requestType: msg.type } : {}),
      };
    }
  }

  // Non-session messages (future-proof)
  if (typeof record.requestId === "string") {
    return {
      requestId: record.requestId,
      ...(typeof record.type === "string" ? { requestType: record.type } : {}),
    };
  }

  return null;
}

function localWebAvailable(
  config: Pick<DaemonRuntimeConfig, "localWeb"> | undefined,
  owner: () => boolean,
): boolean {
  return Boolean(config?.localWeb) && owner();
}
