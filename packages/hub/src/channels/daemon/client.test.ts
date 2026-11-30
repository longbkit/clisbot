import { createDeferredCore } from "@clisbot/channels-core/shared/deferred";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { afterAll, beforeAll, describe, it, vi } from "vitest";
import {
  connectChannelDaemon,
  connectNoHostChannelDaemon,
  type DaemonConnection,
  type ChannelDaemonSocket,
} from "./client.js";
import { createProjectGitClient } from "./project-git.js";
import type { InboundMessage } from "../plane/types.js";
import type { AgentSnapshot } from "./types.js";
import { AgentRequestRefusedError } from "./agent-request-refusal.js";
import { DaemonSessionProtocol } from "./session-protocol.js";
import { ingressAttempt } from "../ingress/attempt.js";

describe("Project Git RPC contract", () => {
  function fixture(enabled = true) {
    const call = vi.fn(async (_type: string, payload: Record<string, unknown>) => ({
      requestId: "git",
      projectId: payload["projectId"],
      remote: payload["remote"],
      fetchedAt: "2026-10-12T07:00:00Z",
      branches: [],
      error: null,
    }));
    const socket = { serverInfo: { features: { projectGitCommands: enabled } }, call };
    const identify = vi.fn(async (_type, payload, _source) => ({ ...payload, operationId: "op" }));
    const client = createProjectGitClient(socket as unknown as ChannelDaemonSocket, identify);
    return { client, call, identify };
  }
  it("requires capability before sending a Git request", async () => {
    const f = fixture(false);
    await assert.rejects(f.client.listGitBranches("prj_a"), /Update this Host/);
    assert.equal(f.call.mock.calls.length, 0);
  });
  it("rejects discovery responses for a different Project", async () => {
    const f = fixture();
    f.call.mockImplementationOnce(async () => ({
      requestId: "git",
      projectId: "prj_b",
      remote: undefined,
      fetchedAt: "2026-10-12T07:00:00Z",
      branches: [],
      error: null,
    }));
    await assert.rejects(f.client.listGitBranches("prj_a"), /different Project/);
  });
  it("identifies fetch with the originating message and exact Project and remote", async () => {
    const f = fixture();
    const source = { channel: "slack", senderIdentity: "owner" } as InboundMessage;
    assert.equal(
      await f.client.fetchGitRemote("prj_a", "upstream", source),
      "2026-10-12T07:00:00Z",
    );
    assert.deepEqual(f.identify.mock.calls[0], [
      "project.git.fetch.request",
      {
        projectId: "prj_a",
        remote: "upstream",
      },
      source,
    ]);
    assert.deepEqual(f.call.mock.calls[0], [
      "project.git.fetch.request",
      {
        projectId: "prj_a",
        remote: "upstream",
        operationId: "op",
      },
      45_000,
    ]);
  });
});

describe("expired ingress RPC boundary", () => {
  it("blocks a late continuation without blocking another dispatch", async () => {
    const written: string[] = [];
    const protocol = new DaemonSessionProtocol({
      write: async (frame) => {
        written.push(frame);
      },
    });
    const attempt = new AbortController();
    const gate = createDeferredCore<void>();
    const expired = new Error("dispatch expired");
    const late = ingressAttempt.run(attempt.signal, async () => {
      await gate.promise;
      await assert.rejects(protocol.call("create_agent_request", {}), expired);
      await assert.rejects(protocol.send({ type: "send_agent_message_request" }), expired);
    });
    attempt.abort(expired);
    gate.resolve();
    await late;
    assert.deepEqual(written, []);
    await ingressAttempt.run(new AbortController().signal, () =>
      protocol.send({ type: "healthy" }),
    );
    assert.equal(written.length, 1);
  });
});

// A minimal fake daemon speaking the stock local-client wire: hello ->
// server_info, then the four trusted-client RPCs plus the selective timeline
// subscription. It records every inbound session message so the tests can assert
// the exact frames the channel control plane sends.

interface RecordedMessage {
  type: string;
  [key: string]: unknown;
}

class FakeDaemon {
  readonly server: Server;
  readonly wss: WebSocketServer;
  readonly messages: RecordedMessage[] = [];
  /** Every `hello` frame received, in order (one per (re)connect). */
  readonly hellos: RecordedMessage[] = [];
  clients: Set<import("ws").WebSocket>;
  port = 0;
  channelFileRead = true;
  /** Advertise `channelFileWrite`; written files land in `hostFiles`, keyed by Host path. */
  channelFileWrite = false;
  /** Answer every `channel.file.write.request` with `rpc_error`, as a Host that refuses it. */
  refuseFileWrites = false;
  readonly hostFiles = new Map<string, Buffer>();
  private readonly partFiles = new Map<string, Buffer>();
  agentProjectId: string | null = "project-channel";
  /** Advertise the Host input queue, whose strict Steer needs the running turn named. */
  hostInputQueue = false;
  /** Merged into the `fetch_agent_request` snapshot. */
  agentState: Record<string, unknown> = {};
  /** Refusals answered to the next sends, in order; an exhausted list accepts. */
  sendRefusals: string[] = [];

  constructor() {
    this.wss = new WebSocketServer({ noServer: true });
    this.clients = new Set();
    this.server = createServer();
    this.server.on("upgrade", (request, socket, head) => {
      this.wss.handleUpgrade(request, socket, head, (client) => {
        this.clients.add(client);
        client.on("close", () => this.clients.delete(client));
        client.on("message", (data) => this.onMessage(client, data.toString()));
      });
    });
  }

