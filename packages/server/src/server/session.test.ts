import { UsageSourceRegistry } from "./plugins/usage-sources/index.js";
import {
  createWorkspaceRuntimeStore,
  type WorkspaceRuntimeStore,
} from "./workspace-runtime-store/index.js";
import { createAgentMessageDeliveryStub } from "./test-utils/session-stubs.js";
import {
  createMessageReceiptsStub,
  createTestCreationService,
} from "./test-utils/session-stubs.js";
import { execSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve as resolvePath } from "path";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  assertPullRequestAutoMergeDisableReady,
  assertPullRequestAutoMergeEnableReady,
} from "../services/github-service.js";
import { PARENT_AGENT_ID_LABEL } from "@clisbot/protocol/agent-labels";
import { notificationReaderKey } from "@clisbot/protocol/notification-audience";
import { NotificationFollowStore } from "./push/follow-store.js";
import { CLIENT_CAPS } from "@clisbot/protocol/client-capabilities";
import type { WorkspaceDescriptorPayload } from "@clisbot/protocol/messages";
import {
  decodeFileTransferFrame,
  encodeFileTransferFrame,
  FileTransferOpcode,
  type FileTransferFrame,
} from "@clisbot/protocol/binary-frames/index";
import { Session } from "./session.js";
import {
  terminalCleanupRecordPath,
  terminalWorkerDirectory,
  writeTerminalCleanupRecord,
} from "../terminal/terminal-worker-record.js";
import { OWNER_PERMISSIONS, type DaemonPermission } from "./authorization/index.js";
import { DownloadTokenStore } from "./file-download/token-store.js";
import type { PushTokenAuthorization } from "./push/index.js";
import { StructuredAgentFallbackError } from "./agent/agent-response-loop.js";
import type { StoredAgentRecord } from "./agent/agent-storage.js";
import type { AgentManagerEvent } from "./agent/agent-manager.js";
import type { ProviderSnapshotManager } from "./agent/provider-snapshot-manager.js";
import { WorkspaceLabelError, type WorkspaceLabelService } from "./workspace-labels/index.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
} from "./workspace-registry.js";
import { deriveProjectKey } from "./project-key.js";
import type { SessionOptions } from "./session.js";
import type { SessionResourceAuthorization } from "./managed-access/types.js";
import type {
  SessionEventSubscription,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "./messages.js";
import {
  asSessionInternals as asSessionInternalsHelper,
  asAgentManager,
  asAgentStorage,
  asDownloadTokenStore,
  asPushNotifications,
  asScheduleService,
  asCheckoutDiffManager,
  asGitHubService,
  asWorkspaceGitService,
  asDaemonConfigStore,
  asTerminalManager,
  findByType,
  createProviderSnapshot,
  createProviderSnapshotManagerStub,
} from "./test-utils/session-stubs.js";
import { isPlatform } from "../test-utils/platform.js";
import {
  GitHubAuthenticationError,
  GitHubCliMissingError,
  GitHubCommandError,
  type GitHubService,
} from "../services/github-service.js";
import type { CheckDetails, ForgeService } from "../services/forge-service.js";
import type { GitHubPullRequestStatusFacts } from "../services/github-facts.js";

interface SessionHandlerInternals {
  interruptAgentIfRunning(agentId: string): Promise<void>;
  handleSendAgentMessage(
    agentId: string,
    text: string,
    messageId?: string,
    images?: Array<{ data: string; mimeType: string }>,
    attachments?: unknown[],
    runOptions?: unknown,
    options?: { spokenInput?: boolean },
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  handleCheckoutMergeRequest(params: unknown): Promise<unknown>;
  handleCheckoutMergeFromBaseRequest(params: unknown): Promise<unknown>;
  handleCheckoutCommitRequest(params: unknown): Promise<unknown>;
  handleCheckoutPrCreateRequest(params: unknown): Promise<unknown>;
  handleCheckoutPrMergeRequest(params: unknown): Promise<unknown>;
  handleCheckoutForgeSetAutoMergeRequest(params: unknown): Promise<unknown>;
  handleCheckoutPullRequest(params: unknown): Promise<unknown>;
  handleCheckoutPushRequest(params: unknown): Promise<unknown>;
  handleCheckoutRefreshRequest(params: unknown): Promise<unknown>;
  handleCheckoutStatusRequest(params: unknown): Promise<unknown>;
  describeWorkspaceRecord(...args: unknown[]): Promise<WorkspaceDescriptorPayload>;
  describeWorkspaceRecordWithGitData(...args: unknown[]): Promise<WorkspaceDescriptorPayload>;
  handleValidateBranchRequest(params: unknown): Promise<unknown>;
  handleCheckoutSwitchBranchRequest(params: unknown): Promise<unknown>;
  handleBranchSuggestionsRequest(params: unknown): Promise<unknown>;
  handleStashListRequest(params: unknown): Promise<unknown>;
  handleStashSaveRequest(params: unknown): Promise<unknown>;
  handleStashPopRequest(params: unknown): Promise<unknown>;
  createClisbotWorktree(params: unknown): Promise<unknown>;
  handleStartWorkspaceScriptRequest(params: unknown): Promise<unknown>;
}

function asSessionInternals(session: Session): SessionHandlerInternals {
  return asSessionInternalsHelper<SessionHandlerInternals>(session);
}

function createBinaryMessageHandler(
  binaryMessages: Uint8Array[] | undefined,
): ((frame: Uint8Array) => void) | undefined {
  if (!binaryMessages) {
    return undefined;
  }
  return (frame) => {
    binaryMessages.push(frame);
  };
}

test("interruptAgentIfRunning rejects when graceful cancellation is refused", async () => {
  const agentId = "11111111-1111-4111-8111-111111111111";
  const session = createSessionForTest({
    agentManager: {
      getAgent: vi.fn(() => ({ id: agentId, provider: "codex", lifecycle: "running" })),
      hasInFlightRun: vi.fn(() => true),
      cancelAgentRun: vi.fn(async () => ({ status: "refused" as const })),
    },
  });

  await expect(asSessionInternals(session).interruptAgentIfRunning(agentId)).rejects.toThrow(
    "active run cancellation was not acknowledged",
  );
});

test("cancel_agent_request reports refusal only through its response", async () => {
  const agentId = "11111111-1111-4111-8111-111111111111";
  const messages: SessionOutboundMessage[] = [];
  const getAgent = vi
    .fn()
    .mockReturnValueOnce({ id: agentId, provider: "codex", lifecycle: "running" })
    .mockReturnValue(null);
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent,
      hasInFlightRun: vi.fn(() => true),
      cancelAgentRun: vi.fn(async () => ({ status: "refused" as const })),
    },
  });

  await session.handleMessage({
    type: "cancel_agent_request",
    agentId,
    requestId: "cancel-refused",
  });

  expect(messages).toEqual([
    {
      type: "cancel_agent_response",
      payload: {
        requestId: "cancel-refused",
        agentId,
        agent: null,
        error:
          "Cannot stop agent 11111111-1111-4111-8111-111111111111 because its active run cancellation was not acknowledged",
      },
    },
  ]);
});

test("cancel_agent_request succeeds for a stored agent that is not loaded", async () => {
  const agentId = "11111111-1111-4111-8111-111111111111";
  const messages: SessionOutboundMessage[] = [];
  const cancelAgentRun = vi.fn();
  const session = createSessionForTest({
    messages,
    agentManager: { getAgent: vi.fn(() => null), cancelAgentRun },
    agentStorage: { get: async () => createStoredAgentRecord({ id: agentId, cwd: "/tmp/repo" }) },
  });

  await session.handleMessage({
    type: "cancel_agent_request",
    agentId,
    requestId: "cancel-unloaded",
  });

  expect(cancelAgentRun).not.toHaveBeenCalled();
  expect(messages).toEqual([
    {
      type: "cancel_agent_response",
      payload: { requestId: "cancel-unloaded", agentId, agent: null, error: null },
    },
  ]);
});

test("legacy cancel_agent_request reports refusal through the activity log", async () => {
  const agentId = "11111111-1111-4111-8111-111111111111";
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent: vi.fn(() => ({ id: agentId, provider: "codex", lifecycle: "running" })),
      hasInFlightRun: vi.fn(() => true),
      cancelAgentRun: vi.fn(async () => ({ status: "refused" as const })),
    },
  });

  await session.handleMessage({ type: "cancel_agent_request", agentId });

  expect(messages).toEqual([
    {
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content:
          "Failed to cancel running agent on request: Cannot stop agent 11111111-1111-4111-8111-111111111111 because its active run cancellation was not acknowledged",
      },
    },
  ]);
});

const checkoutGitMocks = vi.hoisted(() => ({
  checkoutResolvedBranch: vi.fn(),
  commitChanges: vi.fn(),
  createPullRequest: vi.fn(),
  getCachedCheckoutShortstat: vi.fn(),
  getCheckoutStatus: vi.fn(),
  listBranchSuggestions: vi.fn(),
  mergeFromBase: vi.fn(),
  mergeToBase: vi.fn(),
  pullCurrentBranch: vi.fn(),
  pushCurrentBranch: vi.fn(),
  renameCurrentBranch: vi.fn(),
  resolveBranchCheckout: vi.fn(),
  warmCheckoutShortstatInBackground: vi.fn(),
}));

const agentResponseMocks = vi.hoisted(() => ({
  generateStructuredAgentResponseWithFallback: vi.fn(),
}));

const spawnMocks = vi.hoisted(() => ({
  spawnWorkspaceScript: vi.fn(),
}));

const gitCommandMocks = vi.hoisted(() => ({
  runGitCommand: vi.fn(),
}));

const clisbotWorktreeServiceMocks = vi.hoisted(() => ({
  createClisbotWorktree: vi.fn(),
}));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

vi.mock("../utils/checkout-git.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/checkout-git.js")>();
  return {
    ...actual,
    checkoutResolvedBranch: checkoutGitMocks.checkoutResolvedBranch,
    commitChanges: checkoutGitMocks.commitChanges,
    createPullRequest: checkoutGitMocks.createPullRequest,
    getCachedCheckoutShortstat: checkoutGitMocks.getCachedCheckoutShortstat,
    getCheckoutStatus: checkoutGitMocks.getCheckoutStatus,
    listBranchSuggestions: checkoutGitMocks.listBranchSuggestions,
    mergeFromBase: checkoutGitMocks.mergeFromBase,
    mergeToBase: checkoutGitMocks.mergeToBase,
    pullCurrentBranch: checkoutGitMocks.pullCurrentBranch,
    pushCurrentBranch: checkoutGitMocks.pushCurrentBranch,
    renameCurrentBranch: checkoutGitMocks.renameCurrentBranch,
    resolveBranchCheckout: checkoutGitMocks.resolveBranchCheckout,
    warmCheckoutShortstatInBackground: checkoutGitMocks.warmCheckoutShortstatInBackground,
  };
});

vi.mock("./clisbot-worktree-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./clisbot-worktree-service.js")>();
  return {
    ...actual,
    createClisbotWorktree: clisbotWorktreeServiceMocks.createClisbotWorktree,
  };
});

vi.mock("../utils/run-git-command.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/run-git-command.js")>();
  return {
    ...actual,
    runGitCommand: gitCommandMocks.runGitCommand,
  };
});

vi.mock("./agent/agent-response-loop.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent/agent-response-loop.js")>();
  return {
    ...actual,
    generateStructuredAgentResponseWithFallback:
      agentResponseMocks.generateStructuredAgentResponseWithFallback,
  };
});

vi.mock("./worktree-bootstrap.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./worktree-bootstrap.js")>();
  return {
    ...actual,
    spawnWorkspaceScript: spawnMocks.spawnWorkspaceScript,
  };
});

interface SessionForTestOptions {
  hubRelationships?: SessionOptions["hubRelationships"];
  accountActor?: SessionOptions["accountActor"];
  notificationFollows?: SessionOptions["notificationFollows"];
  onFollowsChanged?: SessionOptions["onFollowsChanged"];
  workspaceRuntimeStore?: WorkspaceRuntimeStore;
  sendToSource?: SessionOptions["onMessageToSource"];
  clientId?: string;
  permissions?: readonly DaemonPermission[];
  resourceAuthorization?: SessionResourceAuthorization;
  agentManager?: { [K in keyof SessionOptions["agentManager"]]?: unknown };
  agentStorage?: { [K in keyof SessionOptions["agentStorage"]]?: unknown };
  github?: Partial<ForgeService & GitHubService>;
  checkoutDiffManager?: { scheduleRefreshForCwd: ReturnType<typeof vi.fn> };
  workspaceGitService?: {
    getCheckout?: ReturnType<typeof vi.fn>;
    getCheckoutDiff?: ReturnType<typeof vi.fn>;
    getSnapshot?: ReturnType<typeof vi.fn>;
    suggestBranchesForCwd?: ReturnType<typeof vi.fn>;
    listStashes?: ReturnType<typeof vi.fn>;
    validateBranchRef?: ReturnType<typeof vi.fn>;
    hasLocalBranch?: ReturnType<typeof vi.fn>;
    resolveRepoRemoteUrl?: ReturnType<typeof vi.fn>;
    resolveRepoRoot?: ReturnType<typeof vi.fn>;
    resolveForge?: ReturnType<typeof vi.fn>;
    getWorkspaceGitMetadata?: ReturnType<typeof vi.fn>;
    getProjectSlug?: ReturnType<typeof vi.fn>;
  };
  workspaceRegistry?: { get: ReturnType<typeof vi.fn> };
  projectRegistry?: Partial<SessionOptions["projectRegistry"]>;
  terminalManager?: SessionOptions["terminalManager"];
  serviceProxy?: SessionOptions["serviceProxy"];
  scriptRuntimeStore?: SessionOptions["scriptRuntimeStore"];
  getDaemonTcpPort?: () => number | null;
  getDaemonTcpHost?: () => string | null;
  providerSnapshotManager?: ProviderSnapshotManager;
  hubExecutionAgents?: SessionOptions["hubExecutionAgents"];
  stt?: SessionOptions["stt"];
  voice?: SessionOptions["voice"];
  clisbotHome?: string;
  serverId?: SessionOptions["serverId"];
  daemonVersion?: SessionOptions["daemonVersion"];
  daemonRuntimeConfig?: SessionOptions["daemonRuntimeConfig"];
  localHubOperator?: boolean;
  downloadTokenStore?: SessionOptions["downloadTokenStore"];
  pushNotifications?: SessionOptions["pushNotifications"];
  messages?: unknown[];
  targetedMessages?: Array<{ source: object; message: SessionOutboundMessage }>;
  binaryMessages?: Uint8Array[];
  clientCapabilities?: SessionOptions["clientCapabilities"];
  pluginRuntime?: SessionOptions["pluginRuntime"];
  orchestrationSkills?: SessionOptions["orchestrationSkills"];
  workspaceLabelService?: WorkspaceLabelService;
}

function createSessionForTest(options: SessionForTestOptions = {}): Session {
  const logger = pino({ level: "silent" });
  const github = options.github ?? {
    invalidate: vi.fn(),
    searchIssuesAndPrs: vi.fn(),
    createPullRequest: vi.fn(),
    mergePullRequest: vi.fn(),
  };
  const checkoutDiffManager = options.checkoutDiffManager ?? {
    scheduleRefreshForCwd: vi.fn(),
  };
  const workspaceGitService = {
    getCheckout: vi.fn(),
    getCheckoutDiff: vi.fn(),
    getSnapshot: vi.fn(),
    suggestBranchesForCwd: vi.fn(),
    listStashes: vi.fn(),

    validateBranchRef: vi.fn(),
    hasLocalBranch: vi.fn(),
    resolveRepoRemoteUrl: vi.fn(),
    resolveRepoRoot: vi.fn(),
    getWorkspaceGitMetadata: vi.fn(),
    resolveForge: vi.fn().mockResolvedValue({ forge: "github", service: github }),
    // Mirror production: invalidateForge resolves the forge and busts the
    // adapter's cache. The resolved forge here is github, so delegate to it.
    invalidateForge: vi.fn((cwd: string) => github.invalidate({ cwd })),
    getProjectSlug: vi.fn(),
    ...options.workspaceGitService,
  };
  const messages = options.messages ?? [];

  const sessionOptions: SessionOptions = {
    workspaceRuntimeStore: options.workspaceRuntimeStore ?? createWorkspaceRuntimeStore(),
    messageReceipts: createMessageReceiptsStub(),
    agentMessages: createAgentMessageDeliveryStub(),
    creationService: createTestCreationService(),
    clientId: options.clientId ?? "test-client",
    hubRelationships: options.hubRelationships,
    accountActor: options.accountActor,
    onMessage: (message) => messages.push(message),
    ...(options.targetedMessages
      ? {
          onMessageToSource: (source: object, message: SessionOutboundMessage) =>
            options.targetedMessages?.push({ source, message }),
        }
      : {
          onMessageToSource: (_source: object, message: SessionOutboundMessage) =>
            messages.push(message),
        }),
    onBinaryMessage: createBinaryMessageHandler(options.binaryMessages),
    clientCapabilities: options.clientCapabilities,
    logger,
    downloadTokenStore: options.downloadTokenStore ?? asDownloadTokenStore(),
    pushNotifications: options.pushNotifications ?? asPushNotifications(),
    clisbotHome: options.clisbotHome ?? "/tmp/clisbot-home",
    agentManager: asAgentManager({
      getAgent: () => null,
      listAgents: vi.fn(() => []),
      listProviderSubagentActivity: vi.fn(() => []),
      getAgentBackgroundWorkSummary: () => undefined,
      subscribe: vi.fn(() => () => {}),
      ...options.agentManager,
    }),
    agentStorage: asAgentStorage({
      get: vi.fn().mockResolvedValue(undefined),
      listAll: vi.fn().mockResolvedValue([]),
      ...options.agentStorage,
    }),
    projectRegistry: {
      list: vi.fn().mockResolvedValue([]),
      get: vi.fn(),
      getOrCreateActiveByRoot: vi.fn(),
      upsert: vi.fn(),
      archive: vi.fn(),
      remove: vi.fn(),
      initialize: vi.fn(),
      existsOnDisk: vi.fn(),
      ...options.projectRegistry,
    },
    workspaceRegistry: options.workspaceRegistry ?? {
      get: vi.fn(),
      listAll: vi.fn().mockResolvedValue([]),
    },
    workspaceLabelService: options.workspaceLabelService,
    scheduleService: asScheduleService(),
    checkoutDiffManager: asCheckoutDiffManager(checkoutDiffManager),
    github: asGitHubService(github),
    workspaceGitService: asWorkspaceGitService(workspaceGitService),
    daemonConfigStore: asDaemonConfigStore({
      readServicePorts: async () => undefined,
      get: vi.fn(() => ({
        mcp: { injectIntoAgents: false },
        providers: {},
      })),
      onChange: vi.fn(() => () => {}),
    }),
    pluginRuntime: options.pluginRuntime,
    notificationFollows: options.notificationFollows,
    onFollowsChanged: options.onFollowsChanged,
    orchestrationSkills: options.orchestrationSkills,
    stt: options.stt ?? null,
    tts: null,
    terminalManager: options.terminalManager ?? null,
    providerSnapshotManager:
      options.providerSnapshotManager ?? createProviderSnapshotManagerStub().manager,
    hubExecutionAgents: options.hubExecutionAgents,
    serviceProxy: options.serviceProxy,
    scriptRuntimeStore: options.scriptRuntimeStore,
    getDaemonTcpPort: options.getDaemonTcpPort,
    getDaemonTcpHost: options.getDaemonTcpHost,
    voice: options.voice,
    serverId: options.serverId,
    daemonVersion: options.daemonVersion,
    daemonRuntimeConfig: options.daemonRuntimeConfig,
    localHubOperator: options.localHubOperator,
    permissions: options.permissions ?? OWNER_PERMISSIONS,
    ...(options.resourceAuthorization
      ? { resourceAuthorization: options.resourceAuthorization }
      : {}),
  };
  if (options.sendToSource) sessionOptions.onMessageToSource = options.sendToSource;
  return new Session(sessionOptions);
}

test("routes host-scoped agent skills requests through the daemon owner", async () => {
  const messages: SessionOutboundMessage[] = [];
  const status = {
    state: "up-to-date" as const,
    ops: [],
    available: ["clisbot"],
    installed: ["clisbot"],
    selection: { mode: "all" as const },
  };
  const orchestrationSkills: NonNullable<SessionOptions["orchestrationSkills"]> = {
    getStatus: vi.fn(async () => status),
    reconcile: vi.fn(async () => status),
    uninstall: vi.fn(async () => status),
    saveSelection: vi.fn(async () => ({ ...status, confirmationRequired: null })),
    importLegacySelectionIfUnset: vi.fn(async (selection) => ({
      imported: true,
      selection,
    })),
    autoUpdate: vi.fn(async () => status),
  };
  const session = createSessionForTest({ messages, orchestrationSkills });

  await session.handleMessage({
    type: "agent.skills.save_selection.request",
    requestId: "save-skills",
    selection: { mode: "custom", skills: ["clisbot"] },
    confirmedRemovals: ["clisbot-loop"],
  });

  expect(orchestrationSkills.saveSelection).toHaveBeenCalledWith(
    { mode: "custom", skills: ["clisbot"] },
    ["clisbot-loop"],
  );
  expect(messages).toContainEqual({
    type: "agent.skills.save_selection.response",
    payload: { requestId: "save-skills", ...status, confirmationRequired: null },
  });
});

test("routes plugin requests and releases its owned catalog subscription on cleanup", async () => {
  const messages: SessionOutboundMessage[] = [];
  const listeners = new Set<(pluginId: string) => void>();
  const releasePluginSubscription = vi.fn((listener: (pluginId: string) => void) => {
    listeners.delete(listener);
  });
  const plugin = {
    id: "example",
    path: "/plugins/example",
    enabled: true,
    status: "running" as const,
  };
  const pluginRuntime: NonNullable<SessionOptions["pluginRuntime"]> = {
    before: async (_name, request) => {
      return request;
    },
    emit: () => {},
    hasWorktreeManager: () => false,
    createWorktree: async () => null,
    removeWorktree: async () => null,
    restoreWorktree: async () => null,
    listPlugins: async () => [plugin],
    getLogs: () => [
      {
        sequence: 1,
        timestamp: "2026-08-16T12:00:00.000Z",
        stream: "stdout",
        message: "ready",
      },
    ],
    installDirectory: async () => plugin,
    inspectDirectory: async () => ({ id: "example" }),
    reloadPlugin: async () => plugin,
    enablePlugin: async () => plugin,
    disablePlugin: async () => ({ ...plugin, enabled: false, status: "disabled" }),
    removePlugin: async () => undefined,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => releasePluginSubscription(listener);
    },
    catalog: () => [{ id: "example", clientBundle: "bundle" }],
    invokePluginRpc: async () => ({ ok: true }),
    listUsageReports: async () => [],
    listLegacyUsage: async () => ({ fetchedAt: "2026-01-01T00:00:00.000Z", providers: [] }),
  };
  const session = createSessionForTest({ messages, pluginRuntime });

  await session.handleMessage({
    type: "session.events.set_subscription.request",
    requestId: "catalog",
    events: ["status.plugin_catalog_changed"],
  });
  messages.length = 0;
  await session.handleMessage({ type: "plugin.list.request", requestId: "list" });
  await session.handleMessage({
    type: "plugin.logs.get.request",
    requestId: "logs",
    pluginId: "example",
  });
  await session.handleMessage({
    type: "plugin.directory.install.request",
    requestId: "install",
    path: "/plugins/example",
  });
  await session.handleMessage({
    type: "plugin.reload.request",
    requestId: "reload",
    pluginId: "example",
  });
  await session.handleMessage({
    type: "plugin.disable.request",
    requestId: "disable",
    pluginId: "example",
  });
  await session.handleMessage({
    type: "plugin.remove.request",
    requestId: "remove",
    pluginId: "example",
  });
  for (const listener of listeners) listener("example");

  expect(messages.map((message) => message.type)).toEqual([
    "plugin.list.response",
    "plugin.logs.get.response",
    "plugin.directory.install.response",
    "plugin.reload.response",
    "plugin.disable.response",
    "plugin.remove.response",
    "status",
  ]);
  expect(messages.at(-1)).toEqual({
    type: "status",
    payload: { status: "plugin_catalog_changed", pluginId: "example" },
  });
  await session.cleanup();
  expect(listeners.size).toBe(0);
  expect(releasePluginSubscription).toHaveBeenCalledOnce();
});

test("losing daemon.manage releases the session's plugin subscriptions", async () => {
  const messages: SessionOutboundMessage[] = [];
  const release = vi.fn();
  const pluginRuntime = {
    subscribe: () => () => {},
    subscribePluginRpc: () => ({ ready: Promise.resolve(), attach: () => {}, release }),
  } as unknown as NonNullable<SessionOptions["pluginRuntime"]>;
  const session = createSessionForTest({ messages, pluginRuntime });

  await session.handleMessage({
    type: "plugin.rpc.subscribe.request",
    requestId: "watch",
    pluginId: "example",
    method: "screen.capture",
    input: {},
  });
  expect(messages.map((message) => message.type)).toContain("plugin.rpc.subscribe.response");
  session.setPermissions(["daemon.read"]);

  // Bytes have no outbound permission check, so the stream itself has to end.
  await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
});

test("losing daemon.manage during a plugin RPC withholds its JSON and binary results", async () => {
  const messages: SessionOutboundMessage[] = [];
  const binaryMessages: Uint8Array[] = [];
  const outputs = new Map<string, (output: unknown) => void>();
  const pluginRuntime = {
    subscribe: () => () => {},
    invokePluginRpc: (_pluginId: string, method: string) =>
      new Promise((resolve) => outputs.set(method, resolve)),
  } as unknown as NonNullable<SessionOptions["pluginRuntime"]>;
  const session = createSessionForTest({
    messages,
    binaryMessages,
    pluginRuntime,
    clientCapabilities: { [CLIENT_CAPS.pluginBinaryPayloads]: true },
  });
  const invoke = (method: string) =>
    session.handleMessage({
      type: "plugin.rpc.invoke.request",
      requestId: method,
      pluginId: "example",
      method,
      input: {},
    });

  const pending = [invoke("capture.json"), invoke("capture.bytes")];
  await vi.waitFor(() => expect(outputs.size).toBe(2));
  session.setPermissions(["daemon.read"]);
  outputs.get("capture.json")?.({ width: 1 });
  outputs.get("capture.bytes")?.(new Uint8Array([1, 2, 3]));
  await Promise.all(pending);

  expect(messages.filter((message) => message.type === "plugin.rpc.invoke.response")).toEqual([]);
  expect(binaryMessages).toEqual([]);
});

test("leaves out the client bundles a catalog request already holds", async () => {
  const messages: SessionOutboundMessage[] = [];
  const pluginRuntime: NonNullable<SessionOptions["pluginRuntime"]> = {
    before: async (_name, request) => request,
    emit: () => {},
    hasWorktreeManager: () => false,
    createWorktree: async () => null,
    removeWorktree: async () => null,
    restoreWorktree: async () => null,
    listPlugins: async () => [],
    getLogs: () => [],
    installDirectory: async () => {
      throw new Error("Unexpected install");
    },
    inspectDirectory: async () => ({ id: "unused" }),
    reloadPlugin: async () => {
      throw new Error("Unexpected reload");
    },
    enablePlugin: async () => {
      throw new Error("Unexpected enable");
    },
    disablePlugin: async () => {
      throw new Error("Unexpected disable");
    },
    removePlugin: async () => undefined,
    subscribe: () => () => {},
    catalog: () => [
      { id: "cached", clientBundle: "cached bundle", clientBundleHash: "hash-cached" },
      { id: "changed", clientBundle: "new bundle", clientBundleHash: "hash-new" },
      { id: "added", clientBundle: "added bundle", clientBundleHash: "hash-added" },
    ],
    invokePluginRpc: async () => null,
    listUsageReports: async () => [],
    listLegacyUsage: async () => ({ fetchedAt: "2026-01-01T00:00:00.000Z", providers: [] }),
  };
  const session = createSessionForTest({ messages, pluginRuntime });

  await session.handleMessage({
    type: "plugin.catalog.get.request",
    requestId: "reconnect",
    cachedClientBundles: [
      { id: "cached", clientBundleHash: "hash-cached" },
      { id: "changed", clientBundleHash: "hash-old" },
      { id: "removed", clientBundleHash: "hash-removed" },
    ],
  });
  // Clients from before cachedClientBundles always receive every bundle.
  await session.handleMessage({ type: "plugin.catalog.get.request", requestId: "legacy" });

  expect(messages).toEqual([
    {
      type: "plugin.catalog.get.response",
      payload: {
        requestId: "reconnect",
        plugins: [
          { id: "cached", clientBundleHash: "hash-cached" },
          { id: "changed", clientBundle: "new bundle", clientBundleHash: "hash-new" },
          { id: "added", clientBundle: "added bundle", clientBundleHash: "hash-added" },
        ],
      },
    },
    {
      type: "plugin.catalog.get.response",
      payload: {
        requestId: "legacy",
        plugins: [
          { id: "cached", clientBundle: "cached bundle", clientBundleHash: "hash-cached" },
          { id: "changed", clientBundle: "new bundle", clientBundleHash: "hash-new" },
          { id: "added", clientBundle: "added bundle", clientBundleHash: "hash-added" },
        ],
      },
    },
  ]);
  await session.cleanup();
});

