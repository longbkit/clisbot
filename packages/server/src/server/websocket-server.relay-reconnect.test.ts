import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import { SessionDelivery } from "./session/owned-subscriptions/index.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Server as HTTPServer } from "http";
import type pino from "pino";
import type { AgentManager } from "./agent/agent-manager.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import type { DaemonConfigStore } from "./daemon-config-store.js";
import type { ScheduleService } from "./schedule/service.js";
import type { CheckoutDiffManager } from "./checkout-diff-manager.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import type { DaemonAuthConfig } from "./auth.js";
import type { DeviceAuthority } from "@clisbot/device-access/authority";
import { asInternals, createStub } from "./test-utils/class-mocks.js";
import { createProviderSnapshotManagerStub } from "./test-utils/session-stubs.js";
import {
  asUint8Array,
  decodeTerminalStreamFrame,
  encodeTerminalStreamFrame,
  TerminalStreamOpcode,
} from "@clisbot/protocol/terminal-stream-protocol";
import { encodeHostRouteFrame } from "@clisbot/protocol/binary-frames/index";
import { CLIENT_CAPS } from "@clisbot/protocol/client-capabilities";
import { MANAGED_ACCESS_REBIND_CLOSE_CODE } from "@clisbot/protocol/managed-access";
import { APPLICATION_SOCKET_LEASE_MS } from "./websocket/physical-socket.js";

type SocketListener = (...args: unknown[]) => void;

const wsModuleMock = vi.hoisted(() => {
  class MockWebSocketServer {
    static instances: MockWebSocketServer[] = [];
    readonly handlers = new Map<string, (...args: unknown[]) => void>();

    constructor(_options: unknown) {
      MockWebSocketServer.instances.push(this);
    }

    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, handler);
      return this;
    }

    once(event: string, handler: (...args: unknown[]) => void) {
      return this.on(event, handler);
    }

    close() {
      // no-op
    }
  }

  return { MockWebSocketServer };
});

const sessionMock = vi.hoisted(() => {
  const instances: MockSession[] = [];

  class MockSession {
    readonly delivery = new SessionDelivery((source, message) => {
      const send = this.args.onMessageToSource as (source: object, message: unknown) => void;
      send(source, message);
    });
    cleanup = vi.fn(async () => {
      await this.delivery.close();
    });
    handleMessage = vi.fn(async () => {});
    handleBinaryFrame = vi.fn((_frame: unknown) => {});
    supports = vi.fn((capability: string) => this.args.clientCapabilities?.[capability] === true);
    updateClientCapabilities = vi.fn(
      (capabilities: Record<string, unknown> | null, source: object) => {
        this.args.clientCapabilities = capabilities;
        this.delivery.attach(source, capabilities?.owned_subscriptions === true);
      },
    );
    clearAgentTimelineSubscription = vi.fn((source: object) => {
      void this.delivery.detach(source);
    });
    getClientActivity = vi.fn(() => null);
    wantsSourceEvent = (source: object) => !this.delivery.isModern(source);
    getSessionId = vi.fn(() => "mock-session-id");
    getPermissions = vi.fn(() => this.args.permissions as string[]);
    canUseQuickChat = vi.fn(() => true);
    canStartLocalHub = vi.fn(() => false);
    canManageUsage = vi.fn(
      () =>
        (this.args.resourceAuthorization as { resourceMode?: string } | undefined)?.resourceMode !==
          "projects" &&
        ["daemon.read", "daemon.manage"].every((permission) =>
          (this.args.permissions as string[]).includes(permission),
        ),
    );
    canUseConnectedHosts = vi.fn(
      () =>
        (this.args.resourceAuthorization as { resourceMode?: string } | undefined)?.resourceMode !==
          "projects" && (this.args.permissions as string[]).includes("tunnel.manage"),
    );
    setPermissions = (permissions: string[]) => {
      this.args.permissions = permissions;
    };
    private routed = false;
    setRouted = (routed: boolean) => {
      this.routed = routed;
    };
    isRouted = () => this.routed;
    setHostSource = (sourceId: string) => {
      this.args.sourceId = sourceId;
    };
    getHostSourceId = () => this.args.sourceId as string;
    allowsInbound = vi.fn(
      (message: { type: string }) =>
        !message.type.startsWith("hosts.") || this.canUseConnectedHosts(),
    );
    allowsPermission = vi.fn(() => true);
    extendManagedLease = vi.fn(() => true);
    replaceManagedAdmission = vi.fn((admission: { permissions: unknown }) => {
      this.args.permissions = admission.permissions;
    });
    publish = vi.fn((message: unknown) => {
      const onMessage = this.args.onMessage as ((message: unknown) => void) | undefined;
      onMessage?.(message);
    });
    resetPeakInflight = vi.fn(() => {});
    getRuntimeMetrics = vi.fn(() => ({
      checkoutDiffTargetCount: 0,
      checkoutDiffSubscriptionCount: 0,
      checkoutDiffWatcherCount: 0,
      checkoutDiffFallbackRefreshTargetCount: 0,
      terminalDirectorySubscriptionCount: 0,
      terminalSubscriptionCount: 0,
      inflightRequests: 0,
      peakInflightRequests: 0,
    }));
    readonly args: Record<string, unknown>;

    constructor(args: Record<string, unknown>) {
      this.args = args;
      instances.push(this);
    }
  }

  return { MockSession, instances };
});

vi.mock("ws", () => ({
  WebSocketServer: wsModuleMock.MockWebSocketServer,
}));

vi.mock("./session.js", () => ({
  Session: sessionMock.MockSession,
}));

vi.mock("./push/index.js", () => ({
  createPushNotifications: () => ({
    renew: () => undefined,
    revoke: () => undefined,
    revokeLease: () => undefined,
    send: async () => undefined,
  }),
}));

import { z } from "zod";
import { VoiceAssistantWebSocketServer } from "./websocket-server";
import { DAEMON_PERMISSIONS, parseServerInfoStatusPayload } from "./messages.js";
import type { SpeechReadinessSnapshot } from "./speech/speech-runtime.js";

interface WebSocketServerInternals {
  attachSocket(ws: unknown, req: unknown): Promise<void>;
  applyManagedAccessMode(mode: "off" | "external"): void;
}

const TEST_DAEMON_VERSION = "1.2.3-test";

const WireEnvelopeSchema = z.object({
  type: z.string().optional(),
  message: z
    .object({
      type: z.string().optional(),
      payload: z.unknown().optional(),
    })
    .optional(),
});

function parseSentEnvelope(data: unknown): z.infer<typeof WireEnvelopeSchema> {
  if (typeof data !== "string") throw new Error("Expected string frame");
  return WireEnvelopeSchema.parse(JSON.parse(data));
}

function sentEnvelopes(socket: MockSocket): z.infer<typeof WireEnvelopeSchema>[] {
  return socket.sent.filter((data) => typeof data === "string").map(parseSentEnvelope);
}

function sentHostLinkRouteId(socket: MockSocket): string | undefined {
  const response = sentEnvelopes(socket).find(
    (frame) => frame.message?.type === "hosts.link.open.response",
  )?.message?.payload as { routeId?: string } | undefined;
  return response?.routeId;
}

function hasSentHostRouteClosed(socket: MockSocket): boolean {
  return sentEnvelopes(socket).some((frame) => frame.message?.type === "hosts.route.closed");
}

function rpcErrorPayload(socket: MockSocket): unknown {
  return sentEnvelopes(socket).find(({ message }) => message?.type === "rpc_error")?.message
    ?.payload;
}

function sentServerInfoEnvelopes(socket: MockSocket): z.infer<typeof WireEnvelopeSchema>[] {
  return sentEnvelopes(socket).filter(
    (envelope) => parseServerInfoStatusPayload(envelope.message?.payload) !== null,
  );
}

function sentBinaryFrames(socket: MockSocket): Uint8Array[] {
  return socket.sent.map(asUint8Array).filter((frame): frame is Uint8Array => frame !== null);
}

function sentTerminalFrames(
  socket: MockSocket,
): NonNullable<ReturnType<typeof decodeTerminalStreamFrame>>[] {
  return sentBinaryFrames(socket)
    .map(decodeTerminalStreamFrame)
    .filter(
      (frame): frame is NonNullable<ReturnType<typeof decodeTerminalStreamFrame>> => frame !== null,
    );
}

const BinaryFrameSchema = z.object({
  kind: z.literal("terminal"),
  frame: z.object({
    opcode: z.number(),
    slot: z.number(),
    payload: z.instanceof(Uint8Array),
  }),
});