  listen(port: number): Promise<void> {
    return new Promise((resolve) => {
      this.server.listen(port, "127.0.0.1", () => {
        this.port = (this.server.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  close(): Promise<void> {
    for (const client of this.clients) client.terminate();
    return new Promise((resolve) => {
      this.wss.close(() => this.server.close(() => resolve()));
    });
  }

  /** Push a daemon-originated session frame to every connected client
   * (`agent_stream` / `agent_update` are the stock wire's push channels). */
  push(message: Record<string, unknown>): void {
    for (const client of this.clients) {
      client.send(JSON.stringify({ type: "session", message }));
    }
  }

  /** Force every live client to reconnect (drop the socket). */
  dropClients(): void {
    for (const client of this.clients) client.terminate();
  }

  private onMessage(client: import("ws").WebSocket, raw: string): void {
    const frame = JSON.parse(raw) as { type: string; [key: string]: unknown };
    if (frame.type === "hello") {
      this.hellos.push(frame as RecordedMessage);
      client.send(
        JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: "fake",
              features: {
                agentForkContext: true,
                branchSuggestionPaging: true,
                agentConfigApply: true,
                channelFileRead: this.channelFileRead,
                ...(this.channelFileWrite ? { channelFileWrite: true } : {}),
                ...(this.hostInputQueue ? { hostInputQueue: true } : {}),
              },
            },
          },
        }),
      );
      return;
    }
    if (frame.type === "ping") {
      client.send(JSON.stringify({ type: "pong" }));
      return;
    }
    if (frame.type !== "session" || typeof frame["message"] !== "object") return;
    const message = frame["message"] as RecordedMessage;
    this.messages.push(message);
    this.respond(client, message);
  }

  /** The Host's side of `channel.file.write.request`: its own filesystem, not the Hub's. */
  private writeHostFile(message: RecordedMessage): Record<string, unknown> {
    const fileId = String(message["fileId"]);
    const before = message["offset"] === 0 ? Buffer.alloc(0) : this.partFiles.get(fileId)!;
    const bytes = Buffer.concat([before, Buffer.from(String(message["data"]), "base64")]);
    if (bytes.length < Number(message["size"])) {
      this.partFiles.set(fileId, bytes);
      return { receivedBytes: bytes.length, path: null };
    }
    const path = `/host-home/uploads/channel/${fileId}/${String(message["fileName"])}`;
    this.hostFiles.set(path, bytes);
    return { receivedBytes: bytes.length, path };
  }

  /** The error a send is declined with; `undefined` accepts it. */
  private sendRefusal(message: RecordedMessage): string | undefined {
    const queued = this.sendRefusals.shift();
    if (queued !== undefined) return queued;
    const text = String(message["text"]);
    if (text === "decline-me") return "agent message rejected";
    return text.startsWith("agent_request_") ? text : undefined;
  }

  private respond(client: import("ws").WebSocket, message: RecordedMessage): void {
    const catalog: Record<string, Record<string, unknown>> = {
      fetch_agent_request: {
        agent: { id: "agent-1", workspaceId: "workspace-channel", ...this.agentState },
        project: { projectKey: this.agentProjectId },
        error: null,
      },
      ...(message.type === "channel.file.write.request" && !this.refuseFileWrites
        ? { "channel.file.write.request": this.writeHostFile(message) }
        : {}),
      "channel.file.read.request": {
        data: Buffer.from(message["offset"] === 0 ? "first" : "second").toString("base64"),
        size: 11,
        version: "file-version",
      },
      list_available_providers_request: { providers: [{ provider: "codex", available: true }] },
      list_provider_models_request: {
        models: [{ provider: "codex", id: "model", label: "Model" }],
      },
      list_provider_modes_request: { modes: [{ id: "default", label: "Default" }] },
      get_daemon_config_request: {
        config: { agentProfiles: [{ id: "preset", name: "Preset", provider: "codex" }] },
      },
      fetch_workspaces_request: asWorkspacePage(message),
      "project.list.request": {
        projects: [
          {
            projectId: "project-channel",
            projectDisplayName: "Channel",
            projectRootPath: "/repo",
            projectKind: "git",
          },
        ],
      },
      branch_suggestions_request: branchSuggestionPayload(message),
      list_commands_request: {
        commands: [{ name: "review", description: "Review", argumentHint: "", kind: "skill" }],
      },
      "workspace.create.request":
        (message["source"] as { path?: string } | undefined)?.path === "/missing"
          ? { workspace: null, setupTerminalId: null, error: "Directory not found: /missing" }
          : { workspace: { id: "workspace-created" }, setupTerminalId: null, error: null },
      "agent.fork_context.request": {
        attachment: {
          type: "text",
          mimeType: "text/plain",
          contextKind: "chat_history",
          text: "Transcript",
        },
        itemCount: 3,
      },
    };
    const payload =
      catalog[message.type] ??
      (/^(set_agent_(model|thinking|mode)_request|agent\.config\.apply\.request)$/u.test(
        message.type,
      )
        ? {
            accepted: message["agentId"] !== "rejected",
            error: message["agentId"] === "rejected" ? "Config denied" : null,
          }
        : undefined);
    if (payload !== undefined) {
      client.send(
        JSON.stringify({
          type: "session",
          message: {
            type: "test_response",
            payload: { ...payload, requestId: message["requestId"] },
          },
        }),
      );
      return;
    }
    switch (message["type"]) {
      case "create_agent_request": {
        client.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "agent_created",
                requestId: message["requestId"],
                agentId: "agent-1",
                agent: {
                  id: "agent-1",
                  provider: "codex",
                  status: "initializing",
                  workspaceId: "workspace-channel",
                  currentModeId: "full-access",
                  model: null,
                  thinkingOptionId: null,
                  features: [{ id: "auto_accept", type: "toggle", value: true }],
                  lastUsage: { contextWindowUsedTokens: 123, contextWindowMaxTokens: 1000 },
                },
              },
            },
          }),
        );
        return;
      }
      case "send_agent_message_request": {
        if (message["text"] === "fail-me") {
          client.send(
            JSON.stringify({
              type: "session",
              message: {
                type: "rpc_error",
                payload: {
                  requestId: message["requestId"],
                  error: "fake daemon: agent not found",
                },
              },
            }),
          );
          return;
        }
        const refusal = this.sendRefusal(message);
        if (refusal !== undefined) {
          client.send(
            JSON.stringify({
              type: "session",
              message: {
                type: "send_agent_message_response",
                payload: {
                  requestId: message["requestId"],
                  agentId: "agent-1",
                  accepted: false,
                  error: refusal,
                },
              },
            }),
          );
          return;
        }
        client.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "send_agent_message_response",
              payload: {
                requestId: message["requestId"],
                agentId: "agent-1",
                accepted: true,
              },
            },
          }),
        );
        return;
      }
      case "cancel_agent_request": {
        client.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "cancel_agent_response",
              payload: {
                requestId: message["requestId"],
                agentId: message["agentId"],
                agent: null,
                error: null,
              },
            },
          }),
        );
        return;
      }
      case "agent_permission_response": {
        client.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "agent_stream",
              payload: {
                agentId: "agent-1",
                timestamp: "2026-08-25T00:00:00Z",
                event: {
                  type: "permission_resolved",
                  provider: "codex",
                  requestId: message["requestId"],
                  resolution: { behavior: "allow" },
                },
              },
            },
          }),
        );
        return;
      }
      case "fetch_agents_request": {
        const page = message["page"] as { cursor?: string } | undefined;
        if (page?.cursor === "page-2") {
          client.send(
            JSON.stringify({
              type: "session",
              message: {
                type: "fetch_agents_response",
                payload: {
                  requestId: message["requestId"],
                  entries: [{ agent: { id: "agent-3", provider: "codex", status: "running" } }],
                  pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
                },
              },
            }),
          );
          return;
        }
        client.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "fetch_agents_response",
              payload: {
                requestId: message["requestId"],
                entries: [
                  {
                    project: { projectKey: "project-channel" },
                    agent: {
                      id: "agent-1",
                      projectId: "untrusted-snapshot-field",
                      provider: "codex",
                      status: "idle",
                      workspaceId: "workspace-channel",
                      currentModeId: "full-access",
                      model: null,
                      thinkingOptionId: "requested",
                      effectiveThinkingOptionId: "high",
                      features: [{ id: "auto_accept", type: "toggle", value: true }],
                      lastUsage: { contextWindowUsedTokens: 123, contextWindowMaxTokens: 1000 },
                    },
                  },
                  {
                    agent: {
                      id: "agent-2",
                      provider: "claude",
                      status: "closed",
                    },
                  },
                ],
                pageInfo: { nextCursor: "page-2", prevCursor: null, hasMore: true },
              },
            },
          }),
        );
        return;
      }
      case "agent.timeline.set_subscription.request": {
        client.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "agent.timeline.set_subscription.response",
              payload: {
                agentIds: message["agentIds"],
                requestId: message["requestId"],
              },
            },
          }),
        );
        return;
      }
      default: {
        client.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "rpc_error",
              payload: {
                requestId: message["requestId"],
                error: `fake daemon: unhandled ${String(message["type"])}`,
              },
            },
          }),
        );
      }
    }
  }
}