describe("workspace label subscriptions", () => {
  type LabelSubscription = Awaited<ReturnType<WorkspaceLabelService["subscribe"]>>;
  type LabelChange = Parameters<Parameters<WorkspaceLabelService["subscribe"]>[0]["onChange"]>[0];

  function labelSubscription(requestId: string): LabelSubscription {
    return {
      snapshot: {
        labels: [],
        sync: {
          mode: "snapshot",
          generation: `generation-${requestId}`,
          headSeq: 0,
          removals: [],
        },
      },
      unsubscribe: vi.fn(),
    };
  }

  function labelListRequest(requestId: string) {
    return {
      type: "workspace.label.list.request" as const,
      requestId,
      subscribe: { subscriptionId: `subscription-${requestId}` },
    };
  }

  test("an overlapping request cannot reactivate its superseded subscription", async () => {
    const first = deferred<LabelSubscription>();
    const callbacks: Array<(change: LabelChange) => void> = [];
    const service = {
      subscribe: async (input: Parameters<WorkspaceLabelService["subscribe"]>[0]) => {
        callbacks.push(input.onChange);
        return callbacks.length === 1 ? first.promise : labelSubscription("b");
      },
    } as unknown as WorkspaceLabelService;
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages, workspaceLabelService: service });

    const requestA = session.handleMessage(labelListRequest("a"));
    await Promise.resolve();
    await session.handleMessage(labelListRequest("b"));
    const firstSubscription = labelSubscription("a");
    first.resolve(firstSubscription);
    await requestA;

    expect(firstSubscription.unsubscribe).toHaveBeenCalledOnce();
    callbacks[0]?.({
      kind: "remove",
      name: "Old",
      generation: "generation-a",
      seq: 1,
    });
    callbacks[1]?.({
      kind: "remove",
      name: "Current",
      generation: "generation-b",
      seq: 1,
    });
    expect(messages.filter((message) => message.type === "workspace.label.update")).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ name: "Current" }) }),
    ]);
  });

  test("a superseded failure cannot clear the current subscription or survive cleanup", async () => {
    const first = deferred<LabelSubscription>();
    const callbacks: Array<(change: LabelChange) => void> = [];
    const current = labelSubscription("b");
    const service = {
      subscribe: async (input: Parameters<WorkspaceLabelService["subscribe"]>[0]) => {
        callbacks.push(input.onChange);
        return callbacks.length === 1 ? first.promise : current;
      },
    } as unknown as WorkspaceLabelService;
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages, workspaceLabelService: service });

    const requestA = session.handleMessage(labelListRequest("a"));
    await Promise.resolve();
    await session.handleMessage(labelListRequest("b"));
    first.reject(new Error("old request failed"));
    await requestA;

    callbacks[1]?.({
      kind: "remove",
      name: "Current",
      generation: "generation-b",
      seq: 1,
    });
    expect(messages.filter((message) => message.type === "workspace.label.update")).toHaveLength(1);
    await session.cleanup();
    expect(current.unsubscribe).toHaveBeenCalledOnce();
    callbacks[1]?.({
      kind: "remove",
      name: "After cleanup",
      generation: "generation-b",
      seq: 2,
    });
    expect(messages.filter((message) => message.type === "workspace.label.update")).toHaveLength(1);
  });
});

describe("workspace label editing", () => {
  test("answers one edit with the label it produced and the assignments it rewrote", async () => {
    const calls: unknown[] = [];
    const service = {
      update: async (input: unknown) => {
        calls.push(input);
        return { label: { name: "Priority", color: "sky" }, affectedWorkspaceCount: 3 };
      },
    } as unknown as WorkspaceLabelService;
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages, workspaceLabelService: service });

    await session.handleMessage({
      type: "workspace.label.update.request",
      requestId: "request-edit",
      name: "Urgent",
      newName: "Priority",
      color: "sky",
    });

    expect(calls).toEqual([
      expect.objectContaining({ name: "Urgent", newName: "Priority", color: "sky" }),
    ]);
    expect(messages).toEqual([
      {
        type: "workspace.label.update.response",
        payload: {
          requestId: "request-edit",
          label: { name: "Priority", color: "sky" },
          affectedWorkspaceCount: 3,
        },
      },
    ]);
  });

  test("reports a name collision as a coded error and emits no response", async () => {
    const service = {
      update: async () => {
        throw new WorkspaceLabelError("label_name_taken", "A label with that name already exists");
      },
    } as unknown as WorkspaceLabelService;
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages, workspaceLabelService: service });

    await session.handleMessage({
      type: "workspace.label.update.request",
      requestId: "request-collision",
      name: "Urgent",
      newName: "Waiting",
      color: "teal",
    });

    expect(messages).toEqual([
      {
        type: "rpc_error",
        payload: {
          requestId: "request-collision",
          requestType: "workspace.label.update.request",
          code: "label_name_taken",
          error: "A label with that name already exists",
        },
      },
    ]);
  });
});

describe("session authorization permissions", () => {
  test("routes named-agent validation through the session source", async () => {
    const messages: SessionOutboundMessage[] = [];
    const providers = createProviderSnapshotManagerStub();
    providers.validateAgentConfiguration.mockResolvedValue([
      { path: ["model"], message: "Model is unavailable" },
    ]);
    const session = createSessionForTest({
      messages,
      providerSnapshotManager: providers.manager,
      hubExecutionAgents: {
        create: vi.fn(),
        control: vi.fn(),
        subscribe: vi.fn(() => () => undefined),
        invalidateAuthority: vi.fn(),
      },
    });

    await session.handleMessage({
      type: "hub.execution.agent.validate.request",
      requestId: "validate-agent",
      provider: "codex",
      model: "missing",
    });

    expect(providers.validateAgentConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "codex", model: "missing" }),
    );
    expect(messages).toContainEqual({
      type: "hub.execution.agent.validate.response",
      payload: {
        requestId: "validate-agent",
        valid: false,
        issues: [{ path: ["model"], message: "Model is unavailable" }],
        error: null,
      },
    });
  });

  test("rejects an operation without its semantic permission", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      permissions: ["hub.execute"],
      messages,
    });

    await session.handleMessage({ type: "ping", requestId: "restricted-ping", clientSentAt: 42 });

    expect(messages).toEqual([
      {
        type: "rpc_error",
        payload: {
          requestId: "restricted-ping",
          requestType: "ping",
          error:
            "You do not have permission to perform this action. Ask your administrator for access.",
          code: "access_denied",
        },
      },
    ]);
  });

  test("replaces a session's permissions without reconstructing the session", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ permissions: ["hub.execute"], messages });

    await session.handleMessage({
      type: "ping",
      requestId: "before-scope-change",
      clientSentAt: 1,
    });
    session.setPermissions(["daemon.read"]);
    await session.handleMessage({ type: "ping", requestId: "after-scope-change", clientSentAt: 2 });

    expect(messages).toEqual([
      {
        type: "rpc_error",
        payload: {
          requestId: "before-scope-change",
          requestType: "ping",
          error:
            "You do not have permission to perform this action. Ask your administrator for access.",
          code: "access_denied",
        },
      },
      {
        type: "pong",
        payload: {
          requestId: "after-scope-change",
          clientSentAt: 2,
          serverReceivedAt: expect.any(Number),
          serverSentAt: expect.any(Number),
        },
      },
    ]);
  });
});

describe("project command-center RPCs", () => {
  test("returns normalized repositories from the host GitHub service", async () => {
    const messages: SessionOutboundMessage[] = [];
    const searchRepositories = vi.fn().mockResolvedValue([
      {
        id: "R_clisbot",
        name: "clisbot",
        nameWithOwner: "longbkit/clisbot",
        description: "Development environment in your pocket",
        visibility: "public",
        updatedAt: "2026-07-15T10:00:00Z",
        cloneUrl: "git@github.com:longbkit/clisbot.git",
      },
    ]);
    const session = createSessionForTest({ messages, github: { searchRepositories } });

    await session.handleMessage({
      type: "workspace.github.search_repositories.request",
      query: "clisbot",
      limit: 10,
      requestId: "req-repositories",
    });

    expect(searchRepositories).toHaveBeenCalledWith({
      cwd: expect.any(String),
      query: "clisbot",
      limit: 10,
    });
    expect(messages).toEqual([
      {
        type: "workspace.github.search_repositories.response",
        payload: {
          status: "success",
          requestId: "req-repositories",
          repositories: [
            {
              id: "R_clisbot",
              name: "clisbot",
              nameWithOwner: "longbkit/clisbot",
              description: "Development environment in your pocket",
              visibility: "public",
              updatedAt: "2026-07-15T10:00:00Z",
              cloneUrl: "git@github.com:longbkit/clisbot.git",
            },
          ],
          available: true,
          error: null,
        },
      },
    ]);
  });

  test.each([
    {
      error: new GitHubCliMissingError(),
      expected: {
        status: "unavailable",
        requestId: "req-repositories-error",
        reason: "gh_missing",
        repositories: [],
        available: false,
        error: "GitHub CLI (gh) is not installed or not in PATH",
      },
    },
    {
      error: new GitHubAuthenticationError({ stderr: "gh auth login" }),
      expected: {
        status: "unauthenticated",
        requestId: "req-repositories-error",
        repositories: [],
        available: false,
        error: "GitHub CLI is not authenticated. Run gh auth login on the host.",
      },
    },
    {
      error: new GitHubCommandError({
        args: ["search", "repos", "clisbot"],
        cwd: "/tmp",
        exitCode: 1,
        stderr: "GitHub API unavailable",
      }),
      expected: {
        status: "error",
        requestId: "req-repositories-error",
        repositories: [],
        available: true,
        error: "GitHub API unavailable",
      },
    },
  ])("maps GitHub runtime failures to $expected.status", async ({ error, expected }) => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      github: { searchRepositories: vi.fn().mockRejectedValue(error) },
    });

    await session.handleMessage({
      type: "workspace.github.search_repositories.request",
      query: "clisbot",
      requestId: "req-repositories-error",
    });

    expect(messages).toEqual([
      {
        type: "workspace.github.search_repositories.response",
        payload: expected,
      },
    ]);
  });

  test("creates a directory and returns its normalized Project descriptor", async () => {
    const parentDirectory = realpathSync(mkdtempSync(join(tmpdir(), "clisbot-project-session-")));
    const directoryPath = join(parentDirectory, "new-project");
    const messages: SessionOutboundMessage[] = [];
    const projectAllocation = vi.fn(async (input) =>
      createPersistedProjectRecord({
        projectId: "prj_created_directory",
        rootPath: input.rootPath,
        kind: input.kind,
        displayName: input.displayName,
        createdAt: input.timestamp,
        updatedAt: input.timestamp,
      }),
    );
    const session = createSessionForTest({
      messages,
      projectRegistry: {
        getOrCreateActiveByRoot: projectAllocation,
      },
      workspaceGitService: {
        getCheckout: vi.fn(async (cwd: string) => ({
          cwd,
          isGit: false as const,
          currentBranch: null,
          remoteUrl: null,
          worktreeRoot: null,
          isClisbotOwnedWorktree: false as const,
          mainRepoRoot: null,
        })),
      },
    });

    try {
      await session.handleMessage({
        type: "project.create_directory.request",
        parentPath: parentDirectory,
        name: "new-project",
        requestId: "req-create-directory",
      });

      expect(existsSync(directoryPath)).toBe(true);
      expect(projectAllocation).toHaveBeenCalledWith({
        rootPath: directoryPath,
        kind: "non_git",
        displayName: "new-project",
        projectKey: deriveProjectKey({
          rootPath: directoryPath,
          remoteUrl: null,
          worktreeRoot: null,
          mainRepoRoot: null,
        }),
        timestamp: expect.any(String),
      });
      expect(messages).toEqual([
        {
          type: "project.create_directory.response",
          payload: {
            requestId: "req-create-directory",
            directoryPath,
            project: {
              projectId: "prj_created_directory",
              projectDisplayName: "new-project",
              projectCustomName: null,
              projectCustomIconRevision: null,
              projectIconRevision: "automatic:none:v1",
              projectRootPath: directoryPath,
              projectKind: "non_git",
            },
            error: null,
            errorCode: null,
          },
        },
      ]);
    } finally {
      rmSync(parentDirectory, { recursive: true, force: true });
    }
  });

  test("rolls back the directory when Project registration fails", async () => {
    const parentDirectory = realpathSync(mkdtempSync(join(tmpdir(), "clisbot-project-session-")));
    const directoryPath = join(parentDirectory, "unregistered");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      projectRegistry: {
        getOrCreateActiveByRoot: vi.fn().mockRejectedValue(new Error("registry unavailable")),
      },
      workspaceGitService: {
        getCheckout: vi.fn(async (cwd: string) => ({
          cwd,
          isGit: false as const,
          currentBranch: null,
          remoteUrl: null,
          worktreeRoot: null,
          isClisbotOwnedWorktree: false as const,
          mainRepoRoot: null,
        })),
      },
    });

    try {
      await session.handleMessage({
        type: "project.create_directory.request",
        parentPath: parentDirectory,
        name: "unregistered",
        requestId: "req-registration-failure",
      });

      expect(existsSync(directoryPath)).toBe(false);
      expect(messages).toEqual([
        {
          type: "project.create_directory.response",
          payload: {
            requestId: "req-registration-failure",
            directoryPath,
            project: null,
            error: "Failed to register project: registry unavailable",
            errorCode: "registration_failed",
          },
        },
      ]);
    } finally {
      rmSync(parentDirectory, { recursive: true, force: true });
    }
  });
});

describe("file explorer binary responses", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "file-explorer-session-test-")));
    tempDirs.push(root);
    return root;
  }

  test("old clients get legacy JSON file content from a new daemon", async () => {
    const cwd = makeRoot();
    writeFileSync(join(cwd, "logo.png"), "hello");
    const messages: unknown[] = [];
    const binaryMessages: Uint8Array[] = [];
    const session = createSessionForTest({ messages, binaryMessages });

    await session.handleMessage({
      type: "file_explorer_request",
      cwd,
      path: "logo.png",
      mode: "file",
      requestId: "req-old-client",
    });

    expect(binaryMessages).toEqual([]);
    expect(messages).toEqual([
      {
        type: "file_explorer_response",
        payload: expect.objectContaining({
          cwd,
          path: "logo.png",
          mode: "file",
          directory: null,
          error: null,
          requestId: "req-old-client",
          file: expect.objectContaining({
            kind: "image",
            encoding: "base64",
            content: "aGVsbG8=",
            mimeType: "image/png",
            size: 5,
          }),
        }),
      },
    ]);
  });

  test("new clients get binary file frames without legacy JSON content", async () => {
    const cwd = makeRoot();
    writeFileSync(join(cwd, "logo.png"), "hello");
    const messages: unknown[] = [];
    const binaryMessages: Uint8Array[] = [];
    const session = createSessionForTest({ messages, binaryMessages });

    await session.handleMessage({
      type: "file_explorer_request",
      cwd,
      path: "logo.png",
      mode: "file",
      requestId: "req-new-client",
      acceptBinary: true,
    });

    expect(messages).toEqual([]);
    expect(binaryMessages).toHaveLength(3);

    const frames = binaryMessages.map((frame) => decodeFileTransferFrame(frame));
    expect(frames[0]).toEqual({
      opcode: FileTransferOpcode.FileBegin,
      requestId: "req-new-client",
      metadata: {
        mime: "image/png",
        size: 5,
        encoding: "binary",
        modifiedAt: expect.any(String),
        revision: expect.any(String),
      },
      payload: new Uint8Array(),
    });
    expect(frames[1]).toEqual({
      opcode: FileTransferOpcode.FileChunk,
      requestId: "req-new-client",
      payload: new TextEncoder().encode("hello"),
    });
    expect(frames[2]).toEqual({
      opcode: FileTransferOpcode.FileEnd,
      requestId: "req-new-client",
      payload: new Uint8Array(),
    });
  });
});

describe("workspace file access (behavior preservation)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeDir(prefix: string): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  }

  function uploadFrame(args: Parameters<typeof encodeFileTransferFrame>[0]): FileTransferFrame {
    const frame = decodeFileTransferFrame(encodeFileTransferFrame(args));
    if (!frame) {
      throw new Error("Expected a file transfer frame");
    }
    return frame;
  }

  test("file_explorer list returns directory entries", async () => {
    const cwd = makeDir("file-access-list-");
    writeFileSync(join(cwd, "a.txt"), "alpha");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages });

    await session.handleMessage({
      type: "file_explorer_request",
      cwd,
      path: ".",
      mode: "list",
      requestId: "req-list",
    });

    expect(messages).toHaveLength(1);
    const message = messages[0];
    if (message.type !== "file_explorer_response") {
      throw new Error(`expected file_explorer_response, got ${message.type}`);
    }
    expect(message.payload.error).toBeNull();
    expect(message.payload.directory).not.toBeNull();
  });

  test("file_explorer rejects an empty cwd with an error envelope", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages });

    await session.handleMessage({
      type: "file_explorer_request",
      cwd: "   ",
      path: ".",
      mode: "list",
      requestId: "req-empty",
    });

    expect(messages).toEqual([
      {
        type: "file_explorer_response",
        payload: expect.objectContaining({
          error: "cwd is required",
          directory: null,
          file: null,
          requestId: "req-empty",
        }),
      },
    ]);
  });

  test("file_download_token issues a token for a real file", async () => {
    const cwd = makeDir("file-access-token-");
    writeFileSync(join(cwd, "report.txt"), "hello world");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      downloadTokenStore: new DownloadTokenStore({ ttlMs: 60_000 }),
    });

    await session.handleMessage({
      type: "file_download_token_request",
      cwd,
      path: "report.txt",
      requestId: "req-token",
    });

    expect(messages).toHaveLength(1);
    const message = messages[0];
    if (message.type !== "file_download_token_response") {
      throw new Error(`expected file_download_token_response, got ${message.type}`);
    }
    expect(message.payload.error).toBeNull();
    expect(typeof message.payload.token).toBe("string");
    expect(message.payload.fileName).toBe("report.txt");
    expect(message.payload.size).toBe(11);
  });

  test("file_download_token rejects an empty cwd with an error envelope", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages });

    await session.handleMessage({
      type: "file_download_token_request",
      cwd: "",
      path: "report.txt",
      requestId: "req-token-empty",
    });

    expect(messages).toEqual([
      {
        type: "file_download_token_response",
        payload: expect.objectContaining({
          token: null,
          error: "cwd is required",
          requestId: "req-token-empty",
        }),
      },
    ]);
  });

  test("project_icon responds for a workspace cwd", async () => {
    const cwd = makeDir("file-access-icon-");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages });

    await session.handleMessage({
      type: "project_icon_request",
      cwd,
      requestId: "req-icon",
    });

    expect(messages).toHaveLength(1);
    const message = messages[0];
    if (message.type !== "project_icon_response") {
      throw new Error(`expected project_icon_response, got ${message.type}`);
    }
    expect(message.payload.cwd).toBe(cwd);
    expect(message.payload.error).toBeNull();
  });

  test("file upload round-trips bytes through binary frames", async () => {
    const clisbotHome = makeDir("file-access-upload-");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages, clisbotHome });

    const source = {};
    await session.handleMessage(
      {
        type: "file.upload.request",
        fileName: "notes.txt",
        mimeType: "text/plain",
        size: 11,
        modifiedAt: "2026-05-02T00:00:00.000Z",
        requestId: "req-upload",
      },
      source,
    );
    await session.handleBinaryFrame(
      {
        kind: "file_transfer",
        frame: uploadFrame({
          opcode: FileTransferOpcode.FileBegin,
          requestId: "req-upload",
          metadata: {
            mime: "text/plain",
            size: 11,
            encoding: "binary",
            modifiedAt: "2026-05-02T00:00:00.000Z",
            fileName: "notes.txt",
          },
        }),
      },
      source,
    );
    await session.handleBinaryFrame(
      {
        kind: "file_transfer",
        frame: uploadFrame({
          opcode: FileTransferOpcode.FileChunk,
          requestId: "req-upload",
          payload: new TextEncoder().encode("hello world"),
        }),
      },
      source,
    );
    await session.handleBinaryFrame(
      {
        kind: "file_transfer",
        frame: uploadFrame({
          opcode: FileTransferOpcode.FileEnd,
          requestId: "req-upload",
        }),
      },
      source,
    );

    const response = messages.find((message) => message.type === "file.upload.response");
    if (response?.type !== "file.upload.response") {
      throw new Error("expected a file.upload.response message");
    }
    expect(response.payload.error).toBeNull();
    expect(response.payload.file?.fileName).toBe("notes.txt");
    expect(response.payload.file?.size).toBe(11);
  });
});

function createStoredAgentRecord(
  overrides: Pick<StoredAgentRecord, "id" | "cwd"> & Partial<StoredAgentRecord>,
): StoredAgentRecord {
  return {
    id: overrides.id,
    provider: overrides.provider ?? "codex",
    cwd: overrides.cwd,
    workspaceId: overrides.workspaceId,
    createdAt: overrides.createdAt ?? "2026-01-01T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-01-01T00:00:00.000Z",
    lastUserMessageAt: overrides.lastUserMessageAt ?? null,
    title: overrides.title ?? null,
    labels: overrides.labels ?? {},
    lastStatus: overrides.lastStatus ?? "idle",
    lastModeId: overrides.lastModeId ?? null,
    config: overrides.config ?? null,
    runtimeInfo: overrides.runtimeInfo,
    features: overrides.features,
    persistence: overrides.persistence ?? null,
    lastError: overrides.lastError,
    requiresAttention: overrides.requiresAttention,
    attentionReason: overrides.attentionReason,
    attentionTimestamp: overrides.attentionTimestamp,
    internal: overrides.internal,
    archivedAt: overrides.archivedAt ?? null,
  };
}

describe("plugin timeline append RPC", () => {
  test("stamps the plugin identity and returns the timeline position", async () => {
    const messages: SessionOutboundMessage[] = [];
    const appendTimelineItem = vi.fn().mockResolvedValue({ seq: 7, epoch: "epoch-1" });
    const session = createSessionForTest({
      clientId: "plugin:review",
      messages,
      agentManager: { appendTimelineItem },
    });

    await session.handleMessage({
      type: "agent.timeline.append.request",
      requestId: "append-1",
      agentId: "agent-1",
      item: {
        type: "plugin",
        id: "review-1",
        kind: "review",
        version: 1,
        data: { status: "running" },
      },
    });

    expect(appendTimelineItem).toHaveBeenCalledWith("agent-1", {
      type: "plugin",
      id: "review-1",
      pluginId: "review",
      kind: "review",
      version: 1,
      data: { status: "running" },
    });
    expect(messages).toContainEqual({
      type: "agent.timeline.append.response",
      payload: { requestId: "append-1", seq: 7, epoch: "epoch-1" },
    });
  });

  test("rejects append requests from non-plugin sessions", async () => {
    const messages: SessionOutboundMessage[] = [];
    const appendTimelineItem = vi.fn();
    const session = createSessionForTest({ messages, agentManager: { appendTimelineItem } });

    await session.handleMessage({
      type: "agent.timeline.append.request",
      requestId: "append-1",
      agentId: "agent-1",
      item: { type: "plugin", id: "review-1", kind: "review", version: 1, data: {} },
    });

    expect(appendTimelineItem).not.toHaveBeenCalled();
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({ requestId: "append-1", code: "handler_error" }),
      }),
    );
  });

  test("rejects plugin data larger than the append budget", async () => {
    const messages: SessionOutboundMessage[] = [];
    const appendTimelineItem = vi.fn();
    const session = createSessionForTest({
      clientId: "plugin:review",
      messages,
      agentManager: { appendTimelineItem },
    });

    await session.handleMessage({
      type: "agent.timeline.append.request",
      requestId: "append-large",
      agentId: "agent-1",
      item: {
        type: "plugin",
        id: "review-1",
        kind: "review",
        version: 1,
        data: { text: "x".repeat(64 * 1024) },
      },
    });

    expect(appendTimelineItem).not.toHaveBeenCalled();
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({
          requestId: "append-large",
          code: "handler_error",
          error: expect.stringContaining("65536 bytes"),
        }),
      }),
    );
  });

  test.each(["repro.card", "Review", "review_card", "1review", ""])(
    "rejects the kind %j that no client renderer can register",
    async (kind) => {
      const messages: SessionOutboundMessage[] = [];
      const appendTimelineItem = vi.fn();
      const session = createSessionForTest({
        clientId: "plugin:review",
        messages,
        agentManager: { appendTimelineItem },
      });

      await session.handleMessage({
        type: "agent.timeline.append.request",
        requestId: "append-kind",
        agentId: "agent-1",
        item: { type: "plugin", id: "review-1", kind, version: 1, data: {} },
      });

      expect(appendTimelineItem).not.toHaveBeenCalled();
      expect(messages).toContainEqual({
        type: "rpc_error",
        payload: {
          requestId: "append-kind",
          requestType: "agent.timeline.append.request",
          error: `Request failed: Plugin timeline item kind must start with a lowercase letter and contain only lowercase letters, digits, and dashes: ${JSON.stringify(kind)}`,
          code: "handler_error",
        },
      });
    },
  );
});

describe("agent detach RPC", () => {
  test("detaches a stored subagent and emits the updated standalone agent", async () => {
    const messages: unknown[] = [];
    const childBefore = createStoredAgentRecord({
      id: "child-agent",
      cwd: "/tmp/child",
      workspaceId: "workspace-child",
      title: "Child",
      labels: {
        [PARENT_AGENT_ID_LABEL]: "parent-agent",
        topic: "handoff",
      },
    });
    const childAfter = createStoredAgentRecord({
      ...childBefore,
      updatedAt: "2026-01-01T00:00:01.000Z",
      labels: { topic: "handoff" },
    });
    const workspace = {
      workspaceId: "workspace-child",
      projectId: "project-child",
      cwd: "/tmp/child",
      kind: "worktree" as const,
      displayName: "Child workspace",
      title: null,
      branch: "child",
      baseBranch: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    };
    const project = {
      projectId: "project-child",
      rootPath: "/tmp/child",
      kind: "git" as const,
      displayName: "Project",
      customName: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    };
    const detachAgent = vi.fn().mockResolvedValue({
      record: childAfter,
      live: false,
      previousParentAgentId: "parent-agent",
    });
    const getAgent = vi.fn(() => null);

    const session = createSessionForTest({
      messages,
      agentManager: {
        getAgent,
        detachAgent,
      },
      agentStorage: {
        listAll: vi.fn().mockResolvedValue([]),
        get: vi.fn().mockResolvedValue(null),
      },
      workspaceRegistry: {
        get: vi.fn().mockResolvedValue(workspace),
        listAll: vi.fn().mockResolvedValue([workspace]),
      },
      projectRegistry: {
        get: vi.fn().mockResolvedValue(project),
        list: vi.fn().mockResolvedValue([project]),
      },
    });

    await session.handleMessage({
      type: "fetch_agents_request",
      requestId: "subscribe-agents",
      subscribe: { subscriptionId: "agents-sub" },
    });
    messages.splice(0);

    await session.handleMessage({
      type: "agent.detach.request",
      agentId: childBefore.id,
      requestId: "detach-1",
    });

    expect(detachAgent).toHaveBeenCalledWith("child-agent");
    expect(messages).toContainEqual({
      type: "agent_update",
      payload: {
        kind: "upsert",
        agent: expect.objectContaining({
          id: "child-agent",
          labels: { topic: "handoff" },
          workspaceId: "workspace-child",
        }),
        project: expect.objectContaining({
          projectKey: "project-child",
          workspaceName: "Child workspace",
        }),
      },
    });
    expect(messages).toContainEqual({
      type: "agent.detach.response",
      payload: {
        requestId: "detach-1",
        agentId: "child-agent",
        accepted: true,
        error: null,
      },
    });
  });
});

