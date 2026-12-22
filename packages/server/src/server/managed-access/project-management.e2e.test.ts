import { createClisbotApi } from "@clisbot/client";
import { createHostClient } from "@clisbot/client/node";
import { ConnectedHosts } from "../connected-hosts/index.js";
import { createToolHosts } from "../agent/host-operations/index.js";
import { OWNER_PERMISSIONS } from "../authorization/index.js";
import { CreationService } from "../creation/index.js";
import { MessageReceipts } from "../message-receipts/index.js";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, expect, test, vi } from "vitest";
import {
  UsageSourceRegistry,
  type ListUsageReportsOptions,
} from "../plugins/usage-sources/index.js";
import { Session, type SessionOptions } from "../session.js";
import type { SessionOutboundMessage } from "../messages.js";
import { FileBackedProjectRegistry, FileBackedWorkspaceRegistry } from "../workspace-registry.js";
import { WorkspaceGitServiceImpl } from "../workspace-git-service.js";
import { createTestClisbotDaemon } from "../test-utils/clisbot-daemon.js";
import { createStub } from "../test-utils/class-mocks.js";
import { createProviderSnapshotManagerStub } from "../test-utils/session-stubs.js";
import type { DaemonPermission } from "../authorization/index.js";
import type { ProjectPrivilege } from "./types.js";

const DEVELOPER: ProjectPrivilege[] = [
  "project.use",
  "workspace.create",
  "agent.interact",
  "agent.create",
];
const FULL_ACCESS: ProjectPrivilege[] = [...DEVELOPER, "workspace.manage"];
const SESSION: DaemonPermission[] = ["daemon.read", "workspace.read", "workspace.write"];

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "managed-project-e2e-"));
  const daemon = await createTestClisbotDaemon();
  const logger = pino({ level: "silent" });
  const projects = new FileBackedProjectRegistry(path.join(root, "projects.json"), logger);
  const workspaces = new FileBackedWorkspaceRegistry(path.join(root, "workspaces.json"), logger);
  await Promise.all([projects.initialize(), workspaces.initialize()]);
  const git = new WorkspaceGitServiceImpl({ logger, clisbotHome: daemon.clisbotHome });
  cleanups.push(async () => {
    await git.dispose();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  });
  const addProject = async (name: string) => {
    const rootPath = path.join(root, name);
    await mkdir(rootPath, { recursive: true });
    return projects.getOrCreateActiveByRoot({
      rootPath,
      kind: "non_git",
      displayName: name,
      timestamp: new Date().toISOString(),
    });
  };

  /** A real Session admitted the way a Hub ticket would admit it. */
  const open = (grant: {
    permissions: readonly DaemonPermission[];
    usage?: UsageSourceRegistry;
    resourceMode?: "daemon" | "projects";
    connectedHosts?: ConnectedHosts;
    projects: Record<string, ProjectPrivilege[]>;
    daemonPrivileges?: ProjectPrivilege[];
    projectFolders?: { allow: string[]; deny: string[] }[];
  }) => {
    const messages: SessionOutboundMessage[] = [];
    const snapshot = createProviderSnapshotManagerStub();
    const session = new Session({
      clientId: `client-${Math.random()}`,
      connectedHosts: grant.connectedHosts,
      permissions: grant.permissions,
      resourceAuthorization: {
        resourceMode: grant.resourceMode ?? "projects",
        leaseId: "managed-lease",
        leaseExpiresAt: Date.now() + 60_000,
        projects: new Map(
          Object.entries(grant.projects).map(([projectId, privileges]) => [
            projectId,
            {
              privileges: new Set(privileges),
              agentConfigurations: [{ providerId: "codex", modelIds: "*", thinkingOptionIds: "*" }],
            },
          ]),
        ),
        ...(grant.daemonPrivileges ? { daemonPrivileges: new Set(grant.daemonPrivileges) } : {}),
        ...(grant.projectFolders ? { projectFolders: grant.projectFolders } : {}),
      },
      logger,
      clisbotHome: daemon.clisbotHome,
      creationService: new CreationService(path.join(root, "creation-receipts"), logger),
      messageReceipts: new MessageReceipts(path.join(root, "message-receipts")),
      onMessage: (message) => messages.push(message),
      downloadTokenStore: createStub<SessionOptions["downloadTokenStore"]>({}),
      pushNotifications: createStub<SessionOptions["pushNotifications"]>({}),
      agentManager: daemon.daemon.agentManager,
      agentStorage: daemon.daemon.agentStorage,
      projectRegistry: projects,
      workspaceRegistry: workspaces,
      workspaceGitService: git,
      terminalManager: null,
      scheduleService: createStub<SessionOptions["scheduleService"]>({}),
      checkoutDiffManager: createStub<SessionOptions["checkoutDiffManager"]>({
        scheduleRefreshForCwd: () => {},
        onWorkspaceStateMayHaveChanged: () => {},
      }),
      workspaceAutoName: createStub<SessionOptions["workspaceAutoName"]>({
        scheduleForWorktree: () => {},
        scheduleForDirectory: () => {},
      }),
      daemonConfigStore: createStub<SessionOptions["daemonConfigStore"]>({
        get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
        onChange: () => () => {},
      }),
      pluginRuntime: grant.usage
        ? createStub<NonNullable<SessionOptions["pluginRuntime"]>>({
            listUsageReports: (options: ListUsageReportsOptions) =>
              grant.usage!.listReports(options),
          })
        : undefined,
      providerSnapshotManager: snapshot.manager,
      stt: null,
      tts: null,
    });
    cleanups.push(() => session.cleanup());
    /** The response to one request: its payload, or "denied" when the session refused it. */
    const request = async (message: Record<string, unknown>) => {
      const requestId = String(message.requestId);
      await session.handleMessage(message as never);
      const reply = messages.find(
        (candidate) =>
          "payload" in candidate &&
          typeof candidate.payload === "object" &&
          candidate.payload !== null &&
          (candidate.payload as { requestId?: string }).requestId === requestId,
      );
      if (reply === undefined)
        throw new Error(`no reply to ${requestId}: ${JSON.stringify(messages)}`);
      return reply.type === "rpc_error" ? "denied" : (reply.payload as Record<string, unknown>);
    };
    return { request, session };
  };
  return { root, projects, addProject, open };
}