class MockSocket {
  readyState = 1;
  bufferedAmount = 0;
  sent: unknown[] = [];
  private listeners = new Map<string, SocketListener[]>();

  on(event: "message" | "close" | "error", listener: SocketListener): void {
    const handlers = this.listeners.get(event) ?? [];
    handlers.push(listener);
    this.listeners.set(event, handlers);
  }

  once(event: "close" | "error", listener: SocketListener): void {
    const wrapped: SocketListener = (...args) => {
      this.off(event, wrapped);
      listener(...args);
    };
    this.on(event, wrapped);
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.emit("close", code ?? 1000, reason ?? "");
  }

  emit(event: "message" | "close" | "error", ...args: unknown[]): void {
    const handlers = this.listeners.get(event) ?? [];
    for (const handler of handlers.slice()) {
      handler(...args);
    }
  }

  private off(event: "close" | "error", listener: SocketListener): void {
    const handlers = this.listeners.get(event) ?? [];
    this.listeners.set(
      event,
      handlers.filter((handler) => handler !== listener),
    );
  }
}

function createLogger() {
  const logger = {
    child: vi.fn(() => logger),
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return logger;
}

function createWorkspaceAutoNameStub(): WorkspaceAutoName {
  return createStub<WorkspaceAutoName>({
    scheduleForWorktree: () => {},
    scheduleForDirectory: () => {},
  });
}

function createServer(options?: {
  speechReadiness?: SpeechReadinessSnapshot | null;
  logger?: ReturnType<typeof createLogger>;
  startPaused?: boolean;
  managedAccess?: {
    mode: "off" | "external";
    resolver?: {
      resolve: (input: {
        accessTicket: string;
        clientId: string;
        transport: "direct" | "relay";
        peer: "loopback" | "external";
      }) => Promise<{
        principalId: string;
        permissions: readonly (typeof DAEMON_PERMISSIONS)[number][];
        resourceMode: "daemon" | "projects";
        projects: ReadonlyMap<string, never>;
        leaseId: string;
        leaseExpiresAt: number;
      }>;
      refresh?: (leaseId: string) => Promise<{
        principalId: string;
        permissions: readonly (typeof DAEMON_PERMISSIONS)[number][];
        resourceMode: "daemon" | "projects";
        projects: ReadonlyMap<string, never>;
        leaseId: string;
        leaseExpiresAt: number;
      }>;
    };
  };
  auth?: DaemonAuthConfig;
}) {
  const speechReadiness = options?.speechReadiness ?? null;
  const daemonConfigStore = {
    onApply: vi.fn(() => () => {}),
    onChange: vi.fn(() => () => {}),
    onFieldChange: vi.fn(() => () => {}),
  };
  const logger = options?.logger ?? createLogger();
  return new VoiceAssistantWebSocketServer(
    createStub<HTTPServer>({ on: vi.fn(), off: vi.fn() }),
    createStub<pino.Logger>(logger),
    "srv_test",
    createStub<AgentManager>({
      subscribe: vi.fn(() => () => {}),
      onStop: () => () => {},
      setAgentAttentionCallback: vi.fn(),
      getAgent: vi.fn(() => null),
      getMetricsSnapshot: vi.fn(() => ({
        totalAgents: 0,
        idleAgents: 0,
        runningAgents: 0,
        pendingPermissionAgents: 0,
        erroredAgents: 0,
      })),
    }),
    createStub<AgentStorage>({}),
    createStub<DownloadTokenStore>({}),
    "/tmp/clisbot-test",
    createStub<DaemonConfigStore>(daemonConfigStore),
    null,
    {
      allowedOrigins: new Set(),
      startPaused: options?.startPaused,
      ...(options?.managedAccess === undefined ? {} : { managedAccess: options.managedAccess }),
    },
    createWorkspaceAutoNameStub(),
    createWorkspaceRuntimeStore(),
    options?.auth,
    speechReadiness
      ? {
          resolveStt: () => null,
          resolveSttLanguage: () => "en",
          resolveTts: () => null,
          resolveTurnDetection: () => null,
          resolveDictationStt: () => null,
          resolveDictationSttLanguage: () => "en",
          getReadiness: () => speechReadiness,
          onReadinessChange: vi.fn(() => () => {}),
          start: vi.fn(),
          stop: vi.fn(),
          ready: Promise.resolve(),
        }
      : undefined,
    undefined,
    undefined,
    TEST_DAEMON_VERSION,
    undefined,
    undefined,
    undefined,
    createStub<ScheduleService>({}),
    createStub<CheckoutDiffManager>({
      subscribe: vi.fn(),
      scheduleRefreshForCwd: vi.fn(),
      getMetrics: vi.fn(() => ({
        checkoutDiffTargetCount: 0,
        checkoutDiffSubscriptionCount: 0,
        checkoutDiffWatcherCount: 0,
        checkoutDiffFallbackRefreshTargetCount: 0,
      })),
      dispose: vi.fn(),
    }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    createProviderSnapshotManagerStub().manager,
  );
}

function createReadySpeechReadinessSnapshot(): SpeechReadinessSnapshot {
  return {
    generatedAt: "2026-02-14T00:00:00.000Z",
    requiredLocalModelIds: [],
    missingLocalModelIds: [],
    download: {
      inProgress: false,
      error: null,
    },
    dictation: {
      enabled: true,
      available: true,
      reasonCode: "ready",
      message: "Dictation is ready.",
      retryable: false,
      missingModelIds: [],
    },
    realtimeVoice: {
      enabled: true,
      available: true,
      reasonCode: "ready",
      message: "Realtime voice is ready.",
      retryable: false,
      missingModelIds: [],
    },
    voiceFeature: {
      enabled: true,
      available: true,
      reasonCode: "ready",
      message: "Voice features are ready.",
      retryable: false,
      missingModelIds: [],
    },
  };
}

function createDownloadInProgressSpeechReadinessSnapshot(): SpeechReadinessSnapshot {
  return {
    generatedAt: "2026-02-14T00:00:00.000Z",
    requiredLocalModelIds: ["parakeet-tdt-0.6b-v2-int8"],
    missingLocalModelIds: ["parakeet-tdt-0.6b-v2-int8"],
    download: {
      inProgress: true,
      error: null,
    },
    dictation: {
      enabled: true,
      available: false,
      reasonCode: "stt_unavailable",
      message: "Dictation is unavailable: speech-to-text service is not ready.",
      retryable: false,
      missingModelIds: [],
    },
    realtimeVoice: {
      enabled: true,
      available: false,
      reasonCode: "stt_unavailable",
      message: "Realtime voice is unavailable: speech-to-text service is not ready.",
      retryable: false,
      missingModelIds: [],
    },
    voiceFeature: {
      enabled: true,
      available: false,
      reasonCode: "model_download_in_progress",
      message:
        "Voice features are unavailable while models download in the background (parakeet-tdt-0.6b-v2-int8).",
      retryable: true,
      missingModelIds: ["parakeet-tdt-0.6b-v2-int8"],
    },
  };
}

function createHelloMessage(
  clientId: string,
  options?: { capabilities?: Record<string, boolean>; accessTicket?: string },
) {
  return {
    type: "hello" as const,
    clientId,
    clientType: "cli" as const,
    protocolVersion: 1,
    ...(options?.capabilities ? { capabilities: options.capabilities } : {}),
    ...(options?.accessTicket ? { accessTicket: options.accessTicket } : {}),
  };
}

function createDirectRequest(
  remoteAddress = "127.0.0.1",
  host = "localhost:6868",
  origin = `http://${host}`,
) {
  return {
    headers: {
      host,
      origin,
      "user-agent": "vitest",
    },
    socket: {
      remoteAddress,
    },
    url: "/ws",
  };
}

async function attachRelayAndHello(params: {
  server: VoiceAssistantWebSocketServer;
  socket: MockSocket;
  clientId: string;
}) {
  await params.server.attachExternalSocket(params.socket, {
    transport: "relay",
  });
  params.socket.emit("message", JSON.stringify(createHelloMessage(params.clientId)));
  await vi.waitFor(() => expect(params.socket.sent.length).toBeGreaterThan(0));
  const envelope = parseSentEnvelope(params.socket.sent[0]);
  expect(envelope.type).toBe("session");
  const serverInfo = parseServerInfoStatusPayload(envelope.message?.payload);
  expect(envelope.message?.type).toBe("status");
  expect(serverInfo).not.toBeNull();
  return serverInfo!;
}

async function attachDirectAndHello(params: {
  server: VoiceAssistantWebSocketServer;
  socket: MockSocket;
  clientId: string;
}) {
  await asInternals<WebSocketServerInternals>(params.server).attachSocket(
    params.socket,
    createDirectRequest(),
  );
  params.socket.emit("message", JSON.stringify(createHelloMessage(params.clientId)));
  await vi.waitFor(() => expect(params.socket.sent.length).toBeGreaterThan(0));
  const envelope = parseSentEnvelope(params.socket.sent[0]);
  expect(envelope.type).toBe("session");
  const serverInfo = parseServerInfoStatusPayload(envelope.message?.payload);
  expect(envelope.message?.type).toBe("status");
  expect(serverInfo).not.toBeNull();
  return serverInfo!;
}

function holdNextSessionMessage(session: (typeof sessionMock.instances)[number]): {
  finish: () => void;
} {
  let finish = () => {};
  session.handleMessage.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  return {
    finish: () => finish(),
  };
}

function holdSessionCleanup(session: (typeof sessionMock.instances)[number]): {
  finish: () => void;
} {
  let finish!: () => void;
  // Release can precede cleanup after shutdown awaits subscription delivery.
  // Create the gate now so an early release is not lost.
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  session.cleanup.mockImplementationOnce(() => finished);
  return { finish };
}

describe("relay external socket reconnect behavior", () => {
  test("host-link fastpaths refuse denied origins and close channels before accepting late binary traffic", async () => {
    const server = createServer();
    const socket = new MockSocket();
    try {
      await attachRelayAndHello({ server, socket, clientId: "host-authority" });
      const session = sessionMock.instances[0]!;
      session.canUseConnectedHosts.mockReturnValue(false);
      socket.emit(
        "message",
        JSON.stringify({
          type: "session",
          message: {
            type: "hosts.link.open.request",
            requestId: "denied-link",
            channelId: "denied",
          },
        }),
      );
      await vi.waitFor(() =>
        expect(rpcErrorPayload(socket)).toMatchObject({
          requestId: "denied-link",
          code: "permission_denied",
        }),
      );
      session.canUseConnectedHosts.mockReturnValue(true);
      socket.emit(
        "message",
        JSON.stringify({
          type: "session",
          message: { type: "hosts.link.open.request", requestId: "owner-link", channelId: "owner" },
        }),
      );
      let routeId = "";
      await vi.waitFor(() => {
        const responseRouteId = sentHostLinkRouteId(socket);
        expect(responseRouteId).toEqual(expect.any(String));
        routeId = responseRouteId!;
      });
      session.canUseConnectedHosts.mockReturnValue(false);
      socket.emit("message", Buffer.from(encodeHostRouteFrame(routeId, new Uint8Array([1, 2, 3]))));
      await vi.waitFor(() => expect(hasSentHostRouteClosed(socket)).toBe(true));
      expect(session.handleBinaryFrame).not.toHaveBeenCalled();
      expect(sessionMock.instances).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  test("closes only a hello socket when post-admission setup throws", async () => {
    const server = createServer();
    class ThrowOnceSocket extends MockSocket {
      private firstClose = true;
      override close(code?: number, reason?: string): void {
        if (this.firstClose) {
          this.firstClose = false;
          throw new Error("socket close failed during hello");
        }
        super.close(code, reason);
      }
    }
    const failed = new ThrowOnceSocket();
    try {
      await server.attachExternalSocket(failed, { transport: "relay" });
      failed.emit("message", JSON.stringify(createHelloMessage("plugin:not-a-plugin")));
      await vi.waitFor(() => expect(failed.readyState).toBe(3));
      const initiallyFailed = new ThrowOnceSocket();
      await server.attachExternalSocket(
        initiallyFailed,
        { transport: "relay" },
        null,
        createHelloMessage("plugin:initially-invalid"),
      );
      await vi.waitFor(() => expect(initiallyFailed.readyState).toBe(3));
      const healthy = new MockSocket();
      await attachRelayAndHello({
        server,
        socket: healthy,
        clientId: "still-running",
      });
    } finally {
      await server.close();
    }
  });

  test("does not log malformed pre-admission credential frames", async () => {
    const logger = createLogger();
    const server = createServer({ logger });
    const socket = new MockSocket();
    try {
      await server.attachExternalSocket(socket, { transport: "relay" });
      socket.emit("message", '{"type":"hello","auth":{"kind":"password","password":"log-secret"},');
      await vi.waitFor(() => expect(socket.readyState).toBe(3));
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain("log-secret");
    } finally {
      await server.close();
    }
  });
  test("admits a relay hello password, but rejects a wrong or missing password", async () => {
    const server = createServer({
      auth: {
        password: "$2b$12$OLxyuuP9uLK30Uzc4wQX0O6liuU/Q1t5P2b0Ebf36mULvpVK3DRZW",
        localCredential: () => "local-token",
      },
    });
    try {
      const passwordSocket = new MockSocket();
      await server.attachExternalSocket(passwordSocket, { transport: "relay" });
      passwordSocket.emit(
        "message",
        JSON.stringify({
          ...createHelloMessage("relay-password"),
          auth: { kind: "password", password: "correct-password" },
        }),
      );
      await vi.waitFor(() => expect(sentServerInfoEnvelopes(passwordSocket)).toHaveLength(1));

      const legacySocket = new MockSocket();
      await server.attachExternalSocket(legacySocket, { transport: "relay" });
      legacySocket.emit("message", JSON.stringify(createHelloMessage("relay-legacy")));
      await vi.waitFor(() => expect(legacySocket.readyState).toBe(3));
      expect(sentServerInfoEnvelopes(legacySocket)).toHaveLength(0);

      const wrongSocket = new MockSocket();
      await server.attachExternalSocket(wrongSocket, { transport: "relay" });
      wrongSocket.emit(
        "message",
        JSON.stringify({
          ...createHelloMessage("relay-wrong"),
          auth: { kind: "password", password: "wrong" },
        }),
      );
      await vi.waitFor(() => expect(wrongSocket.readyState).toBe(3));
      expect(wrongSocket.sent).toContain(
        JSON.stringify({
          type: "hello.rejected",
          reason: "incorrect_password",
          accepts: ["password"],
        }),
      );
    } finally {
      await server.close();
    }
  });
  beforeEach(() => {
    sessionMock.instances.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("keeps the same session when relay reconnects within grace window", async () => {
    const server = createServer();
    const clientId = "cid-relay-reconnect";

    const socket1 = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: socket1,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    socket1.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.cleanup).not.toHaveBeenCalled();

    const socket2 = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: socket2,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(session.cleanup).not.toHaveBeenCalled();

    await server.close();
  });

  test("gives every plugin socket an exclusively owned session and cleans it immediately", async () => {
    const server = createServer();
    const firstSocket = new MockSocket();
    const firstAttachment = await server.attachPluginSocket("exclusive", firstSocket);
    firstSocket.emit("message", JSON.stringify(createHelloMessage("plugin:exclusive")));

    const secondSocket = new MockSocket();
    const secondAttachment = await server.attachPluginSocket("exclusive", secondSocket);
    secondSocket.emit("message", JSON.stringify(createHelloMessage("plugin:exclusive")));

    await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(2));
    firstSocket.emit("close", 1000, "plugin stopped");
    await firstAttachment.closed;
    expect(sessionMock.instances[0]?.cleanup).toHaveBeenCalledOnce();
    expect(sessionMock.instances[1]?.cleanup).not.toHaveBeenCalled();

    secondSocket.emit("close", 1000, "plugin stopped");
    await secondAttachment.closed;
    expect(sessionMock.instances[1]?.cleanup).toHaveBeenCalledOnce();
    await server.close();
  });

  test("keeps a plugin socket whose heartbeat stalls past the application lease", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await server.attachPluginSocket("stalled", socket);
    socket.emit("message", JSON.stringify(createHelloMessage("plugin:stalled")));
    await vi.waitFor(() => expect(sentServerInfoEnvelopes(socket)).toHaveLength(1));
    socket.emit("message", JSON.stringify({ type: "ping" }));

    // Event loop starved past the lease: no further ping arrives.
    await vi.advanceTimersByTimeAsync(APPLICATION_SOCKET_LEASE_MS * 2);

    expect(socket.readyState).toBe(1);
    await server.close();
  });

  test("still reaps an ordinary socket whose heartbeat stalls past the application lease", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await attachRelayAndHello({ server, socket, clientId: "cid-stalled" });
    socket.emit("message", JSON.stringify({ type: "ping" }));

    await vi.advanceTimersByTimeAsync(APPLICATION_SOCKET_LEASE_MS * 2);

    expect(socket.readyState).toBe(3);
    await server.close();
  });

  test("rejects ordinary sockets that claim the reserved plugin client id", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await server.attachExternalSocket(socket, { transport: "relay" });
    socket.emit("message", JSON.stringify(createHelloMessage("plugin:not-a-plugin")));

    await vi.waitFor(() => expect(socket.readyState).toBe(3));
    expect(sessionMock.instances).toHaveLength(0);
    await server.close();
  });

  test("external mode requires a ticket for relay and every TCP connection", async () => {
    const resolver = vi.fn();
    const server = createServer({
      managedAccess: { mode: "external", resolver: { resolve: resolver } },
    });
    const relaySocket = new MockSocket();
    const externalDirectSocket = new MockSocket();
    const proxiedExternalSocket = new MockSocket();
    const publicOriginSocket = new MockSocket();
    const loopbackSocket = new MockSocket();
    const localhostSubdomainSocket = new MockSocket();

    await server.attachExternalSocket(relaySocket, { transport: "relay" });
    relaySocket.emit("message", JSON.stringify(createHelloMessage("relay-client")));
    await asInternals<WebSocketServerInternals>(server).attachSocket(
      externalDirectSocket,
      createDirectRequest("100.64.0.10"),
    );
    externalDirectSocket.emit("message", JSON.stringify(createHelloMessage("direct-client")));
    await asInternals<WebSocketServerInternals>(server).attachSocket(
      proxiedExternalSocket,
      createDirectRequest("127.0.0.1", "clisbot.example.com"),
    );
    proxiedExternalSocket.emit("message", JSON.stringify(createHelloMessage("proxied-client")));
    await asInternals<WebSocketServerInternals>(server).attachSocket(
      publicOriginSocket,
      createDirectRequest("127.0.0.1", "localhost:6868", "https://clisbot.example.com"),
    );
    publicOriginSocket.emit("message", JSON.stringify(createHelloMessage("public-origin-client")));
    await asInternals<WebSocketServerInternals>(server).attachSocket(
      loopbackSocket,
      createDirectRequest(),
    );
    loopbackSocket.emit("message", JSON.stringify(createHelloMessage("loopback-client")));
    await asInternals<WebSocketServerInternals>(server).attachSocket(
      localhostSubdomainSocket,
      createDirectRequest("127.0.0.1", "clisbot.localhost:6868"),
    );
    localhostSubdomainSocket.emit(
      "message",
      JSON.stringify(createHelloMessage("localhost-subdomain-client")),
    );

    await vi.waitFor(() => {
      expect(relaySocket.readyState).toBe(3);
      expect(externalDirectSocket.readyState).toBe(3);
      expect(proxiedExternalSocket.readyState).toBe(3);
      expect(publicOriginSocket.readyState).toBe(3);
      expect(loopbackSocket.readyState).toBe(3);
      expect(localhostSubdomainSocket.readyState).toBe(3);
    });
    expect(resolver).not.toHaveBeenCalled();
    expect(sessionMock.instances).toHaveLength(0);
    await server.close();
  });

  test.each([
    { failure: new Error("Hub request timed out"), code: 4503 },
    {
      failure: Object.assign(new Error("Hub failed"), { statusCode: 502 }),
      code: 4503,
    },
    {
      failure: Object.assign(new Error("Too many"), { statusCode: 429 }),
      code: 4503,
    },
    {
      failure: Object.assign(new Error("Denied"), { statusCode: 403 }),
      code: 4401,
    },
  ])(
    "a Hub admission failure closes with $code so only definitive denials revoke",
    async ({ failure, code }) => {
      const server = createServer({
        managedAccess: {
          mode: "external",
          resolver: { resolve: vi.fn().mockRejectedValue(failure) },
        },
      });
      const socket = new MockSocket();
      const closed = vi.fn();
      socket.on("close", closed);
      await server.attachExternalSocket(
        socket,
        { transport: "relay" },
        undefined,
        createHelloMessage("managed-client", {
          accessTicket: "clisbot_dat_ticket",
        }),
      );

      await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
      expect(closed.mock.calls[0]?.[0]).toBe(code);
      expect(sessionMock.instances).toHaveLength(0);
      await server.close();
    },
  );

  test("enabling external mode closes unticketed TCP sessions but keeps local IPC recovery", async () => {
    const server = createServer({
      managedAccess: {
        mode: "off",
        resolver: {
          resolve: async () => {
            throw new Error("not used");
          },
        },
      },
    });
    const tcp = new MockSocket();
    const localIpc = new MockSocket();

    await asInternals<WebSocketServerInternals>(server).attachSocket(
      tcp,
      createDirectRequest("192.168.1.10"),
    );
    tcp.emit("message", JSON.stringify(createHelloMessage("tcp-client")));
    await asInternals<WebSocketServerInternals>(server).attachSocket(localIpc, undefined);
    localIpc.emit("message", JSON.stringify(createHelloMessage("ipc-client")));
    await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(2));

    asInternals<WebSocketServerInternals>(server).applyManagedAccessMode("external");

    await vi.waitFor(() => expect(tcp.readyState).toBe(3));
    expect(localIpc.readyState).toBe(1);
    expect(sessionMock.instances[0]?.cleanup).toHaveBeenCalledOnce();
    expect(sessionMock.instances[1]?.cleanup).not.toHaveBeenCalled();
    await server.close();
  });

  test("external asks for tickets only once the daemon belongs to a Hub", async () => {
    let enrolled = false;
    const server = createServer({
      managedAccess: {
        mode: "external",
        resolver: {
          resolve: async () => {
            throw new Error("not used");
          },
          requiresTickets: () => enrolled,
        },
      },
    });
    const beforeEnrollment = new MockSocket();
    await asInternals<WebSocketServerInternals>(server).attachSocket(
      beforeEnrollment,
      createDirectRequest("127.0.0.1"),
    );
    beforeEnrollment.emit("message", JSON.stringify(createHelloMessage("owner-cli")));
    await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(1));
    expect(beforeEnrollment.readyState).toBe(1);

    enrolled = true;
    server.refreshManagedAccessEnforcement();
    await vi.waitFor(() => expect(beforeEnrollment.readyState).toBe(3));

    const afterEnrollment = new MockSocket();
    await asInternals<WebSocketServerInternals>(server).attachSocket(
      afterEnrollment,
      createDirectRequest("127.0.0.1"),
    );
    afterEnrollment.emit("message", JSON.stringify(createHelloMessage("ticketless")));
    await vi.waitFor(() => expect(afterEnrollment.readyState).toBe(3));
    expect(sessionMock.instances).toHaveLength(1);
    await server.close();
  });

  test("external mode binds the Hub-resolved admission before returning server info", async () => {
    const resolver = vi.fn(async () => ({
      principalId: "member:user-1",
      permissions: ["daemon.read" as const, "workspace.read" as const],
      resourceMode: "projects" as const,
      projects: new Map<string, never>(),
      leaseId: "00000000-0000-4000-8000-000000000001",
      leaseExpiresAt: Date.now() + 60_000,
    }));
    const server = createServer({
      managedAccess: { mode: "external", resolver: { resolve: resolver } },
    });
    const socket = new MockSocket();

    await server.attachExternalSocket(
      socket,
      { transport: "relay" },
      undefined,
      createHelloMessage("managed-client", {
        accessTicket: "clisbot_dat_ticket",
      }),
    );

    expect(resolver).toHaveBeenCalledWith({
      accessTicket: "clisbot_dat_ticket",
      clientId: "managed-client",
      transport: "relay",
      peer: "external",
    });
    expect(sessionMock.instances).toHaveLength(1);
    expect(sessionMock.instances[0]?.args).toMatchObject({
      permissions: ["daemon.read", "workspace.read"],
      resourceAuthorization: {
        resourceMode: "projects",
        leaseId: "00000000-0000-4000-8000-000000000001",
        leaseExpiresAt: expect.any(Number),
      },
    });
    const serverInfo = parseServerInfoStatusPayload(
      parseSentEnvelope(socket.sent[0]).message?.payload,
    );
    expect(serverInfo?.features?.managedAccessTickets).toBe(true);
    expect(serverInfo?.features?.usageSetting).toBe(false);
    expect(serverInfo?.features?.usageSources).toBe(true);
    await server.close();
  });

  test.each([false, true])(
    "switching external to off requires new device admission without revoking Hub access (protected: %s)",
    async (protectedDevices) => {
      const resolve = vi.fn(async () => ({
        principalId: "member:user-1",
        permissions: ["workspace.read" as const],
        resourceMode: "daemon" as const,
        projects: new Map<string, never>(),
        leaseId: "transition-lease",
        leaseExpiresAt: Date.now() + 60_000,
      }));
      const server = createServer({
        ...(protectedDevices ? { auth: { deviceAuthority: createStub<DeviceAuthority>({}) } } : {}),
        managedAccess: { mode: "external", resolver: { resolve } },
      });
      const socket = new MockSocket();
      const closed = vi.fn();
      socket.on("close", closed);
      try {
        await server.attachExternalSocket(
          socket,
          { transport: "relay", encrypted: true },
          undefined,
          createHelloMessage("managed-client", {
            accessTicket: "valid-ticket",
          }),
        );
        expect(sessionMock.instances).toHaveLength(1);
        asInternals<WebSocketServerInternals>(server).applyManagedAccessMode("off");
        if (!protectedDevices) {
          expect(socket.readyState).toBe(1);
          expect(closed).not.toHaveBeenCalled();
          return;
        }

        expect(closed).toHaveBeenCalledWith(
          MANAGED_ACCESS_REBIND_CLOSE_CODE,
          "Daemon device credentials are now required",
        );
        await vi.waitFor(() => expect(sessionMock.instances[0]?.cleanup).toHaveBeenCalledOnce());
        const ticketOnly = new MockSocket();
        await server.attachExternalSocket(
          ticketOnly,
          { transport: "relay", encrypted: true },
          undefined,
          createHelloMessage("ticket-only", { accessTicket: "valid-ticket" }),
        );
        expect(ticketOnly.readyState).toBe(3);
        expect(resolve).toHaveBeenCalledOnce();
        expect(sessionMock.instances).toHaveLength(1);

        asInternals<WebSocketServerInternals>(server).applyManagedAccessMode("external");
        const admitted = new MockSocket();
        const revoked = vi.fn();
        admitted.on("close", revoked);
        await server.attachExternalSocket(
          admitted,
          { transport: "relay", encrypted: true },
          undefined,
          createHelloMessage("managed-client", { accessTicket: "new-ticket" }),
        );
        expect(admitted.readyState).toBe(1);
        expect(server.revokeManagedLeases(["transition-lease"])).toBe(1);
        expect(revoked).toHaveBeenCalledWith(4403, "Managed access lease revoked");
      } finally {
        await server.close();
      }
    },
  );

  test("switching external to off rejects a ticket hello whose resolver finishes afterward", async () => {
    const admission = {
      principalId: "member:user-1",
      permissions: ["workspace.read" as const],
      resourceMode: "daemon" as const,
      projects: new Map<string, never>(),
      leaseId: "late-lease",
      leaseExpiresAt: Date.now() + 60_000,
    };
    let finish!: (value: typeof admission) => void;
    const resolve = vi.fn(
      () =>
        new Promise<typeof admission>((done) => {
          finish = done;
        }),
    );
    const server = createServer({
      auth: { deviceAuthority: createStub<DeviceAuthority>({}) },
      managedAccess: { mode: "external", resolver: { resolve } },
    });
    const socket = new MockSocket();
    const attaching = server.attachExternalSocket(
      socket,
      { transport: "relay", encrypted: true },
      undefined,
      createHelloMessage("late-client", { accessTicket: "valid-ticket" }),
    );
    try {
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
      asInternals<WebSocketServerInternals>(server).applyManagedAccessMode("off");
      finish(admission);
      await attaching;
      expect(socket.readyState).toBe(3);
      expect(sessionMock.instances).toHaveLength(0);
    } finally {
      finish(admission);
      await attaching;
      await server.close();
    }
  });

  test.each([
    { kind: "password" as const, password: "correct-password" },
    { kind: "localCredential" as const, token: "local-token" },
  ])("$kind credentials do not bypass managed project admission", async (auth) => {
    const resolve = vi.fn(async () => ({
      principalId: "member:user-1",
      permissions: ["workspace.read" as const],
      resourceMode: "projects" as const,
      projects: new Map<string, never>(),
      leaseId: "00000000-0000-4000-8000-000000000001",
      leaseExpiresAt: Date.now() + 60_000,
    }));
    const server = createServer({
      auth: {
        password: "$2b$12$OLxyuuP9uLK30Uzc4wQX0O6liuU/Q1t5P2b0Ebf36mULvpVK3DRZW",
        localCredential: () => "local-token",
      },
      managedAccess: { mode: "external", resolver: { resolve } },
    });
    try {
      const withoutTicket = new MockSocket();
      await server.attachExternalSocket(withoutTicket, { transport: "relay" }, null, {
        ...createHelloMessage("without-ticket"),
        auth,
      });
      expect(withoutTicket.readyState).toBe(3);
      expect(sessionMock.instances).toHaveLength(0);
      expect(resolve).not.toHaveBeenCalled();

      const withTicket = new MockSocket();
      await server.attachExternalSocket(withTicket, { transport: "relay" }, null, {
        ...createHelloMessage("with-ticket", {
          accessTicket: "clisbot_dat_ticket",
        }),
        auth,
      });
      expect(sessionMock.instances).toHaveLength(1);
      expect(sessionMock.instances[0]?.args).toMatchObject({
        permissions: ["workspace.read"],
        resourceAuthorization: {
          resourceMode: "projects",
          leaseId: expect.any(String),
        },
      });
      expect(sentServerInfoEnvelopes(withTicket)).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  test("managed reconnect continues the session and proactive revocation closes it", async () => {
    let issue = 0;
    const resolver = vi.fn(async () => {
      issue += 1;
      return {
        principalId: "member:user-1",
        // The third ticket carries different authority, so leftover sockets are superseded.
        permissions: issue >= 3 ? ["workspace.write" as const] : ["workspace.read" as const],
        resourceMode: "projects" as const,
        projects: new Map<string, never>(),
        leaseId: `00000000-0000-4000-8000-${String(issue).padStart(12, "0")}`,
        leaseExpiresAt: Date.now() + 60_000,
      };
    });
    const server = createServer({
      managedAccess: { mode: "external", resolver: { resolve: resolver } },
    });
    const first = new MockSocket();
    const firstClose = vi.fn();
    first.on("close", firstClose);
    await server.attachExternalSocket(
      first,
      { transport: "relay" },
      undefined,
      createHelloMessage("managed-client", {
        accessTicket: "clisbot_dat_first",
      }),
    );
    await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(1));

    // A second live window with the same authority shares the session instead of closing the first.
    const window = new MockSocket();
    await server.attachExternalSocket(
      window,
      { transport: "relay" },
      undefined,
      createHelloMessage("managed-client", {
        accessTicket: "clisbot_dat_window",
      }),
    );
    expect(sessionMock.instances).toHaveLength(1);
    expect(first.readyState).not.toBe(3);
    window.close();

    const second = new MockSocket();
    await server.attachExternalSocket(
      second,
      { transport: "relay" },
      undefined,
      createHelloMessage("managed-client", {
        accessTicket: "clisbot_dat_second",
      }),
    );
    await vi.waitFor(() => expect(second.readyState).toBe(1));
    expect(sessionMock.instances).toHaveLength(1);
    expect(first.readyState).toBe(3);
    // The session continued; only the replaced socket closed. Not a revocation.
    expect(firstClose).toHaveBeenCalledWith(4409, "Session continued in another connection");
    expect(sessionMock.instances[0]?.cleanup).not.toHaveBeenCalled();
    expect(sessionMock.instances[0]?.replaceManagedAdmission).toHaveBeenCalled();

    expect(server.revokeManagedLeases(["00000000-0000-4000-8000-000000000003"])).toBe(1);
    await vi.waitFor(() => expect(second.readyState).toBe(3));
    expect(sessionMock.instances[0]?.cleanup).toHaveBeenCalledOnce();
    await server.close();
  });

  test("refreshes an active managed lease without minting another access ticket", async () => {
    vi.useFakeTimers();
    try {
      const leaseId = "00000000-0000-4000-8000-000000000010";
      const initialExpiry = Date.now() + 1_500;
      const refresh = vi.fn(async () => ({
        principalId: "member:user-1",
        permissions: ["workspace.read" as const],
        resourceMode: "projects" as const,
        projects: new Map<string, never>(),
        leaseId,
        leaseExpiresAt: Date.now() + 60_000,
      }));
      const server = createServer({
        managedAccess: {
          mode: "external",
          resolver: {
            resolve: async () => ({
              principalId: "member:user-1",
              permissions: ["workspace.read" as const],
              resourceMode: "projects" as const,
              projects: new Map<string, never>(),
              leaseId,
              leaseExpiresAt: initialExpiry,
            }),
            refresh,
          },
        },
      });
      const socket = new MockSocket();
      await server.attachExternalSocket(
        socket,
        { transport: "relay" },
        undefined,
        createHelloMessage("managed-client", {
          accessTicket: "clisbot_dat_ticket",
        }),
      );

      await vi.advanceTimersByTimeAsync(1_000);

      expect(refresh).toHaveBeenCalledOnce();
      expect(refresh).toHaveBeenCalledWith(leaseId);
      expect(sessionMock.instances[0]?.extendManagedLease).toHaveBeenCalledWith(
        leaseId,
        expect.any(Number),
      );
      expect(socket.readyState).toBe(1);
      await server.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([
    {
      name: "an unreachable Hub lets the lease lapse with a retryable close",
      failure: new Error("Hub request timed out"),
      code: 4503,
      advanceMs: 3_000,
    },
    {
      name: "a Hub that refuses the renewal revokes the lease at once",
      failure: Object.assign(new Error("Hub enrollment failed (403)"), {
        statusCode: 403,
      }),
      code: 4403,
      advanceMs: 1_000,
    },
  ])("$name", async ({ failure, code, advanceMs }) => {
    vi.useFakeTimers();
    try {
      const leaseId = "00000000-0000-4000-8000-000000000020";
      const admission = {
        principalId: "member:user-1",
        permissions: ["workspace.read" as const],
        resourceMode: "projects" as const,
        projects: new Map<string, never>(),
        leaseId,
        leaseExpiresAt: Date.now() + 1_500,
      };
      const server = createServer({
        managedAccess: {
          mode: "external",
          resolver: {
            resolve: async () => admission,
            refresh: vi.fn().mockRejectedValue(failure),
          },
        },
      });
      const socket = new MockSocket();
      const closed = vi.fn();
      socket.on("close", closed);
      await server.attachExternalSocket(
        socket,
        { transport: "relay" },
        undefined,
        createHelloMessage("managed-client", {
          accessTicket: "clisbot_dat_ticket",
        }),
      );

      await vi.advanceTimersByTimeAsync(advanceMs);

      expect(closed).toHaveBeenCalledTimes(1);
      expect(closed.mock.calls[0]?.[0]).toBe(code);
      await server.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test("asks the client to rebind when refreshed authority no longer matches", async () => {
    vi.useFakeTimers();
    try {
      const leaseId = "00000000-0000-4000-8000-000000000011";
      const reboundLeaseId = "00000000-0000-4000-8000-000000000012";
      let hellos = 0;
      const socketClose = vi.fn();
      const server = createServer({
        managedAccess: {
          mode: "external",
          resolver: {
            resolve: async () => {
              hellos += 1;
              return {
                principalId: "member:user-1",
                permissions:
                  hellos === 1 ? (["workspace.read"] as const) : (["workspace.write"] as const),
                resourceMode: "projects" as const,
                projects: new Map<string, never>(),
                leaseId: hellos === 1 ? leaseId : reboundLeaseId,
                leaseExpiresAt: Date.now() + (hellos === 1 ? 1_500 : 60_000),
              };
            },
            refresh: async () => ({
              principalId: "member:user-1",
              permissions: ["workspace.write" as const],
              resourceMode: "projects" as const,
              projects: new Map<string, never>(),
              leaseId,
              leaseExpiresAt: Date.now() + 60_000,
            }),
          },
        },
      });
      const socket = new MockSocket();
      socket.on("close", socketClose);
      await server.attachExternalSocket(
        socket,
        { transport: "relay" },
        undefined,
        createHelloMessage("managed-client", {
          accessTicket: "clisbot_dat_ticket",
        }),
      );

      await vi.advanceTimersByTimeAsync(1_000);

      expect(socket.readyState).toBe(3);
      expect(socketClose).toHaveBeenCalledWith(4410, "Session continued with updated admission");
      expect(sessionMock.instances[0]?.cleanup).not.toHaveBeenCalled();

      const rebound = new MockSocket();
      await server.attachExternalSocket(
        rebound,
        { transport: "relay" },
        undefined,
        createHelloMessage("managed-client", {
          accessTicket: "clisbot_dat_rebind",
        }),
      );

      expect(sessionMock.instances).toHaveLength(1);
      expect(rebound.readyState).toBe(1);
      expect(sessionMock.instances[0]?.replaceManagedAdmission).toHaveBeenCalled();
      expect(server.revokeManagedLeases([reboundLeaseId])).toBe(1);
      await vi.waitFor(() => expect(rebound.readyState).toBe(3));
      await server.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test("resumes a managed session after the last socket drops", async () => {
    let issue = 0;
    const server = createServer({
      managedAccess: {
        mode: "external",
        resolver: {
          resolve: async () => {
            issue += 1;
            return {
              principalId: "member:user-1",
              permissions: ["workspace.read" as const],
              resourceMode: "projects" as const,
              projects: new Map<string, never>(),
              leaseId: `00000000-0000-4000-8000-${String(issue).padStart(12, "0")}`,
              leaseExpiresAt: Date.now() + 60_000,
            };
          },
        },
      },
    });
    const first = new MockSocket();
    await server.attachExternalSocket(
      first,
      { transport: "relay" },
      undefined,
      createHelloMessage("managed-client", {
        accessTicket: "clisbot_dat_first",
      }),
    );
    expect(sessionMock.instances).toHaveLength(1);
    first.close();

    const second = new MockSocket();
    await server.attachExternalSocket(
      second,
      { transport: "relay" },
      undefined,
      createHelloMessage("managed-client", {
        accessTicket: "clisbot_dat_second",
      }),
    );
    expect(sessionMock.instances).toHaveLength(1);
    expect(second.readyState).toBe(1);
    expect(sessionMock.instances[0]?.cleanup).not.toHaveBeenCalled();
    expect(sessionMock.instances[0]?.replaceManagedAdmission).toHaveBeenCalled();
    await server.close();
  });

  test("accepts lease revocation only from the enrolled Hub service connection", async () => {
    const leaseId = "00000000-0000-4000-8000-000000000003";
    const server = createServer({
      managedAccess: {
        mode: "external",
        resolver: {
          resolve: async () => ({
            principalId: "member:user-1",
            permissions: ["workspace.read" as const],
            resourceMode: "projects" as const,
            projects: new Map<string, never>(),
            leaseId,
            leaseExpiresAt: Date.now() + 60_000,
          }),
        },
      },
    });
    const managed = new MockSocket();
    await server.attachExternalSocket(
      managed,
      { transport: "relay" },
      undefined,
      createHelloMessage("managed-client", {
        accessTicket: "clisbot_dat_ticket",
      }),
    );

    const hub = new MockSocket();
    await server.attachExternalSocket(
      hub,
      { transport: "hub", hubDaemonId: "daemon-1" },
      { principalId: "hub:daemon-1", permissions: ["hub.execute"] },
      createHelloMessage("hub:daemon-1"),
    );
    hub.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "managed_access.lease.revoke.request",
          requestId: "revoke-1",
          leaseIds: [leaseId],
        },
      }),
    );

    await vi.waitFor(() => expect(managed.readyState).toBe(3));
    expect(
      sentEnvelopes(hub).find(
        ({ message }) => message?.type === "managed_access.lease.revoke.response",
      )?.message?.payload,
    ).toEqual({ requestId: "revoke-1", revokedCount: 1 });

    const directOwner = new MockSocket();
    await asInternals<WebSocketServerInternals>(server).attachSocket(directOwner, undefined);
    directOwner.emit("message", JSON.stringify(createHelloMessage("owner-client")));
    await vi.waitFor(() => expect(sentServerInfoEnvelopes(directOwner)).toHaveLength(1));
    directOwner.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "managed_access.lease.revoke.request",
          requestId: "revoke-2",
          leaseIds: [leaseId],
        },
      }),
    );
    await vi.waitFor(() => {
      expect(rpcErrorPayload(directOwner)).toMatchObject({
        requestId: "revoke-2",
        code: "access_denied",
      });
    });
    await server.close();
  });

  test("passes hello capabilities through to the created session", async () => {
    const server = createServer();
    const socket = new MockSocket();

    await asInternals<WebSocketServerInternals>(server).attachSocket(socket, createDirectRequest());
    socket.emit(
      "message",
      JSON.stringify(
        createHelloMessage("client-capabilities", {
          capabilities: { [CLIENT_CAPS.reasoningMergeEnum]: true },
        }),
      ),
    );
    await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(1));
    const session = sessionMock.instances[0];
    expect(session.args.clientCapabilities).toEqual({
      [CLIENT_CAPS.reasoningMergeEnum]: true,
    });

    await server.close();
  });

  test("rejects sockets attached after shutdown begins", async () => {
    const server = createServer();
    const existingSocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: existingSocket,
      clientId: "existing-client",
    });

    const heldCleanup = holdSessionCleanup(sessionMock.instances[0]);
    const closePromise = server.close();

    const lateSocket = new MockSocket();
    try {
      await server.attachExternalSocket(lateSocket, { transport: "relay" });
      lateSocket.emit("message", JSON.stringify(createHelloMessage("late-client")));

      expect({
        readyState: lateSocket.readyState,
        sessionCount: sessionMock.instances.length,
      }).toEqual({
        readyState: 3,
        sessionCount: 1,
      });
    } finally {
      heldCleanup.finish();
      await closePromise;
    }
  });

  test("accepts plugin startup sessions while application sessions remain paused", async () => {
    const server = createServer({ startPaused: true });
    const applicationSocket = new MockSocket();
    await server.attachExternalSocket(applicationSocket, {
      transport: "relay",
    });
    expect(applicationSocket.readyState).toBe(3);

    const pluginSocket = new MockSocket();
    const attachment = await server.attachPluginSocket("startup", pluginSocket);
    pluginSocket.emit("message", JSON.stringify(createHelloMessage("plugin:startup")));
    await vi.waitFor(() => expect(sessionMock.instances).toHaveLength(1));

    server.beginAcceptingConnections();
    const readySocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: readySocket,
      clientId: "ready-client",
    });
    expect(sessionMock.instances).toHaveLength(2);

    pluginSocket.emit("close", 1000, "done");
    await attachment.closed;
    await server.close();
  });

  test("closes pending connection when hello timeout elapses", async () => {
    const server = createServer();

    const socket = new MockSocket();
    let closeCode: number | null = null;
    let closeReason = "";
    socket.on("close", (code: unknown, reason: unknown) => {
      closeCode = typeof code === "number" ? code : null;
      closeReason = typeof reason === "string" ? reason : "";
    });

    await asInternals<WebSocketServerInternals>(server).attachSocket(socket, createDirectRequest());
    await vi.advanceTimersByTimeAsync(15_000);

    expect(closeCode).toBe(4001);
    expect(closeReason).toBe("Hello timeout");
    expect(sessionMock.instances).toHaveLength(0);

    await server.close();
  });

  test("returns server_info when clientId reconnects with existing session", async () => {
    const server = createServer();
    const clientId = "cid-resume-flag";

    const firstSocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: firstSocket,
      clientId,
    });

    firstSocket.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(1_000);

    const secondSocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: secondSocket,
      clientId,
    });

    await server.close();
  });

  test("returns server_info for distinct clientIds", async () => {
    const server = createServer();

    const firstSocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: firstSocket,
      clientId: "cid-new-1",
    });

    const secondSocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: secondSocket,
      clientId: "cid-new-2",
    });
    expect(sessionMock.instances).toHaveLength(2);

    await server.close();
  });

  test("isolates resumable sessions by principal while sharing hello bootstrap", async () => {
    const server = createServer();
    const clientId = "shared-client-id";
    const ownerSocket = new MockSocket();
    const hubSocket = new MockSocket();

    const ownerInfo = await attachRelayAndHello({
      server,
      socket: ownerSocket,
      clientId,
    });
    await server.attachExternalSocket(
      hubSocket,
      { transport: "hub", hubDaemonId: "daemon-1" },
      { principalId: "hub:daemon-1", permissions: ["hub.execute"] },
    );
    hubSocket.emit("message", JSON.stringify(createHelloMessage(clientId)));
    await vi.waitFor(() => expect(hubSocket.sent.length).toBeGreaterThan(0));
    const hubEnvelope = parseSentEnvelope(hubSocket.sent[0]);
    const hubInfo = parseServerInfoStatusPayload(hubEnvelope.message?.payload);

    expect(sessionMock.instances).toHaveLength(2);
    expect(ownerInfo.permissions).toEqual(DAEMON_PERMISSIONS);
    expect(hubInfo?.permissions).toEqual(["hub.execute"]);
    await server.close();
  });

  test("rejects session messages before hello", async () => {
    const server = createServer();
    const socket = new MockSocket();
    let closeCode: number | null = null;
    let closeReason = "";
    socket.on("close", (code: unknown, reason: unknown) => {
      closeCode = typeof code === "number" ? code : null;
      closeReason = typeof reason === "string" ? reason : "";
    });

    await server.attachExternalSocket(socket, { transport: "relay" });
    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "ping",
        },
      }),
    );
    expect(closeCode).toBe(4002);
    expect(["Invalid hello", "Session message before hello"]).toContain(closeReason);
    expect(sessionMock.instances).toHaveLength(0);

    await server.close();
  });

  test("logs control RPCs with the socket identity", async () => {
    const logger = createLogger();
    const server = createServer({ logger });
    const socket = new MockSocket();

    await server.attachExternalSocket(socket, {
      transport: "relay",
      relayConnectionId: "relay-conn-1",
    });
    socket.emit("message", JSON.stringify(createHelloMessage("cid-control-log")));
    await vi.waitFor(() => expect(sentServerInfoEnvelopes(socket)).toHaveLength(1));
    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "shutdown_server_request",
          requestId: "shutdown-1",
        },
      }),
    );
    await Promise.resolve();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: expect.stringMatching(/^conn_/),
        transport: "relay",
        relayConnectionId: "relay-conn-1",
        clientId: "cid-control-log",
        sessionId: "mock-session-id",
        requestType: "shutdown_server_request",
        requestId: "shutdown-1",
        reason: "client_shutdown_rpc",
      }),
      "ws_control_rpc_received",
    );

    await server.close();
  });

  test("responds to top-level ping while provider diagnostic is still running", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-ping-during-provider-diagnostic",
    });

    const session = sessionMock.instances[0];
    const providerDiagnostic = holdNextSessionMessage(session);

    const sentBeforeDiagnostic = socket.sent.length;
    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "provider_diagnostic_request",
          provider: "grok",
          requestId: "slow-provider-diagnostic",
        },
      }),
    );
    await vi.waitFor(() => {
      expect(session.handleMessage).toHaveBeenCalledTimes(1);
    });

    socket.emit("message", JSON.stringify({ type: "ping" }));
    await Promise.resolve();

    expect(sentEnvelopes(socket).slice(sentBeforeDiagnostic)).toContainEqual({
      type: "pong",
    });

    providerDiagnostic.finish();
    await Promise.resolve();
    await server.close();
  });

  test("routes later session requests while provider diagnostic is still running", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-session-request-during-provider-diagnostic",
    });

    const session = sessionMock.instances[0];
    const providerDiagnostic = holdNextSessionMessage(session);

    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "provider_diagnostic_request",
          provider: "grok",
          requestId: "slow-provider-diagnostic",
        },
      }),
    );
    await vi.waitFor(() => {
      expect(session.handleMessage).toHaveBeenCalledTimes(1);
    });

    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "ping",
          requestId: "second-session-request",
          clientSentAt: Date.now(),
        },
      }),
    );
    await vi.waitFor(() => {
      expect(session.handleMessage).toHaveBeenCalledTimes(2);
    });

    providerDiagnostic.finish();
    await Promise.resolve();
    await server.close();
  });

  test("sends rpc_error when an async session request fails", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-session-request-failure",
    });

    const session = sessionMock.instances[0];
    session.handleMessage.mockRejectedValueOnce(new Error("handler exploded"));

    const sentBeforeRequest = socket.sent.length;
    socket.emit(
      "message",
      JSON.stringify({
        type: "session",
        message: {
          type: "provider_diagnostic_request",
          provider: "grok",
          requestId: "failing-provider-diagnostic",
        },
      }),
    );

    await vi.waitFor(() => {
      expect(sentEnvelopes(socket).slice(sentBeforeRequest)).toContainEqual({
        type: "session",
        message: {
          type: "rpc_error",
          payload: {
            requestId: "failing-provider-diagnostic",
            requestType: "provider_diagnostic_request",
            error: "Invalid message: handler exploded",
            code: "invalid_message",
          },
        },
      });
    });

    await server.close();
  });

  test("reuses direct session when same clientId reconnects within grace window", async () => {
    const server = createServer();
    const clientId = "cid-direct-reconnect";

    const socket1 = new MockSocket();
    await attachDirectAndHello({
      server,
      socket: socket1,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    socket1.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.cleanup).not.toHaveBeenCalled();

    const socket2 = new MockSocket();
    await attachDirectAndHello({
      server,
      socket: socket2,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(session.cleanup).not.toHaveBeenCalled();

    await server.close();
  });

  test("reuses one session when switching from direct to relay with the same clientId", async () => {
    const server = createServer();
    const clientId = "cid-switch-path";

    const directSocket = new MockSocket();
    await attachDirectAndHello({
      server,
      socket: directSocket,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    const relaySocket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: relaySocket,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);

    const { onMessage } = session.args;
    expect(onMessage).toBeTypeOf("function");
    if (typeof onMessage === "function") {
      onMessage({
        type: "status",
        payload: { status: "ok" },
      });
    }

    expect(directSocket.sent.length).toBeGreaterThan(0);
    expect(relaySocket.sent.length).toBeGreaterThan(0);

    directSocket.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.cleanup).not.toHaveBeenCalled();

    relaySocket.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(90_000);
    expect(session.cleanup).toHaveBeenCalledTimes(1);

    await server.close();
  });

  test("cleans up relay session when reconnect grace expires", async () => {
    const server = createServer();
    const clientId = "cid-relay-grace-expire";

    const socket1 = new MockSocket();
    await attachRelayAndHello({
      server,
      socket: socket1,
      clientId,
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    socket1.emit("close", 1006, "");
    await vi.advanceTimersByTimeAsync(90_000);
    expect(session.cleanup).toHaveBeenCalledTimes(1);

    await server.close();
  });

  test("advertises current features in initial server_info", async () => {
    const server = createServer();
    const socket = new MockSocket();

    const serverInfo = await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-stable-project-identity",
    });

    expect(serverInfo.features?.usageSetting).toBe(true);
    expect(serverInfo.features?.stableProjectIdentity).toBe(true);
    expect(serverInfo.features?.canonicalSubmittedPrompts).toBe(true);
    expect(serverInfo.features?.providersSnapshotCwd).toBe(true);
    expect(serverInfo.features?.hopliteProvider).toBe(false);
    expect(serverInfo.features?.fxProvider).toBe(false);
    expect(serverInfo.features?.pluginLogs).toBe(true);
    expect(serverInfo.features?.workspaceMarkUnread).toBe(true);
    expect(serverInfo.features?.["terminal-input-mode-replay"]).toBe(true);
    expect(serverInfo.features?.["terminal-size-ownership"]).toBe(true);
    expect(serverInfo.features?.["terminal-grapheme-widths"]).toBe(true);
    expect(serverInfo.features?.agentTurnIdentity).toBeUndefined();
    expect(serverInfo.permissions).toEqual(DAEMON_PERMISSIONS);
    await server.close();
  });

  test("includes voice capabilities in initial server_info when speech readiness exists", async () => {
    const speechReadiness = createReadySpeechReadinessSnapshot();
    const server = createServer({ speechReadiness });

    const socket = new MockSocket();
    const serverInfo = (await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-server-info-capabilities",
    })) as {
      version?: unknown;
      capabilities?: {
        voice?: {
          dictation?: { enabled?: unknown; reason?: unknown };
          voice?: { enabled?: unknown; reason?: unknown };
        };
      };
    };
    expect(serverInfo.version).toBe(TEST_DAEMON_VERSION);
    expect(serverInfo.capabilities?.voice?.dictation?.enabled).toBe(
      speechReadiness.dictation.enabled,
    );
    expect(serverInfo.capabilities?.voice?.dictation?.reason).toBe("");
    expect(serverInfo.capabilities?.voice?.voice?.enabled).toBe(
      speechReadiness.realtimeVoice.enabled,
    );
    expect(serverInfo.capabilities?.voice?.voice?.reason).toBe("");

    await server.close();
  });

  test("broadcasts updated server_info when capabilities change", async () => {
    const server = createServer();

    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-server-info-broadcast",
    });
    expect(sentServerInfoEnvelopes(socket)).toHaveLength(1);

    const speechReadiness = createReadySpeechReadinessSnapshot();
    server.publishSpeechReadiness(speechReadiness);
    expect(sentServerInfoEnvelopes(socket)).toHaveLength(2);

    const secondEnvelope = sentServerInfoEnvelopes(socket)[1];
    const secondPayload = parseServerInfoStatusPayload(secondEnvelope.message?.payload);
    expect(secondPayload?.capabilities?.voice?.dictation.enabled).toBe(true);
    expect(secondPayload?.capabilities?.voice?.voice.enabled).toBe(true);

    // Same readiness should not produce another server_info broadcast.
    server.publishSpeechReadiness(speechReadiness);
    expect(sentServerInfoEnvelopes(socket)).toHaveLength(2);

    await server.close();
  });

  test("includes temporary retry guidance while models are downloading", async () => {
    const server = createServer();
    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-server-info-download-guidance",
    });
    expect(sentServerInfoEnvelopes(socket)).toHaveLength(1);

    server.publishSpeechReadiness(createDownloadInProgressSpeechReadinessSnapshot());
    expect(sentServerInfoEnvelopes(socket)).toHaveLength(2);

    const envelope = sentServerInfoEnvelopes(socket)[1];
    const payload = parseServerInfoStatusPayload(envelope.message?.payload);
    expect(payload?.capabilities?.voice?.dictation.enabled).toBe(true);
    expect(payload?.capabilities?.voice?.voice.enabled).toBe(true);
    expect(payload?.capabilities?.voice?.dictation.reason).toContain("Try again in a few minutes.");
    expect(payload?.capabilities?.voice?.voice.reason).toContain("Try again in a few minutes.");

    await server.close();
  });

  test("routes inbound terminal frames to session.handleBinaryFrame", async () => {
    const server = createServer();

    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-binary-inbound",
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    socket.emit(
      "message",
      Buffer.from(
        encodeTerminalStreamFrame({
          opcode: TerminalStreamOpcode.Input,
          slot: 9,
          payload: new TextEncoder().encode("ls\r"),
        }),
      ),
    );
    expect(session.handleBinaryFrame).toHaveBeenCalledTimes(1);
    const { frame } = BinaryFrameSchema.parse(session.handleBinaryFrame.mock.calls[0]?.[0]);
    expect(frame.opcode).toBe(TerminalStreamOpcode.Input);
    expect(frame.slot).toBe(9);
    expect(new TextDecoder().decode(frame.payload)).toBe("ls\r");

    await server.close();
  });

  test("sends status error when async binary frame handling fails", async () => {
    const server = createServer();

    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-binary-inbound-failure",
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];
    session.handleBinaryFrame.mockRejectedValueOnce(new Error("binary exploded"));

    const sentBeforeFrame = socket.sent.length;
    socket.emit(
      "message",
      Buffer.from(
        encodeTerminalStreamFrame({
          opcode: TerminalStreamOpcode.Input,
          slot: 11,
          payload: new TextEncoder().encode("pwd\r"),
        }),
      ),
    );

    await vi.waitFor(() => {
      expect(sentEnvelopes(socket).slice(sentBeforeFrame)).toContainEqual({
        type: "session",
        message: {
          type: "status",
          payload: {
            status: "error",
            message: "Invalid message: binary exploded",
          },
        },
      });
    });

    await server.close();
  });

  test("sends outbound terminal frames from session over websocket", async () => {
    const server = createServer();

    const socket = new MockSocket();
    await attachRelayAndHello({
      server,
      socket,
      clientId: "cid-binary-outbound",
    });
    expect(sessionMock.instances).toHaveLength(1);
    const session = sessionMock.instances[0];

    const { onBinaryMessage } = session.args;
    expect(onBinaryMessage).toBeTypeOf("function");
    if (typeof onBinaryMessage === "function") {
      onBinaryMessage(new Uint8Array([TerminalStreamOpcode.Output, 12, 0x6f, 0x6b]));
    }

    const terminalFrames = sentTerminalFrames(socket);
    expect(terminalFrames).toHaveLength(1);
    const frame = terminalFrames[0];
    expect(frame.opcode).toBe(TerminalStreamOpcode.Output);
    expect(frame.slot).toBe(12);
    expect(new TextDecoder().decode(frame.payload ?? new Uint8Array())).toBe("ok");

    await server.close();
  });
});