function createProjectRecord(rootPath: string, archivedAt: string | null = null) {
  return {
    projectId: `project:${rootPath}`,
    rootPath,
    kind: "git" as const,
    displayName: "Project",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt,
  };
}

describe("project config RPC authorization", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "project-config-session-test-")));
    tempDirs.push(root);
    return root;
  }

  test("read_project_config_request accepts the same root with a trailing slash", async () => {
    const repoRoot = makeRoot();
    writeFileSync(
      join(repoRoot, "clisbot.json"),
      JSON.stringify({ worktree: { setup: "npm ci" } }),
    );
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      projectRegistry: { list: vi.fn().mockResolvedValue([createProjectRecord(repoRoot)]) },
    });

    await session.handleMessage({
      type: "read_project_config_request",
      requestId: "read-trailing-slash-1",
      repoRoot: `${repoRoot}/`,
    });

    expect(messages).toEqual([
      {
        type: "read_project_config_response",
        payload: {
          requestId: "read-trailing-slash-1",
          repoRoot,
          ok: true,
          config: { worktree: { setup: "npm ci" } },
          revision: expect.objectContaining({
            mtimeMs: expect.any(Number),
            size: expect.any(Number),
          }),
        },
      },
    ]);
  });

  // POSIX-only: creates a directory symlink without Windows privileges.
  test.skipIf(isPlatform("win32"))(
    "read_project_config_request accepts a symlink to an active project root",
    async () => {
      const repoRoot = makeRoot();
      writeFileSync(
        join(repoRoot, "clisbot.json"),
        JSON.stringify({ worktree: { setup: "npm ci" } }),
      );
      const linkRoot = join(makeRoot(), "link");
      symlinkSync(repoRoot, linkRoot, "dir");
      const messages: unknown[] = [];
      const session = createSessionForTest({
        messages,
        projectRegistry: { list: vi.fn().mockResolvedValue([createProjectRecord(repoRoot)]) },
      });

      await session.handleMessage({
        type: "read_project_config_request",
        requestId: "read-symlink-1",
        repoRoot: linkRoot,
      });

      expect(messages).toEqual([
        {
          type: "read_project_config_response",
          payload: {
            requestId: "read-symlink-1",
            repoRoot,
            ok: true,
            config: { worktree: { setup: "npm ci" } },
            revision: expect.objectContaining({
              mtimeMs: expect.any(Number),
              size: expect.any(Number),
            }),
          },
        },
      ]);
    },
  );

  test("read_project_config_request rejects archived and unknown roots with project_not_found", async () => {
    const archivedRoot = makeRoot();
    const unknownRoot = makeRoot();
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      projectRegistry: {
        list: vi
          .fn()
          .mockResolvedValue([createProjectRecord(archivedRoot, "2026-01-02T00:00:00.000Z")]),
      },
    });

    await session.handleMessage({
      type: "read_project_config_request",
      requestId: "archived-1",
      repoRoot: archivedRoot,
    });
    await session.handleMessage({
      type: "read_project_config_request",
      requestId: "unknown-1",
      repoRoot: unknownRoot,
    });

    expect(messages).toEqual([
      {
        type: "read_project_config_response",
        payload: {
          requestId: "archived-1",
          repoRoot: archivedRoot,
          ok: false,
          error: { code: "project_not_found" },
        },
      },
      {
        type: "read_project_config_response",
        payload: {
          requestId: "unknown-1",
          repoRoot: unknownRoot,
          ok: false,
          error: { code: "project_not_found" },
        },
      },
    ]);
  });

  test("read_project_config_request emits raw lifecycle forms for a known project root", async () => {
    const repoRoot = makeRoot();
    writeFileSync(
      join(repoRoot, "clisbot.json"),
      JSON.stringify({ worktree: { setup: "npm install", teardown: ["npm run clean"] } }),
    );
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      projectRegistry: { list: vi.fn().mockResolvedValue([createProjectRecord(repoRoot)]) },
    });

    await session.handleMessage({
      type: "read_project_config_request",
      requestId: "read-1",
      repoRoot,
    });

    expect(messages).toEqual([
      {
        type: "read_project_config_response",
        payload: {
          requestId: "read-1",
          repoRoot,
          ok: true,
          config: { worktree: { setup: "npm install", teardown: ["npm run clean"] } },
          revision: expect.objectContaining({
            mtimeMs: expect.any(Number),
            size: expect.any(Number),
          }),
        },
      },
    ]);
  });

  test("write_project_config_request emits stale and write-failed inline domain failures", async () => {
    const staleRoot = makeRoot();
    writeFileSync(join(staleRoot, "clisbot.json"), JSON.stringify({ worktree: { setup: "old" } }));
    const writeFailedRoot = join(makeRoot(), "not-a-directory");
    writeFileSync(writeFailedRoot, "file");
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      projectRegistry: {
        list: vi
          .fn()
          .mockResolvedValue([
            createProjectRecord(staleRoot),
            createProjectRecord(writeFailedRoot),
          ]),
      },
    });

    await session.handleMessage({
      type: "write_project_config_request",
      requestId: "stale-1",
      repoRoot: staleRoot,
      config: { worktree: { setup: "new" } },
      expectedRevision: { mtimeMs: 1, size: 1 },
    });
    await session.handleMessage({
      type: "write_project_config_request",
      requestId: "write-failed-1",
      repoRoot: writeFailedRoot,
      config: { worktree: { setup: "new" } },
      expectedRevision: null,
    });

    expect(messages).toEqual([
      {
        type: "write_project_config_response",
        payload: {
          requestId: "stale-1",
          repoRoot: staleRoot,
          ok: false,
          error: {
            code: "stale_project_config",
            currentRevision: expect.objectContaining({
              mtimeMs: expect.any(Number),
              size: expect.any(Number),
            }),
          },
        },
      },
      {
        type: "write_project_config_response",
        payload: {
          requestId: "write-failed-1",
          repoRoot: writeFailedRoot,
          ok: false,
          error: { code: "write_failed" },
        },
      },
    ]);
  });
});

test("push token registration can be revoked by the connected client", async () => {
  const renewed: string[] = [];
  const revoked: string[] = [];
  const messages: unknown[] = [];
  const session = createSessionForTest({
    messages,
    pushNotifications: asPushNotifications({
      renew: (token: string) => renewed.push(token),
      revoke: (token: string) => revoked.push(token),
    }),
  });

  await session.handleMessage({
    type: "register_push_token",
    token: "ExponentPushToken[test-device]",
  });
  await session.handleMessage({
    type: "push.unregister.request",
    token: "ExponentPushToken[test-device]",
    requestId: "revoke-1",
  });
  await session.handleMessage({
    type: "client_heartbeat",
    deviceType: "mobile",
    focusedAgentId: null,
    lastActivityAt: "2026-08-10T00:00:00.000Z",
    appVisible: false,
  });

  expect(renewed).toEqual(["ExponentPushToken[test-device]"]);
  expect(revoked).toEqual(["ExponentPushToken[test-device]"]);
  expect(messages).toEqual([
    {
      type: "push.unregister.response",
      payload: { requestId: "revoke-1" },
    },
  ]);
});

test("managed push registration carries Project and lease authority", async () => {
  const registrations: Array<{
    token: string;
    authorization: PushTokenAuthorization | undefined;
  }> = [];
  const revoked: string[] = [];
  const messages: SessionOutboundMessage[] = [];
  const projectAuthorization = {
    privileges: new Set(["project.use"] as const),
    agentConfigurations: [],
  };
  const session = createSessionForTest({
    messages,
    permissions: ["workspace.read"],
    resourceAuthorization: {
      resourceMode: "projects",
      projects: new Map([["project-a", projectAuthorization]]),
      leaseId: "lease-a",
      leaseExpiresAt: Date.now() + 15 * 60 * 1000,
    },
    pushNotifications: asPushNotifications({
      renew: (token: string, authorization?: PushTokenAuthorization) =>
        registrations.push({ token, authorization }),
      revoke: (token: string) => revoked.push(token),
    }),
  });

  await session.handleMessage({
    type: "register_push_token",
    token: "ExponentPushToken[project-a]",
  });
  await session.handleMessage({
    type: "push.unregister.request",
    token: "ExponentPushToken[another-device]",
    requestId: "revoke-guessed",
  });

  expect(registrations).toEqual([
    {
      token: "ExponentPushToken[project-a]",
      authorization: {
        leaseId: "lease-a",
        leaseExpiresAt: expect.any(Number),
        projectIds: ["project-a"],
      },
    },
  ]);
  expect(revoked).toEqual([]);
  expect(messages).toContainEqual({
    type: "rpc_error",
    payload: {
      requestId: "revoke-guessed",
      requestType: "push.unregister.request",
      error: "Resource not found",
      code: "resource_not_found",
    },
  });
});

test("managed push registration records the Hub reader and the scope they choose", async () => {
  const actor = {
    kind: "user" as const,
    id: "user-alice",
    memberId: "alice",
    organizationId: "org-1",
    hubOrigin: "https://hub.example",
  };
  const renewals: Array<{ token: string; actor: unknown; scope: unknown }> = [];
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    accountActor: actor,
    permissions: ["workspace.read"],
    resourceAuthorization: {
      resourceMode: "projects",
      projects: new Map([
        ["project-a", { privileges: new Set(["project.use"] as const), agentConfigurations: [] }],
      ]),
      leaseId: "lease-a",
      leaseExpiresAt: Date.now() + 15 * 60 * 1000,
    },
    pushNotifications: asPushNotifications({
      renew: (
        token: string,
        _authorization?: PushTokenAuthorization,
        reader?: { actor?: unknown; scope?: unknown },
      ) => renewals.push({ token, actor: reader?.actor, scope: reader?.scope }),
    }),
  });

  expect(session.notificationReader()).toEqual({ actor, daemonWide: false, scope: "mine" });
  await session.handleMessage({ type: "register_push_token", token: "phone" });
  await session.handleMessage({
    type: "notifications.set_scope.request",
    scope: "all",
    requestId: "scope-1",
  });

  expect(renewals).toEqual([
    { token: "phone", actor, scope: undefined },
    { token: "phone", actor, scope: "all" },
  ]);
  expect(session.notificationReader()).toEqual({ actor, daemonWide: false, scope: "all" });
  expect(messages).toContainEqual({
    type: "notifications.set_scope.response",
    payload: { requestId: "scope-1", scope: "all" },
  });
});

test("a Hub-identified connection without a lease is judged as that account, not the Host owner", () => {
  const actor = {
    kind: "user" as const,
    id: "user-carol",
    memberId: "carol",
    organizationId: "org-1",
    hubOrigin: "https://hub.example",
  };

  expect(createSessionForTest({ accountActor: actor }).notificationReader()).toEqual({
    actor,
    daemonWide: true,
    scope: "mine",
  });
  expect(createSessionForTest({}).notificationReader()).toEqual({
    actor: null,
    daemonWide: true,
    scope: "mine",
  });
});

function createProjectScopedAttentionSession(
  options: {
    privileges?: readonly string[];
    leaseExpiresAt?: number;
    accountActor?: SessionOptions["accountActor"];
    notificationFollows?: SessionOptions["notificationFollows"];
    onFollowsChanged?: SessionOptions["onFollowsChanged"];
  } = {},
) {
  const delivered: SessionOutboundMessage[] = [];
  const source = {};
  const project = (projectId: string) => ({
    projectId,
    rootPath: `/work/${projectId}`,
    kind: "git",
    displayName: projectId,
    createdAt: "2026-11-04T00:00:00.000Z",
    updatedAt: "2026-11-04T00:00:00.000Z",
    archivedAt: null,
  });
  const workspace = (id: string, projectId: string) => ({
    workspaceId: id,
    projectId,
    cwd: `/work/${projectId}`,
    archivedAt: null,
  });
  const workspaces = [workspace("workspace-a", "project-a"), workspace("workspace-b", "project-b")];
  const agents = new Map([
    ["agent-a", { id: "agent-a", workspaceId: "workspace-a", lifecycle: "idle" }],
    ["agent-b", { id: "agent-b", workspaceId: "workspace-b", lifecycle: "idle" }],
  ]);
  const terminals = new Map([
    ["terminal-a", { id: "terminal-a", workspaceId: "workspace-a" }],
    ["terminal-b", { id: "terminal-b", workspaceId: "workspace-b" }],
  ]);
  const grant = (privileges: readonly string[]) => ({
    privileges: new Set(privileges),
    agentConfigurations: [],
  });
  const projectA = (privileges: readonly string[]) =>
    new Map([["project-a", grant(privileges)]]) as SessionResourceAuthorization["projects"];
  const session = createSessionForTest({
    accountActor: options.accountActor,
    notificationFollows: options.notificationFollows,
    onFollowsChanged: options.onFollowsChanged,
    permissions: ["workspace.read"],
    resourceAuthorization: {
      resourceMode: "projects",
      projects: projectA(options.privileges ?? ["project.use", "terminal.use"]),
      leaseId: "lease-a",
      leaseExpiresAt: options.leaseExpiresAt ?? Date.now() + 60_000,
    },
    agentManager: { getAgent: (agentId: string) => agents.get(agentId) ?? null },
    terminalManager: asTerminalManager({
      getTerminal: (terminalId: string) => terminals.get(terminalId),
    }),
    projectRegistry: {
      list: vi.fn().mockResolvedValue([project("project-a"), project("project-b")]),
    },
    workspaceRegistry: {
      get: vi.fn(
        async (id: string) => workspaces.find((entry) => entry.workspaceId === id) ?? null,
      ),
      listAll: vi.fn().mockResolvedValue(workspaces),
    },
    sendToSource: async (_source, message) => {
      delivered.push(message);
    },
  });
  const publishAll = async () => {
    delivered.length = 0;
    for (const [agentId, workspaceId] of [
      ["agent-a", "workspace-a"],
      ["agent-b", "workspace-b"],
    ])
      session.publishToSource(source, {
        type: "agent_attention_required",
        payload: {
          agentId,
          reason: "finished",
          timestamp: "2026-11-04T00:00:00.000Z",
          shouldNotify: true,
          notification: {
            title: "Agent finished",
            body: `synthetic preview ${agentId}`,
            data: { serverId: "srv", workspaceId, agentId, reason: "finished" },
          },
        },
      });
    for (const terminalId of ["terminal-a", "terminal-b"])
      session.publishToSource(source, {
        type: "terminal_attention_required",
        payload: {
          serverId: "srv",
          terminalId,
          cwd: `/work/${terminalId === "terminal-a" ? "project-a" : "project-b"}`,
          workspaceId: terminalId === "terminal-a" ? "workspace-a" : "workspace-b",
          reason: "finished",
          title: "Terminal finished",
          body: "shell",
          shouldNotify: true,
        },
      });
    await new Promise((resolve) => setImmediate(resolve));
    return delivered.map((message) => {
      if (message.type === "agent_attention_required") return message.payload.agentId;
      if (message.type === "terminal_attention_required") return message.payload.terminalId;
      return message.type;
    });
  };
  const subscribe = async (
    events: SessionEventSubscription[] = [
      "agent_attention_required",
      "terminal_attention_required",
    ],
  ) => {
    session.updateClientCapabilities({ [CLIENT_CAPS.ownedSubscriptions]: true }, source);
    await session.handleMessage(
      {
        type: "session.events.set_subscription.request",
        requestId: "events",
        events,
        notifications: true,
      },
      source,
    );
  };
  return { session, publishAll, subscribe, delivered };
}

test("a Project-scoped connection only learns about attention in its own Projects", async () => {
  const { session, publishAll, subscribe } = createProjectScopedAttentionSession();
  await subscribe();

  expect(await publishAll()).toEqual(["agent-a", "terminal-a"]);
  expect(session.allowsNotificationAbout({ agentId: "agent-a" })).toBe(true);
  expect(session.allowsNotificationAbout({ agentId: "agent-b" })).toBe(false);
  expect(session.allowsNotificationAbout({ terminalId: "terminal-b" })).toBe(false);
  await session.cleanup();
});

test("terminal attention follows the Terminal privilege, not Project use alone", async () => {
  const { session, publishAll, subscribe } = createProjectScopedAttentionSession({
    privileges: ["project.use"],
  });
  await subscribe();

  expect(await publishAll()).toEqual(["agent-a"]);
  expect(session.allowsNotificationAbout({ terminalId: "terminal-a" })).toBe(false);
  await session.cleanup();
});

test("attention access is decided when it is sent: a revoked Project or expired lease stops it", async () => {
  const { session, publishAll, subscribe } = createProjectScopedAttentionSession();
  await subscribe();
  expect(await publishAll()).toEqual(["agent-a", "terminal-a"]);

  session.replaceManagedAdmission({
    permissions: ["workspace.read"],
    resourceAuthorization: {
      resourceMode: "projects",
      projects: new Map(),
      leaseId: "lease-a",
      leaseExpiresAt: Date.now() + 60_000,
    },
  });
  expect(await publishAll()).toEqual([]);
  expect(session.allowsNotificationAbout({ agentId: "agent-a" })).toBe(false);

  const expired = createProjectScopedAttentionSession({ leaseExpiresAt: Date.now() - 1 });
  expect(expired.session.allowsNotificationAbout({ agentId: "agent-a" })).toBe(false);
  await session.cleanup();
  await expired.session.cleanup();
});

test("a reader follows only sessions it may read, per account, and loses a follow with access", async () => {
  const home = mkdtempSync(join(tmpdir(), "clisbot-follows-"));
  const follows = new NotificationFollowStore(
    pino({ level: "silent" }),
    join(home, "notification-follows.json"),
  );
  const actor = (memberId: string) => ({
    kind: "user" as const,
    id: `user-${memberId}`,
    memberId,
    organizationId: "org-1",
    hubOrigin: "https://hub.example",
  });
  const responses = (messages: SessionOutboundMessage[]) =>
    messages.flatMap((message) => {
      if (message.type === "notifications.set_follow.response")
        return [`${message.payload.agentId}:${message.payload.followed}`];
      if (message.type === "rpc_error")
        return [`${message.payload.requestId}:${message.payload.code}`];
      if (message.type === "notifications.list_follows.response")
        return [`list:${message.payload.agentIds.join(",")}`];
      return [];
    });
  try {
    const alice = createProjectScopedAttentionSession({
      accountActor: actor("alice"),
      notificationFollows: follows,
    });
    const aliceMessages = alice.delivered;
    for (const agentId of ["agent-a", "agent-b"])
      await alice.session.handleMessage({
        type: "notifications.set_follow.request",
        agentId,
        followed: true,
        requestId: `follow-${agentId}`,
      });
    await alice.session.handleMessage({
      type: "notifications.list_follows.request",
      requestId: "l1",
    });

    const bob = createProjectScopedAttentionSession({
      accountActor: actor("bob"),
      notificationFollows: follows,
    });
    const bobMessages = bob.delivered;
    await bob.session.handleMessage({
      type: "notifications.list_follows.request",
      requestId: "l2",
    });

    alice.session.replaceManagedAdmission({
      permissions: ["workspace.read"],
      resourceAuthorization: {
        resourceMode: "projects",
        projects: new Map(),
        leaseId: "lease-a",
        leaseExpiresAt: Date.now() + 60_000,
      },
    });
    await alice.session.handleMessage({
      type: "notifications.list_follows.request",
      requestId: "l3",
    });

    expect(responses(aliceMessages)).toEqual([
      "agent-a:true",
      "follow-agent-b:resource_not_found",
      "list:agent-a",
      "list:",
    ]);
    expect(responses(bobMessages)).toEqual(["list:"]);
    const restarted = new NotificationFollowStore(
      pino({ level: "silent" }),
      join(home, "notification-follows.json"),
    );
    expect(restarted.isFollowing(notificationReaderKey(actor("alice")), "agent-a")).toBe(true);
    await alice.session.cleanup();
    await bob.session.cleanup();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a follow tells the reader's other devices, each sent only what it may still read", async () => {
  const home = mkdtempSync(join(tmpdir(), "clisbot-follows-live-"));
  const follows = new NotificationFollowStore(
    pino({ level: "silent" }),
    join(home, "notification-follows.json"),
  );
  const alice = {
    kind: "user" as const,
    id: "user-alice",
    memberId: "alice",
    organizationId: "org-1",
    hubOrigin: "https://hub.example",
  };
  const changedFor: string[] = [];
  try {
    const phone = createProjectScopedAttentionSession({
      accountActor: alice,
      notificationFollows: follows,
      onFollowsChanged: (readerKey) => changedFor.push(readerKey),
    });
    const desktop = createProjectScopedAttentionSession({
      accountActor: alice,
      notificationFollows: follows,
    });
    await phone.session.handleMessage({
      type: "notifications.set_follow.request",
      agentId: "agent-a",
      followed: true,
      requestId: "follow-a",
    });
    expect(changedFor).toEqual([notificationReaderKey(alice)]);
    expect(desktop.session.notificationReaderKey()).toBe(notificationReaderKey(alice));

    await desktop.subscribe(["notifications.follows_changed"]);
    await desktop.session.publishFollowsChanged();
    // Narrowing the connection's access republishes its follows without being asked.
    desktop.session.replaceManagedAdmission({
      permissions: ["workspace.read"],
      resourceAuthorization: {
        resourceMode: "projects",
        projects: new Map(),
        leaseId: "lease-a",
        leaseExpiresAt: Date.now() + 60_000,
      },
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(
      desktop.delivered.flatMap((message) =>
        message.type === "notifications.follows_changed" ? [message.payload.agentIds] : [],
      ),
    ).toEqual([["agent-a"], []]);
    await phone.session.cleanup();
    await desktop.session.cleanup();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a managed lease without a Hub account is not a notification reader", () => {
  const session = createSessionForTest({
    permissions: ["workspace.read"],
    resourceAuthorization: {
      resourceMode: "projects",
      projects: new Map(),
      leaseId: "lease-a",
      leaseExpiresAt: Date.now() + 15 * 60 * 1000,
    },
  });

  expect(session.notificationReader()).toBeNull();
});

test("push token revocation only acknowledges durable removal", async () => {
  const renewed: string[] = [];
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    pushNotifications: asPushNotifications({
      renew: (token: string) => renewed.push(token),
      revoke: () => {
        throw new Error("disk full");
      },
    }),
  });

  await session.handleMessage({
    type: "register_push_token",
    token: "ExponentPushToken[test-device]",
  });
  await session.handleMessage({
    type: "push.unregister.request",
    token: "ExponentPushToken[test-device]",
    requestId: "revoke-failed",
  });
  await session.handleMessage({
    type: "client_heartbeat",
    deviceType: "mobile",
    focusedAgentId: null,
    lastActivityAt: "2026-08-10T00:00:00.000Z",
    appVisible: false,
  });

  expect(renewed).toEqual(["ExponentPushToken[test-device]", "ExponentPushToken[test-device]"]);
  expect(messages.some((message) => message.type === "push.unregister.response")).toBe(false);
  expect(messages).toContainEqual({
    type: "rpc_error",
    payload: {
      requestId: "revoke-failed",
      requestType: "push.unregister.request",
      error: "Request failed: disk full",
      code: "handler_error",
    },
  });
});

describe("daemon status + pairing RPC", () => {
  test("Hub-granted daemon management never authorizes Host-local Hub bootstrap", async () => {
    const startLocalHub = vi.fn();
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      daemonRuntimeConfig: {
        listen: "127.0.0.1:6868",
        getRelayConfig: () => null,
        startLocalHub,
      },
    });
    expect(session.canStartLocalHub()).toBe(false);
    await session.handleMessage({ type: "hub.local.start.request", requestId: "start-unapproved" });
    expect(startLocalHub).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "rpc_error",
      payload: {
        requestId: "start-unapproved",
        requestType: "hub.local.start.request",
        error: "Starting a Hub requires this Host's independent owner credential",
      },
    });
  });

  test("explicit independent Host owner can start Hub without restarting daemon, and permission loss disables it", async () => {
    const result = {
      url: "https://app.clisbot.com/#offer=approved",
      hub: { hubId: "hub-1", publicKey: "pinned" },
      transport: "relay" as const,
    };
    const startLocalHub = vi.fn().mockResolvedValue(result);
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      localHubOperator: true,
      daemonRuntimeConfig: {
        listen: "127.0.0.1:6868",
        getRelayConfig: () => null,
        startLocalHub,
      },
    });
    expect(session.canStartLocalHub()).toBe(true);
    await session.handleMessage({
      type: "hub.local.start.request",
      requestId: "approved",
      label: "Phone",
      transport: "relay",
    });
    expect(startLocalHub).toHaveBeenCalledWith({
      label: "Phone",
      transport: "relay",
      publicUrl: undefined,
    });
    expect(messages).toContainEqual({
      type: "hub.local.start.response",
      payload: { requestId: "approved", ...result },
    });
    session.setPermissions([]);
    expect(session.canStartLocalHub()).toBe(false);
  });

  test("only the Host owner reads or sets up Tailscale, through the injected runtime", async () => {
    const tailscale = {
      state: "ready" as const,
      dnsName: "mac.tail1.ts.net",
      origin: "https://mac.tail1.ts.net:8443",
    };
    const hostTailscale = {
      read: vi.fn().mockResolvedValue(tailscale),
      setUp: vi.fn().mockResolvedValue(tailscale),
    };
    const runtime = { listen: "127.0.0.1:6868", getRelayConfig: () => null, hostTailscale };
    const guestMessages: SessionOutboundMessage[] = [];
    const guest = createSessionForTest({ messages: guestMessages, daemonRuntimeConfig: runtime });
    await guest.handleMessage({ type: "daemon.tailscale.setup.request", requestId: "guest" });
    expect(hostTailscale.setUp).not.toHaveBeenCalled();
    expect(guestMessages).toContainEqual({
      type: "rpc_error",
      payload: {
        requestId: "guest",
        requestType: "daemon.tailscale.setup.request",
        error: "Tailscale on this Host needs this Host's independent owner credential",
      },
    });
    const messages: SessionOutboundMessage[] = [];
    const owner = createSessionForTest({
      messages,
      localHubOperator: true,
      daemonRuntimeConfig: runtime,
    });
    await owner.handleMessage({ type: "daemon.tailscale.status.request", requestId: "read" });
    await owner.handleMessage({
      type: "daemon.tailscale.setup.request",
      requestId: "set-up",
      httpsPort: 8443,
    });
    expect(hostTailscale.setUp).toHaveBeenCalledWith({ httpsPort: 8443 });
    expect(messages).toContainEqual({
      type: "daemon.tailscale.status.response",
      payload: { requestId: "read", tailscale },
    });
    expect(messages).toContainEqual({
      type: "daemon.tailscale.setup.response",
      payload: { requestId: "set-up", tailscale },
    });
  });
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeHome(): string {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "daemon-session-test-")));
    tempDirs.push(home);
    return home;
  }

  test("daemon.get_status.request reports identity, runtime config, and mapped providers", async () => {
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      clisbotHome: makeHome(),
      serverId: "srv-test",
      daemonVersion: "9.9.9",
      daemonRuntimeConfig: { listen: "127.0.0.1:6868", getRelayConfig: () => null },
      agentManager: {
        listProviderAvailability: vi.fn().mockResolvedValue([
          { provider: "claude", available: true },
          { provider: "codex", available: false, error: "boom" },
        ]),
      },
    });

    await session.handleMessage({ type: "daemon.get_status.request", requestId: "status-1" });

    expect(messages).toEqual([
      {
        type: "daemon.get_status.response",
        payload: {
          requestId: "status-1",
          serverId: "srv-test",
          version: "9.9.9",
          pid: process.pid,
          nodePath: process.execPath,
          startedAt: null,
          listen: "127.0.0.1:6868",
          relay: null,
          providers: [
            { provider: "claude", available: true, error: null },
            { provider: "codex", available: false, error: "boom" },
          ],
          terminalCleanupUnconfirmed: [],
        },
      },
    ]);
  });

  test("daemon.get_status.request reports what a terminal cleanup could not confirm gone", async () => {
    const messages: unknown[] = [];
    const clisbotHome = makeHome();
    const unresolved = {
      pid: 4242,
      role: "terminal program" as const,
      reason: "still alive" as const,
      detail: "survived SIGKILL",
    };
    await writeTerminalCleanupRecord(clisbotHome, {
      recordId: "closing-record",
      pid: 4241,
      bootId: null,
      createdAt: new Date().toISOString(),
      identity: { startedAt: "Thu Jan  1 00:00:00 1970", commandLine: "worker" },
      protocolVersion: 1,
      clisbotVersion: "0.0.0-test",
      socketPath: join(clisbotHome, "closing.sock"),
      secret: "closing-secret",
      terminals: [{ id: "t1", pid: 4242, startedAt: "Thu Jan  1 00:00:00 1970" }],
      closing: { unresolved: [unresolved] },
    });
    const session = createSessionForTest({
      messages,
      clisbotHome,
      serverId: "srv-test",
      daemonVersion: "9.9.9",
      daemonRuntimeConfig: { listen: "127.0.0.1:6868", getRelayConfig: () => null },
      agentManager: { listProviderAvailability: vi.fn().mockResolvedValue([]) },
    });

    await session.handleMessage({ type: "daemon.get_status.request", requestId: "status-2" });

    expect(messages).toEqual([
      expect.objectContaining({
        type: "daemon.get_status.response",
        payload: expect.objectContaining({ terminalCleanupUnconfirmed: [unresolved] }),
      }),
    ]);
  });

  test("daemon.get_status.request fails when a terminal cleanup record cannot be read", async () => {
    const messages: unknown[] = [];
    const clisbotHome = makeHome();
    mkdirSync(terminalWorkerDirectory(clisbotHome), { recursive: true });
    const cleanupPath = terminalCleanupRecordPath(clisbotHome, "closing-record");
    writeFileSync(cleanupPath, "{ not json");
    const session = createSessionForTest({
      messages,
      clisbotHome,
      serverId: "srv-test",
      daemonVersion: "9.9.9",
      daemonRuntimeConfig: { listen: "127.0.0.1:6868", getRelayConfig: () => null },
      agentManager: { listProviderAvailability: vi.fn().mockResolvedValue([]) },
    });

    await session.handleMessage({ type: "daemon.get_status.request", requestId: "status-3" });

    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({
          requestId: "status-3",
          error: expect.stringContaining(cleanupPath),
        }),
      }),
    );
    expect(messages).not.toContainEqual(
      expect.objectContaining({ type: "daemon.get_status.response" }),
    );
  });

  test("daemon.get_status.request falls back to a null/empty status when provider listing fails", async () => {
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      clisbotHome: makeHome(),
      serverId: "srv-test",
      daemonVersion: "9.9.9",
      daemonRuntimeConfig: { listen: "127.0.0.1:6868", getRelayConfig: () => null },
      agentManager: {
        listProviderAvailability: vi.fn().mockRejectedValue(new Error("provider listing failed")),
      },
    });

    await session.handleMessage({
      type: "daemon.get_status.request",
      requestId: "status-fallback-1",
    });

    expect(messages).toEqual([
      {
        type: "daemon.get_status.response",
        payload: {
          requestId: "status-fallback-1",
          serverId: "srv-test",
          version: "9.9.9",
          pid: process.pid,
          nodePath: process.execPath,
          startedAt: null,
          listen: null,
          relay: null,
          providers: [],
          terminalCleanupUnconfirmed: [],
        },
      },
    ]);
  });

  test("daemon.get_pairing_offer.request returns an empty offer when relay is disabled", async () => {
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      clisbotHome: makeHome(),
      daemonRuntimeConfig: {
        listen: "127.0.0.1:6868",
        getRelayConfig: () => ({
          enabled: false,
          endpoint: "relay.clisbot.com:443",
          publicEndpoint: "relay.clisbot.com:443",
          useTls: true,
          publicUseTls: true,
        }),
      },
    });

    await session.handleMessage({
      type: "daemon.get_pairing_offer.request",
      requestId: "pairing-1",
    });

    expect(messages).toEqual([
      {
        type: "daemon.get_pairing_offer.response",
        payload: {
          requestId: "pairing-1",
          url: "",
          qr: null,
          relayEnabled: false,
        },
      },
    ]);
  });
});