test("Full access on a Host adds a Project in a folder no Project covers", async () => {
  const { root, projects, addProject, open } = await fixture();
  const repo = await addProject("repo");
  const outside = path.join(root, "anywhere");
  await mkdir(outside);
  const host = open({
    permissions: [...SESSION, "workspace.manage"],
    projects: { [repo.projectId]: FULL_ACCESS },
    daemonPrivileges: FULL_ACCESS,
  });
  const added = await host.request({ type: "project.add.request", requestId: "add", cwd: outside });
  expect(added).toMatchObject({ error: null, project: expect.objectContaining({}) });
  const created = (await projects.list()).find(({ rootPath }) => rootPath === outside);
  expect(created).toBeDefined();
  // The ticket this session was admitted with does not cover the new Project yet.
  expect(
    await host.request({
      type: "project.rename.request",
      requestId: "rename-new",
      projectId: created!.projectId,
      customName: "New",
    }),
  ).toBe("denied");
});

test("Full access on one Project manages it but adds no Project, not even inside it", async () => {
  const { root, addProject, open } = await fixture();
  const repo = await addProject("repo");
  const inside = path.join(repo.rootPath, "packages", "app");
  const outside = path.join(root, "anywhere");
  await Promise.all([mkdir(inside, { recursive: true }), mkdir(outside)]);
  const project = open({
    permissions: [...SESSION, "workspace.manage"],
    projects: { [repo.projectId]: FULL_ACCESS },
  });
  for (const [requestId, cwd] of [
    ["out", outside],
    ["in", inside],
  ]) {
    expect(await project.request({ type: "project.add.request", requestId, cwd })).toBe("denied");
  }
  // Re-adding its own Project creates nothing and stays allowed.
  expect(
    await project.request({ type: "project.add.request", requestId: "again", cwd: repo.rootPath }),
  ).toMatchObject({ error: null });
});

test("Full access on a Host adds Projects only where the folder rules allow, never nested", async () => {
  const { root, projects, addProject, open } = await fixture();
  const repo = await addProject("repo");
  const allowed = path.join(root, "team", "app");
  const other = path.join(root, "other");
  const nested = path.join(repo.rootPath, "nested");
  await Promise.all([mkdir(allowed, { recursive: true }), mkdir(other), mkdir(nested)]);
  const host = open({
    permissions: [...SESSION, "workspace.manage"],
    projects: { [repo.projectId]: FULL_ACCESS },
    daemonPrivileges: FULL_ACCESS,
    // Grant rules are matched as written, not through symlinks (macOS tmp is /private/var).
    projectFolders: [{ allow: [path.join(await realpath(root), "team", "**")], deny: [] }],
  });
  expect(
    await host.request({ type: "project.add.request", requestId: "ok", cwd: allowed }),
  ).toMatchObject({ error: null });
  for (const [requestId, cwd] of [
    ["other", other],
    ["nested", nested],
  ]) {
    expect(await host.request({ type: "project.add.request", requestId, cwd })).toBe("denied");
  }
  expect((await projects.list()).map(({ rootPath }) => rootPath)).toContain(allowed);
});