// Fire-and-forget frames have no correlated reply, so awaiting the client's
// write does not mean the fake has processed the frame yet (independent
// event-loop ticks). Poll the recorded frames until one of the given type
// arrives.
async function waitForMessage(daemon: FakeDaemon, type: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!daemon.messages.some((message) => message["type"] === type)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${type}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// Push frames reach the callbacks on their own event-loop ticks: poll the
// recorded array until it carries the expected number of invocations.
async function waitForCount(items: readonly unknown[], count: number): Promise<void> {
  const deadline = Date.now() + 5000;
  while (items.length < count) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${items.length}/${count} callbacks`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Only its presence matters here: it makes the send carry its message id. */
const channelSource = {} as InboundMessage;

describe("a channel Steer on a Host with the input queue", () => {
  let daemon: FakeDaemon;
  let client: DaemonConnection;
  const source = channelSource;

  beforeAll(async () => {
    daemon = new FakeDaemon();
    daemon.hostInputQueue = true;
    await daemon.listen(0);
    client = connectChannelDaemon({ host: `127.0.0.1:${daemon.port}`, rpcTimeoutMs: 5000 });
    await client.waitForConnected(5000);
  });

  afterAll(async () => {
    client.stop();
    await daemon.close();
  });

  function sends(): RecordedMessage[] {
    return daemon.messages.filter((message) => message.type === "send_agent_message_request");
  }

  function running(turnId: string | null): void {
    daemon.agentState = {
      status: "running",
      activeTurn: turnId === null ? null : { turnId, startedAt: null },
    };
  }

  it("names the running turn, so a follow-up steers it instead of being refused", async () => {
    running("turn-a");
    await client.sendAgentMessage("agent-1", "also check the logs", {
      steer: true,
      source,
      messageId: "msg-running",
    });
    assert.equal(sends().at(-1)?.["expectedTurnId"], "turn-a");
    assert.equal(sends().at(-1)?.["activeTurnBehavior"], "steer");
  });

  it("names no turn when the agent is idle, so the Steer starts one", async () => {
    daemon.agentState = { status: "idle", activeTurn: null };
    await client.sendAgentMessage("agent-1", "start here", { source, messageId: "msg-idle" });
    assert.equal("expectedTurnId" in sends().at(-1)!, false);
  });

  it("does not send while the running turn has no id yet, leaving the retry to the ingress", async () => {
    running(null);
    const before = sends().length;
    await assert.rejects(
      client.sendAgentMessage("agent-1", "too early", { source, messageId: "msg-early" }),
      /cannot be named yet/,
    );
    assert.equal(sends().length, before, "a refused attempt would hold the receipt on old Hosts");
  });

  it("retries with the turn the first attempt named, so a delivered message replays as delivered", async () => {
    running("turn-a");
    daemon.sendRefusals = ["agent_request_outcome_unknown"];
    await assert.rejects(
      client.sendAgentMessage("agent-1", "same message", { source, messageId: "msg-lost" }),
      AgentRequestRefusedError,
    );
    running("turn-b");
    await client.sendAgentMessage("agent-1", "same message", { source, messageId: "msg-lost" });
    assert.deepEqual(
      sends()
        .slice(-2)
        .map((frame) => frame["expectedTurnId"]),
      ["turn-a", "turn-a"],
    );
  });

  it("keeps naming no turn on retry when the first attempt started the turn now running", async () => {
    daemon.agentState = { status: "idle", activeTurn: null };
    daemon.sendRefusals = ["dispatch timed out"];
    await assert.rejects(
      client.sendAgentMessage("agent-1", "first prompt", { source, messageId: "msg-started" }),
      /dispatch timed out/,
    );
    running("turn-started-by-it");
    await client.sendAgentMessage("agent-1", "first prompt", { source, messageId: "msg-started" });
    assert.equal("expectedTurnId" in sends().at(-1)!, false);
  });

  it("reads the turn again after the Host refused the Steer before the agent saw it", async () => {
    running("turn-a");
    daemon.sendRefusals = ["Active turn changed before steering could be delivered"];
    await assert.rejects(
      client.sendAgentMessage("agent-1", "late", { source, messageId: "msg-ended" }),
      /Active turn changed/,
    );
    daemon.agentState = { status: "idle", activeTurn: null };
    await client.sendAgentMessage("agent-1", "late", { source, messageId: "msg-ended" });
    assert.equal(sends().at(-2)?.["expectedTurnId"], "turn-a");
    assert.equal("expectedTurnId" in sends().at(-1)!, false);
  });

  it("names no turn for an interrupt", async () => {
    running("turn-a");
    await client.sendAgentMessage("agent-1", "stop", {
      steer: false,
      source,
      messageId: "msg-int",
    });
    assert.equal(sends().at(-1)?.["activeTurnBehavior"], "interrupt");
    assert.equal("expectedTurnId" in sends().at(-1)!, false);
  });
});

describe("a channel attachment the Hub downloaded, sent to a Host on another machine", () => {
  let downloads: string;
  let hubHome: string;

  beforeAll(async () => {
    hubHome = await mkdtemp(join(tmpdir(), "hub-inbound-files-"));
    downloads = join(hubHome, "channels", "org", "slack", "sale-clisbot", "downloads");
    await mkdir(downloads, { recursive: true });
  });

  afterAll(async () => {
    await rm(hubHome, { recursive: true, force: true });
  });

  async function hostWith(channelFileWrite: boolean) {
    const daemon = new FakeDaemon();
    daemon.channelFileWrite = channelFileWrite;
    await daemon.listen(0);
    const client = connectChannelDaemon({
      host: `127.0.0.1:${daemon.port}`,
      rpcTimeoutMs: 5000,
      inboundFilesDir: downloads,
    });
    await client.waitForConnected(5000);
    const sent = () =>
      daemon.messages
        .filter((message) => message.type === "send_agent_message_request")
        .map((message) => String(message["text"]));
    return { daemon, client, sent };
  }

  /** What the Slack vertical folds into the message for one downloaded file. */
  async function downloaded(name: string, bytes: Buffer) {
    const hubPath = join(downloads, `1764212400-1-${name}`);
    await writeFile(hubPath, bytes);
    const manifest = `[Attached files]\n1. ${name} (document, ${bytes.length} bytes) → ${hubPath}`;
    return { hubPath, text: `please compare these\n\n${manifest}` };
  }

  it("writes the file to the Host and names the Host's copy, never the Hub path", async () => {
    // Production: the agent was given /var/lib/ai-cowork/channels/<org>/slack/.../downloads/...,
    // a path on the Hub's volume that does not exist on the Host.
    const { daemon, client, sent } = await hostWith(true);
    try {
      const csv = Buffer.alloc(700 * 1024, "a,b,c\n");
      const { hubPath, text } = await downloaded("PUS_25.11.csv", csv);
      await client.sendAgentMessage("agent-1", text, {
        steer: true,
        source: channelSource,
        messageId: "msg-file",
      });
      const prompt = sent().at(-1)!;
      assert.equal(prompt.includes(hubPath), false);
      const [hostPath, bytes] = [...daemon.hostFiles].at(-1)!;
      assert.ok(prompt.includes(`(document, ${csv.length} bytes) → ${hostPath}`));
      assert.deepEqual(bytes, csv, "the Host has the whole file");
      const writes = daemon.messages.filter((m) => m.type === "channel.file.write.request");
      assert.deepEqual(
        writes.map((m) => m["offset"]),
        [0, 512 * 1024],
      );

      // A retried send is the same request: the same Host path, so the receipt matches.
      await client.sendAgentMessage("agent-1", text, {
        steer: true,
        source: channelSource,
        messageId: "msg-file",
      });
      assert.equal(sent().at(-1), prompt);
    } finally {
      client.stop();
      await daemon.close();
    }
  });

  it("still sends the prompt, saying why, when the Host refuses the file", async () => {
    const { daemon, client, sent } = await hostWith(true);
    daemon.refuseFileWrites = true;
    try {
      const { hubPath, text } = await downloaded("refused.csv", Buffer.from("a\n"));
      await client.sendAgentMessage("agent-1", text, {
        steer: true,
        source: channelSource,
        messageId: "msg-refused-file",
      });
      const prompt = sent().at(-1)!;
      assert.equal(prompt.includes(hubPath), false);
      assert.match(
        prompt,
        /1\. refused\.csv \(document, 2 bytes\) — not sent: the machine that runs this agent could not save it \(fake daemon: unhandled channel\.file\.write\.request\)/,
      );
    } finally {
      client.stop();
      await daemon.close();
    }
  });

  it("says the Host must be updated, instead of a Hub path, when it cannot receive files", async () => {
    const { daemon, client, sent } = await hostWith(false);
    try {
      const { hubPath, text } = await downloaded("25.11.csv", Buffer.from("a,b\n1,2\n"));
      await client.sendAgentMessage("agent-1", text, {
        steer: true,
        source: channelSource,
        messageId: "msg-file",
      });
      const prompt = sent().at(-1)!;
      assert.equal(prompt.includes(hubPath), false);
      assert.match(prompt, /1\. 25\.11\.csv \(document, 8 bytes\) — not sent: update Clisbot/);
      assert.equal(
        daemon.messages.some((m) => m.type === "channel.file.write.request"),
        false,
      );
    } finally {
      client.stop();
      await daemon.close();
    }
  });
});

describe("an account with no Route", () => {
  it("dials nothing and fails every call at once as a Host that is away", async () => {
    const daemon = connectNoHostChannelDaemon();
    await assert.rejects(daemon.waitForConnected(50), /host_not_connected/u);
    await assert.rejects(daemon.listAgents(), /host_not_connected/u);
    assert.equal(daemon.getServerInfo(), undefined);
    daemon.stop();
  });
});

describe("channel trusted-client daemon connection", () => {
  let daemon: FakeDaemon;
  let client: DaemonConnection;

  beforeAll(async () => {
    daemon = new FakeDaemon();
    await daemon.listen(0);
    client = connectChannelDaemon({
      host: `127.0.0.1:${daemon.port}`,
      rpcTimeoutMs: 5000,
    });
    await client.waitForConnected(5000);
  });

  afterAll(async () => {
    client.stop();
    await daemon.close();
  });

  it("reads Host file chunks over the wire without a cwd or Project boundary", async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of client.readChannelFile!({
      agentId: "agent-1",
      capabilityHash: "a".repeat(64),
      path: "/host/generated.png",
      maxBytes: 100,
    }))
      chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), "firstsecond");
    const requests = daemon.messages.filter((m) => m.type === "channel.file.read.request");
    assert.equal(requests.length, 2);
    assert.equal(requests[1]?.["offset"], 5);
    assert.equal(requests[1]?.["version"], "file-version");
    assert.equal(requests[0]?.["cwd"], undefined);
  });

  it("asks for a Host update before calling an unsupported file RPC", async () => {
    const old = new FakeDaemon();
    old.channelFileRead = false;
    await old.listen(0);
    const connection = connectChannelDaemon({ host: `127.0.0.1:${old.port}` });
    try {
      await connection.waitForConnected();
      await assert.rejects(async () => {
        const chunks = [];
        for await (const chunk of connection.readChannelFile!({
          agentId: "a",
          capabilityHash: "a".repeat(64),
          path: "/file",
          maxBytes: 10,
        }))
          chunks.push(chunk);
      }, /Update this Host/);
      assert.equal(
        old.messages.some((m) => m.type === "channel.file.read.request"),
        false,
      );
    } finally {
      connection.stop();
      await old.close();
    }
  });

  it("creates an agent via the trusted create_agent_request", async () => {
    const result = await client.createAgent(
      {
        provider: "codex",
        cwd: "/tmp/work",
        projectId: "project-channel",
        worktree: {
          mode: "branch-off",
          newBranch: "channel/customer-request",
          base: "main",
        },
      },
      { title: "channel-worker", labels: { "clisbot.channel-execution-id": "execution-1" } },
    );
    assert.equal(result.agentId, "agent-1");
    assert.equal(result.agent.id, "agent-1");
    const frame = daemon.messages.find((message) => message["type"] === "create_agent_request");
    assert.ok(frame !== undefined, "create_agent_request was not sent");
    const config = frame["config"] as Record<string, unknown>;
    assert.equal(config["provider"], "codex");
    assert.equal(config["cwd"], "/tmp/work");
    assert.equal(config["title"], "channel-worker");
    assert.deepEqual(frame["labels"], { "clisbot.channel-execution-id": "execution-1" });
    assert.equal(config["labels"], undefined);
    assert.equal(config["projectId"], undefined);
    assert.equal(config["worktree"], undefined);
    assert.equal(frame["projectId"], "project-channel");
    assert.deepEqual(frame["worktree"], {
      mode: "branch-off",
      newBranch: "channel/customer-request",
      base: "main",
    });
  });

  it("steers the bound session by default", async () => {
    await client.sendAgentMessage("agent-1", "continue with step two");
    const frame = daemon.messages.find(
      (message) => message["type"] === "send_agent_message_request",
    );
    assert.ok(frame !== undefined, "send_agent_message_request was not sent");
    assert.equal(frame["agentId"], "agent-1");
    assert.equal(frame["text"], "continue with step two");
    assert.equal(frame["activeTurnBehavior"], "steer");
  });

  it("names no turn and reads no snapshot on a Host without the input queue", async () => {
    daemon.agentState = { status: "running", activeTurn: { turnId: "turn-a", startedAt: null } };
    const fetches = daemon.messages.filter((m) => m.type === "fetch_agent_request").length;
    try {
      await client.sendAgentMessage("agent-1", "mid-turn on an older Host", {
        source: channelSource,
        messageId: "msg-old-host",
      });
    } finally {
      daemon.agentState = {};
    }
    const frame = daemon.messages.findLast((m) => m.type === "send_agent_message_request");
    assert.equal(frame?.["activeTurnBehavior"], "steer");
    assert.equal(frame !== undefined && "expectedTurnId" in frame, false);
    assert.equal(daemon.messages.filter((m) => m.type === "fetch_agent_request").length, fetches);
  });

  it("interrupts when steering is disabled", async () => {
    await client.sendAgentMessage("agent-1", "stop and redo", { steer: false });
    const frames = daemon.messages.filter(
      (message) => message["type"] === "send_agent_message_request",
    );
    assert.equal(frames.at(-1)?.["activeTurnBehavior"], "interrupt");
  });

  it("cancels an active turn without sending a replacement prompt", async () => {
    const before = daemon.messages.filter(
      (message) => message["type"] === "send_agent_message_request",
    ).length;
    await client.cancelAgent("agent-1");
    const frame = daemon.messages.find((message) => message["type"] === "cancel_agent_request");
    assert.equal(frame?.["agentId"], "agent-1");
    assert.equal(
      daemon.messages.filter((message) => message["type"] === "send_agent_message_request").length,
      before,
    );
  });

  it("answers a pending permission via the trusted agent_permission_response", async () => {
    await client.respondToAgentPermission("agent-1", "perm-1", {
      behavior: "allow",
      updatedPermissions: [{ rules: ["Bash(npm:*)"] }],
    });
    await waitForMessage(daemon, "agent_permission_response");
    const frame = daemon.messages.find(
      (message) => message["type"] === "agent_permission_response",
    );
    assert.ok(frame !== undefined, "agent_permission_response was not sent");
    const response = frame["response"] as Record<string, unknown>;
    assert.equal(response["behavior"], "allow");
    assert.deepEqual(response["updatedPermissions"], [{ rules: ["Bash(npm:*)"] }]);
  });

  it("lists agents through fetch_agents_request, across pages", async () => {
    const agents = await client.listAgents();
    assert.deepEqual(
      agents.map((agent) => agent.id),
      ["agent-1", "agent-2", "agent-3"],
    );
    assert.equal(agents[0]?.projectId, "project-channel");
    assert.equal(agents[1]?.projectId, undefined);
  });

  it("resolves the exact Agent Workspace's Project from separate wire placement, failing closed without it", async () => {
    const created = await client.createAgent({ provider: "codex", cwd: "/repo" });
    assert.equal(created.agent.projectId, undefined, "raw snapshots do not carry a Project");
    const project = await client.getAgentProject!({ ...created.agent, projectId: "spoofed" });
    assert.equal(project?.projectId, "project-channel");
    assert.equal(project?.projectRootPath, "/repo");
    assert.equal(
      await client.getAgentProject!({ ...created.agent, workspaceId: "other" }),
      undefined,
    );
    assert.equal(await client.getAgentProject!({ ...created.agent, id: "other" }), undefined);
    daemon.agentProjectId = null;
    try {
      assert.equal(await client.getAgentProject!(created.agent), undefined);
    } finally {
      daemon.agentProjectId = "project-channel";
    }
  });

  it("sets the selective timeline subscription", async () => {
    await client.setTimelineSubscription(["agent-1"]);
    const frame = daemon.messages.find(
      (message) => message["type"] === "agent.timeline.set_subscription.request",
    );
    assert.ok(frame !== undefined, "subscription request was not sent");
    assert.deepEqual(frame["agentIds"], ["agent-1"]);
  });

  it("surfaces rpc_error as a rejected promise", async () => {
    await assert.rejects(client.sendAgentMessage("agent-missing", "fail-me"), /agent not found/);
  });

  it("rejects when the daemon declines the message", async () => {
    await assert.rejects(
      client.sendAgentMessage("agent-missing", "decline-me"),
      /agent message rejected/,
    );
  });

  it("names the daemon's receipt refusals so the ingress can stop replaying them", async () => {
    for (const code of ["agent_request_key_conflict", "agent_request_outcome_unknown"]) {
      await assert.rejects(client.sendAgentMessage("agent-1", code), (error: unknown) => {
        assert.ok(error instanceof AgentRequestRefusedError);
        assert.equal(error.code, code);
        return true;
      });
    }
  });

  it("keeps the trusted session alive past the hello-watchdog window", async () => {
    // Regression: onServerInfo used to leave the hello watchdog armed, so a
    // healthy socket was terminated 20s after open (HELLO_TIMEOUT + 5s),
    // flapping on reconnect and dropping every RPC that landed in a gap with
    // "daemon client is not connected". The watchdog must be disarmed once
    // `server_info` has been seen. The watchdog arms with real timers at
    // socket open, so this test pays the real 21s window and asserts the
    // session never disconnected inside it (a reconnect would mask the flap
    // in an RPC assertion).
    const states: string[] = [];
    const watchdog = connectChannelDaemon({
      host: `127.0.0.1:${daemon.port}`,
      onStateChange: (state) => states.push(state),
    });
    try {
      await watchdog.waitForConnected(5000);
      await new Promise((resolve) => setTimeout(resolve, 21_000));
      assert.deepEqual(
        states,
        ["connected"],
        `the healthy session flapped inside the watchdog window: ${states.join(" -> ")}`,
      );
      // The session still serves RPCs at the end of the window.
      const result = await watchdog.createAgent(
        { provider: "codex", cwd: "/tmp/watchdog" },
        { title: "watchdog-survivor" },
      );
      assert.equal(result.agentId, "agent-1");
    } finally {
      watchdog.stop();
    }
  }, 60_000);

  it("rejects RPCs when the session is not connected (teardown must not throw)", async () => {
    // The plane's stop path runs `void conn.setTimelineSubscription([]).catch(...)`
    // — a synchronous throw here would escape the teardown and kill hub boot.
    const stopped = connectChannelDaemon({ host: `127.0.0.1:${daemon.port}` });
    await stopped.waitForConnected(5000);
    stopped.stop();
    await assert.rejects(stopped.setTimelineSubscription([]), /not connected/u);
    await assert.rejects(stopped.listAgents(), /not connected/u);
  });

  it("creates the session's workspace with the first request as naming context", async () => {
    const created = await client.createWorkspace({
      cwd: "/tmp/work",
      projectId: "project-channel",
      firstAgentContext: { prompt: "ship the login fix" },
    });
    assert.equal(created.workspaceId, "workspace-created");
    const frame = daemon.messages.find((message) => message["type"] === "workspace.create.request");
    assert.ok(frame !== undefined, "workspace.create.request was not sent");
    assert.deepEqual(frame["source"], {
      kind: "directory",
      path: "/tmp/work",
      projectId: "project-channel",
    });
    assert.deepEqual(frame["firstAgentContext"], { prompt: "ship the login fix" });
    // The Hub never titles the workspace: the daemon's auto-naming owns the
    // name and leaves a user-set title alone (A3/A4).
    assert.equal(frame["title"], undefined);
  });

  it("uses the existing workspace wire with title, branch, base and retry key", async () => {
    await client.createWorkspace({
      cwd: "/repo",
      projectId: "project-channel",
      kind: "worktree",
      baseRef: "main",
      branchName: "fix/login",
      title: "Fix login",
      idempotencyKey: "stable-key",
    });
    const frame = daemon.messages.findLast((m) => m.type === "workspace.create.request");
    assert.deepEqual(frame?.["source"], {
      kind: "worktree",
      cwd: "/repo",
      projectId: "project-channel",
      action: "branch-off",
      refName: "main",
      branchName: "fix/login",
    });
    assert.equal(frame?.["title"], "Fix login");
    assert.equal(frame?.["idempotencyKey"], "stable-key");
    await client.createAgent(
      { provider: "codex", cwd: "/trees/a", projectId: "project-channel", workspaceId: "explicit" },
      { workspaceId: "inherited" },
    );
    const agent = daemon.messages.findLast((m) => m.type === "create_agent_request");
    assert.equal(agent?.["workspaceId"], "explicit");
    assert.equal((agent!["config"] as Record<string, unknown>)["workspaceId"], undefined);
  });
  it("preserves activity and branch across Workspace pages and reads branches beyond 200", async () => {
    assert.equal((await client.listProjects!())[0]?.projectId, "project-channel");
    const workspaces = await client.listWorkspaces!("project-channel");
    assert.equal(workspaces.length, 2);
    assert.equal(workspaces[0]?.branch, "fix/login");
    assert.equal(workspaces[0]?.activityAt, "2026-01-02T00:00:00Z");
    assert.equal(workspaces[0]?.workspaceDirectory, "/trees/a");
    assert.equal((await client.listBranches!("/repo")).length, 211);
    const frames = daemon.messages.filter((m) => m.type === "branch_suggestions_request");
    assert.deepEqual(
      frames.map((m) => m["offset"]),
      [0, 200],
    );
  });

  it("surfaces a refused workspace creation as an error", async () => {
    await assert.rejects(client.createWorkspace({ cwd: "/missing" }), /Directory not found/u);
  });

  it("places a created session in the resolved workspace", async () => {
    await client.createAgent(
      { provider: "codex", cwd: "/tmp/work" },
      { workspaceId: "workspace-created" },
    );
    const frame = daemon.messages.findLast((message) => message["type"] === "create_agent_request");
    assert.equal(frame?.["workspaceId"], "workspace-created");
  });

  it("normalizes actual wire mode, features, effective thinking and context on create and list", async () => {
    const created = await client.createAgent({ provider: "codex", cwd: "/repo" });
    const listed = (await client.listAgents())[0]!;
    for (const agent of [created.agent, listed]) {
      assert.equal(agent.modeId, "full-access");
      assert.equal(agent.model, undefined);
      assert.deepEqual(agent.featureValues, { auto_accept: true });
      assert.equal(agent.contextWindowUsedTokens, 123);
      assert.equal(agent.contextWindowMaxTokens, 1000);
    }
    assert.equal(created.agent.thinkingOptionId, undefined);
    assert.equal(listed.thinkingOptionId, "high");
  });

  it("proves Project membership using paginated workspace descriptors", async () => {
    const agent = (await client.listAgents())[0]!;
    assert.equal(await client.isAgentInProject(agent, "project-channel"), true);
    assert.equal(await client.isAgentInProject(agent, "other-project"), false);
    const { workspaceId: _workspaceId, ...withoutWorkspace } = agent;
    assert.equal(await client.isAgentInProject(withoutWorkspace, "project-channel"), false);
    const calls = daemon.messages.filter((message) => message.type === "fetch_workspaces_request");
    assert.deepEqual(calls[0]?.["filter"], { projectId: "project-channel" });
    assert.deepEqual(calls[1]?.["page"], { limit: 200, cursor: "next-page" });
  });

  it("reads daemon catalogs, profiles, commands and fork context over stock RPCs", async () => {
    assert.equal(client.getServerInfo()?.serverId, "fake");
    assert.equal((await client.listAvailableProviders())[0]?.provider, "codex");
    assert.equal((await client.listProviderModels("codex", "/repo"))[0]?.id, "model");
    assert.equal((await client.listProviderModes("codex"))[0]?.id, "default");
    assert.equal((await client.listAgentProfiles())[0]?.id, "preset");
    assert.equal((await client.listCommands("agent-1"))[0]?.kind, "skill");
    assert.equal(
      (await client.buildAgentForkContext("agent-1")).attachment?.contextKind,
      "chat_history",
    );
  });

  it("writes live config and rejects negative daemon acknowledgements", async () => {
    await client.setAgentModel("agent-1", "model");
    await client.setAgentThinkingOption("agent-1", null);
    await client.setAgentMode("agent-1", "default");
    await client.applyAgentConfig("agent-1", { modelId: "model", thinkingOptionId: null });
    await assert.rejects(client.applyAgentConfig("rejected", {}), /Config denied/u);
    assert.equal(
      daemon.messages.findLast((message) => message.type === "set_agent_thinking_request")?.[
        "thinkingOptionId"
      ],
      null,
    );
  });

  it("places initial prompt, fork attachments and autoArchive beside create config", async () => {
    const attachments = [
      {
        type: "text" as const,
        mimeType: "text/plain" as const,
        contextKind: "chat_history",
        text: "Transcript",
      },
    ];
    await client.createAgent(
      { provider: "codex", cwd: "/repo" },
      { initialPrompt: "Continue", attachments, autoArchive: true },
    );
    const message = daemon.messages.findLast((entry) => entry.type === "create_agent_request");
    assert.equal(message?.["initialPrompt"], "Continue");
    assert.equal(message?.["autoArchive"], true);
    assert.deepEqual(message?.["attachments"], attachments);
    assert.deepEqual(message?.["config"], { provider: "codex", cwd: "/repo" });
    await client.sendAgentMessage("agent-1", "Side question", { attachments });
    assert.deepEqual(
      daemon.messages.findLast((entry) => entry.type === "send_agent_message_request")?.[
        "attachments"
      ],
      attachments,
    );
  });

  it("normalizes pushed snapshots and preserves an explicitly unknown current mode", async () => {
    const updates: AgentSnapshot[] = [];
    const watching = connectChannelDaemon({
      host: `127.0.0.1:${daemon.port}`,
      onAgentUpdate: (agent) => updates.push(agent as AgentSnapshot),
    });
    await watching.waitForConnected(5000);
    daemon.push({
      type: "agent_update",
      payload: {
        agent: {
          id: "normalized",
          provider: "codex",
          currentModeId: null,
          modeId: "stale",
          model: null,
          thinkingOptionId: "stale",
          effectiveThinkingOptionId: null,
          featureValues: { auto_accept: true },
          features: [],
          lastUsage: { contextWindowUsedTokens: 99, contextWindowMaxTokens: 100 },
        },
      },
    });
    await waitForCount(updates, 1);
    assert.equal(updates[0]?.currentModeId, null);
    assert.equal(updates[0]?.modeId, undefined);
    assert.equal(updates[0]?.model, undefined);
    assert.equal(updates[0]?.thinkingOptionId, undefined);
    assert.deepEqual(updates[0]?.featureValues, {});
    assert.equal(updates[0]?.contextWindowUsedTokens, 99);
    watching.stop();
  });

  describe("managed-access admission ticket (hello)", () => {
    it("sends the minted accessTicket in hello", async () => {
      const admit = new FakeDaemon();
      await admit.listen(0);
      const ticketed = connectChannelDaemon({
        host: `127.0.0.1:${admit.port}`,
        clientId: "slack:acct",
        resolveAccessTicket: async () => "clisbot_dat_ticket",
      });
      try {
        await ticketed.waitForConnected(5000);
        assert.equal(admit.hellos.at(-1)?.["accessTicket"], "clisbot_dat_ticket");
        assert.equal(admit.hellos.at(-1)?.["clientId"], "slack:acct");
        // Without `all_providers` the daemon hides every provider but the
        // three pre-0.1.45 ones (`/provider` then never offers Grok or Pi).
        assert.equal(
          (admit.hellos.at(-1)?.["capabilities"] as Record<string, unknown>)?.["all_providers"],
          true,
        );
      } finally {
        ticketed.stop();
        await admit.close();
      }
    });

    it("omits accessTicket when the resolver returns undefined (off daemon)", async () => {
      const admit = new FakeDaemon();
      await admit.listen(0);
      const untouched = connectChannelDaemon({
        host: `127.0.0.1:${admit.port}`,
        resolveAccessTicket: async () => undefined,
      });
      try {
        await untouched.waitForConnected(5000);
        assert.equal("accessTicket" in (admit.hellos.at(-1) ?? {}), false);
      } finally {
        untouched.stop();
        await admit.close();
      }
    });

    it("re-invokes the resolver on reconnect with a fresh ticket and the same clientId", async () => {
      const admit = new FakeDaemon();
      await admit.listen(0);
      let n = 0;
      const reconnecting = connectChannelDaemon({
        host: `127.0.0.1:${admit.port}`,
        clientId: "slack:acct",
        resolveAccessTicket: async () => `clisbot_dat_${n++}`,
      });
      try {
        await reconnecting.waitForConnected(5000);
        assert.equal(admit.hellos.at(-1)?.["accessTicket"], "clisbot_dat_0");
        admit.dropClients();
        await waitForCount(admit.hellos, 2);
        await reconnecting.waitForConnected(5000);
        assert.equal(admit.hellos.at(-1)?.["accessTicket"], "clisbot_dat_1");
        assert.equal(admit.hellos.at(-1)?.["clientId"], "slack:acct");
      } finally {
        reconnecting.stop();
        await admit.close();
      }
    });
  });

  describe("stream forwarding (agent_stream / agent_update)", () => {
    it("forwards agent_stream frames to onStream, seq only when numeric", async () => {
      const events: { agentId: string; event: unknown; seq?: number }[] = [];
      const streaming = connectChannelDaemon({
        host: `127.0.0.1:${daemon.port}`,
        onStream: (payload) => events.push(payload),
      });
      await streaming.waitForConnected(5000);
      daemon.push({
        type: "agent_stream",
        payload: {
          agentId: "agent-7",
          seq: 41,
          event: { type: "turn_completed" },
        },
      });
      daemon.push({
        type: "agent_stream",
        payload: {
          agentId: "agent-7",
          event: { type: "message_delta", text: "…" },
        },
      });
      await waitForCount(events, 2);
      assert.deepEqual(events, [
        { agentId: "agent-7", seq: 41, event: { type: "turn_completed" } },
        { agentId: "agent-7", event: { type: "message_delta", text: "…" } },
      ]);
      streaming.stop();
    });

    it("ignores agent_stream frames without a string agentId", async () => {
      const events: unknown[] = [];
      const streaming = connectChannelDaemon({
        host: `127.0.0.1:${daemon.port}`,
        onStream: (payload) => events.push(payload),
      });
      await streaming.waitForConnected(5000);
      daemon.push({
        type: "agent_stream",
        payload: { agentId: 7, event: { type: "noise" } },
      });
      // A frame without the confirmed agentId must not reach the callback.
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(events, []);
      streaming.stop();
    });

    it("forwards agent_update frames to onAgentUpdate, skipping agent-less payloads", async () => {
      const updates: unknown[] = [];
      const watching = connectChannelDaemon({
        host: `127.0.0.1:${daemon.port}`,
        onAgentUpdate: (agent) => updates.push(agent),
      });
      await watching.waitForConnected(5000);
      daemon.push({
        type: "agent_update",
        payload: {
          agent: { id: "agent-7", provider: "codex", status: "running" },
        },
      });
      daemon.push({
        type: "agent_update",
        payload: { status: "no agent here" },
      });
      await waitForCount(updates, 1);
      assert.deepEqual(updates, [{ id: "agent-7", provider: "codex", status: "running" }]);
      watching.stop();
    });
  });
});

function asWorkspacePage(message: RecordedMessage): Record<string, unknown> {
  const projectId = (message["filter"] as { projectId?: string } | undefined)?.projectId;
  const cursor = (message["page"] as { cursor?: string } | undefined)?.cursor;
  if (projectId !== "project-channel")
    return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
  return cursor === undefined
    ? {
        entries: [
          {
            id: "other-workspace",
            projectId,
            projectRootPath: "/repo",
            workspaceDirectory: "/trees/a",
            activityAt: "2026-01-02T00:00:00Z",
            gitRuntime: { currentBranch: "fix/login" },
          },
        ],
        pageInfo: { hasMore: true, nextCursor: "next-page" },
      }
    : {
        entries: [{ id: "workspace-channel", projectId }],
        pageInfo: { hasMore: false, nextCursor: null },
      };
}

function branchSuggestionPayload(message: RecordedMessage) {
  const offset = Number(message["offset"] ?? 0);
  return {
    branchDetails: Array.from({ length: offset === 0 ? 200 : 11 }, (_, i) => ({
      name: `branch-${offset + i}`,
      committerDate: i,
      hasLocal: true,
    })),
  };
}