function createWorkspaceGitSnapshot(
  cwd: string,
  overrides?: {
    git?: Record<string, unknown>;
    forge?: Record<string, unknown>;
  },
) {
  return {
    cwd,
    git: {
      isGit: true,
      repoRoot: cwd,
      mainRepoRoot: null,
      currentBranch: "feature/service",
      remoteUrl: "https://github.com/longbkit/clisbot.git",
      isClisbotOwnedWorktree: false,
      isDirty: true,
      baseRef: "main",
      aheadBehind: { ahead: 2, behind: 1 },
      aheadOfOrigin: 2,
      behindOfOrigin: 1,
      hasRemote: true,
      diffStat: { additions: 3, deletions: 1 },
      ...overrides?.git,
    },
    forge: {
      featuresEnabled: false,
      pullRequest: null,
      error: null,
      ...overrides?.forge,
    },
  };
}

function createTerminalManagerStub(options?: { setTerminalTitle?: ReturnType<typeof vi.fn> }): {
  setTerminalTitle: ReturnType<typeof vi.fn>;
  subscribeTerminalsChanged: ReturnType<typeof vi.fn>;
  subscribeTerminalWorkspaceContributionChanged: ReturnType<typeof vi.fn>;
} {
  return {
    setTerminalTitle: options?.setTerminalTitle ?? vi.fn(),
    subscribeTerminalsChanged: vi.fn(() => () => {}),
    subscribeTerminalWorkspaceContributionChanged: vi.fn(() => () => {}),
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("session provider refresh cwd routing", () => {
  test("routes no-cwd provider snapshot refreshes through settings refresh", async () => {
    const {
      manager: providerSnapshotManager,
      refreshSettingsSnapshot,
      refreshSnapshotForCwd,
    } = createProviderSnapshotManagerStub();
    const session = createSessionForTest({ providerSnapshotManager });

    await session.handleMessage({
      type: "refresh_providers_snapshot_request",
      providers: ["codex"],
      requestId: "refresh-settings",
    });

    expect(refreshSettingsSnapshot).toHaveBeenCalledWith({
      providers: ["codex"],
    });
    expect(refreshSnapshotForCwd).not.toHaveBeenCalled();
  });

  test("routes cwd provider snapshot refreshes through workspace refresh", async () => {
    const {
      manager: providerSnapshotManager,
      refreshSnapshotForCwd,
      refreshSettingsSnapshot,
    } = createProviderSnapshotManagerStub();
    const session = createSessionForTest({ providerSnapshotManager });

    await session.handleMessage({
      type: "refresh_providers_snapshot_request",
      cwd: "/tmp/workspace-refresh",
      providers: ["codex"],
      requestId: "refresh-workspace",
    });

    expect(refreshSnapshotForCwd).toHaveBeenCalledWith({
      cwd: "/tmp/workspace-refresh",
      providers: ["codex"],
    });
    expect(refreshSettingsSnapshot).not.toHaveBeenCalled();
  });

  test("get_providers_snapshot_request forwards cwd to the provider authority", async () => {
    const messages: unknown[] = [];
    const workspaceCwd = resolvePath("/tmp/session-provider-snapshot");
    const { manager: providerSnapshotManager, getSnapshot } = createProviderSnapshotManagerStub();
    const session = createSessionForTest({ messages, providerSnapshotManager });

    await session.handleMessage({
      type: "get_providers_snapshot_request",
      cwd: workspaceCwd,
      requestId: "snapshot-workspace",
    });

    expect(getSnapshot).toHaveBeenCalledWith(workspaceCwd);
  });

  test("preserves legacy model and mode list requests without cwd as global", async () => {
    const messages: unknown[] = [];
    const {
      manager: providerSnapshotManager,
      getSnapshot,
      warmUpSnapshotForCwd,
    } = createProviderSnapshotManagerStub();
    getSnapshot.mockReturnValue(
      createProviderSnapshot([
        {
          provider: "codex",
          status: "loading",
          enabled: true,
        },
      ]),
    );
    const session = createSessionForTest({ messages, providerSnapshotManager });

    await session.handleMessage({
      type: "list_provider_models_request",
      provider: "codex",
      requestId: "models-home",
    });
    await session.handleMessage({
      type: "list_provider_modes_request",
      provider: "codex",
      requestId: "modes-home",
    });

    expect(getSnapshot).toHaveBeenCalledWith(undefined);
    expect(warmUpSnapshotForCwd).toHaveBeenCalledWith({
      cwd: undefined,
      providers: ["codex"],
    });
  });

  test("legacy model list request treats disabled snapshot entries as unavailable without warming", async () => {
    const messages: unknown[] = [];
    const { manager: providerSnapshotManager, warmUpSnapshotForCwd } =
      createProviderSnapshotManagerStub();
    providerSnapshotManager.getSnapshot = vi.fn(() =>
      createProviderSnapshot([
        {
          provider: "codex",
          status: "loading",
          enabled: false,
        },
      ]),
    );
    const session = createSessionForTest({ messages, providerSnapshotManager });

    await session.handleMessage({
      type: "list_provider_models_request",
      provider: "codex",
      requestId: "models-disabled",
    });

    expect(warmUpSnapshotForCwd).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "list_provider_models_response",
      payload: {
        provider: "codex",
        error: "Provider codex is disabled",
        fetchedAt: expect.any(String),
        requestId: "models-disabled",
      },
    });
  });

  test("legacy mode list request treats disabled snapshot entries as unavailable without warming", async () => {
    const messages: unknown[] = [];
    const { manager: providerSnapshotManager, warmUpSnapshotForCwd } =
      createProviderSnapshotManagerStub();
    providerSnapshotManager.getSnapshot = vi.fn(() =>
      createProviderSnapshot([
        {
          provider: "codex",
          status: "loading",
          enabled: false,
        },
      ]),
    );
    const session = createSessionForTest({ messages, providerSnapshotManager });

    await session.handleMessage({
      type: "list_provider_modes_request",
      provider: "codex",
      requestId: "modes-disabled",
    });

    expect(warmUpSnapshotForCwd).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "list_provider_modes_response",
      payload: {
        provider: "codex",
        error: "Provider codex is disabled",
        fetchedAt: expect.any(String),
        requestId: "modes-disabled",
      },
    });
  });

  test("list_provider_models_request awaits warmup and emits ready models", async () => {
    const messages: unknown[] = [];
    const warmupDeferred = deferred<void>();
    const {
      manager: providerSnapshotManager,
      getSnapshot,
      warmUpSnapshotForCwd,
    } = createProviderSnapshotManagerStub();
    getSnapshot.mockReturnValueOnce(
      createProviderSnapshot([
        {
          provider: "codex",
          status: "loading",
          enabled: true,
        },
      ]),
    );
    getSnapshot.mockReturnValue(
      createProviderSnapshot([
        {
          provider: "codex",
          status: "ready",
          enabled: true,
          models: [{ provider: "codex", id: "gpt-5.4", label: "GPT-5.4" }],
          modes: [],
          fetchedAt: "2026-05-28T00:00:00.000Z",
        },
      ]),
    );
    warmUpSnapshotForCwd.mockReturnValue(warmupDeferred.promise);
    const session = createSessionForTest({ messages, providerSnapshotManager });

    const responsePromise = session.handleMessage({
      type: "list_provider_models_request",
      provider: "codex",
      requestId: "models-loading-home",
    });

    expect(warmUpSnapshotForCwd).toHaveBeenCalledWith({
      cwd: undefined,
      providers: ["codex"],
    });
    warmupDeferred.resolve();
    await responsePromise;

    expect(messages).toContainEqual({
      type: "list_provider_models_response",
      payload: {
        provider: "codex",
        models: [
          {
            provider: "codex",
            id: "gpt-5.4",
            label: "GPT-5.4",
          },
        ],
        error: null,
        fetchedAt: "2026-05-28T00:00:00.000Z",
        requestId: "models-loading-home",
      },
    });
  });
});

describe("session checkout merge handling", () => {
  test("uses workspace git service snapshot for merge-to-base preflight", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const checkoutDiffManager = { scheduleRefreshForCwd: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/request-worktree", {
          git: {
            isGit: true,
            baseRef: "main",
            isDirty: false,
          },
        }),
      ),
    };
    const session = createSessionForTest({
      github,
      checkoutDiffManager,
      workspaceGitService,
      messages,
    });

    checkoutGitMocks.mergeToBase.mockResolvedValue("/tmp/base-worktree");

    await session.handleMessage({
      type: "checkout_merge_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      requestId: "request-1",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(checkoutGitMocks.getCheckoutStatus).not.toHaveBeenCalled();
    expect(checkoutGitMocks.mergeToBase).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      {
        baseRef: "main",
        mode: "merge",
      },
      { clisbotHome: "/tmp/clisbot-home" },
    );
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/base-worktree", {
      force: true,
      reason: "merge-to-base",
    });
    expect(github.invalidate).toHaveBeenCalledTimes(1);
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/base-worktree" });
    expect(checkoutDiffManager.scheduleRefreshForCwd).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(messages).toContainEqual({
      type: "checkout_merge_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-1",
      },
    });
  });

  test("uses snapshot dirty state for merge-from-base clean target preflight", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/request-worktree", {
          git: {
            isDirty: true,
          },
        }),
      ),
    };
    const session = createSessionForTest({ workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_merge_from_base_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      requireCleanTarget: true,
      requestId: "request-merge-from-base",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(messages).toContainEqual({
      type: "checkout_merge_from_base_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: false,
        error: {
          code: "UNKNOWN",
          message: "Working directory has uncommitted changes.",
        },
        requestId: "request-merge-from-base",
      },
    });
  });

  test("forces a workspace git snapshot refresh after merge-from-base succeeds", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/request-worktree", {
          git: {
            isDirty: false,
          },
        }),
      ),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });
    checkoutGitMocks.mergeFromBase.mockResolvedValue(undefined);

    await session.handleMessage({
      type: "checkout_merge_from_base_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      requireCleanTarget: true,
      requestId: "request-merge-from-base-success",
    });

    expect(checkoutGitMocks.mergeFromBase).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      {
        baseRef: "main",
        requireCleanTarget: true,
      },
      { clisbotHome: "/tmp/clisbot-home", worktreesRoot: undefined },
    );
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      reason: "merge-from-base",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout_merge_from_base_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-merge-from-base-success",
      },
    });
  });
});

describe("session checkout commit handling", () => {
  const tempDirs: string[] = [];
  const PRE_CHANGE_COMMIT_PROMPT = `Write a concise git commit message for the changes below.

Concise, imperative mood, no trailing period.

Return JSON only with a single field 'message'.

Files changed:
M\tfile.txt\t(+1 -0)

diff --git a/file.txt b/file.txt
+hello
`;

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "commit-metadata-session-test-")));
    tempDirs.push(root);
    return root;
  }

  function writeConfig(repoRoot: string, config: unknown): void {
    writeFileSync(join(repoRoot, "clisbot.json"), `${JSON.stringify(config)}\n`);
  }

  async function generateCommitPromptWithConfig(config: unknown): Promise<string> {
    const repoRoot = makeRoot();
    if (typeof config === "string") {
      writeFileSync(join(repoRoot, "clisbot.json"), config);
    } else if (config !== undefined) {
      writeConfig(repoRoot, config);
    }

    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [
          {
            path: "file.txt",
            additions: 1,
            deletions: 0,
            isNew: false,
            isDeleted: false,
            hunks: [],
            status: "ok",
          },
        ],
      }),
      getSnapshot: vi.fn().mockResolvedValue({}),
      resolveRepoRoot: vi.fn().mockResolvedValue(repoRoot),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockResolvedValue({
      message: "Update file",
    });
    checkoutGitMocks.commitChanges.mockResolvedValue(undefined);
    const session = createSessionForTest({ workspaceGitService });

    await session.handleMessage({
      type: "checkout_commit_request",
      cwd: join(repoRoot, "nested"),
      message: "",
      addAll: true,
      requestId: "request-generated-commit",
    });

    return String(
      agentResponseMocks.generateStructuredAgentResponseWithFallback.mock.calls[0]?.[0].prompt,
    );
  }

  test("forces a workspace git snapshot refresh after committing", async () => {
    const messages: unknown[] = [];
    const checkoutDiffManager = { scheduleRefreshForCwd: vi.fn() };
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ checkoutDiffManager, workspaceGitService, messages });

    checkoutGitMocks.commitChanges.mockResolvedValue(undefined);

    await session.handleMessage({
      type: "checkout_commit_request",
      cwd: "/tmp/request-worktree",
      message: "Ship it",
      addAll: true,
      requestId: "request-commit",
    });

    expect(checkoutGitMocks.commitChanges).toHaveBeenCalledWith("/tmp/request-worktree", {
      message: "Ship it",
      addAll: true,
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      reason: "commit-changes",
    });
    expect(checkoutDiffManager.scheduleRefreshForCwd).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(messages).toContainEqual({
      type: "checkout_commit_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-commit",
      },
    });
  });

  test("generates commit messages from checkout diffs read through the workspace git service", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [
          {
            path: "file.txt",
            additions: 1,
            deletions: 0,
            isNew: false,
            isDeleted: false,
            hunks: [],
            status: "ok",
          },
        ],
      }),
      getSnapshot: vi.fn().mockResolvedValue({}),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockResolvedValue({
      message: "Update file",
    });
    checkoutGitMocks.commitChanges.mockResolvedValue(undefined);
    const session = createSessionForTest({ workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_commit_request",
      cwd: "/tmp/request-worktree",
      message: "",
      addAll: true,
      requestId: "request-generated-commit",
    });

    expect(workspaceGitService.getCheckoutDiff).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getCheckoutDiff).toHaveBeenCalledWith("/tmp/request-worktree", {
      mode: "uncommitted",
      includeStructured: true,
    });
    expect(agentResponseMocks.generateStructuredAgentResponseWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        persistSession: false,
        agentConfigOverrides: expect.objectContaining({
          title: "Commit generator",
          internal: true,
        }),
      }),
    );
    expect(checkoutGitMocks.commitChanges).toHaveBeenCalledWith("/tmp/request-worktree", {
      message: "Update file",
      addAll: true,
    });
    expect(messages).toContainEqual({
      type: "checkout_commit_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-generated-commit",
      },
    });
  });

  test.each([
    ["clisbot.json missing", undefined],
    ["clisbot.json exists but invalid JSON", "{ nope"],
    ["clisbot.json valid but missing metadataGeneration", {}],
    ["metadataGeneration is schema-invalid", { metadataGeneration: "not an object" }],
    [
      "metadataGeneration exists but missing commitMessage",
      { metadataGeneration: { pullRequest: { instructions: "Write a punchy PR." } } },
    ],
    [
      "commitMessage exists but instructions is undefined",
      { metadataGeneration: { commitMessage: {} } },
    ],
    [
      "commitMessage exists but instructions is empty",
      { metadataGeneration: { commitMessage: { instructions: "" } } },
    ],
    [
      "commitMessage exists but instructions is whitespace-only",
      { metadataGeneration: { commitMessage: { instructions: "   \n\t " } } },
    ],
  ])("renders the default commit style when no override applies (%s)", async (_name, config) => {
    const prompt = await generateCommitPromptWithConfig(config);

    expect(prompt).toBe(PRE_CHANGE_COMMIT_PROMPT);
  });

  test("commit instructions replace the default commit style", async () => {
    const prompt = await generateCommitPromptWithConfig({
      metadataGeneration: {
        commitMessage: {
          instructions: "Use conventional commits.\nAccept XML-ish <scope> text.",
        },
      },
    });

    expect(prompt).toContain("Use conventional commits.\nAccept XML-ish <scope> text.");
    expect(prompt).not.toContain("Concise, imperative mood, no trailing period.");

    const contractIndex = prompt.indexOf("Write a concise git commit message");
    const styleIndex = prompt.indexOf("Use conventional commits.");
    const jsonContractIndex = prompt.indexOf("Return JSON only");
    const fileListIndex = prompt.indexOf("Files changed:");
    const patchIndex = prompt.indexOf("diff --git");

    expect(contractIndex).toBeGreaterThanOrEqual(0);
    expect(contractIndex).toBeLessThan(styleIndex);
    expect(styleIndex).toBeLessThan(jsonContractIndex);
    expect(jsonContractIndex).toBeLessThan(fileListIndex);
    expect(fileListIndex).toBeLessThan(patchIndex);
  });

  test("keeps the commit fallback when structured generation fails", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [],
      }),
      getSnapshot: vi.fn().mockResolvedValue({}),
      resolveRepoRoot: vi.fn().mockResolvedValue(makeRoot()),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockRejectedValue(
      new StructuredAgentFallbackError([]),
    );
    checkoutGitMocks.commitChanges.mockResolvedValue(undefined);
    const session = createSessionForTest({ workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_commit_request",
      cwd: "/tmp/request-worktree",
      message: "",
      addAll: true,
      requestId: "request-generated-commit-fallback",
    });

    expect(checkoutGitMocks.commitChanges).toHaveBeenCalledWith("/tmp/request-worktree", {
      message: "Update files",
      addAll: true,
    });
    expect(messages).toContainEqual({
      type: "checkout_commit_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-generated-commit-fallback",
      },
    });
  });

  test("does not force a workspace git snapshot refresh when commit fails", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ workspaceGitService, messages });
    checkoutGitMocks.commitChanges.mockRejectedValue(new Error("nothing to commit"));

    await session.handleMessage({
      type: "checkout_commit_request",
      cwd: "/tmp/request-worktree",
      message: "Ship it",
      addAll: true,
      requestId: "request-commit-failure",
    });

    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout_commit_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: false,
        error: {
          code: "UNKNOWN",
          message: "nothing to commit",
        },
        requestId: "request-commit-failure",
      },
    });
  });
});

describe("session checkout pull request creation", () => {
  const tempDirs: string[] = [];
  const PRE_CHANGE_PULL_REQUEST_PROMPT = `Write a pull request title and body for the changes below.

Clear, descriptive title; body explaining what changed and why.

Return JSON only with fields 'title' and 'body'.

Files changed:
M\tfile.txt\t(+1 -0)

diff --git a/file.txt b/file.txt
+hello
`;

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pr-metadata-session-test-")));
    tempDirs.push(root);
    return root;
  }

  function writeConfig(repoRoot: string, config: unknown): void {
    writeFileSync(join(repoRoot, "clisbot.json"), `${JSON.stringify(config)}\n`);
  }

  async function generatePullRequestCallWithConfig(config: unknown): Promise<unknown> {
    const repoRoot = makeRoot();
    if (typeof config === "string") {
      writeFileSync(join(repoRoot, "clisbot.json"), config);
    } else if (config !== undefined) {
      writeConfig(repoRoot, config);
    }

    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [
          {
            path: "file.txt",
            additions: 1,
            deletions: 0,
            isNew: false,
            isDeleted: false,
            hunks: [],
            status: "ok",
          },
        ],
      }),
      resolveRepoRoot: vi.fn().mockResolvedValue(repoRoot),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockResolvedValue({
      title: "Update file",
      body: "Updates file.",
    });
    checkoutGitMocks.createPullRequest.mockResolvedValue({
      url: "https://github.com/longbkit/clisbot/pull/1",
      number: 1,
    });
    const session = createSessionForTest({ workspaceGitService });

    await session.handleMessage({
      type: "checkout_pr_create_request",
      cwd: join(repoRoot, "nested"),
      baseRef: "main",
      title: "",
      body: "",
      requestId: "request-generated-pr",
    });

    return agentResponseMocks.generateStructuredAgentResponseWithFallback.mock.calls[0]?.[0];
  }

  async function generatePullRequestPromptWithConfig(config: unknown): Promise<string> {
    const call = await generatePullRequestCallWithConfig(config);
    return String((call as { prompt?: unknown } | undefined)?.prompt);
  }

  test("generates PR text from checkout diffs read through the workspace git service", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [
          {
            path: "file.txt",
            additions: 1,
            deletions: 0,
            isNew: false,
            isDeleted: false,
            hunks: [],
            status: "ok",
          },
        ],
      }),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockResolvedValue({
      title: "Update file",
      body: "Updates file.",
    });
    checkoutGitMocks.createPullRequest.mockResolvedValue({
      url: "https://github.com/longbkit/clisbot/pull/1",
      number: 1,
    });
    const session = createSessionForTest({ workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_create_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      title: "",
      body: "",
      requestId: "request-generated-pr",
    });

    expect(workspaceGitService.getCheckoutDiff).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getCheckoutDiff).toHaveBeenCalledWith("/tmp/request-worktree", {
      mode: "base",
      baseRef: "main",
      includeStructured: true,
    });
    expect(agentResponseMocks.generateStructuredAgentResponseWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        persistSession: false,
        agentConfigOverrides: expect.objectContaining({
          title: "PR generator",
          internal: true,
        }),
      }),
    );
    expect(checkoutGitMocks.createPullRequest).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      {
        title: "Update file",
        body: "Updates file.",
        base: "main",
      },
      expect.anything(),
      { clisbotHome: "/tmp/clisbot-home", worktreesRoot: undefined },
    );
    expect(messages).toContainEqual({
      type: "checkout_pr_create_response",
      payload: {
        cwd: "/tmp/request-worktree",
        url: "https://github.com/longbkit/clisbot/pull/1",
        number: 1,
        error: null,
        requestId: "request-generated-pr",
      },
    });
  });

  test.each([
    ["clisbot.json missing", undefined],
    ["clisbot.json exists but invalid JSON", "{ nope"],
    ["clisbot.json valid but missing metadataGeneration", {}],
    ["metadataGeneration is schema-invalid", { metadataGeneration: "not an object" }],
    [
      "metadataGeneration exists but missing pullRequest",
      { metadataGeneration: { commitMessage: { instructions: "Use conventional commits." } } },
    ],
    [
      "pullRequest exists but instructions is undefined",
      { metadataGeneration: { pullRequest: {} } },
    ],
    [
      "pullRequest exists but instructions is empty",
      { metadataGeneration: { pullRequest: { instructions: "" } } },
    ],
    [
      "pullRequest exists but instructions is whitespace-only",
      { metadataGeneration: { pullRequest: { instructions: "   \n\t " } } },
    ],
  ])("renders the default PR style when no override applies (%s)", async (_name, config) => {
    const prompt = await generatePullRequestPromptWithConfig(config);

    expect(prompt).toBe(PRE_CHANGE_PULL_REQUEST_PROMPT);
  });

  test("PR instructions replace the default PR style", async () => {
    const prompt = await generatePullRequestPromptWithConfig({
      metadataGeneration: {
        pullRequest: {
          instructions: "Use a terse title.\nKeep literal <ticket> text.",
        },
      },
    });

    expect(prompt).toContain("Use a terse title.\nKeep literal <ticket> text.");
    expect(prompt).not.toContain("Clear, descriptive title; body explaining what changed and why.");

    const contractIndex = prompt.indexOf("Write a pull request title and body");
    const styleIndex = prompt.indexOf("Use a terse title.");
    const jsonContractIndex = prompt.indexOf("Return JSON only");
    const fileListIndex = prompt.indexOf("Files changed:");
    const patchIndex = prompt.indexOf("diff --git");

    expect(contractIndex).toBeGreaterThanOrEqual(0);
    expect(contractIndex).toBeLessThan(styleIndex);
    expect(styleIndex).toBeLessThan(jsonContractIndex);
    expect(jsonContractIndex).toBeLessThan(fileListIndex);
    expect(fileListIndex).toBeLessThan(patchIndex);
  });

  test("keeps PR generation as one structured call with title and body schema", async () => {
    const call = await generatePullRequestCallWithConfig({
      metadataGeneration: {
        pullRequest: {
          instructions: "Use release-note style.",
        },
      },
    });
    const schema = (call as { schema?: { safeParse?: (value: unknown) => { success: boolean } } })
      .schema;

    expect(agentResponseMocks.generateStructuredAgentResponseWithFallback).toHaveBeenCalledTimes(1);
    expect(call).toMatchObject({
      schemaName: "PullRequest",
      persistSession: false,
      agentConfigOverrides: {
        title: "PR generator",
        internal: true,
      },
    });
    expect(schema?.safeParse?.({ title: "Update file", body: "Updates file." }).success).toBe(true);
    expect(schema?.safeParse?.({ title: "Update file" }).success).toBe(false);
  });

  test("keeps the PR fallback when structured generation fails", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [],
      }),
      resolveRepoRoot: vi.fn().mockResolvedValue(makeRoot()),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockRejectedValue(
      new StructuredAgentFallbackError([]),
    );
    checkoutGitMocks.createPullRequest.mockResolvedValue({
      url: "https://github.com/longbkit/clisbot/pull/9",
      number: 9,
    });
    const session = createSessionForTest({ workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_create_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      title: "",
      body: "",
      requestId: "request-generated-pr-fallback",
    });

    expect(checkoutGitMocks.createPullRequest).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      {
        title: "Update changes",
        body: "Automated PR generated by Clisbot.",
        base: "main",
      },
      expect.anything(),
      { clisbotHome: "/tmp/clisbot-home", worktreesRoot: undefined },
    );
    expect(messages).toContainEqual({
      type: "checkout_pr_create_response",
      payload: {
        cwd: "/tmp/request-worktree",
        url: "https://github.com/longbkit/clisbot/pull/9",
        number: 9,
        error: null,
        requestId: "request-generated-pr-fallback",
      },
    });
  });

  test("forces workspace git and GitHub refresh after creating a pull request", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({}),
    };
    checkoutGitMocks.createPullRequest.mockResolvedValue({
      url: "https://github.com/longbkit/clisbot/pull/2",
      number: 2,
    });
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_create_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      title: "Update file",
      body: "Updates file.",
      requestId: "request-pr-create",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      reason: "create-pr",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout_pr_create_response",
      payload: {
        cwd: "/tmp/request-worktree",
        url: "https://github.com/longbkit/clisbot/pull/2",
        number: 2,
        error: null,
        requestId: "request-pr-create",
      },
    });
  });
});