test("Only a Host administrator can control usage, even with daemon read access", async () => {
  const { open, addProject } = await fixture();
  const repo = await addProject("usage");
  const reader = open({ permissions: SESSION, projects: {}, resourceMode: "daemon" });
  expect(reader.session.canManageUsage()).toBe(false);
  const admin = open({ permissions: OWNER_PERMISSIONS, projects: {}, resourceMode: "daemon" });
  expect(admin.session.canManageUsage()).toBe(true);
  admin.session.setPermissions(SESSION);
  expect(admin.session.canManageUsage()).toBe(false);
  const usage = new UsageSourceRegistry();
  const fetched: string[] = [];
  usage.register({
    id: "test",
    label: "Test",
    discover: async () =>
      ["codex", "claude"].map((providerId) => ({ key: providerId, providerId, input: providerId })),
    fetch: async (input) => {
      fetched.push(String(input));
      return { status: "available", windows: [] };
    },
  });
  const member = open({ usage, permissions: SESSION, projects: { [repo.projectId]: DEVELOPER } });
  expect(member.session.canManageUsage()).toBe(false);
  expect(await member.request({ type: "get_daemon_config_request", requestId: "config" })).toBe(
    "denied",
  );
  expect(
    await member.request({
      type: "set_daemon_config_request",
      requestId: "write",
      config: { usage: { enabled: false } },
    }),
  ).toBe("denied");
  expect(
    await member.request({ type: "usage.list_reports.request", requestId: "reports" }),
  ).toMatchObject({ report: { id: "test:codex" } });
  expect(fetched).toEqual(["codex"]);
});

test("Developer adds no Project, even inside one it works in", async () => {
  const { addProject, open } = await fixture();
  const repo = await addProject("repo");
  const inside = path.join(repo.rootPath, "sub");
  await mkdir(inside);
  const developer = open({ permissions: SESSION, projects: { [repo.projectId]: DEVELOPER } });
  expect(developer.session.canManageUsage()).toBe(false);
  expect(
    await developer.request({ type: "project.add.request", requestId: "add", cwd: inside }),
  ).toBe("denied");
});

test("managing one Project does not reach another the session can only use", async () => {
  const { projects, addProject, open } = await fixture();
  const managed = await addProject("managed");
  const usedOnly = await addProject("used-only");
  const session = open({
    permissions: [...SESSION, "workspace.manage"],
    projects: { [managed.projectId]: FULL_ACCESS, [usedOnly.projectId]: DEVELOPER },
  });
  const rename = (projectId: string, requestId: string) =>
    session.request({
      type: "project.rename.request",
      requestId,
      projectId,
      customName: "Renamed",
    });
  expect(await rename(usedOnly.projectId, "other")).toBe("denied");
  expect(
    await session.request({
      type: "project.remove.request",
      requestId: "rm",
      projectId: usedOnly.projectId,
    }),
  ).toBe("denied");
  expect(await rename(managed.projectId, "own")).toMatchObject({ accepted: true, error: null });
  expect((await projects.get(usedOnly.projectId))?.archivedAt ?? null).toBeNull();
});

test("a Project-scoped origin cannot borrow an owner-configured personal Host", async () => {
  const { root, addProject, open } = await fixture();
  const allowed = await addProject("allowed-a");
  const b = await createTestClisbotDaemon();
  cleanups.push(() => b.close());
  const owner = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: "private-b-owner",
    reconnect: { enabled: false },
  });
  cleanups.push(() => owner.close());
  await owner.connect();
  const api = createClisbotApi(owner);
  cleanups.push(() => api.dispose());
  await api.workspaces.create({ source: { kind: "directory", path: b.staticDir } });
  const hosts = new ConnectedHosts(path.join(root, "saved-hosts"), {
    serverId: "origin-a",
    label: "Origin A",
  });
  cleanups.push(() => hosts.close());
  await hosts.add(
    { connection: `127.0.0.1:${b.port}` },
    { sourceId: "owner", manageSources: true },
  );
  await expect
    .poll(async () => (await hosts.list()).hosts[0]?.status, { timeout: 15_000 })
    .toBe("online");
  const serverId = (await hosts.list()).hosts[0]!.serverId!;
  // The daemon's own authority can see the private destination; the caller's A grant cannot.
  const visible = await createToolHosts(hosts).use(serverId, (client) =>
    client.fetchWorkspaces({}),
  );
  expect(visible.entries).toHaveLength(1);
  const routed = vi.spyOn(hosts, "openRoute");
  const caller = open({
    permissions: OWNER_PERMISSIONS,
    projects: { [allowed.projectId]: FULL_ACCESS },
    connectedHosts: hosts,
  });
  expect(caller.session.canUseConnectedHosts()).toBe(false);
  expect(
    await caller.request({
      type: "hosts.route.open.request",
      requestId: "private-b",
      serverId,
      scopeId: "caller",
    }),
  ).toBe("denied");
  expect(await caller.request({ type: "hosts.list.request", requestId: "private-inventory" })).toBe(
    "denied",
  );
  expect(
    await caller.request({
      type: "hosts.link.open.request",
      requestId: "same-host-link",
      channelId: "caller",
    }),
  ).toBe("denied");
  expect(routed).not.toHaveBeenCalled();
}, 30_000);