describe("session checkout pull request merge", () => {
  test("merges the current pull request and refreshes GitHub state", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      mergePullRequest: vi.fn().mockResolvedValue({ success: true }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: {
              forge: "github",
              mergeStateStatus: "CLEAN",
              autoMergeRequest: null,
              viewerCanEnableAutoMerge: false,
              viewerCanDisableAutoMerge: false,
              viewerCanMergeAsAdmin: false,
              viewerCanUpdateBranch: false,
              repository: {
                autoMergeAllowed: true,
                mergeCommitAllowed: true,
                squashMergeAllowed: true,
                rebaseMergeAllowed: true,
                viewerDefaultMergeMethod: "SQUASH",
              },
              isMergeQueueEnabled: false,
              isInMergeQueue: false,
            },
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_merge_request",
      cwd: "/tmp/request-worktree",
      mergeMethod: "squash",
      requestId: "request-pr-merge",
    });

    expect(github.mergePullRequest).toHaveBeenCalledWith({
      cwd: "/tmp/request-worktree",
      prNumber: 42,
      mergeMethod: "squash",
      status: {
        number: 42,
        forgeSpecific: {
          forge: "github",
          mergeStateStatus: "CLEAN",
          autoMergeRequest: null,
          viewerCanEnableAutoMerge: false,
          viewerCanDisableAutoMerge: false,
          viewerCanMergeAsAdmin: false,
          viewerCanUpdateBranch: false,
          repository: {
            autoMergeAllowed: true,
            mergeCommitAllowed: true,
            squashMergeAllowed: true,
            rebaseMergeAllowed: true,
            viewerDefaultMergeMethod: "SQUASH",
          },
          isMergeQueueEnabled: false,
          isInMergeQueue: false,
        },
      },
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(1, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "merge-pr-validation",
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(2, "/tmp/request-worktree", {
      force: true,
      reason: "merge-pr",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout_pr_merge_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-pr-merge",
      },
    });
  });

  test("rejects direct merge when fresh GitHub facts block a warm clean snapshot", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      mergePullRequest: vi.fn(
        async (input: { status?: { forgeSpecific?: { mergeStateStatus?: string | null } } }) => {
          if (input.status?.forgeSpecific?.mergeStateStatus === "BLOCKED") {
            throw new Error("GitHub does not report this pull request as ready for direct merge");
          }
          return { success: true };
        },
      ),
    };
    const createSnapshot = (mergeStateStatus: "CLEAN" | "BLOCKED") => ({
      forge: {
        pullRequest: {
          number: 42,
          forgeSpecific: {
            forge: "github",
            mergeStateStatus,
            autoMergeRequest: null,
            viewerCanEnableAutoMerge: false,
            viewerCanDisableAutoMerge: false,
            viewerCanMergeAsAdmin: false,
            viewerCanUpdateBranch: false,
            repository: {
              autoMergeAllowed: true,
              mergeCommitAllowed: true,
              squashMergeAllowed: true,
              rebaseMergeAllowed: true,
              viewerDefaultMergeMethod: "SQUASH",
            },
            isMergeQueueEnabled: false,
            isInMergeQueue: false,
          },
        },
      },
    });
    const workspaceGitService = {
      getSnapshot: vi.fn(async (_cwd: string, options?: { force?: boolean }) =>
        createSnapshot(options?.force ? "BLOCKED" : "CLEAN"),
      ),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_merge_request",
      cwd: "/tmp/request-worktree",
      mergeMethod: "squash",
      requestId: "request-pr-merge-fresh-blocked",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "merge-pr-validation",
    });
    expect(github.mergePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        status: expect.objectContaining({
          forgeSpecific: expect.objectContaining({ mergeStateStatus: "BLOCKED" }),
        }),
      }),
    );
    expect(github.invalidate).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout_pr_merge_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: false,
        error: {
          code: "UNKNOWN",
          message: "GitHub does not report this pull request as ready for direct merge",
        },
        requestId: "request-pr-merge-fresh-blocked",
      },
    });
  });

  test("delegates direct merge when the current change request lacks GitHub-only merge facts", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      mergePullRequest: vi.fn().mockResolvedValue({ success: true }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            mergeable: "MERGEABLE",
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_merge_request",
      cwd: "/tmp/request-worktree",
      mergeMethod: "squash",
      requestId: "request-pr-merge-missing-github-facts",
    });

    expect(github.mergePullRequest).toHaveBeenCalledWith({
      cwd: "/tmp/request-worktree",
      prNumber: 42,
      mergeMethod: "squash",
      status: {
        number: 42,
        mergeable: "MERGEABLE",
      },
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(1, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "merge-pr-validation",
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(2, "/tmp/request-worktree", {
      force: true,
      reason: "merge-pr",
    });
    expect(messages).toContainEqual({
      type: "checkout_pr_merge_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-pr-merge-missing-github-facts",
      },
    });
  });

  test("surfaces merge errors verbatim", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      mergePullRequest: vi.fn().mockRejectedValue(new Error("base branch has conflicts")),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: {
              forge: "github",
              mergeStateStatus: "CLEAN",
              autoMergeRequest: null,
              viewerCanEnableAutoMerge: false,
              viewerCanDisableAutoMerge: false,
              viewerCanMergeAsAdmin: false,
              viewerCanUpdateBranch: false,
              repository: {
                autoMergeAllowed: true,
                mergeCommitAllowed: true,
                squashMergeAllowed: true,
                rebaseMergeAllowed: true,
                viewerDefaultMergeMethod: "SQUASH",
              },
              isMergeQueueEnabled: false,
              isInMergeQueue: false,
            },
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_merge_request",
      cwd: "/tmp/request-worktree",
      mergeMethod: "merge",
      requestId: "request-pr-merge-failure",
    });

    expect(messages).toContainEqual({
      type: "checkout_pr_merge_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: false,
        error: {
          code: "UNKNOWN",
          message: "base branch has conflicts",
        },
        requestId: "request-pr-merge-failure",
      },
    });
  });
});

describe("session checkout pull request auto-merge", () => {
  const autoMergeGithubFacts = (
    overrides: Partial<GitHubPullRequestStatusFacts> = {},
  ): GitHubPullRequestStatusFacts & { forge: "github" } => ({
    forge: "github",
    mergeStateStatus: "BLOCKED",
    autoMergeRequest: null,
    viewerCanEnableAutoMerge: true,
    viewerCanDisableAutoMerge: false,
    viewerCanMergeAsAdmin: false,
    viewerCanUpdateBranch: false,
    repository: {
      autoMergeAllowed: true,
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rebaseMergeAllowed: true,
      viewerDefaultMergeMethod: "SQUASH",
    },
    isMergeQueueEnabled: false,
    isInMergeQueue: false,
    ...overrides,
  });

  test("enables auto-merge for the current pull request and refreshes GitHub state", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      enablePullRequestAutoMerge: vi.fn(async (input) => {
        assertPullRequestAutoMergeEnableReady(input);
        return { success: true };
      }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            mergeable: "MERGEABLE",
            forgeSpecific: autoMergeGithubFacts(),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: true,
      mergeMethod: "squash",
      requestId: "request-pr-auto-merge-enable",
    });

    expect(github.enablePullRequestAutoMerge).toHaveBeenCalledWith({
      cwd: "/tmp/request-worktree",
      prNumber: 42,
      mergeMethod: "squash",
      status: {
        number: 42,
        mergeable: "MERGEABLE",
        forgeSpecific: autoMergeGithubFacts(),
      },
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(1, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "auto-merge-validation",
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(2, "/tmp/request-worktree", {
      force: true,
      reason: "enable-pr-auto-merge",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: true,
        success: true,
        error: null,
        requestId: "request-pr-auto-merge-enable",
      },
    });
  });

  test("disables auto-merge for the current pull request and refreshes GitHub state", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      disablePullRequestAutoMerge: vi.fn(async (input) => {
        assertPullRequestAutoMergeDisableReady(input);
        return { success: true };
      }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: autoMergeGithubFacts({
              autoMergeRequest: {
                enabledAt: "2026-05-13T17:00:00Z",
                mergeMethod: "SQUASH",
                enabledBy: "moboudra",
              },
              viewerCanEnableAutoMerge: false,
              viewerCanDisableAutoMerge: true,
            }),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: false,
      requestId: "request-pr-auto-merge-disable",
    });

    expect(github.disablePullRequestAutoMerge).toHaveBeenCalledWith({
      cwd: "/tmp/request-worktree",
      prNumber: 42,
      status: {
        number: 42,
        forgeSpecific: autoMergeGithubFacts({
          autoMergeRequest: {
            enabledAt: "2026-05-13T17:00:00Z",
            mergeMethod: "SQUASH",
            enabledBy: "moboudra",
          },
          viewerCanEnableAutoMerge: false,
          viewerCanDisableAutoMerge: true,
        }),
      },
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(1, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "auto-merge-validation",
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(2, "/tmp/request-worktree", {
      force: true,
      reason: "disable-pr-auto-merge",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: false,
        success: true,
        error: null,
        requestId: "request-pr-auto-merge-disable",
      },
    });
  });

  test("surfaces auto-merge errors verbatim", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      enablePullRequestAutoMerge: vi.fn().mockRejectedValue(new Error("auto-merge is disabled")),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: autoMergeGithubFacts(),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: true,
      mergeMethod: "merge",
      requestId: "request-pr-auto-merge-failure",
    });

    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: true,
        success: false,
        error: {
          code: "UNKNOWN",
          message: "auto-merge is disabled",
        },
        requestId: "request-pr-auto-merge-failure",
      },
    });
  });

  test("rejects auto-merge enable when the requested method is disabled", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      enablePullRequestAutoMerge: vi.fn(async (input) => {
        assertPullRequestAutoMergeEnableReady(input);
        return { success: true };
      }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: autoMergeGithubFacts({
              repository: {
                autoMergeAllowed: true,
                mergeCommitAllowed: true,
                squashMergeAllowed: false,
                rebaseMergeAllowed: true,
                viewerDefaultMergeMethod: "MERGE",
              },
            }),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: true,
      mergeMethod: "squash",
      requestId: "request-pr-auto-merge-method-disabled",
    });

    // The adapter owns the readiness precondition and rejects before any side
    // effect, so it is invoked but the mutation never completes (no invalidate).
    expect(github.enablePullRequestAutoMerge).toHaveBeenCalled();
    expect(github.invalidate).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "auto-merge-validation",
    });
    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: true,
        success: false,
        error: {
          code: "UNKNOWN",
          message: "Auto-merge is not available because squash is disabled",
        },
        requestId: "request-pr-auto-merge-method-disabled",
      },
    });
  });

  test("rejects auto-merge disable when the viewer cannot disable it", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      disablePullRequestAutoMerge: vi.fn(async (input) => {
        assertPullRequestAutoMergeDisableReady(input);
        return { success: true };
      }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: autoMergeGithubFacts({
              autoMergeRequest: {
                enabledAt: "2026-05-13T17:00:00Z",
                mergeMethod: "SQUASH",
                enabledBy: "someone-else",
              },
              viewerCanEnableAutoMerge: false,
              viewerCanDisableAutoMerge: false,
            }),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: false,
      requestId: "request-pr-auto-merge-disable-forbidden",
    });

    // The adapter owns the readiness precondition and rejects before any side
    // effect, so it is invoked but the mutation never completes (no invalidate).
    expect(github.disablePullRequestAutoMerge).toHaveBeenCalled();
    expect(github.invalidate).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "auto-merge-validation",
    });
    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: false,
        success: false,
        error: {
          code: "UNKNOWN",
          message: "GitHub does not allow this viewer to disable auto-merge",
        },
        requestId: "request-pr-auto-merge-disable-forbidden",
      },
    });
  });

  test("rejects auto-merge disable requests that include a merge method", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      disablePullRequestAutoMerge: vi.fn(async (input) => {
        assertPullRequestAutoMergeDisableReady(input);
        return { success: true };
      }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: autoMergeGithubFacts({
              autoMergeRequest: {
                enabledAt: "2026-05-13T17:00:00Z",
                mergeMethod: "SQUASH",
                enabledBy: "moboudra",
              },
              viewerCanEnableAutoMerge: false,
              viewerCanDisableAutoMerge: true,
            }),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: false,
      mergeMethod: "squash",
      requestId: "request-pr-auto-merge-disable-with-method",
    });

    expect(github.disablePullRequestAutoMerge).not.toHaveBeenCalled();
    expect(github.invalidate).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: false,
        success: false,
        error: {
          code: "UNKNOWN",
          message: "mergeMethod is not allowed when disabling auto-merge",
        },
        requestId: "request-pr-auto-merge-disable-with-method",
      },
    });
  });
});

describe("session checkout pull and push handling", () => {
  test("forces workspace git and GitHub refresh after pulling", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ github, workspaceGitService, messages });
    checkoutGitMocks.pullCurrentBranch.mockResolvedValue(undefined);

    await session.handleMessage({
      type: "checkout_pull_request",
      cwd: "/tmp/request-worktree",
      requestId: "request-pull",
    });

    expect(checkoutGitMocks.pullCurrentBranch).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      reason: "pull",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout_pull_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-pull",
      },
    });
  });

  test("forces workspace git and GitHub refresh after pushing", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ github, workspaceGitService, messages });
    checkoutGitMocks.pushCurrentBranch.mockResolvedValue(undefined);

    await session.handleMessage({
      type: "checkout_push_request",
      cwd: "/tmp/request-worktree",
      requestId: "request-push",
    });

    expect(checkoutGitMocks.pushCurrentBranch).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      undefined,
      { clisbotHome: "/tmp/clisbot-home", worktreesRoot: undefined },
    );
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      reason: "push",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout_push_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-push",
      },
    });
  });
});

describe("session checkout refresh handling", () => {
  test("forces a git, GitHub, and diff refresh on demand", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const checkoutDiffManager = { scheduleRefreshForCwd: vi.fn() };
    const session = createSessionForTest({
      github,
      workspaceGitService,
      checkoutDiffManager,
      messages,
    });

    await session.handleMessage({
      type: "checkout.refresh.request",
      cwd: "/tmp/request-worktree",
      requestId: "request-refresh",
    });

    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "manual-refresh",
    });
    expect(checkoutDiffManager.scheduleRefreshForCwd).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(messages).toContainEqual({
      type: "checkout.refresh.response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-refresh",
      },
    });
  });

  test("reports an error when the snapshot refresh fails", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockRejectedValue(new Error("not a git repository")),
    };
    const checkoutDiffManager = { scheduleRefreshForCwd: vi.fn() };
    const session = createSessionForTest({
      github,
      workspaceGitService,
      checkoutDiffManager,
      messages,
    });

    await session.handleMessage({
      type: "checkout.refresh.request",
      cwd: "/tmp/request-worktree",
      requestId: "request-refresh-error",
    });

    expect(checkoutDiffManager.scheduleRefreshForCwd).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout.refresh.response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: false,
        error: { code: "UNKNOWN", message: "not a git repository" },
        requestId: "request-refresh-error",
      },
    });
  });
});

describe("session checkout status handling", () => {
  test("returns checkout status from the workspace git service snapshot", async () => {
    const messages: unknown[] = [];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(createWorkspaceGitSnapshot("/tmp/service-worktree")),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_status_request",
      cwd: "/tmp/service-worktree",
      requestId: "request-status",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/service-worktree");
    expect(checkoutGitMocks.getCheckoutStatus).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout_status_response",
      payload: {
        cwd: "/tmp/service-worktree",
        isGit: true,
        repoRoot: "/tmp/service-worktree",
        mainRepoRoot: null,
        currentBranch: "feature/service",
        isDirty: true,
        baseRef: "main",
        aheadBehind: { ahead: 2, behind: 1 },
        aheadOfOrigin: 2,
        behindOfOrigin: 1,
        upstreamRef: null,
        hasRemote: true,
        remoteUrl: "https://github.com/longbkit/clisbot.git",
        isClisbotOwnedWorktree: false,
        error: null,
        requestId: "request-status",
      },
    });
  });

  test("returns fresh service data on the first checkout status read for a cwd", async () => {
    const messages: unknown[] = [];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn(() => null) };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/cold-worktree", {
          git: {
            currentBranch: "fresh-branch",
            isDirty: false,
            aheadBehind: { ahead: 4, behind: 0 },
            aheadOfOrigin: 4,
            behindOfOrigin: 0,
          },
        }),
      ),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_status_request",
      cwd: "/tmp/cold-worktree",
      requestId: "request-cold-status",
    });

    expect(workspaceRuntimeStore.get).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledTimes(1);
    expect(messages).toContainEqual({
      type: "checkout_status_response",
      payload: expect.objectContaining({
        cwd: "/tmp/cold-worktree",
        isGit: true,
        currentBranch: "fresh-branch",
        isDirty: false,
        aheadBehind: { ahead: 4, behind: 0 },
        error: null,
        requestId: "request-cold-status",
      }),
    });
  });
});

describe("session workspace descriptors", () => {
  test("fetch_workspaces_request includes project placement for a GitHub-backed workspace", async () => {
    const messages: unknown[] = [];
    const workspace = {
      workspaceId: "ws-gh",
      projectId: "prj_app",
      cwd: "/repo/app",
      kind: "local_checkout" as const,
      displayName: "app",
      branch: "app",
      archivedAt: null,
    };
    const project = {
      projectId: "prj_app",
      projectKey: "remote:github.com/acme/app",
      rootPath: "/repo/app",
      kind: "git" as const,
      displayName: "acme/app",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    };
    const session = createSessionForTest({
      workspaceRuntimeStore: {
        ...createWorkspaceRuntimeStore(),
        get: vi.fn(() =>
          createWorkspaceGitSnapshot("/repo/app", {
            git: {
              remoteUrl: "https://github.com/acme/app.git",
              currentBranch: "main",
              isClisbotOwnedWorktree: false,
              mainRepoRoot: null,
            },
          }),
        ),
      },
      messages,
      workspaceRegistry: { get: vi.fn(), listActive: vi.fn().mockResolvedValue([workspace]) },
      projectRegistry: {
        list: vi.fn().mockResolvedValue([project]),
        get: vi.fn().mockResolvedValue(project),
      },
      workspaceGitService: {
        getSnapshot: vi.fn(),

        registerWorkspace: vi.fn(() => () => {}),
      },
    });

    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "fetch-workspaces-gh",
    });

    expect(messages).toContainEqual({
      type: "fetch_workspaces_response",
      payload: expect.objectContaining({
        requestId: "fetch-workspaces-gh",
        entries: [
          expect.objectContaining({
            id: "ws-gh",
            projectId: "prj_app",
            project: expect.objectContaining({
              projectKey: "prj_app",
              projectName: "acme/app",
              workspaceName: "app",
              checkout: expect.objectContaining({
                cwd: "/repo/app",
                isGit: true,
                currentBranch: "app",
                remoteUrl: null,
                worktreeRoot: "/repo/app",
                isClisbotOwnedWorktree: false,
                mainRepoRoot: null,
              }),
            }),
          }),
        ],
      }),
    });
  });

  test("fetch_workspaces_request includes repo-root fallback placement for a workspace without remote", async () => {
    const messages: unknown[] = [];
    const workspace = {
      workspaceId: "ws-local",
      projectId: "/repo/local",
      cwd: "/repo/local",
      kind: "local_checkout" as const,
      displayName: "local",
      branch: "local",
      archivedAt: null,
    };
    const project = {
      projectId: "/repo/local",
      rootPath: "/repo/local",
      kind: "git" as const,
      displayName: "local",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    };
    const session = createSessionForTest({
      workspaceRuntimeStore: {
        ...createWorkspaceRuntimeStore(),
        get: vi.fn(() =>
          createWorkspaceGitSnapshot("/repo/local", {
            git: {
              remoteUrl: null,
              currentBranch: "main",
              isClisbotOwnedWorktree: false,
              mainRepoRoot: null,
            },
          }),
        ),
      },
      messages,
      workspaceRegistry: { get: vi.fn(), listActive: vi.fn().mockResolvedValue([workspace]) },
      projectRegistry: { list: vi.fn().mockResolvedValue([project]), get: vi.fn() },
      workspaceGitService: {
        getSnapshot: vi.fn(),

        registerWorkspace: vi.fn(() => () => {}),
      },
    });

    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "fetch-workspaces-local",
    });

    expect(messages).toContainEqual({
      type: "fetch_workspaces_response",
      payload: expect.objectContaining({
        requestId: "fetch-workspaces-local",
        entries: [
          expect.objectContaining({
            id: "ws-local",
            project: expect.objectContaining({
              projectKey: "/repo/local",
              projectName: "local",
              workspaceName: "local",
              checkout: expect.objectContaining({
                cwd: "/repo/local",
                isGit: true,
                currentBranch: "local",
                remoteUrl: null,
                worktreeRoot: "/repo/local",
                isClisbotOwnedWorktree: false,
                mainRepoRoot: null,
              }),
            }),
          }),
        ],
      }),
    });
  });

  test("reads descriptor diff stat from the workspace runtime store", async () => {
    const workspaceRuntimeStore = {
      ...createWorkspaceRuntimeStore(),
      get: vi.fn(() =>
        createWorkspaceGitSnapshot("/tmp/workspace", {
          git: { diffStat: { additions: 7, deletions: 2 } },
        }),
      ),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn(),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService });
    checkoutGitMocks.getCachedCheckoutShortstat.mockReturnValue({
      additions: 99,
      deletions: 88,
    });

    const descriptor = await asSessionInternals(session).describeWorkspaceRecord(
      {
        workspaceId: "workspace-1",
        projectId: "project-1",
        cwd: "/tmp/workspace",
        kind: "checkout",
        displayName: "Workspace",
      },
      {
        projectId: "project-1",
        rootPath: "/tmp/workspace",
        displayName: "Project",
        kind: "git",
      },
    );

    expect(workspaceRuntimeStore.get).toHaveBeenCalledWith("/tmp/workspace");
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(checkoutGitMocks.getCachedCheckoutShortstat).not.toHaveBeenCalled();
    expect(checkoutGitMocks.warmCheckoutShortstatInBackground).not.toHaveBeenCalled();
    expect(descriptor.diffStat).toEqual({ additions: 7, deletions: 2 });
  });

  test("does not cold-load git data while describing a workspace", async () => {
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn(() => null) };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(createWorkspaceGitSnapshot("/tmp/workspace")),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService });

    const descriptor = await asSessionInternals(session).describeWorkspaceRecordWithGitData(
      {
        workspaceId: "workspace-1",
        projectId: "project-1",
        cwd: "/tmp/workspace",
        kind: "checkout",
        displayName: "Workspace",
      },
      {
        projectId: "project-1",
        rootPath: "/tmp/workspace",
        displayName: "Project",
        kind: "git",
      },
    );

    expect(workspaceRuntimeStore.get).toHaveBeenCalledWith("/tmp/workspace");
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(descriptor.diffStat).toBeNull();
    expect(descriptor.gitRuntime).toBeUndefined();
  });
});

describe("session branch validation", () => {
  test("validates branches through the workspace git service", async () => {
    const messages: unknown[] = [];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn(),

      validateBranchRef: vi
        .fn()
        .mockResolvedValue({ kind: "remote-only", name: "feature", remoteRef: "origin/feature" }),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "validate_branch_request",
      cwd: "/tmp/repo",
      branchName: "feature",
      requestId: "request-validate-service",
    });

    expect(workspaceGitService.validateBranchRef).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.validateBranchRef).toHaveBeenCalledWith("/tmp/repo", "feature");
    expect(checkoutGitMocks.resolveBranchCheckout).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "validate_branch_response",
      payload: {
        exists: true,
        resolvedRef: "origin/feature",
        isRemote: true,
        error: null,
        requestId: "request-validate-service",
      },
    });
  });

  test("does not validate tags as branches", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "clisbot-session-branch-validation-"));
    const repoDir = join(tempDir, "repo");

    try {
      execSync(`git init -b main ${repoDir}`);
      execSync("git config user.email 'test@test.com'", { cwd: repoDir });
      execSync("git config user.name 'Test'", { cwd: repoDir });
      writeFileSync(join(repoDir, "README.md"), "hello\n");
      execSync("git add README.md", { cwd: repoDir });
      execSync("git -c commit.gpgsign=false commit -m init", { cwd: repoDir });
      execSync("git tag v1", { cwd: repoDir });

      const messages: unknown[] = [];
      const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
      const workspaceGitService = {
        getSnapshot: vi.fn(),

        validateBranchRef: vi.fn().mockResolvedValue({ kind: "not-found" }),
      };
      const session = createSessionForTest({
        workspaceRuntimeStore,
        workspaceGitService,
        messages,
      });

      await session.handleMessage({
        type: "validate_branch_request",
        cwd: repoDir,
        branchName: "v1",
        requestId: "request-validate-tag",
      });

      expect(messages).toContainEqual({
        type: "validate_branch_response",
        payload: {
          exists: false,
          resolvedRef: null,
          isRemote: false,
          error: null,
          requestId: "request-validate-tag",
        },
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("session checkout switch branch handling", () => {
  test("forces a workspace git snapshot refresh after switching branches", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/repo", {
          git: {
            isDirty: false,
          },
        }),
      ),
      validateBranchRef: vi.fn().mockResolvedValue({ kind: "local", name: "release" }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });
    checkoutGitMocks.checkoutResolvedBranch.mockResolvedValue({ source: "local" });

    await session.handleMessage({
      type: "checkout_switch_branch_request",
      cwd: "/tmp/repo",
      branch: "release",
      requestId: "request-switch",
    });

    expect(checkoutGitMocks.checkoutResolvedBranch).toHaveBeenCalledWith({
      cwd: "/tmp/repo",
      resolution: { kind: "local", name: "release" },
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/repo", {
      force: true,
      reason: "switch-branch",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/repo" });
    expect(messages).toContainEqual({
      type: "checkout_switch_branch_response",
      payload: {
        cwd: "/tmp/repo",
        success: true,
        branch: "release",
        source: "local",
        error: null,
        requestId: "request-switch",
      },
    });
  });
});

describe("session checkout rename branch handling", () => {
  test("rejects invalid branch slugs without renaming", async () => {
    const messages: unknown[] = [];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn(),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.rename_branch.request",
      cwd: "/tmp/repo",
      branch: "Feature Name",
      requestId: "request-rename-invalid",
    });

    expect(checkoutGitMocks.renameCurrentBranch).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout.rename_branch.response",
      payload: {
        cwd: "/tmp/repo",
        success: false,
        currentBranch: null,
        error: {
          code: "UNKNOWN",
          message:
            "Branch name must contain only lowercase letters, numbers, hyphens, and forward slashes",
        },
        requestId: "request-rename-invalid",
      },
    });
  });

  test("reports null current branch when branch rename fails", async () => {
    const messages: unknown[] = [];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn(),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });
    checkoutGitMocks.renameCurrentBranch.mockRejectedValue(new Error("branch already exists"));

    await session.handleMessage({
      type: "checkout.rename_branch.request",
      cwd: "/tmp/repo",
      branch: "feature/new-name",
      requestId: "request-rename-failure",
    });

    expect(checkoutGitMocks.renameCurrentBranch).toHaveBeenCalledWith(
      "/tmp/repo",
      "feature/new-name",
    );
    expect(workspaceRuntimeStore.get).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout.rename_branch.response",
      payload: {
        cwd: "/tmp/repo",
        success: false,
        currentBranch: null,
        error: {
          code: "UNKNOWN",
          message: "branch already exists",
        },
        requestId: "request-rename-failure",
      },
    });
  });

  test("forces workspace git refresh after renaming the current branch", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceRuntimeStore = {
      ...createWorkspaceRuntimeStore(),
      get: vi.fn(() =>
        createWorkspaceGitSnapshot("/tmp/repo", {
          git: { currentBranch: "feature/old-name" },
        }),
      ),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/repo", {
          git: {
            currentBranch: "feature/new-name",
            isDirty: false,
          },
        }),
      ),
    };
    const session = createSessionForTest({
      workspaceRuntimeStore,
      github,
      workspaceGitService,
      messages,
    });
    checkoutGitMocks.renameCurrentBranch.mockResolvedValue({
      previousBranch: "feature/old-name",
      currentBranch: "feature/new-name",
    });

    await session.handleMessage({
      type: "checkout.rename_branch.request",
      cwd: "/tmp/repo",
      branch: "feature/new-name",
      requestId: "request-rename-success",
    });

    expect(checkoutGitMocks.renameCurrentBranch).toHaveBeenCalledWith(
      "/tmp/repo",
      "feature/new-name",
    );
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/repo", {
      force: true,
      reason: "rename-branch",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/repo" });
    expect(messages).toContainEqual({
      type: "checkout.rename_branch.response",
      payload: {
        cwd: "/tmp/repo",
        success: true,
        currentBranch: "feature/new-name",
        error: null,
        requestId: "request-rename-success",
      },
    });
  });
});

describe("session terminal rename handling", () => {
  test("rejects an empty terminal title without calling the terminal manager", async () => {
    const messages: unknown[] = [];
    const terminalManager = createTerminalManagerStub();
    const session = createSessionForTest({ terminalManager, messages });

    await session.handleMessage({
      type: "terminal.rename.request",
      terminalId: "terminal-1",
      title: "   ",
      requestId: "request-empty-title",
    });

    expect(terminalManager.setTerminalTitle).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "terminal.rename.response",
      payload: {
        requestId: "request-empty-title",
        success: false,
        error: "Title is required",
      },
    });
  });

  test("reports when the terminal manager cannot find the terminal", async () => {
    const messages: unknown[] = [];
    const terminalManager = createTerminalManagerStub({
      setTerminalTitle: vi.fn(() => false),
    });
    const session = createSessionForTest({ terminalManager, messages });

    await session.handleMessage({
      type: "terminal.rename.request",
      terminalId: "missing-terminal",
      title: "Renamed terminal",
      requestId: "request-missing-terminal",
    });

    expect(terminalManager.setTerminalTitle).toHaveBeenCalledWith(
      "missing-terminal",
      "Renamed terminal",
    );
    expect(messages).toContainEqual({
      type: "terminal.rename.response",
      payload: {
        requestId: "request-missing-terminal",
        success: false,
        error: "Terminal not found",
      },
    });
  });

  test("trims and sets a valid terminal title", async () => {
    const messages: unknown[] = [];
    const terminalManager = createTerminalManagerStub({
      setTerminalTitle: vi.fn(() => true),
    });
    const session = createSessionForTest({ terminalManager, messages });

    await session.handleMessage({
      type: "terminal.rename.request",
      terminalId: "terminal-1",
      title: "  Renamed terminal  ",
      requestId: "request-title-success",
    });

    expect(terminalManager.setTerminalTitle).toHaveBeenCalledWith("terminal-1", "Renamed terminal");
    expect(messages).toContainEqual({
      type: "terminal.rename.response",
      payload: {
        requestId: "request-title-success",
        success: true,
        error: null,
      },
    });
  });
});

describe("session branch suggestions handling", () => {
  test("lists branch suggestions through the workspace git service", async () => {
    const messages: unknown[] = [];
    const branchDetails = [
      { name: "feature/service", committerDate: 10, hasLocal: true, hasRemote: false },
    ];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn(),
      suggestBranchesForCwd: vi.fn().mockResolvedValue(branchDetails),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "branch_suggestions_request",
      cwd: "/tmp/repo",
      query: "service",
      limit: 5,
      requestId: "request-branches",
    });

    expect(workspaceGitService.suggestBranchesForCwd).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.suggestBranchesForCwd).toHaveBeenCalledWith("/tmp/repo", {
      query: "service",
      limit: 5,
    });
    expect(checkoutGitMocks.listBranchSuggestions).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "branch_suggestions_response",
      payload: {
        branches: ["feature/service"],
        branchDetails,
        error: null,
        requestId: "request-branches",
      },
    });
  });
});

describe("session stash list handling", () => {
  test("lists stashes through the workspace git service", async () => {
    const messages: unknown[] = [];
    const entries = [
      {
        index: 0,
        message: "clisbot-auto-stash: feature",
        branch: "feature",
        isClisbot: true,
      },
    ];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn(),
      listStashes: vi.fn().mockResolvedValue(entries),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "stash_list_request",
      cwd: "/tmp/repo",
      clisbotOnly: true,
      requestId: "request-stashes",
    });

    expect(workspaceGitService.listStashes).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.listStashes).toHaveBeenCalledWith("/tmp/repo", {
      clisbotOnly: true,
    });
    expect(messages).toContainEqual({
      type: "stash_list_response",
      payload: { cwd: "/tmp/repo", entries, error: null, requestId: "request-stashes" },
    });
  });
});

describe("session stash mutation handling", () => {
  test("forces a workspace git snapshot refresh after pushing a stash", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ workspaceGitService, messages });
    gitCommandMocks.runGitCommand.mockResolvedValue({
      stdout: "",
      stderr: "",
      exitCode: 0,
      signal: null,
      truncated: false,
    });

    await session.handleMessage({
      type: "stash_save_request",
      cwd: "/tmp/repo",
      branch: "feature",
      requestId: "request-stash-push",
    });

    expect(gitCommandMocks.runGitCommand).toHaveBeenCalledWith(
      ["stash", "push", "--include-untracked", "-m", "clisbot-auto-stash: feature"],
      { cwd: "/tmp/repo", timeout: 120_000 },
    );
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/repo", {
      force: true,
      reason: "stash-push",
    });
    expect(messages).toContainEqual({
      type: "stash_save_response",
      payload: {
        cwd: "/tmp/repo",
        success: true,
        error: null,
        requestId: "request-stash-push",
      },
    });
  });

  test("forces a workspace git snapshot refresh after popping a stash", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ workspaceGitService, messages });
    gitCommandMocks.runGitCommand.mockResolvedValue({
      stdout: "",
      stderr: "",
      exitCode: 0,
      signal: null,
      truncated: false,
    });

    await session.handleMessage({
      type: "stash_pop_request",
      cwd: "/tmp/repo",
      stashIndex: 0,
      requestId: "request-stash-pop",
    });

    expect(gitCommandMocks.runGitCommand).toHaveBeenCalledWith(["stash", "pop", "stash@{0}"], {
      cwd: "/tmp/repo",
      timeout: 120_000,
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/repo", {
      force: true,
      reason: "stash-pop",
    });
    expect(messages).toContainEqual({
      type: "stash_pop_response",
      payload: {
        cwd: "/tmp/repo",
        success: true,
        error: null,
        requestId: "request-stash-pop",
      },
    });
  });
});

describe("session clisbot worktree creation handling", () => {
  test("forces workspace git refreshes for the source repo and created worktree", async () => {
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ workspaceGitService });
    clisbotWorktreeServiceMocks.createClisbotWorktree.mockResolvedValue({
      repoRoot: "/tmp/repo",
      worktree: {
        branchName: "feature/new-worktree",
        worktreePath: "/tmp/clisbot/worktrees/new-worktree",
      },
      workspace: {
        workspaceId: "workspace-new-worktree",
        projectId: "project-repo",
        cwd: "/tmp/clisbot/worktrees/new-worktree",
        kind: "worktree",
        displayName: "feature/new-worktree",
      },
      created: true,
    });

    await asSessionInternals(session).createClisbotWorktree({
      cwd: "/tmp/repo",
      worktreeSlug: "new-worktree",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/repo", {
      force: true,
      reason: "create-worktree",
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith(
      "/tmp/clisbot/worktrees/new-worktree",
      {
        force: true,
        reason: "create-worktree",
      },
    );
  });
});

describe("session workspace script handling", () => {
  test("passes the project slug and cached branch into workspace script spawning", async () => {
    const messages: unknown[] = [];
    const snapshot = createWorkspaceGitSnapshot("/tmp/repo", {
      git: {
        currentBranch: "feature/service-scripts",
        remoteUrl: "https://github.com/longbkit/clisbot.git",
      },
    });
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn(() => snapshot) };
    const workspaceGitService = {
      getProjectSlug: vi.fn().mockResolvedValue("clisbot"),
    };
    const workspaceRegistry = {
      get: vi.fn().mockResolvedValue({
        workspaceId: "workspace-1",
        cwd: "/tmp/repo",
      }),
    };
    spawnMocks.spawnWorkspaceScript.mockResolvedValue({
      scriptName: "api",
      terminalId: "terminal-1",
    });
    const session = createSessionForTest({
      workspaceRuntimeStore,
      workspaceGitService,
      workspaceRegistry,
      terminalManager: {
        subscribeTerminalsChanged: vi.fn(() => () => {}),
        subscribeTerminalWorkspaceContributionChanged: vi.fn(() => () => {}),
      },
      serviceProxy: { listRoutesForWorkspace: vi.fn(() => []) },
      scriptRuntimeStore: { listForWorkspace: vi.fn(() => []) },
      getDaemonTcpPort: () => 6868,
      getDaemonTcpHost: () => "127.0.0.1",
      messages,
    });

    await asSessionInternals(session).handleStartWorkspaceScriptRequest({
      type: "start_workspace_script_request",
      workspaceId: "workspace-1",
      scriptName: "api",
      requestId: "request-script",
    });

    expect(spawnMocks.spawnWorkspaceScript).toHaveBeenCalledWith(
      expect.objectContaining({
        repoRoot: "/tmp/repo",
        workspaceId: "workspace-1",
        projectSlug: "clisbot",
        branchName: "feature/service-scripts",
        scriptName: "api",
        daemonPort: 6868,
        daemonListenHost: "127.0.0.1",
      }),
    );
    expect(messages).toContainEqual({
      type: "start_workspace_script_response",
      payload: {
        requestId: "request-script",
        workspaceId: "workspace-1",
        scriptName: "api",
        terminalId: "terminal-1",
        error: null,
      },
    });
  });
});

describe("session pull request timeline handling", () => {
  test("routes GitHub search requests through ForgeService", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      searchIssuesAndPrs: vi.fn().mockResolvedValue({
        githubFeaturesEnabled: true,
        items: [
          {
            kind: "change_request",
            forge: "github",
            number: 42,
            title: "Ship search",
            url: "https://github.com/longbkit/clisbot/pull/42",
            state: "OPEN",
            body: null,
            labels: [],
            baseRefName: "main",
            headRefName: "feature",
            updatedAt: "2026-04-18T13:00:00Z",
          },
        ],
      }),
    };
    const gitlab = {
      searchIssuesAndPrs: vi.fn().mockResolvedValue({
        featuresEnabled: true,
        authState: "authenticated",
        items: [],
      }),
    };
    const workspaceGitService = {
      resolveForge: vi.fn().mockResolvedValue({ forge: "gitlab", service: gitlab }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "github_search_request",
      cwd: "/tmp/repo",
      query: "search",
      limit: 5,
      kinds: ["github-pr"],
      requestId: "request-search",
    });

    expect(github.searchIssuesAndPrs).toHaveBeenCalledWith({
      cwd: "/tmp/repo",
      query: "search",
      limit: 5,
      kinds: ["github-pr"],
    });
    expect(gitlab.searchIssuesAndPrs).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "github_search_response",
      payload: {
        items: [
          {
            kind: "pr",
            forge: "github",
            number: 42,
            title: "Ship search",
            url: "https://github.com/longbkit/clisbot/pull/42",
            state: "OPEN",
            body: null,
            labels: [],
            baseRefName: "main",
            headRefName: "feature",
            updatedAt: "2026-04-18T13:00:00Z",
          },
        ],
        featuresEnabled: true,
        authState: "authenticated",
        githubFeaturesEnabled: true,
        error: null,
        requestId: "request-search",
      },
    });
  });

  test("reports no remote when forge search has no resolved forge", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      searchIssuesAndPrs: vi.fn(),
    };
    const workspaceGitService = {
      resolveForge: vi.fn().mockResolvedValue(null),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "forge.search.request",
      cwd: "/tmp/repo",
      query: "search",
      limit: 5,
      kinds: ["change_request"],
      requestId: "request-search",
    });

    expect(github.searchIssuesAndPrs).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "forge.search.response",
      payload: {
        items: [],
        authState: "no_remote",
        error: null,
        requestId: "request-search",
      },
    });
  });

  test("passes request identity to ForgeService and emits timeline items", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      isAuthenticated: vi.fn().mockResolvedValue(true),
      getPullRequestTimeline: vi.fn().mockResolvedValue({
        prNumber: 42,
        repoOwner: "getpaseo",
        repoName: "clisbot",
        items: [
          {
            id: "review-1",
            kind: "review",
            author: "octocat",
            authorUrl: "https://github.com/octocat",
            avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
            body: "Looks good",
            createdAt: 1710000000000,
            url: "https://github.com/longbkit/clisbot/pull/42#pullrequestreview-1",
            reviewState: "approved",
          },
        ],
        truncated: false,
        error: null,
      }),
    };
    const session = createSessionForTest({ github, messages });

    await session.handleMessage({
      type: "pull_request_timeline_request",
      cwd: "/tmp/repo",
      prNumber: 42,
      repoOwner: "getpaseo",
      repoName: "clisbot",
      requestId: "request-1",
    });

    expect(github.getPullRequestTimeline).toHaveBeenCalledWith({
      cwd: "/tmp/repo",
      prNumber: 42,
      repoOwner: "getpaseo",
      repoName: "clisbot",
    });
    expect(messages).toContainEqual({
      type: "pull_request_timeline_response",
      payload: {
        cwd: "/tmp/repo",
        prNumber: 42,
        items: [
          {
            id: "review-1",
            kind: "review",
            author: "octocat",
            authorUrl: "https://github.com/octocat",
            avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
            body: "Looks good",
            createdAt: 1710000000000,
            url: "https://github.com/longbkit/clisbot/pull/42#pullrequestreview-1",
            reviewState: "approved",
          },
        ],
        truncated: false,
        error: null,
        requestId: "request-1",
        githubFeaturesEnabled: true,
      },
    });
  });

  test.each([
    { prNumber: 0, repoOwner: "getpaseo", repoName: "clisbot" },
    { prNumber: -1, repoOwner: "getpaseo", repoName: "clisbot" },
    { prNumber: 42, repoOwner: "get clisbot", repoName: "clisbot" },
    { prNumber: 42, repoOwner: "getpaseo/cli", repoName: "clisbot" },
    { prNumber: 42, repoOwner: "get$clisbot", repoName: "clisbot" },
    { prNumber: 42, repoOwner: "getpaseo", repoName: "pa seo" },
    { prNumber: 42, repoOwner: "getpaseo", repoName: "clisbot/app" },
    { prNumber: 42, repoOwner: "getpaseo", repoName: "clisbot!" },
  ])("returns an unknown error when request identity is invalid: %j", async (identity) => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      isAuthenticated: vi.fn().mockResolvedValue(true),
      getPullRequestTimeline: vi.fn(),
    };
    const session = createSessionForTest({ github, messages });

    await session.handleMessage({
      type: "pull_request_timeline_request",
      cwd: "/tmp/repo",
      ...identity,
      requestId: "request-invalid",
    });

    expect(github.isAuthenticated).not.toHaveBeenCalled();
    expect(github.getPullRequestTimeline).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "pull_request_timeline_response",
      payload: {
        cwd: "/tmp/repo",
        prNumber: identity.prNumber,
        items: [],
        truncated: false,
        error: {
          kind: "unknown",
          message: "Pull request timeline request has invalid PR identity",
        },
        requestId: "request-invalid",
        githubFeaturesEnabled: true,
      },
    });
  });

  test("disables GitHub features when gh auth is unavailable", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      isAuthenticated: vi.fn().mockResolvedValue(false),
      getPullRequestTimeline: vi.fn(),
    };
    const session = createSessionForTest({ github, messages });

    await session.handleMessage({
      type: "pull_request_timeline_request",
      cwd: "/tmp/repo",
      prNumber: 42,
      repoOwner: "getpaseo",
      repoName: "clisbot",
      requestId: "request-3",
    });

    expect(github.getPullRequestTimeline).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "pull_request_timeline_response",
      payload: {
        cwd: "/tmp/repo",
        prNumber: 42,
        items: [],
        truncated: false,
        error: {
          kind: "unknown",
          message: "GitHub CLI is unavailable or not authenticated",
        },
        requestId: "request-3",
        githubFeaturesEnabled: false,
      },
    });
  });

  test("emits GitHub check details responses", async () => {
    const messages: unknown[] = [];
    const checkDetailRequests: Array<{
      cwd: string;
      repoOwner: string;
      repoName: string;
      checkRunId: number;
      workflowRunId?: number;
    }> = [];
    const checkDetails: CheckDetails = {
      checkRunId: 12345,
      workflowRunId: 456,
      name: "server-tests",
      status: "completed",
      conclusion: "failure",
      url: "https://github.com/longbkit/clisbot/actions/runs/456/job/789",
      detailsUrl: "https://github.com/longbkit/clisbot/actions/runs/456/job/789",
      output: { title: "Tests failed", summary: "1 failure", text: "Assertion failed" },
      annotations: [],
      failedJobs: [],
      truncated: false,
    };
    const github: Partial<ForgeService> = {
      invalidate() {},
      async isAuthenticated() {
        return true;
      },
      async getCheckDetails(request) {
        checkDetailRequests.push({
          cwd: request.cwd,
          repoOwner: request.repoOwner,
          repoName: request.repoName,
          checkRunId: request.checkRunId,
          workflowRunId: request.workflowRunId,
        });
        return checkDetails;
      },
    };
    const session = createSessionForTest({ github, messages });

    await session.handleMessage({
      type: "checkout.forge.get_check_details.request",
      cwd: "/tmp/repo",
      repoOwner: "getpaseo",
      repoName: "clisbot",
      checkRunId: 12345,
      workflowRunId: 456,
      requestId: "request-check-details",
    });

    expect(checkDetailRequests).toEqual([
      {
        cwd: "/tmp/repo",
        repoOwner: "getpaseo",
        repoName: "clisbot",
        checkRunId: 12345,
        workflowRunId: 456,
      },
    ]);

    expect(messages).toContainEqual({
      type: "checkout.forge.get_check_details.response",
      payload: {
        cwd: "/tmp/repo",
        success: true,
        details: {
          checkRunId: 12345,
          workflowRunId: 456,
          name: "server-tests",
          status: "completed",
          conclusion: "failure",
          url: "https://github.com/longbkit/clisbot/actions/runs/456/job/789",
          detailsUrl: "https://github.com/longbkit/clisbot/actions/runs/456/job/789",
          output: { title: "Tests failed", summary: "1 failure", text: "Assertion failed" },
          annotations: [],
          failedJobs: [],
          truncated: false,
        },
        error: null,
        requestId: "request-check-details",
      },
    });
  });
});

describe("schedule dispatch routing", () => {
  // Each schedule/* type must reach its domain handler. The injected service stub
  // is unstubbed, so every handler's own try/catch emits its domain rpc_error code.
  // handleMessage receives already-parsed messages, so these fixtures only need to
  // satisfy the TS union here — zod parsing happens upstream at the transport.
  const routingCases: Array<{ msg: SessionInboundMessage; code: string }> = [
    {
      msg: {
        type: "schedule/create",
        requestId: "rt-sched-create",
        prompt: "p",
        cadence: { type: "every", everyMs: 1000 },
        maxRuns: 3,
        target: { type: "agent", agentId: "00000000-0000-0000-0000-000000000000" },
      },
      code: "schedule_request_failed",
    },
    { msg: { type: "schedule/list", requestId: "rt-sched-list" }, code: "schedule_request_failed" },
    {
      msg: { type: "schedule/inspect", requestId: "rt-sched-inspect", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/logs", requestId: "rt-sched-logs", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/pause", requestId: "rt-sched-pause", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/resume", requestId: "rt-sched-resume", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/delete", requestId: "rt-sched-delete", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/run-once", requestId: "rt-sched-run-once", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/update", requestId: "rt-sched-update", scheduleId: "s1", name: "new" },
      code: "schedule_request_failed",
    },
  ];

  test.each(routingCases)("routes $msg.type to its domain handler", async ({ msg, code }) => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages });

    await session.handleMessage(msg);

    const routed = messages
      .filter(
        (m): m is Extract<SessionOutboundMessage, { type: "rpc_error" }> => m.type === "rpc_error",
      )
      .find((m) => m.payload.requestId === msg.requestId);
    expect(routed, `${msg.type} did not route to a handler (silent no-op)`).toBeDefined();
    expect(routed?.payload.code).toBe(code);
  });
});

test("replaces a capable session's complete viewed timeline set", async () => {
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({ messages });
  session.updateClientCapabilities({ selective_agent_timeline: true });

  await session.handleMessage({
    type: "agent.timeline.set_subscription.request",
    agentIds: ["agent-b", "agent-a", "agent-a"],
    requestId: "timeline-subscription-1",
  });

  expect(messages).toEqual([
    {
      type: "agent.timeline.set_subscription.response",
      payload: {
        agentIds: ["agent-a", "agent-b"],
        requestId: "timeline-subscription-1",
      },
    },
  ]);
});

test("acknowledges a timeline subscription only to its socket source", async () => {
  const messages: SessionOutboundMessage[] = [];
  const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  const session = createSessionForTest({ messages, targetedMessages });
  const capableSocket = {};
  session.updateClientCapabilities({ selective_agent_timeline: true }, capableSocket);

  await session.handleMessage(
    {
      type: "agent.timeline.set_subscription.request",
      agentIds: ["agent-a"],
      requestId: "timeline-subscription-targeted",
    },
    capableSocket,
  );

  expect(messages).toEqual([]);
  expect(targetedMessages).toEqual([
    {
      source: capableSocket,
      message: {
        type: "agent.timeline.set_subscription.response",
        payload: {
          agentIds: ["agent-a"],
          requestId: "timeline-subscription-targeted",
          subscriptionId: expect.any(String),
        },
      },
    },
  ]);
});

test("unions viewed timelines across socket sources and removes detached sources", async () => {
  const messages: SessionOutboundMessage[] = [];
  const agentEventListeners: Array<(event: AgentManagerEvent) => void> = [];
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent: (id: string) => ({ id, internal: false }),
      subscribe: vi.fn((listener: (event: AgentManagerEvent) => void) => {
        agentEventListeners.push(listener);
        return () => {};
      }),
    },
  });
  session.updateClientCapabilities({ selective_agent_timeline: true });
  const firstSocket = {};
  const secondSocket = {};
  session.updateClientCapabilities({ selective_agent_timeline: true }, firstSocket);
  session.updateClientCapabilities({ selective_agent_timeline: true }, secondSocket);

  await session.handleMessage(
    {
      type: "agent.timeline.set_subscription.request",
      agentIds: ["agent-a"],
      requestId: "timeline-subscription-a",
    },
    firstSocket,
  );
  await session.handleMessage(
    {
      type: "agent.timeline.set_subscription.request",
      agentIds: ["agent-b"],
      requestId: "timeline-subscription-b",
    },
    secondSocket,
  );
  messages.length = 0;

  if (agentEventListeners.length === 0) throw new Error("Agent event listener was not installed");
  const forward = (event: AgentManagerEvent) => {
    for (const listener of agentEventListeners) listener(event);
  };
  forward({
    type: "agent_stream",
    agentId: "agent-a",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-a", text: "A" },
    },
  });
  forward({
    type: "agent_stream",
    agentId: "agent-b",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-b", text: "B" },
    },
  });
  expect(messages.filter((message) => message.type === "agent_stream")).toHaveLength(2);

  const legacySocket = {};
  session.updateClientCapabilities(null, legacySocket);
  expect(session.supportsForSource(CLIENT_CAPS.selectiveAgentTimeline, legacySocket)).toBe(false);
  expect(session.supportsForSource(CLIENT_CAPS.selectiveAgentTimeline, firstSocket)).toBe(true);
  messages.length = 0;
  forward({
    type: "agent_stream",
    agentId: "agent-not-viewed",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-legacy", text: "legacy" },
    },
  });
  expect(messages.some((message) => message.type === "agent_stream")).toBe(true);

  session.clearAgentTimelineSubscription(legacySocket);

  session.clearAgentTimelineSubscription(firstSocket);
  messages.length = 0;
  forward({
    type: "agent_stream",
    agentId: "agent-a",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-a-2", text: "detached A" },
    },
  });
  forward({
    type: "agent_stream",
    agentId: "agent-b",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-b-2", text: "retained B" },
    },
  });
  expect(
    messages.flatMap((message) =>
      message.type === "agent_stream" ? [message.payload.agentId] : [],
    ),
  ).toEqual(["agent-b"]);
});

test("keeps selective delivery scoped per socket when a retained session also has a legacy socket", async () => {
  const messages: SessionOutboundMessage[] = [];
  const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  const agentEventListeners: Array<(event: AgentManagerEvent) => void> = [];
  const session = createSessionForTest({
    messages,
    targetedMessages,
    agentManager: {
      getAgent: (id: string) => ({ id, internal: false }),
      subscribe: vi.fn((listener: (event: AgentManagerEvent) => void) => {
        agentEventListeners.push(listener);
        return () => {};
      }),
    },
  });
  const legacySocket = {};
  const selectiveSocket = {};
  session.updateClientCapabilities(null, legacySocket);
  session.updateClientCapabilities({ selective_agent_timeline: true }, selectiveSocket);
  await session.handleMessage(
    {
      type: "agent.timeline.set_subscription.request",
      agentIds: ["viewed-agent"],
      requestId: "timeline-subscription-selective",
    },
    selectiveSocket,
  );
  targetedMessages.length = 0;

  const listener = agentEventListeners[0];
  if (!listener) throw new Error("Agent event listener was not installed");
  listener({
    type: "agent_stream",
    agentId: "not-viewed-agent",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-global", text: "global" },
    },
  });

  expect(messages).toEqual([]);
  expect(targetedMessages).toEqual([
    {
      source: legacySocket,
      message: expect.objectContaining({
        type: "agent_stream",
        payload: expect.objectContaining({ agentId: "not-viewed-agent" }),
      }),
    },
  ]);
});

test("sends project updates only to capable sockets in a retained session", async () => {
  const messages: SessionOutboundMessage[] = [];
  const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  const session = createSessionForTest({ messages, targetedMessages });
  const legacySocket = {};
  const capableSocket = {};
  session.updateClientCapabilities(null, legacySocket);
  session.updateClientCapabilities({ [CLIENT_CAPS.projectUpdates]: true }, capableSocket);

  await session.emitProjectUpdate({
    kind: "upsert",
    project: createPersistedProjectRecord({
      projectId: "project-capable-socket",
      rootPath: "/tmp/project-capable-socket",
      kind: "git",
      displayName: "project-capable-socket",
      createdAt: "2026-07-17T00:00:00.000Z",
      updatedAt: "2026-07-17T00:00:00.000Z",
    }),
  });

  expect(messages).toEqual([]);
  expect(targetedMessages).toEqual([
    {
      source: capableSocket,
      message: expect.objectContaining({
        type: "project.update",
        payload: expect.objectContaining({ kind: "upsert" }),
      }),
    },
  ]);
});

test("project.list returns every active project descriptor", async () => {
  const messages: SessionOutboundMessage[] = [];
  const active = createPersistedProjectRecord({
    projectId: "project-active",
    projectKey: "remote:github.com/acme/app",
    rootPath: "/tmp/project-active",
    kind: "git",
    displayName: "acme/app",
    createdAt: "2026-07-17T00:00:00.000Z",
    updatedAt: "2026-07-17T00:00:00.000Z",
  });
  const archived = createPersistedProjectRecord({
    projectId: "project-archived",
    rootPath: "/tmp/project-archived",
    kind: "non_git",
    displayName: "archived",
    createdAt: "2026-07-17T00:00:00.000Z",
    updatedAt: "2026-07-17T00:00:00.000Z",
    archivedAt: "2026-07-18T00:00:00.000Z",
  });
  const session = createSessionForTest({
    messages,
    projectRegistry: { list: vi.fn().mockResolvedValue([active, archived]) },
  });

  await session.handleMessage({ type: "project.list.request", requestId: "projects-1" });

  expect(messages).toEqual([
    {
      type: "project.list.response",
      payload: {
        requestId: "projects-1",
        projects: [
          {
            projectId: "project-active",
            projectKey: "remote:github.com/acme/app",
            projectDisplayName: "acme/app",
            projectCustomName: null,
            projectCustomIconRevision: null,
            projectIconRevision: "automatic:none:v1",
            projectRootPath: "/tmp/project-active",
            projectKind: "git",
          },
        ],
      },
    },
  ]);
});

describe("agent config setters", () => {
  function liveAgentManager(overrides: { [K in keyof SessionOptions["agentManager"]]?: unknown }): {
    [K in keyof SessionOptions["agentManager"]]?: unknown;
  } {
    return {
      waitForAgentClose: vi.fn().mockResolvedValue(undefined),
      markAgentInUse: vi.fn(),
      getAgent: vi.fn(() => ({ id: "agent-1" })),
      ...overrides,
    };
  }

  test("set_agent_mode_request: success emits accepted response carrying the notice", async () => {
    const messages: SessionOutboundMessage[] = [];
    const notice = { type: "info", message: "Switched to plan mode" } as const;
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({ setAgentMode: vi.fn().mockResolvedValue(notice) }),
    });

    await session.handleMessage({
      type: "set_agent_mode_request",
      agentId: "agent-1",
      modeId: "plan",
      requestId: "req-mode-ok",
    });

    expect(messages).toEqual([
      {
        type: "set_agent_mode_response",
        payload: {
          requestId: "req-mode-ok",
          agentId: "agent-1",
          accepted: true,
          error: null,
          notice,
        },
      },
    ]);
  });

  test("set_agent_mode_request: failure emits the activity_log error frame before the rejected response", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({
        setAgentMode: vi.fn().mockRejectedValue(new Error("mode boom")),
      }),
    });

    await session.handleMessage({
      type: "set_agent_mode_request",
      agentId: "agent-1",
      modeId: "plan",
      requestId: "req-mode-err",
    });

    expect(messages.map((m) => m.type)).toEqual(["activity_log", "set_agent_mode_response"]);
    expect(messages[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent mode: mode boom",
      },
    });
    expect(messages[1]).toEqual({
      type: "set_agent_mode_response",
      payload: {
        requestId: "req-mode-err",
        agentId: "agent-1",
        accepted: false,
        error: "mode boom",
      },
    });
  });

  test("set_agent_model_request: success emits accepted response with no notice", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({ setAgentModel: vi.fn().mockResolvedValue(undefined) }),
    });

    await session.handleMessage({
      type: "set_agent_model_request",
      agentId: "agent-1",
      modelId: "claude-opus-4-8",
      requestId: "req-model-ok",
    });

    expect(messages).toEqual([
      {
        type: "set_agent_model_response",
        payload: { requestId: "req-model-ok", agentId: "agent-1", accepted: true, error: null },
      },
    ]);
  });

  test("set_agent_model_request: failure emits the activity_log error frame before the rejected response", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({
        setAgentModel: vi.fn().mockRejectedValue(new Error("model boom")),
      }),
    });

    await session.handleMessage({
      type: "set_agent_model_request",
      agentId: "agent-1",
      modelId: "claude-opus-4-8",
      requestId: "req-model-err",
    });

    expect(messages.map((m) => m.type)).toEqual(["activity_log", "set_agent_model_response"]);
    expect(messages[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent model: model boom",
      },
    });
    expect(messages[1]).toEqual({
      type: "set_agent_model_response",
      payload: {
        requestId: "req-model-err",
        agentId: "agent-1",
        accepted: false,
        error: "model boom",
      },
    });
  });

  test("set_agent_feature_request: success emits accepted response with no notice", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({ setAgentOptions: vi.fn().mockResolvedValue(undefined) }),
    });

    await session.handleMessage({
      type: "set_agent_feature_request",
      agentId: "agent-1",
      featureId: "web_search",
      value: true,
      requestId: "req-feature-ok",
    });

    expect(messages).toEqual([
      {
        type: "set_agent_feature_response",
        payload: { requestId: "req-feature-ok", agentId: "agent-1", accepted: true, error: null },
      },
    ]);
  });

  test("set_agent_feature_request: failure emits the activity_log error frame before the rejected response", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({
        setAgentOptions: vi.fn().mockRejectedValue(new Error("feature boom")),
      }),
    });

    await session.handleMessage({
      type: "set_agent_feature_request",
      agentId: "agent-1",
      featureId: "web_search",
      value: true,
      requestId: "req-feature-err",
    });

    expect(messages.map((m) => m.type)).toEqual(["activity_log", "set_agent_feature_response"]);
    expect(messages[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent feature: feature boom",
      },
    });
    expect(messages[1]).toEqual({
      type: "set_agent_feature_response",
      payload: {
        requestId: "req-feature-err",
        agentId: "agent-1",
        accepted: false,
        error: "feature boom",
      },
    });
  });

  test("set_agent_thinking_request: success emits accepted response carrying the notice", async () => {
    const messages: SessionOutboundMessage[] = [];
    const notice = { type: "warning", message: "Thinking budget reduced" } as const;
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({
        setAgentThinkingOption: vi.fn().mockResolvedValue(notice),
      }),
    });

    await session.handleMessage({
      type: "set_agent_thinking_request",
      agentId: "agent-1",
      thinkingOptionId: "high",
      requestId: "req-thinking-ok",
    });

    expect(messages).toEqual([
      {
        type: "set_agent_thinking_response",
        payload: {
          requestId: "req-thinking-ok",
          agentId: "agent-1",
          accepted: true,
          error: null,
          notice,
        },
      },
    ]);
  });

  test("set_agent_thinking_request: failure emits the activity_log error frame before the rejected response", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({
        setAgentThinkingOption: vi.fn().mockRejectedValue(new Error("thinking boom")),
      }),
    });

    await session.handleMessage({
      type: "set_agent_thinking_request",
      agentId: "agent-1",
      thinkingOptionId: "high",
      requestId: "req-thinking-err",
    });

    expect(messages.map((m) => m.type)).toEqual(["activity_log", "set_agent_thinking_response"]);
    expect(messages[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent thinking option: thinking boom",
      },
    });
    expect(messages[1]).toEqual({
      type: "set_agent_thinking_response",
      payload: {
        requestId: "req-thinking-err",
        agentId: "agent-1",
        accepted: false,
        error: "thinking boom",
      },
    });
  });
});

test("managed terminal creation explains missing privilege only for visible workspaces", async () => {
  const messages: SessionOutboundMessage[] = [];
  const project = { ...createProjectRecord("/work/a"), projectId: "project-a" };
  const workspace = {
    workspaceId: "workspace-a",
    projectId: "project-a",
    cwd: "/work/a",
    archivedAt: null,
  };
  const session = createSessionForTest({
    messages,
    permissions: ["workspace.read", "workspace.write"],
    resourceAuthorization: {
      resourceMode: "projects",
      projects: new Map([
        [
          "project-a",
          {
            privileges: new Set(["project.use", "agent.interact"] as const),
            agentConfigurations: [],
          },
        ],
      ]),
      leaseId: "permission-test",
      leaseExpiresAt: Date.now() + 60_000,
    },
    projectRegistry: { list: vi.fn().mockResolvedValue([project]) },
    workspaceRegistry: {
      get: vi.fn(async (id: string) => (id === "workspace-a" ? workspace : null)),
      listAll: vi.fn().mockResolvedValue([workspace]),
    },
  });
  await session.handleMessage({
    type: "create_terminal_request",
    requestId: "visible-terminal",
    cwd: "/work/a",
    workspaceId: "workspace-a",
  });
  expect(messages).toContainEqual({
    type: "rpc_error",
    payload: {
      requestId: "visible-terminal",
      requestType: "create_terminal_request",
      code: "access_denied",
      error:
        "You do not have permission to perform this action. Ask your administrator for access.",
    },
  });
  await session.handleMessage({
    type: "create_terminal_request",
    requestId: "missing-terminal",
    cwd: "/work/a",
    workspaceId: "missing",
  });
  expect(messages).toContainEqual({
    type: "rpc_error",
    payload: {
      requestId: "missing-terminal",
      requestType: "create_terminal_request",
      code: "resource_not_found",
      error: "Resource not found",
    },
  });
});

test("channel operation tickets cross a real shared WebSocket and authenticated Hub HTTP redemption without actor leakage", async () => {
  const { createServer } = await import("node:http");
  const { createHash } = await import("node:crypto");
  const { WebSocketServer } = await import("ws");
  const { SessionInboundMessageSchema } = await import("@clisbot/protocol/messages");
  const { SessionOperationTickets } =
    await import("../../../hub/src/managed-access/session-operation-tickets.js");
  const { consumeDaemonAccessTicket } = await import("../../../hub/src/managed-access/http.js");
  const { createChannelOperationTicketResolver } =
    await import("../../../hub/src/channels/daemon/session-operation.js");
  const { connectChannelDaemon } = await import("../../../hub/src/channels/daemon/client.js");
  const { DirectHubRelationshipRemote } = await import("./hub/relationship-remote.js");
  const { currentSessionOperationIdentity } = await import("./agent/session-operation-context.js");
  const tickets = {
    sessionOperations: new SessionOperationTickets(),
  } as import("../../../hub/src/managed-access/tickets.js").AccessTicketService;
  const daemon = {
    id: "00000000-0000-4000-8000-000000000001",
    status: "active",
    credentialVerifier: createHash("sha256").update("enrolled-secret").digest("base64url"),
  };
  const database = {
    findDaemonById: async (id: string) => (id === daemon.id ? daemon : undefined),
    findDaemonForOrganization: async () => daemon,
  } as unknown as import("../../../hub/src/db/types.js").Database;
  let redemptions = 0;
  const hub = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const result = await consumeDaemonAccessTicket(
      new Request("http://hub/api/daemons/access-tickets/consume", {
        method: "POST",
        headers: {
          authorization: request.headers.authorization ?? "",
          "x-clisbot-daemon-id": String(request.headers["x-clisbot-daemon-id"]),
        },
        body,
      }),
      database,
      tickets,
    );
    redemptions += 1;
    response
      .writeHead(result.status, { "content-type": "application/json" })
      .end(await result.text());
  });
  await new Promise<void>((resolve) => hub.listen(0, "127.0.0.1", resolve));
  const hubOrigin = `http://127.0.0.1:${(hub.address() as import("node:net").AddressInfo).port}`;
  const observed: {
    before: string | undefined;
    after: string | undefined;
    responder: string | undefined;
  }[] = [];
  const remote = new DirectHubRelationshipRemote();
  const messages: unknown[] = [];
  const session = createSessionForTest({
    messages,
    agentManager: {
      sessionStorageEnabled: true,
      respondToPermission: async (
        _agent: string,
        _request: string,
        _response: unknown,
        context: import("./agent/session-authorship.js").SessionOperationIdentity,
      ) => {
        const before = currentSessionOperationIdentity()?.actor?.id;
        await new Promise<void>((resolve) => setTimeout(resolve, before === "slack:A" ? 15 : 1));
        observed.push({
          before,
          after: currentSessionOperationIdentity()?.actor?.id,
          responder: context.actor?.id,
        });
      },
    },
    hubRelationships: {
      consumeSessionOperation: (input: {
        sessionOperationTicket: string;
        clientId: string;
        digest: string;
      }) =>
        remote.consumeSessionOperation({
          ...input,
          daemonId: daemon.id,
          hubOrigin,
          credential: "enrolled-secret",
        }),
    } as SessionOptions["hubRelationships"],
  });
  const wire = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => wire.once("listening", resolve));
  wire.on("connection", (socket) =>
    socket.on("message", (bytes) => {
      const frame = JSON.parse(bytes.toString());
      if (frame.type === "hello")
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "daemon",
                features: { agentSessionStorage: true },
              },
            },
          }),
        );
      if (frame.type === "session")
        void session.handleMessage(SessionInboundMessageSchema.parse(frame.message));
    }),
  );
  const resolveTicket = createChannelOperationTicketResolver(
    {
      database,
      tickets,
      hubOrigin,
      access: {
        resolveChannelMember: async () => undefined,
      } as unknown as import("../../../hub/src/access/store.js").AccessStore,
    },
    {
      organizationId: "org",
      daemonReference: daemon.id,
      connectionId: "connection",
      clientId: "test-client",
    },
  );
  const client = connectChannelDaemon({
    url: `ws://127.0.0.1:${(wire.address() as import("node:net").AddressInfo).port}`,
    clientId: "test-client",
    resolveSessionOperationTicket: resolveTicket,
  });
  try {
    await client.waitForConnected();
    await Promise.all(
      ["A", "B", "C"].map((id) =>
        client.respondToAgentPermission(
          "agent",
          `request-${id}`,
          { behavior: "allow" },
          {
            source: {
              channel: "slack",
              accountId: "account",
              senderIdentity: `slack:${id}`,
              text: "approve",
              mentionedBot: true,
              conversation: {
                kind: "channel",
                id: "channel",
                rootConversationId: "channel",
                threadId: null,
              },
            },
          },
        ),
      ),
    );
    await vi.waitFor(() => expect(observed).toHaveLength(3));
    expect(redemptions).toBe(3);
    expect(observed.sort((a, b) => a.before!.localeCompare(b.before!))).toEqual(
      ["A", "B", "C"].map((id) => ({
        before: `slack:${id}`,
        after: `slack:${id}`,
        responder: `slack:${id}`,
      })),
    );
    await session.handleMessage({
      type: "agent_permission_response",
      agentId: "agent",
      requestId: "forged",
      response: { behavior: "allow" },
      sessionOperationTicket: "forged",
    });
    expect(observed).toHaveLength(3);
    expect(messages).toContainEqual(expect.objectContaining({ type: "rpc_error" }));
  } finally {
    client.stop();
    for (const socket of wire.clients) socket.terminate();
    await new Promise<void>((resolve) => wire.close(() => resolve()));
    await session.cleanup();
    hub.closeAllConnections();
    await new Promise<void>((resolve) => hub.close(() => resolve()));
  }
}, 20_000);

test("verified account attribution is feature gated and ignores arbitrary actor fields", async () => {
  const { SessionInboundMessageSchema } = await import("@clisbot/protocol/messages");
  const actor = {
    kind: "user" as const,
    id: "verified",
    memberId: "member",
    organizationId: "org",
    hubOrigin: "https://hub.example",
  };
  for (const enabled of [false, true]) {
    const respond = vi.fn().mockResolvedValue(undefined);
    const session = createSessionForTest({
      accountActor: actor,
      agentManager: { sessionStorageEnabled: enabled, respondToPermission: respond },
    });
    try {
      await session.handleMessage(
        SessionInboundMessageSchema.parse({
          type: "agent_permission_response",
          agentId: "agent",
          requestId: "request",
          requestGeneration: "observed-generation",
          response: { behavior: "allow" },
          actor: { kind: "user", id: "forged" },
        }),
      );
      expect(respond).toHaveBeenCalledWith(
        "agent",
        "request",
        { behavior: "allow" },
        expect.objectContaining({
          actor: enabled ? actor : undefined,
          requestGeneration: "observed-generation",
        }),
      );
    } finally {
      await session.cleanup();
    }
  }
});

test("permission history is capability gated, authorized, and reads archived records without provider hydration", async () => {
  const record: import("@clisbot/protocol/session-authorship").AgentPermissionResponseRecord = {
    id: "response",
    timestamp: "2026-09-11T00:00:00Z",
    request: { id: "request", kind: "tool", provider: "codex", name: "tool" },
    response: { behavior: "allow" },
    status: "applied",
    respondedBy: { kind: "user", id: "C" },
  };
  for (const mode of ["allowed", "denied", "legacy"] as const) {
    const messages: unknown[] = [];
    const fetch = vi.fn().mockResolvedValue({ records: [record] });
    const resume = vi.fn();
    let event: ((event: import("./agent/agent-manager.js").AgentManagerEvent) => void) | undefined;
    const session = createSessionForTest({
      messages,
      permissions: mode === "denied" ? [] : OWNER_PERMISSIONS,
      agentStorage: {
        get: vi.fn().mockResolvedValue({ id: "archived", archivedAt: "2026-09-10" }),
      },
      agentManager: {
        sessionStorageEnabled: false,
        sessionStorageReadable: true,
        fetchPermissionResponses: fetch,
        resumeAgent: resume,
        subscribe: (listener: typeof event) => {
          event = listener;
          return () => {};
        },
      },
    });
    if (mode !== "legacy") session.updateClientCapabilities({ agent_session_storage: true });
    try {
      await session.handleMessage({
        type: "agent.permissionResponses.fetch.request",
        requestId: "history",
        agentId: "archived",
        limit: 2,
      });
      event?.({ type: "permission_response", agentId: "archived", record });
      expect(fetch).toHaveBeenCalledTimes(mode === "allowed" ? 1 : 0);
      expect(resume).not.toHaveBeenCalled();
      const history = messages.filter((message) =>
        (message as { type: string }).type.startsWith("agent.permissionResponses."),
      );
      expect(history).toHaveLength(mode === "allowed" ? 2 : 0);
      if (mode === "allowed")
        expect(history).toContainEqual({
          type: "agent.permissionResponses.fetch.response",
          payload: { requestId: "history", agentId: "archived", records: [record], error: null },
        });
    } finally {
      await session.cleanup();
    }
  }
});

test("permanent delete persists its intent before the first destructive timeline action", async () => {
  const { promises: fs } = await import("node:fs");
  const { AgentStorage } = await import("./agent/agent-storage.js");
  const { sessionDeletionIntentPath } = await import("./agent/session-storage/deletion-intents.js");
  const { deleteSessionDirectory } = await import("./file-upload/session-files.js");
  const home = mkdtempSync(join(tmpdir(), "session-delete-entrypoint-"));
  const base = join(home, "agents");
  await fs.mkdir(base);
  await fs.writeFile(
    join(base, "agent.json"),
    JSON.stringify({
      id: "agent",
      provider: "codex",
      cwd: home,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
    }),
  );
  const storage = new AgentStorage(base, pino({ level: "silent" }), { sessionLayout: true });
  await storage.initialize();
  const directory = await storage.getSessionDirectory("agent");
  const timeline = join(directory, "events-000001.jsonl");
  await fs.writeFile(timeline, "committed-history");
  const messages: SessionOutboundMessage[] = [];
  const deleteAgentState = vi.fn(async () => {
    expect(
      JSON.parse(await fs.readFile(sessionDeletionIntentPath(directory), "utf8")),
    ).toMatchObject({ version: 1, target: "agent" });
    await fs.rm(timeline);
    throw new Error("Injected stop after first destructive timeline action");
  });
  const session = createSessionForTest({
    clisbotHome: home,
    messages,
    agentManager: {
      getAgent: vi.fn(() => null),
      closeAgent: vi.fn().mockResolvedValue(undefined),
      flush: vi.fn().mockResolvedValue(undefined),
      deleteAgentState,
    },
    agentStorage: {
      get: storage.get.bind(storage),
      listAll: storage.listAll.bind(storage),
      preparePermanentDelete: storage.preparePermanentDelete.bind(storage),
      remove: storage.remove.bind(storage),
    },
  });
  try {
    await session.handleMessage({
      type: "delete_agent_request",
      agentId: "agent",
      requestId: "delete",
    });
    expect(deleteAgentState).toHaveBeenCalledOnce();
    expect(
      messages.some(
        (message) =>
          message.type === "rpc_error" && message.payload.error.includes("Injected stop"),
      ),
    ).toBe(true);
    expect(await new AgentStorage(base, pino({ level: "silent" })).listAll()).toEqual([]);
    await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await session.cleanup();
    await deleteSessionDirectory(directory);
    rmSync(home, { recursive: true, force: true });
  }
});

test("permission generation is scoped to capable sources without mutating the live request", async () => {
  const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  let listener: ((event: AgentManagerEvent) => void) | undefined;
  const session = createSessionForTest({
    targetedMessages,
    agentManager: {
      subscribe: (callback: (event: AgentManagerEvent) => void) => {
        listener = callback;
        return () => {};
      },
    },
  });
  const capable = {};
  const legacy = {};
  session.updateClientCapabilities({ [CLIENT_CAPS.agentSessionStorage]: true }, capable);
  session.updateClientCapabilities(null, legacy);
  const request = {
    id: "reused-provider-id",
    provider: "codex" as const,
    kind: "tool" as const,
    name: "tool",
    metadata: { clisbotPermissionGeneration: "live-generation", unrelated: "preserved" },
  };
  try {
    listener?.({
      type: "agent_stream",
      agentId: "agent",
      event: { type: "permission_requested", provider: "codex", request },
    });
    // v0.8.0 also fans agent_permission_request out per source, so each source sees two.
    const streamMessages = targetedMessages.filter(
      (entry) => entry.message.type === "agent_stream",
    );
    expect(streamMessages).toHaveLength(2);
    const metadataFor = (source: object) => {
      const message = streamMessages.find((entry) => entry.source === source)?.message;
      if (message?.type !== "agent_stream" || message.payload.event.type !== "permission_requested")
        throw new Error("Expected permission event");
      return message.payload.event.request.metadata;
    };
    const requestMetadataFor = (source: object) => {
      const message = targetedMessages.find(
        (entry) => entry.source === source && entry.message.type === "agent_permission_request",
      )?.message;
      if (message?.type !== "agent_permission_request") throw new Error("Expected permission RPC");
      return message.payload.request.metadata;
    };
    expect(requestMetadataFor(capable)).toMatchObject({
      clisbotPermissionGeneration: "live-generation",
    });
    expect(requestMetadataFor(legacy)).toEqual({ unrelated: "preserved" });
    expect(metadataFor(capable)).toEqual({
      clisbotPermissionGeneration: "live-generation",
      unrelated: "preserved",
    });
    expect(metadataFor(legacy)).toEqual({ unrelated: "preserved" });
    expect(request.metadata.clisbotPermissionGeneration).toBe("live-generation");
  } finally {
    await session.cleanup();
  }
});

test("deferred document requests scope capable sources and archived owning agents", async () => {
  const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  const messages: SessionOutboundMessage[] = [];
  const project = { ...createProjectRecord("/work/a"), projectId: "project-a" };
  const workspace = {
    workspaceId: "workspace-a",
    projectId: "project-a",
    cwd: "/work/a",
    archivedAt: null,
  };
  const records = new Map([
    [
      "archived",
      {
        id: "archived",
        provider: "codex",
        cwd: "/work/a",
        workspaceId: "workspace-a",
        archivedAt: "2026-01-01",
      },
    ],
    [
      "denied",
      {
        id: "denied",
        provider: "codex",
        cwd: "/work/b",
        workspaceId: "workspace-b",
        archivedAt: "2026-01-01",
      },
    ],
  ]);
  const readTimelinePayload = vi.fn(
    async (_agentId: string, _options: unknown, subagentId?: string) => {
      if (subagentId === "foreign-child") throw new Error("Provider subagent not found");
      return { text: "retained document", nextOffset: null, totalBytes: 17 };
    },
  );
  const readTimelineSourceRanges = vi
    .fn()
    .mockResolvedValue({ ranges: [{ startSeq: 7, endSeq: 7 }], nextOffset: null, totalCount: 1 });
  const resumeAgent = vi.fn();
  const session = createSessionForTest({
    targetedMessages,
    messages,
    permissions: ["workspace.read"],
    resourceAuthorization: {
      resourceMode: "projects",
      projects: new Map([
        ["project-a", { privileges: new Set(["project.use"] as const), agentConfigurations: [] }],
      ]),
      leaseId: "document-test",
      leaseExpiresAt: Date.now() + 60000,
    },
    projectRegistry: { list: vi.fn().mockResolvedValue([project]) },
    workspaceRegistry: {
      get: vi.fn(async (id: string) =>
        id === "workspace-a"
          ? workspace
          : { ...workspace, workspaceId: "workspace-b", projectId: "project-b", cwd: "/work/b" },
      ),
      listAll: vi.fn().mockResolvedValue([workspace]),
    },
    agentStorage: {
      get: vi.fn(async (id: string) => records.get(id) ?? null),
      listAll: vi.fn().mockResolvedValue([...records.values()]),
    },
    agentManager: {
      getAgent: vi.fn(() => null),
      sessionStorageEnabled: false,
      sessionStorageReadable: true,
      readTimelinePayload,
      readTimelineSourceRanges,
      resumeAgent,
    },
  });
  const capable = {};
  const legacy = {};
  session.updateClientCapabilities({ [CLIENT_CAPS.agentSessionStorage]: true }, capable);
  session.updateClientCapabilities(null, legacy);
  const request = {
    type: "agent.timeline.payload.get.request" as const,
    requestId: "document",
    agentId: "archived",
    epoch: "recorded-epoch",
    id: "a".repeat(64),
    offset: 0,
    limit: 64,
  };
  try {
    await session.handleMessage(request, legacy);
    expect(readTimelinePayload).not.toHaveBeenCalled();
    expect(targetedMessages).toEqual([]);
    await session.handleMessage(request, capable);
    expect(readTimelinePayload).toHaveBeenCalledWith(
      "archived",
      expect.objectContaining({ epoch: "recorded-epoch", id: request.id }),
      undefined,
    );
    expect(targetedMessages).toContainEqual({
      source: capable,
      message: {
        type: "agent.timeline.payload.get.response",
        payload: expect.objectContaining({
          agentId: "archived",
          text: "retained document",
          error: null,
        }),
      },
    });
    await session.handleMessage(
      {
        ...request,
        type: "agent.timeline.source_ranges.get.request",
        requestId: "ranges",
        subagentId: "known-child",
        seq: 7,
      },
      capable,
    );
    expect(readTimelineSourceRanges).toHaveBeenCalledWith(
      "archived",
      expect.objectContaining({ seq: 7 }),
      "known-child",
    );
    await session.handleMessage(
      { ...request, requestId: "foreign-child", subagentId: "foreign-child" },
      capable,
    );
    expect(targetedMessages).toContainEqual({
      source: capable,
      message: {
        type: "agent.timeline.payload.get.response",
        payload: expect.objectContaining({ error: "Provider subagent not found" }),
      },
    });
    const calls = readTimelinePayload.mock.calls.length;
    await session.handleMessage(
      { ...request, agentId: "denied", requestId: "denied-document" },
      capable,
    );
    await session.handleMessage(
      {
        ...request,
        type: "agent.timeline.source_ranges.get.request",
        agentId: "denied",
        requestId: "denied-ranges",
      },
      capable,
    );
    expect(readTimelinePayload).toHaveBeenCalledTimes(calls);
    expect(readTimelineSourceRanges).toHaveBeenCalledTimes(1);
    expect(targetedMessages.filter((entry) => entry.message.type === "rpc_error")).toHaveLength(2);
    expect(messages).toEqual([]);
    expect(targetedMessages.every((entry) => entry.source === capable)).toBe(true);
    expect(resumeAgent).not.toHaveBeenCalled();
  } finally {
    await session.cleanup();
  }
});

test("provider snapshots preserve versionless visibility while capabilities update independently", async () => {
  const messages: SessionOutboundMessage[] = [];
  const { manager } = createProviderSnapshotManagerStub();
  manager.getSnapshot = () =>
    createProviderSnapshot([
      {
        provider: "codex",
        status: "ready",
        enabled: true,
        modes: [{ id: "default", label: "Default", icon: "Sparkles" }],
      },
      { provider: "plugin-provider", status: "ready", enabled: true },
    ]);
  const session = createSessionForTest({ messages, providerSnapshotManager: manager });
  const source = {};
  session.updateClientCapabilities(null, source);
  const read = async () => {
    messages.length = 0;
    await session.handleMessage(
      {
        type: "get_providers_snapshot_request",
        requestId: "visibility",
      },
      source,
    );
    return findByType(messages, "get_providers_snapshot_response")!.payload;
  };
  const versionless = await read();
  expect(versionless.entries.map((entry) => entry.provider)).toEqual(["codex"]);
  expect(versionless.entries[0]!.modes![0]!.icon).toBe("ShieldCheck");
  session.updateClientCapabilities(
    {
      [CLIENT_CAPS.customModeIcons]: true,
      [CLIENT_CAPS.providerSnapshotReferences]: true,
    },
    source,
  );
  const iconsOnly = await read();
  expect(iconsOnly.entries.map((entry) => entry.provider)).toEqual(["codex"]);
  expect(iconsOnly.entries[0]!.modes![0]!.icon).toBe("Sparkles");
  expect(iconsOnly.snapshotHash).toBeUndefined();
  session.updateClientCapabilities(
    { [CLIENT_CAPS.customModeIcons]: true, [CLIENT_CAPS.providerSnapshotReferences]: true },
    source,
    "0.1.45",
  );
  expect((await read()).entries.map((entry) => entry.provider)).toEqual([
    "codex",
    "plugin-provider",
  ]);
  session.updateClientCapabilities(
    {
      [CLIENT_CAPS.compactProviderSnapshots]: true,
      [CLIENT_CAPS.providerSnapshotReferences]: true,
    },
    source,
    "0.1.45",
  );
  const references = await read();
  expect(references.entries).toEqual([]);
  expect(references.compactSnapshot!.entries.map((entry) => entry.provider)).toEqual([
    "codex",
    "plugin-provider",
  ]);
  expect(references.compactSnapshot!.entries[0]!.modes![0]!.icon).toBe("ShieldCheck");
});

describe("fetch agent timeline agent snapshot", () => {
  const question = {
    id: "question-1",
    provider: "codex",
    name: "request_user_input",
    kind: "question",
    input: { questions: [] },
  };

  function createTimelineSession(liveAgent: Record<string, unknown> | null) {
    const messages: unknown[] = [];
    const storedRecord = createStoredAgentRecord({
      id: "agent-q",
      cwd: "/tmp/repo",
      updatedAt: "2026-09-22T07:09:53.175Z",
    });
    const markAgentInUse = vi.fn();
    const session = createSessionForTest({
      messages,
      agentManager: {
        getAgent: vi.fn(() => liveAgent),
        markAgentInUse,
        hasStoredTimeline: vi.fn().mockResolvedValue(true),
        fetchProjectedTimelineForRead: vi.fn().mockResolvedValue(null),
        fetchTimelineForRead: vi.fn().mockResolvedValue({
          epoch: "epoch-1",
          direction: "tail",
          reset: false,
          staleCursor: false,
          gap: false,
          window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
          hasOlder: false,
          hasNewer: false,
          rows: [],
        }),
      },
      agentStorage: { get: vi.fn().mockResolvedValue(storedRecord) },
    });
    return { session, messages, markAgentInUse };
  }

  async function fetchTimelineAgent(session: Session, messages: unknown[]) {
    await session.handleMessage({
      type: "fetch_agent_timeline_request",
      requestId: "timeline-1",
      agentId: "agent-q",
      projection: "canonical",
    });
    const response = messages.find(
      (
        message,
      ): message is Extract<SessionOutboundMessage, { type: "fetch_agent_timeline_response" }> =>
        (message as { type?: string }).type === "fetch_agent_timeline_response",
    );
    expect(response?.payload.error).toBeNull();
    return response?.payload.agent;
  }

  test("a loaded agent answers with its live snapshot, keeping pending questions", async () => {
    const { session, messages, markAgentInUse } = createTimelineSession({
      id: "agent-q",
      provider: "codex",
      cwd: "/tmp/repo",
      config: {},
      createdAt: new Date("2026-09-22T07:00:00.000Z"),
      updatedAt: new Date("2026-09-22T07:09:53.175Z"),
      lastUserMessageAt: null,
      lifecycle: "idle",
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      currentModeId: null,
      availableModes: [],
      features: [],
      pendingPermissions: new Map([[question.id, question]]),
      persistence: null,
      labels: {},
      attention: { requiresAttention: false },
    });

    const agent = await fetchTimelineAgent(session, messages);

    expect(agent?.pendingPermissions).toEqual([expect.objectContaining({ id: "question-1" })]);
    expect(agent?.capabilities.supportsStreaming).toBe(true);
    expect(markAgentInUse).not.toHaveBeenCalled();
  });

  test("an unloaded agent is answered from storage without loading it", async () => {
    const { session, messages, markAgentInUse } = createTimelineSession(null);

    const agent = await fetchTimelineAgent(session, messages);

    expect(agent?.id).toBe("agent-q");
    expect(agent?.pendingPermissions).toEqual([]);
    expect(markAgentInUse).not.toHaveBeenCalled();
  });
});

test("provider usage respects managed provider grants through both Session RPC paths", async () => {
  const messages: SessionOutboundMessage[] = [];
  const fetched: string[] = [];
  const registry = new UsageSourceRegistry();
  registry.register({
    id: "fixture",
    label: "Fixture",
    discover: async () => [
      { key: "allowed", providerId: "codex", input: "codex" },
      { key: "private", providerId: "claude", input: "claude" },
    ],
    fetch: async (input) => {
      fetched.push(String(input));
      return { status: "available", windows: [] };
    },
  });
  const project = { ...createProjectRecord("/work/a"), projectId: "project-a" };
  const session = createSessionForTest({
    messages,
    permissions: ["daemon.read"],
    resourceAuthorization: {
      resourceMode: "projects",
      projects: new Map([
        [
          "project-a",
          {
            privileges: new Set(["project.use"] as const),
            agentConfigurations: [{ providerId: "codex" }],
          },
        ],
      ]),
      leaseId: "usage-test",
      leaseExpiresAt: Date.now() + 60_000,
    },
    projectRegistry: {
      list: vi.fn().mockResolvedValue([project]),
      get: vi.fn().mockResolvedValue(project),
    },
    pluginRuntime: {
      before: async (_name, request) => request,
      emit: () => {},
      listPlugins: async () => [],
      getLogs: () => [],
      installDirectory: vi.fn(),
      inspectDirectory: vi.fn(),
      reloadPlugin: vi.fn(),
      enablePlugin: vi.fn(),
      disablePlugin: vi.fn(),
      removePlugin: vi.fn(),
      subscribe: () => () => {},
      catalog: () => [],
      invokePluginRpc: vi.fn(),
      listUsageReports: (options) => registry.listReports(options),
      listLegacyUsage: (options) => registry.listLegacyUsage(options),
    },
  });
  try {
    await session.handleMessage({ type: "usage.list_reports.request", requestId: "modern" });
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "usage.list_reports.update",
        payload: expect.objectContaining({
          report: expect.objectContaining({ id: "fixture:allowed" }),
        }),
      }),
    );
    expect(messages).not.toContainEqual(expect.objectContaining({ type: "rpc_error" }));
    messages.length = 0;
    await session.handleMessage({ type: "provider.usage.list.request", requestId: "legacy" });
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "provider.usage.list.response",
        payload: expect.objectContaining({
          providers: [expect.objectContaining({ providerId: "fixture" })],
        }),
      }),
    );
    messages.length = 0;
    await session.handleMessage({
      type: "usage.list_reports.request",
      requestId: "forged",
      reportIds: ["fixture:private"],
      forceRefresh: true,
    });
    expect(messages).not.toContainEqual(
      expect.objectContaining({ type: "usage.list_reports.update" }),
    );
    expect(fetched).toEqual(["codex"]);
    session.setPermissions([]);
    messages.length = 0;
    await session.handleMessage({ type: "usage.list_reports.request", requestId: "denied" });
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({ code: "access_denied" }),
      }),
    );
  } finally {
    await session.cleanup();
  }
});

test("a failing direct source observes fire-and-forget file replies without unhandled rejections", async () => {
  const root = mkdtempSync(join(tmpdir(), "session-send-failure-"));
  writeFileSync(join(root, "readme.txt"), "source reply");
  let attempts = 0;
  const unhandled: unknown[] = [];
  const collect = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", collect);
  const session = createSessionForTest({
    sendToSource: async () => {
      attempts++;
      throw new Error("Physical source closed during send");
    },
  });
  try {
    const source = {};
    session.updateClientCapabilities(null, source);
    await session.handleMessage(
      {
        type: "file_explorer_request",
        requestId: "direct-file",
        cwd: root,
        path: "readme.txt",
        mode: "file",
        acceptBinary: false,
      },
      source,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    expect(attempts).toBeGreaterThan(0);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", collect);
    await session.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Project-scoped and revoked origins cannot send late binary frames through saved hosts", async () => {
  const scoped = createSessionForTest({
    permissions: OWNER_PERMISSIONS,
    resourceAuthorization: {
      resourceMode: "projects",
      projects: new Map(),
      leaseId: "scoped",
      leaseExpiresAt: Date.now() + 60_000,
    },
  });
  const owner = createSessionForTest({ permissions: OWNER_PERMISSIONS });
  const scopedBinary = vi.fn();
  const ownerBinary = vi.fn();
  Reflect.set(scoped, "connectedHostSession", { binary: scopedBinary, revoke: () => {} });
  Reflect.set(owner, "connectedHostSession", { binary: ownerBinary, revoke: () => {} });
  const source = {};
  const frame = {
    kind: "host_route" as const,
    frame: { routeId: "previously-owned", payload: new Uint8Array([1, 2, 3]) },
  };
  try {
    expect(scoped.canUseConnectedHosts()).toBe(false);
    await scoped.handleBinaryFrame(frame, source);
    expect(scopedBinary).not.toHaveBeenCalled();
    expect(owner.canUseConnectedHosts()).toBe(true);
    await owner.handleBinaryFrame(frame, source);
    expect(ownerBinary).toHaveBeenCalledWith(frame.frame, source);
    owner.setPermissions(["workspace.read", "workspace.write"]);
    await owner.handleBinaryFrame(frame, source);
    expect(ownerBinary).toHaveBeenCalledTimes(1);
  } finally {
    await scoped.cleanup();
    await owner.cleanup();
  }
});

test("answers an agent background work list request", async () => {
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    permissions: ["workspace.read", "workspace.write"],
    agentManager: {
      waitForAgentClose: vi.fn().mockResolvedValue(undefined),
      getAgent: vi.fn(() => ({ id: "agent-a" })),
      getAgentBackgroundWorkSummary: () => ({ count: 1 }),
      listAgentBackgroundWork: vi.fn(() => [
        {
          id: "bash-1",
          kind: "shell",
          description: "sleep 20",
          canStop: true,
          stopToken: "provider-token",
          startedAt: "2026-10-06T10:00:00.000Z",
        },
      ]),
    },
  });

  await session.handleMessage({
    type: "agent.background_work.list.request",
    agentId: "agent-a",
    requestId: "list-1",
  });

  expect(messages).toContainEqual({
    type: "agent.background_work.list.response",
    payload: {
      requestId: "list-1",
      agentId: "agent-a",
      items: [
        {
          id: "bash-1",
          kind: "shell",
          description: "sleep 20",
          canStop: true,
          stopToken: "provider-token",
          startedAt: "2026-10-06T10:00:00.000Z",
        },
      ],
      error: null,
    },
  });
});

const heartbeatBackgroundWork = {
  id: "heartbeat:heartbeat-a",
  kind: "heartbeat",
  description: "Check progress",
  startedAt: "2026-10-06T10:00:00.000Z",
  canStop: true,
  stopToken: "heartbeat-token",
};

const changeRequestBackgroundWork = {
  id: "daemon:change-request-watch:https://github.com/owner/repo/pull/42",
  kind: "monitor",
  description: "owner/repo #42",
  startedAt: heartbeatBackgroundWork.startedAt,
  canStop: true,
  stopToken: "watch-token",
};

test.each([
  { permissions: ["workspace.read"], canStop: false },
  { permissions: ["workspace.read", "automation.manage"], canStop: false },
  { permissions: ["workspace.read", "workspace.write"], canStop: false },
  { permissions: ["workspace.read", "hub.execute", "automation.manage"], canStop: true },
] satisfies Array<{ permissions: DaemonPermission[]; canStop: boolean }>)(
  "filters dormant daemon controls for $permissions on list and update",
  async ({ permissions, canStop }) => {
    const messages: SessionOutboundMessage[] = [];
    const inventory = [heartbeatBackgroundWork, changeRequestBackgroundWork];
    let listener: ((event: AgentManagerEvent) => void) | undefined;
    const record = createStoredAgentRecord({ id: "agent-a", cwd: "/tmp/repo" });
    const session = createSessionForTest({
      messages,
      permissions,
      agentManager: {
        getAgent: () => undefined,
        getAgentBackgroundWorkSummary: () => ({ count: inventory.length }),
        listAgentBackgroundWork: () => inventory,
        subscribe: (callback: (event: AgentManagerEvent) => void) => {
          listener = callback;
          return () => {};
        },
      },
      agentStorage: { get: async () => record },
    });
    await session.handleMessage({
      type: "session.events.set_subscription.request",
      requestId: "subscribe-heartbeat",
      events: ["agent.background_work.update"],
    });
    await session.handleMessage({
      type: "agent.background_work.list.request",
      requestId: "list-heartbeat",
      agentId: record.id,
    });
    if (!listener) throw new Error("Agent event listener was not installed");
    listener({
      type: "background_work",
      agentId: record.id,
      items: inventory,
    });

    const items = canStop
      ? inventory
      : inventory.map(({ canStop: _canStop, stopToken: _token, ...item }) => item);
    expect(findByType(messages, "agent.background_work.list.response")?.payload).toEqual({
      requestId: "list-heartbeat",
      agentId: record.id,
      items,
      error: null,
    });
    await expect
      .poll(() => findByType(messages, "agent.background_work.update")?.payload)
      .toEqual({ agentId: record.id, items });

    await session.cleanup();
  },
);

test("publishes the current dormant inventory when an older update waits on storage", async () => {
  const messages: SessionOutboundMessage[] = [];
  const record = createStoredAgentRecord({ id: "agent-a", cwd: "/tmp/repo" });
  const pendingRecord = deferred<StoredAgentRecord>();
  let firstRead = true;
  let listener: ((event: AgentManagerEvent) => void) | undefined;
  let items = [heartbeatBackgroundWork];
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent: () => null,
      getAgentBackgroundWorkSummary: () => (items.length ? { count: items.length } : undefined),
      listAgentBackgroundWork: () => items,
      subscribe: (callback: (event: AgentManagerEvent) => void) => {
        listener = callback;
        return () => {};
      },
    },
    agentStorage: {
      get: async () => {
        if (!firstRead) return record;
        firstRead = false;
        return pendingRecord.promise;
      },
    },
  });
  await session.handleMessage({
    type: "session.events.set_subscription.request",
    requestId: "subscribe-delayed-inventory",
    events: ["agent.background_work.update"],
  });

  if (!listener) throw new Error("Agent event listener was not installed");
  listener({ type: "background_work", agentId: record.id, items });
  items = [];
  listener({ type: "background_work", agentId: record.id, items });
  await expect
    .poll(() => findByType(messages, "agent.background_work.update")?.payload.items)
    .toEqual([]);

  pendingRecord.resolve(record);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const updates = messages.filter((message) => message.type === "agent.background_work.update");
  expect(updates.every((message) => message.payload.items.length === 0)).toBe(true);
  await session.cleanup();
});

test("passes the automation grant to the dormant background work stop operation", async () => {
  const messages: SessionOutboundMessage[] = [];
  const stops: Parameters<SessionOptions["agentManager"]["stopAgentBackgroundWork"]>[0][] = [];
  const record = createStoredAgentRecord({ id: "agent-a", cwd: "/tmp/repo" });
  const session = createSessionForTest({
    messages,
    permissions: ["workspace.read", "automation.manage"],
    agentManager: {
      getAgent: () => undefined,
      stopAgentBackgroundWork: async (
        request: Parameters<SessionOptions["agentManager"]["stopAgentBackgroundWork"]>[0],
      ) => {
        stops.push(request);
      },
    },
    agentStorage: { get: async () => record },
  });
  const request = {
    type: "agent.background_work.stop.request",
    requestId: "stop-heartbeat",
    agentId: record.id,
    itemId: heartbeatBackgroundWork.id,
    stopToken: heartbeatBackgroundWork.stopToken,
  } as const;
  await session.handleMessage({ ...request, requestId: "stop-heartbeat-read-only" });
  expect(findByType(messages, "rpc_error")?.payload.code).toBe("access_denied");
  session.setPermissions(["workspace.read", "workspace.write"]);
  await session.handleMessage(request);
  session.setPermissions(["workspace.read", "workspace.write", "automation.manage"]);
  await session.handleMessage({ ...request, requestId: "stop-heartbeat-owner" });

  const { agentId, itemId, stopToken } = request;
  expect(stops).toEqual([
    { agentId, itemId, stopToken, canManageAutomation: false },
    { agentId, itemId, stopToken, canManageAutomation: true },
  ]);
  expect(findByType(messages, "agent.background_work.stop.response")?.payload.error).toBeNull();
  await session.cleanup();
});

test("projects dormant heartbeat counts in directory snapshots and live updates", async () => {
  const messages: SessionOutboundMessage[] = [];
  let listener: ((event: AgentManagerEvent) => void) | undefined;
  let count = 1;
  const record = createStoredAgentRecord({
    id: "agent-a",
    workspaceId: "workspace-a",
    cwd: "/tmp/repo",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "workspace-a",
    projectId: "project-a",
    cwd: record.cwd,
    kind: "directory",
    displayName: "Workspace",
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });
  const project = createPersistedProjectRecord({
    projectId: workspace.projectId,
    rootPath: workspace.cwd,
    kind: "non_git",
    displayName: "Project",
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });
  const providers = createProviderSnapshotManagerStub();
  providers.listRegisteredProviderIds.mockReturnValue([record.provider]);
  const session = createSessionForTest({
    messages,
    providerSnapshotManager: providers.manager,
    permissions: ["workspace.read"],
    agentManager: {
      getAgent: () => undefined,
      getAgentBackgroundWorkSummary: () => (count ? { count } : undefined),
      subscribe: (callback: (event: AgentManagerEvent) => void) => {
        listener = callback;
        return () => {};
      },
    },
    agentStorage: { get: async () => record, listAll: async () => [record] },
    workspaceRegistry: { get: vi.fn(async () => workspace) },
    projectRegistry: { get: async () => project },
  });

  await session.handleMessage({
    type: "fetch_agents_request",
    requestId: "list-heartbeat-agents",
    subscribe: { subscriptionId: "heartbeat-agents" },
  });
  expect(findByType(messages, "fetch_agents_response")?.payload.entries).toMatchObject([
    { agent: { id: record.id, backgroundWork: { count: 1 } } },
  ]);

  if (!listener) throw new Error("Agent event listener was not installed");
  count = 0;
  listener({ type: "background_work", agentId: record.id, items: [] });
  await expect
    .poll(() => findByType(messages, "agent_update")?.payload)
    .toMatchObject({
      kind: "upsert",
      agent: { id: record.id },
    });
  const update = findByType(messages, "agent_update")?.payload;
  expect(update?.kind === "upsert" && update.agent.backgroundWork).toBeUndefined();
  await session.cleanup();
});

test("reports an unavailable inventory for a stored agent without loading it", async () => {
  const messages: SessionOutboundMessage[] = [];
  const resumeAgentFromPersistence = vi.fn();
  const createAgent = vi.fn();
  const listAgentBackgroundWork = vi.fn(() => []);
  const session = createSessionForTest({
    messages,
    agentManager: {
      waitForAgentClose: vi.fn().mockResolvedValue(undefined),
      getAgent: () => undefined,
      getRegisteredProviderIds: vi.fn(() => ["claude"]),
      resumeAgentFromPersistence,
      createAgent,
      listAgentBackgroundWork,
    },
    agentStorage: {
      get: vi.fn().mockResolvedValue(
        createStoredAgentRecord({
          id: "agent-a",
          cwd: "/tmp/repo",
          provider: "claude",
          persistence: { provider: "claude", sessionId: "session-a" },
        }),
      ),
    },
  });

  await session.handleMessage({
    type: "agent.background_work.list.request",
    agentId: "agent-a",
    requestId: "list-stored",
  });

  expect(messages).toContainEqual({
    type: "agent.background_work.list.response",
    payload: {
      requestId: "list-stored",
      agentId: "agent-a",
      items: [],
      error: "Background work inventory is unavailable",
    },
  });
  expect(resumeAgentFromPersistence).not.toHaveBeenCalled();
  expect(createAgent).not.toHaveBeenCalled();
  expect(listAgentBackgroundWork).not.toHaveBeenCalled();
});

test.each([
  {
    name: "an archived agent",
    record: createStoredAgentRecord({
      id: "agent-a",
      cwd: "/tmp/repo",
      archivedAt: "2026-10-06T10:00:00.000Z",
    }),
    error: "Agent is archived: agent-a",
  },
  { name: "an unknown agent", record: undefined, error: "Unknown agent 'agent-a'" },
  {
    name: "an internal agent",
    record: createStoredAgentRecord({ id: "agent-a", cwd: "/tmp/repo", internal: true }),
    error: "Unknown agent 'agent-a'",
  },
])("rejects background work control and updates for $name that is not loaded", async (scenario) => {
  const messages: SessionOutboundMessage[] = [];
  let listener: ((event: AgentManagerEvent) => void) | undefined;
  const session = createSessionForTest({
    messages,
    agentManager: {
      waitForAgentClose: vi.fn().mockResolvedValue(undefined),
      getAgent: () => undefined,
      getRegisteredProviderIds: vi.fn(() => ["codex"]),
      resumeAgentFromPersistence: vi.fn(),
      createAgent: vi.fn(),
      subscribe: (callback: (event: AgentManagerEvent) => void) => {
        listener = callback;
        return () => {};
      },
    },
    agentStorage: { get: vi.fn().mockResolvedValue(scenario.record) },
  });

  await session.handleMessage({
    type: "session.events.set_subscription.request",
    requestId: "subscribe-background-work",
    events: ["agent.background_work.update"],
  });
  await session.handleMessage({
    type: "agent.background_work.list.request",
    agentId: "agent-a",
    requestId: "list-rejected",
  });

  await session.handleMessage({
    type: "agent.background_work.stop.request",
    requestId: "stop-rejected",
    agentId: "agent-a",
    itemId: heartbeatBackgroundWork.id,
    stopToken: heartbeatBackgroundWork.stopToken,
  });
  if (!listener) throw new Error("Agent event listener was not installed");
  listener({ type: "background_work", agentId: "agent-a", items: [heartbeatBackgroundWork] });
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(messages).toContainEqual({
    type: "agent.background_work.list.response",
    payload: { requestId: "list-rejected", agentId: "agent-a", items: [], error: scenario.error },
  });
  expect(findByType(messages, "agent.background_work.stop.response")?.payload.error).toBe(
    scenario.error,
  );
  expect(findByType(messages, "agent.background_work.update")).toBeUndefined();
  await session.cleanup();
});

test("never pushes background work to an old app", async () => {
  const messages: SessionOutboundMessage[] = [];
  const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  const agentEventListeners: Array<(event: AgentManagerEvent) => void> = [];
  const session = createSessionForTest({
    messages,
    targetedMessages,
    agentManager: {
      getAgent: vi.fn(() => undefined),
      subscribe: vi.fn((listener: (event: AgentManagerEvent) => void) => {
        agentEventListeners.push(listener);
        return () => {};
      }),
    },
    agentStorage: { get: async () => createStoredAgentRecord({ id: "agent-a", cwd: "/tmp/repo" }) },
  });
  // provider_subagents makes subagent updates flow to this legacy socket, so the
  // manager listener is installed for it.
  const legacySocket = {};
  session.updateClientCapabilities({ provider_subagents: true }, legacySocket);
  const listener = agentEventListeners[0];
  if (!listener) throw new Error("Agent event listener was not installed");

  listener({
    type: "background_work",
    agentId: "agent-a",
    items: [
      { id: "bash-1", kind: "shell", description: null, startedAt: "2026-10-06T10:00:00.000Z" },
    ],
  });

  await new Promise<void>((resolve) => setImmediate(resolve));
  const pushed = [...messages, ...targetedMessages.map((entry) => entry.message)];
  expect(pushed.some((message) => message.type === "agent.background_work.update")).toBe(false);
});

test("pushes background work only to clients that subscribed to it", async () => {
  const messages: SessionOutboundMessage[] = [];
  const agentEventListeners: Array<(event: AgentManagerEvent) => void> = [];
  const event: AgentManagerEvent = {
    type: "background_work",
    agentId: "agent-a",
    items: [
      { id: "bash-1", kind: "shell", description: null, startedAt: "2026-10-06T10:00:00.000Z" },
    ],
  };
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent: vi.fn(() => undefined),
      getAgentBackgroundWorkSummary: () => ({ count: event.items.length }),
      listAgentBackgroundWork: () => event.items,
      subscribe: vi.fn((listener: (event: AgentManagerEvent) => void) => {
        agentEventListeners.push(listener);
        return () => {};
      }),
    },
    agentStorage: { get: async () => createStoredAgentRecord({ id: "agent-a", cwd: "/tmp/repo" }) },
  });
  const forward = () => {
    for (const listener of agentEventListeners) listener(event);
  };

  // Subscribe to an unrelated event so the manager listener is installed, then prove
  // a client that did not ask for background work never receives it.
  await session.handleMessage({
    type: "session.events.set_subscription.request",
    requestId: "events-1",
    events: ["agent.provider_subagents.update"],
  });
  if (agentEventListeners.length === 0) throw new Error("Agent event listener was not installed");
  forward();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(messages.some((message) => message.type === "agent.background_work.update")).toBe(false);

  await session.handleMessage({
    type: "session.events.set_subscription.request",
    requestId: "events-2",
    events: ["agent.background_work.update"],
  });
  messages.length = 0;

  forward();

  await expect
    .poll(() => messages)
    .toContainEqual(
      expect.objectContaining({
        type: "agent.background_work.update",
        payload: expect.objectContaining({ agentId: "agent-a", items: event.items }),
      }),
    );
});

test("does not publish internal agents' background work to subscribed clients", async () => {
  const messages: SessionOutboundMessage[] = [];
  let listener: ((event: AgentManagerEvent) => void) | undefined;
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent: () => ({ id: "internal-agent", internal: true }) as never,
      subscribe: (callback: (event: AgentManagerEvent) => void) => {
        listener = callback;
        return () => {};
      },
    },
  });
  await session.handleMessage({
    type: "session.events.set_subscription.request",
    requestId: "subscribe-internal-background",
    events: ["agent.background_work.update"],
  });
  messages.length = 0;
  if (!listener) throw new Error("Agent event listener was not installed");
  listener({
    type: "background_work",
    agentId: "internal-agent",
    items: [
      { id: "work", kind: "shell", description: "private", startedAt: "2026-10-06T10:00:00.000Z" },
    ],
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(messages.some((message) => message.type === "agent.background_work.update")).toBe(false);
});

test("deduplicates repeated command names in list_commands_response for live agents and drafts", async () => {
  const duplicateCommands = [
    {
      name: "goal",
      description: "Run until goal is finished",
      argumentHint: "",
      kind: "command" as const,
    },
    {
      name: "plan",
      description: "Plan carefully before executing a task.",
      argumentHint: "",
      kind: "command" as const,
    },
    {
      name: "plan",
      description: "Local plan skill description",
      argumentHint: "",
      kind: "skill" as const,
    },
  ];
  const expected = [duplicateCommands[0], duplicateCommands[1]];

  const liveMessages: SessionOutboundMessage[] = [];
  const liveSession = createSessionForTest({
    messages: liveMessages,
    agentManager: {
      waitForAgentClose: async () => undefined,
      // Clisbot's ensureAgentLoaded marks the agent in use so a pending idle close gives way.
      markAgentInUse: vi.fn(),
      getAgent: () =>
        ({
          id: "agent-1",
          session: { listCommands: async () => duplicateCommands },
        }) as never,
    },
  });
  await liveSession.handleMessage({
    type: "list_commands_request",
    agentId: "agent-1",
    requestId: "req-live",
  });
  expect(findByType(liveMessages, "list_commands_response")).toMatchObject({
    payload: {
      agentId: "agent-1",
      requestId: "req-live",
      error: null,
      commands: expected,
    },
  });

  const draftMessages: SessionOutboundMessage[] = [];
  const draftSession = createSessionForTest({
    messages: draftMessages,
    agentManager: {
      getAgent: () => undefined,
      listDraftCommands: async () => duplicateCommands,
    },
    agentStorage: { get: async () => null },
  });
  await draftSession.handleMessage({
    type: "list_commands_request",
    agentId: "draft-1",
    requestId: "req-draft",
    draftConfig: { provider: "antigravity", cwd: "/tmp/repo" },
  });
  expect(findByType(draftMessages, "list_commands_response")).toMatchObject({
    payload: {
      agentId: "draft-1",
      requestId: "req-draft",
      error: null,
      commands: expected,
    },
  });
});
