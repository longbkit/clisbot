import { execFileSync } from "node:child_process";
import { getClisbotWorktreesRoot } from "../../utils/worktree.js";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SessionAuthorization } from "../authorization/index.js";
import type { AgentManager } from "../agent/agent-manager.js";
import type { StoredAgentRecord } from "../agent/agent-storage.js";
import type { TerminalManager } from "../../terminal/terminal-manager.js";
import type {
  PersistedProjectRecord,
  PersistedWorkspaceRecord,
  ProjectRegistry,
  WorkspaceRegistry,
} from "../workspace-registry.js";
import type { ProjectAuthorization, ProjectPrivilege } from "./types.js";
import { ManagedResourceAuthorizer } from "./resource-authorizer.js";
import { forgetTerminalLaunch, recordTerminalLaunch } from "./terminal-launches.js";

function project(projectId: string, rootPath: string): PersistedProjectRecord {
  return {
    projectId,
    rootPath,
    kind: "git",
    displayName: projectId,
    projectKey: null,
    customName: null,
    customIconRevision: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
  };
}

function workspace(workspaceId: string, projectId: string, cwd: string): PersistedWorkspaceRecord {
  return {
    workspaceId,
    projectId,
    cwd,
    kind: "local_checkout",
    displayName: workspaceId,
    title: null,
    branch: null,
    worktreeRoot: cwd,
    baseBranch: null,
    isClisbotOwnedWorktree: false,
    mainRepoRoot: cwd,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    autoArchivedChangeRequestUrl: null,
    pinnedAt: null,
  };
}

function createHarness(
  privileges: readonly ProjectPrivilege[],
  paths: {
    projectA?: string;
    projectB?: string;
    archivedAgent?: boolean;
    /** agent-a runs Full auto-accept on Codex Full access. */
    fullAutoAccept?: boolean;
    /** agent-a's mode, and the Codex permission under Plan. */
    agentAModeId?: string;
    agentAPermissionModeId?: string;
  } = {},
  grant: {
    terminalProfiles?: ProjectAuthorization["terminalProfiles"];
    daemonPrivileges?: readonly ProjectPrivilege[];
    projectFolders?: readonly { allow: string[]; deny: string[] }[];
  } = {},
) {
  const projectA = paths.projectA ?? "/work/a";
  const projectB = paths.projectB ?? "/work/b";
  const projects = [project("project-a", projectA), project("project-b", projectB)];
  const workspaces = [
    workspace("workspace-a", "project-a", projectA),
    workspace("workspace-b", "project-b", projectB),
  ];
  const records = new Map<string, StoredAgentRecord>([
    [
      "agent-a",
      {
        id: "agent-a",
        provider: "codex",
        cwd: projectA,
        workspaceId: "workspace-a",
        ...(paths.archivedAgent ? { archivedAt: "2026-01-01T00:00:00Z" } : {}),
        config: {
          provider: "codex",
          cwd: projectA,
          model: "gpt-5.6",
          thinkingOptionId: "high",
          ...(paths.fullAutoAccept ? { modeId: "full-access", fullAutoAccept: true } : {}),
          ...(paths.agentAModeId ? { modeId: paths.agentAModeId } : {}),
        },
        persistence: {
          provider: "codex",
          sessionId: "session-a",
          ...(paths.agentAPermissionModeId
            ? { metadata: { permissionModeId: paths.agentAPermissionModeId } }
            : {}),
        },
      } as StoredAgentRecord,
    ],
    [
      "agent-b",
      {
        id: "agent-b",
        provider: "codex",
        cwd: projectB,
        workspaceId: "workspace-b",
        config: { provider: "codex", cwd: projectB },
        persistence: { provider: "codex", sessionId: "session-b" },
      } as StoredAgentRecord,
    ],
    [
      "agent-legacy",
      {
        id: "agent-legacy",
        provider: "codex",
        cwd: "/legacy",
        config: { provider: "codex", cwd: "/legacy" },
      } as StoredAgentRecord,
    ],
  ]);
  const pending = new Map([
    [
      "file-request",
      {
        id: "file-request",
        provider: "codex",
        name: "CodexFileChange",
        kind: "tool",
      },
    ],
    [
      "command-request",
      {
        id: "command-request",
        provider: "codex",
        name: "CodexBash",
        kind: "tool",
        input: { command: "git reset --hard HEAD~1" },
      },
    ],
    [
      "other-request",
      {
        id: "other-request",
        provider: "codex",
        name: "WebFetch",
        kind: "tool",
      },
    ],
  ]);
  const projectAuthorization: ProjectAuthorization = {
    privileges: new Set(privileges),
    agentConfigurations: [
      {
        providerId: "codex",
        modelIds: ["gpt-5.6"],
        thinkingOptionIds: ["high"],
      },
    ],
    ...(grant.terminalProfiles === undefined ? {} : { terminalProfiles: grant.terminalProfiles }),
  };
  const authorization = new SessionAuthorization([], {
    resourceMode: "projects",
    projects: new Map([["project-a", projectAuthorization]]),
    ...(grant.daemonPrivileges === undefined
      ? {}
      : { daemonPrivileges: new Set(grant.daemonPrivileges) }),
    ...(grant.projectFolders === undefined ? {} : { projectFolders: grant.projectFolders }),
    leaseId: "00000000-0000-4000-8000-000000000001",
    leaseExpiresAt: Date.now() + 60_000,
  });
  const projectRegistry = {
    list: async () => projects,
    get: async (id: string) => projects.find((candidate) => candidate.projectId === id) ?? null,
  } as ProjectRegistry;
  const workspaceRegistry = {
    listAll: async () => workspaces,
    get: async (id: string) => workspaces.find((candidate) => candidate.workspaceId === id) ?? null,
  } as WorkspaceRegistry;
  const agentManager = {
    getAgent: () => null,
    listAgents: () => [],
    getPendingPermissions: () => [...pending.values()],
  } as unknown as AgentManager;
  const agentStorage = {
    listAll: async () => [...records.values()],
    get: async (id: string) => records.get(id) ?? null,
    listByProviderSession: async (provider: string, providerHandleId: string) =>
      [...records.values()].filter(
        (record) =>
          record.persistence?.provider === provider &&
          record.persistence.sessionId === providerHandleId,
      ),
  };
  const terminalManager = {
    getTerminal: (id: string) => {
      if (id === "terminal-a") {
        return { id, workspaceId: "workspace-a" } as ReturnType<TerminalManager["getTerminal"]>;
      }
      if (id === "terminal-b") {
        return { id, workspaceId: "workspace-b" } as ReturnType<TerminalManager["getTerminal"]>;
      }
      return undefined;
    },
  } as TerminalManager;
  const agentConfigurationSafety = {
    isUnattendedConfiguration: async (config: {
      modeId?: string;
      fullAutoAccept?: boolean;
      providerOptions?: Record<string, unknown>;
    }) =>
      config.modeId === "unattended" ||
      config.modeId === "full-access" ||
      config.modeId === "full-auto-accept" ||
      config.fullAutoAccept === true ||
      config.providerOptions?.auto_accept === true,
  };

  return new ManagedResourceAuthorizer(
    authorization,
    projectRegistry,
    workspaceRegistry,
    agentManager,
    agentStorage,
    terminalManager,
    agentConfigurationSafety,
  );
}

describe("ManagedResourceAuthorizer", () => {
  it("resolves Agent ownership through Workspace and fails closed for legacy records", async () => {
    const authorizer = createHarness(["project.use", "agent.interact"]);
    await expect(
      authorizer.allowsInbound({
        type: "fetch_agent_request",
        requestId: "request-a",
        agentId: "agent-a",
      }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "fetch_agent_request",
        requestId: "request-b",
        agentId: "agent-b",
      }),
    ).resolves.toBe(false);
    await expect(
      authorizer.allowsInbound({
        type: "fetch_agent_request",
        requestId: "request-legacy",
        agentId: "agent-legacy",
      }),
    ).resolves.toBe(false);
  });

  it("re-checks a notification tap: the opened agent's timeline is read only within the Project", async () => {
    const authorizer = createHarness(["project.use"]);
    const timeline = (agentId: string) =>
      authorizer.allowsInbound({
        type: "fetch_agent_timeline_request",
        requestId: `timeline-${agentId}`,
        agentId,
        direction: "tail",
      });

    await expect(timeline("agent-a")).resolves.toBe(true);
    await expect(timeline("agent-b")).resolves.toBe(false);
  });

  it("judges an agent record in hand by its own workspace, with no cache lookup", async () => {
    const authorizer = createHarness(["project.use"]);
    await authorizer.allowsInbound({
      type: "fetch_agent_request",
      requestId: "warm",
      agentId: "agent-a",
    });
    // An id the authorizer has never seen is judged by its workspace, as the workspace check would.
    expect(authorizer.allowsAgentRecordSync({ workspaceId: "workspace-a", labels: {} })).toBe(true);
    expect(authorizer.allowsAgentRecordSync({ workspaceId: "workspace-b", labels: {} })).toBe(
      false,
    );
    expect(authorizer.allowsAgentRecordSync({ labels: {} })).toBe(false);
  });

  it("gates every faster tier behind agent.fast.use, on create and on set", async () => {
    const create = (featureValues: Record<string, unknown>) => ({
      type: "create_agent_request" as const,
      requestId: "create-tier",
      workspaceId: "workspace-a",
      config: {
        provider: "codex",
        cwd: "/work/a",
        model: "gpt-5.6",
        thinkingOptionId: "high",
        featureValues,
      },
      labels: {},
    });
    const set = (featureId: string, value: unknown) => ({
      type: "set_agent_feature_request" as const,
      requestId: "set-tier",
      agentId: "agent-a",
      featureId,
      value,
    });
    const without = createHarness(["project.use", "agent.create", "agent.interact"]);
    const withFast = createHarness([
      "project.use",
      "agent.create",
      "agent.interact",
      "agent.fast.use",
    ]);
    for (const [featureId, value] of [
      ["service_tier", "priority"],
      ["service_tier", "ultrafast"],
      ["service_tier", "fast"],
      // A tier nobody has classified costs more until someone says otherwise.
      ["service_tier", "scale"],
      ["fast", "true"],
      ["fast_mode", true],
    ] as const) {
      await expect(without.allowsInbound(create({ [featureId]: value }))).resolves.toBe(false);
      await expect(without.allowsInbound(set(featureId, value))).resolves.toBe(false);
      await expect(withFast.allowsInbound(create({ [featureId]: value }))).resolves.toBe(true);
      await expect(withFast.allowsInbound(set(featureId, value))).resolves.toBe(true);
    }
    // Since v0.17 the same values also arrive as provider options; neither spelling is a bypass.
    const createWithOptions = (providerOptions: Record<string, unknown>) => {
      const request = create({});
      return {
        ...request,
        config: { ...request.config, featureValues: undefined, providerOptions },
      };
    };
    const apply = (options: Record<string, unknown>) => ({
      type: "agent.config.apply.request" as const,
      requestId: "apply-tier",
      agentId: "agent-a",
      config: { options },
    });
    for (const [featureId, value] of [
      ["service_tier", "priority"],
      ["fast_mode", true],
    ] as const) {
      await expect(without.allowsInbound(createWithOptions({ [featureId]: value }))).resolves.toBe(
        false,
      );
      await expect(without.allowsInbound(apply({ [featureId]: value }))).resolves.toBe(false);
      await expect(withFast.allowsInbound(createWithOptions({ [featureId]: value }))).resolves.toBe(
        true,
      );
      await expect(withFast.allowsInbound(apply({ [featureId]: value }))).resolves.toBe(true);
    }
    // Removing an option (null) never needs the grant.
    await expect(without.allowsInbound(apply({ fast_mode: null }))).resolves.toBe(true);
    // Standard and slower tiers need no grant.
    for (const [featureId, value] of [
      ["service_tier", "default"],
      ["service_tier", "flex"],
      ["service_tier", "auto"],
      ["fast", "false"],
    ] as const) {
      await expect(without.allowsInbound(create({ [featureId]: value }))).resolves.toBe(true);
      await expect(without.allowsInbound(set(featureId, value))).resolves.toBe(true);
    }
  });

  it("checks explicit Agent configuration and Fast mode at creation", async () => {
    const authorizer = createHarness(["project.use", "agent.create"]);
    await expect(
      authorizer.allowsInbound({
        type: "create_agent_request",
        requestId: "create-allowed",
        workspaceId: "workspace-a",
        config: {
          provider: "codex",
          cwd: "/work/a",
          model: "gpt-5.6",
          thinkingOptionId: "high",
        },
        labels: {},
      }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "create_agent_request",
        requestId: "create-fast",
        workspaceId: "workspace-a",
        config: {
          provider: "codex",
          cwd: "/work/a",
          model: "gpt-5.6",
          thinkingOptionId: "high",
          featureValues: { fast_mode: true },
        },
        labels: {},
      }),
    ).resolves.toBe(false);
    await expect(
      authorizer.allowsInbound({
        type: "create_agent_request",
        requestId: "create-cwd-escape",
        workspaceId: "workspace-a",
        config: {
          provider: "codex",
          cwd: "/work/b",
          model: "gpt-5.6",
          thinkingOptionId: "high",
        },
        labels: {},
      }),
    ).resolves.toBe(false);
  });

  it("fails closed when an Agent create request names the wrong Project", async () => {
    const authorizer = createHarness(["project.use", "agent.create"]);
    const config = {
      provider: "codex",
      cwd: "/work/a/new-checkout",
      model: "gpt-5.6",
      thinkingOptionId: "high",
    } as const;

    await expect(
      authorizer.allowsInbound({
        type: "create_agent_request",
        requestId: "create-project-allowed",
        projectId: "project-a",
        config,
        labels: {},
      }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "create_agent_request",
        requestId: "create-project-ungranted",
        projectId: "project-b",
        config,
        labels: {},
      }),
    ).resolves.toBe(false);
    await expect(
      authorizer.allowsInbound({
        type: "create_agent_request",
        requestId: "create-project-workspace-mismatch",
        projectId: "project-a",
        workspaceId: "workspace-b",
        config: { ...config, cwd: "/work/b" },
        labels: {},
      }),
    ).resolves.toBe(false);
  });

  it("requires the complete approval grant for unattended configurations", async () => {
    const limited = createHarness([
      "project.use",
      "agent.create",
      "agent.interact",
      "approval.file",
    ]);
    await expect(
      limited.allowsInbound({
        type: "create_agent_request",
        requestId: "create-unattended",
        workspaceId: "workspace-a",
        config: {
          provider: "codex",
          cwd: "/work/a",
          model: "gpt-5.6",
          thinkingOptionId: "high",
          modeId: "unattended",
        },
        labels: {},
      }),
    ).resolves.toBe(false);
    await expect(
      limited.allowsInbound({
        type: "set_agent_mode_request",
        requestId: "set-unattended",
        agentId: "agent-a",
        modeId: "unattended",
      }),
    ).resolves.toBe(false);
    await expect(
      limited.allowsInbound({
        type: "agent.config.apply.request",
        requestId: "apply-auto-accept",
        agentId: "agent-a",
        config: { featureValues: { auto_accept: true } },
      }),
    ).resolves.toBe(false);
    await expect(
      limited.allowsInbound({
        type: "agent.config.apply.request",
        requestId: "apply-auto-accept-options",
        agentId: "agent-a",
        config: { options: { auto_accept: true } },
      }),
    ).resolves.toBe(false);

    const full = createHarness([
      "project.use",
      "agent.create",
      "agent.interact",
      "approval.file",
      "approval.config",
      "approval.command",
      "approval.command.destructive",
      "approval.channel",
      "approval.other",
    ]);
    await expect(
      full.allowsInbound({
        type: "set_agent_mode_request",
        requestId: "set-unattended",
        agentId: "agent-a",
        modeId: "unattended",
      }),
    ).resolves.toBe(true);
  });

  it("lets a member without every approval turn Full auto-accept off, not on", async () => {
    const limited = createHarness(
      ["project.use", "agent.create", "agent.interact", "approval.file"],
      { fullAutoAccept: true },
    );
    await expect(
      limited.allowsInbound({
        type: "set_agent_mode_request",
        requestId: "leave-full-auto-accept",
        agentId: "agent-a",
        modeId: "auto",
      }),
    ).resolves.toBe(true);
    await expect(
      limited.allowsInbound({
        type: "set_agent_mode_request",
        requestId: "stay-full-auto-accept",
        agentId: "agent-a",
        modeId: "full-auto-accept",
      }),
    ).resolves.toBe(false);
  });

  it("judges Codex Plan by the permission it returns to", async () => {
    const limited = ["project.use", "agent.create", "agent.interact", "approval.file"] as const;
    const planRequest = {
      type: "set_agent_mode_request" as const,
      requestId: "plan",
      agentId: "agent-a",
      modeId: "plan",
    };
    // Plan on a Full access agent returns to Full access when the plan is approved.
    await expect(
      createHarness([...limited], { agentAModeId: "full-access" }).allowsInbound(planRequest),
    ).resolves.toBe(false);
    await expect(
      createHarness([...limited], { agentAModeId: "auto" }).allowsInbound(planRequest),
    ).resolves.toBe(true);
    // An agent already in Plan over Full access is judged as Full access too.
    const inPlan = createHarness([...limited], {
      agentAModeId: "plan",
      agentAPermissionModeId: "full-access",
    });
    await expect(
      inPlan.allowsInbound({
        type: "set_agent_thinking_request",
        requestId: "thinking",
        agentId: "agent-a",
        thinkingOptionId: "high",
      }),
    ).resolves.toBe(false);
  });

  it("projects Provider catalogs and denies daemon-global reads", async () => {
    const authorizer = createHarness(["project.use", "agent.create"]);
    await expect(
      authorizer.allowsInbound({
        type: "ping",
        requestId: "ping",
        clientSentAt: 1,
      }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "diagnostics.request",
        requestId: "diagnostics",
      }),
    ).resolves.toBe(false);
    await expect(
      authorizer.allowsInbound({
        type: "provider.usage.list.request",
        requestId: "usage",
      }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "list_provider_models_request",
        provider: "codex",
        cwd: "/work/a",
        requestId: "models-a",
      }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "list_provider_models_request",
        provider: "claude",
        cwd: "/work/a",
        requestId: "models-ungranted-provider",
      }),
    ).resolves.toBe(false);
    await expect(
      authorizer.allowsInbound({
        type: "list_provider_models_request",
        provider: "codex",
        cwd: "/work/b",
        requestId: "models-ungranted-project",
      }),
    ).resolves.toBe(false);

    await authorizer.ready();
    const projected = authorizer.filterProviderCatalogEntries(
      [
        {
          provider: "codex",
          status: "ready",
          enabled: true,
          models: [
            {
              provider: "codex",
              id: "gpt-5.6",
              label: "GPT-5.6",
              defaultThinkingOptionId: "low",
              thinkingOptions: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
            },
            {
              provider: "codex",
              id: "gpt-other",
              label: "Other",
            },
          ],
          modes: [
            { id: "safe", label: "Safe" },
            { id: "unattended", label: "Unattended", isUnattended: true },
          ],
        },
        {
          provider: "claude",
          status: "ready",
          enabled: true,
          models: [],
          modes: [],
        },
      ],
      "/work/a",
    );
    expect(projected).toHaveLength(1);
    expect(projected[0]?.provider).toBe("codex");
    expect(projected[0]?.models?.map(({ id }) => id)).toEqual(["gpt-5.6"]);
    expect(projected[0]?.models?.[0]?.thinkingOptions).toEqual([{ id: "high", label: "High" }]);
    expect(projected[0]?.models?.[0]?.defaultThinkingOptionId).toBe("high");
    expect(projected[0]?.modes?.map(({ id }) => id)).toEqual(["safe"]);
  });

  it("applies Project boundaries to every cwd-bearing RPC and outbound update", async () => {
    const authorizer = createHarness(["project.use"]);
    await expect(
      authorizer.allowsInbound({
        type: "checkout_status_request",
        cwd: "/work/a/subdirectory",
        requestId: "checkout-a",
      }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "checkout_status_request",
        cwd: "/work/b",
        requestId: "checkout-b",
      }),
    ).resolves.toBe(false);
    expect(
      authorizer.allowsOutbound({
        type: "checkout_commit_response",
        payload: {
          cwd: "/work/a",
          success: true,
          error: null,
          requestId: "commit-a",
        },
      }),
    ).toBe(true);
    expect(
      authorizer.allowsOutbound({
        type: "checkout_commit_response",
        payload: {
          cwd: "/work/b",
          success: true,
          error: null,
          requestId: "commit-b",
        },
      }),
    ).toBe(false);
  });
  it("requires Project command authority for fetch and filters Git inspection to the granted Project", async () => {
    const reader = createHarness(["project.use"]);
    expect(
      await reader.allowsInbound({
        type: "project.git.inspect.request",
        projectId: "project-a",
        kind: "worktrees",
        requestId: "read",
      }),
    ).toBe(true);
    expect(
      await reader.allowsInbound({
        type: "project.git.inspect.request",
        projectId: "project-b",
        kind: "worktrees",
        requestId: "read",
      }),
    ).toBe(false);
    expect(
      await reader.allowsInbound({
        type: "project.git.fetch.request",
        projectId: "project-a",
        remote: "origin",
        requestId: "fetch",
      }),
    ).toBe(false);
    const developer = createHarness(["project.use", "approval.command"]);
    expect(
      await developer.allowsInbound({
        type: "project.git.fetch.request",
        projectId: "project-a",
        remote: "origin",
        requestId: "fetch",
      }),
    ).toBe(true);
    expect(
      await developer.allowsInbound({
        type: "project.git.fetch.request",
        projectId: "project-b",
        remote: "origin",
        requestId: "fetch",
      }),
    ).toBe(false);
    expect(
      reader.allowsOutbound({
        type: "project.git.inspect.response",
        payload: { projectId: "project-a", requestId: "read", worktrees: [], error: null },
      }),
    ).toBe(true);
    expect(
      reader.allowsOutbound({
        type: "project.git.inspect.response",
        payload: { projectId: "project-b", requestId: "read", worktrees: [], error: null },
      }),
    ).toBe(false);
  });

  it("requires an exact active Workspace root for managed file operations", async () => {
    const authorizer = createHarness(["project.use"]);
    await expect(
      authorizer.allowsInbound({
        type: "file_explorer_request",
        cwd: "/work/a",
        path: "src/index.ts",
        mode: "file",
        requestId: "file-root",
      }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "file_explorer_request",
        cwd: "/work/a/nested",
        path: "secrets.txt",
        mode: "file",
        requestId: "file-nested-root",
      }),
    ).resolves.toBe(false);
    await expect(
      authorizer.allowsInbound({
        type: "file_download_token_request",
        cwd: "/work/b",
        path: "secrets.txt",
        requestId: "file-other-project",
      }),
    ).resolves.toBe(false);
  });

  it("rejects a managed cwd whose symlink resolves into another Project", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "clisbot-managed-cwd-"));
    const projectA = path.join(root, "project-a");
    const projectB = path.join(root, "project-b");
    await Promise.all([mkdir(projectA), mkdir(projectB)]);
    const foreignLink = path.join(projectA, "foreign-link");
    await symlink(projectB, foreignLink, process.platform === "win32" ? "junction" : "dir");
    try {
      const authorizer = createHarness(["project.use", "terminal.use"], {
        projectA,
        projectB,
      });
      await expect(
        authorizer.allowsInbound({
          type: "create_terminal_request",
          cwd: foreignLink,
          requestId: "terminal-symlink-escape",
        }),
      ).resolves.toBe(false);
      await expect(
        authorizer.allowsInbound({
          type: "create_terminal_request",
          cwd: path.join(foreignLink, "not-created"),
          requestId: "terminal-symlink-new-child-escape",
        }),
      ).resolves.toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("authorizes Project configuration by repoRoot", async () => {
    const authorizer = createHarness(["project.use"]);
    await expect(
      authorizer.allowsInbound({
        type: "read_project_config_request",
        repoRoot: "/work/a",
        requestId: "config-a",
      }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "write_project_config_request",
        repoRoot: "/work/b",
        config: {},
        requestId: "config-b",
      }),
    ).resolves.toBe(false);
  });

  it("requires a scoped root for path discovery and imported Provider sessions", async () => {
    const authorizer = createHarness(["project.use"]);
    await expect(
      authorizer.allowsInbound({
        type: "directory_suggestions_request",
        query: "repo",
        requestId: "directory-global",
      }),
    ).resolves.toBe(false);
    await expect(
      authorizer.allowsInbound({
        type: "directory_suggestions_request",
        query: "src",
        cwd: "/work/a",
        requestId: "directory-a",
      }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "fetch_recent_provider_sessions_request",
        requestId: "sessions-global",
      }),
    ).resolves.toBe(false);
    await expect(
      authorizer.allowsInbound({
        type: "import_agent_request",
        provider: "codex",
        providerHandleId: "external-session",
        cwd: "/work/a",
        workspaceId: "workspace-a",
        requestId: "import-unverifiable",
      }),
    ).resolves.toBe(false);
  });

  it("does not expose the daemon-wide Workspace label catalog", async () => {
    const authorizer = createHarness(["project.use"]);
    await expect(
      authorizer.allowsInbound({
        type: "workspace.label.list.request",
        requestId: "labels",
        subscribe: { subscriptionId: "labels-subscription" },
      }),
    ).resolves.toBe(false);
  });

  it("resolves resume handles and revalidates configuration before starting an Agent", async () => {
    const authorizer = createHarness(["project.use", "agent.interact"]);
    await expect(
      authorizer.allowsInbound({
        type: "resume_agent_request",
        handle: { provider: "codex", sessionId: "session-a" },
        requestId: "resume-a",
      }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "resume_agent_request",
        handle: { provider: "codex", sessionId: "session-b" },
        requestId: "resume-b",
      }),
    ).resolves.toBe(false);
    await expect(
      authorizer.allowsInbound({
        type: "resume_agent_request",
        handle: { provider: "codex", sessionId: "session-a" },
        overrides: { model: "gpt-ungranted" },
        requestId: "resume-model",
      }),
    ).resolves.toBe(false);
  });

  it("checks every Agent and Workspace ID in batched requests", async () => {
    const authorizer = createHarness(["project.use", "agent.interact"]);
    await expect(
      authorizer.allowsInbound({
        type: "clear_agent_attention",
        agentId: ["agent-a", "agent-b"],
        requestId: "agents-mixed",
      }),
    ).resolves.toBe(false);
    await expect(
      authorizer.allowsInbound({
        type: "workspace.clear_attention.request",
        workspaceId: ["workspace-a", "workspace-b"],
        requestId: "workspaces-mixed",
      }),
    ).resolves.toBe(false);
    await expect(
      authorizer.allowsInbound({
        type: "agent.timeline.set_subscription.request",
        agentIds: ["agent-a", "agent-b"],
        requestId: "timeline-mixed",
      }),
    ).resolves.toBe(false);
    expect(
      authorizer.allowsOutbound({
        type: "agent.timeline.set_subscription.response",
        payload: {
          agentIds: ["agent-a", "agent-b"],
          requestId: "timeline-mixed",
        },
      }),
    ).toBe(false);
  });

  it("filters nested Provider subagents and emits removals only for visible Agents", async () => {
    const authorizer = createHarness(["project.use"]);
    await authorizer.ready();
    expect(
      authorizer.allowsOutbound({
        type: "agent.provider_subagents.update",
        payload: {
          kind: "upsert",
          subagent: {
            id: "subagent-b",
            parentAgentId: "agent-b",
            provider: "codex",
            title: null,
            description: null,
            status: "running",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            toolCallId: null,
          },
        },
      }),
    ).toBe(false);

    expect(
      authorizer.allowsOutbound({
        type: "agent.timeline.replacement",
        payload: { agentId: "agent-a", epoch: "epoch-a" },
      }),
    ).toBe(true);
    expect(
      authorizer.allowsOutbound({
        type: "agent_update",
        payload: { kind: "remove", agentId: "agent-a" },
      }),
    ).toBe(true);
    expect(
      authorizer.allowsOutbound({
        type: "agent_update",
        payload: { kind: "remove", agentId: "agent-b" },
      }),
    ).toBe(false);
  });

  it("does not accept unauthorized focused resources through heartbeats", async () => {
    const authorizer = createHarness(["project.use", "terminal.use"]);
    await expect(
      authorizer.allowsInbound({
        type: "client_heartbeat",
        deviceType: "web",
        focusedAgentId: "agent-a",
        focusedTerminalId: "terminal-a",
        lastActivityAt: "2026-01-01T00:00:00.000Z",
        appVisible: true,
      }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "client_heartbeat",
        deviceType: "web",
        focusedAgentId: "agent-b",
        focusedTerminalId: null,
        lastActivityAt: "2026-01-01T00:00:00.000Z",
        appVisible: true,
      }),
    ).resolves.toBe(false);
  });

  it("does not expose the daemon-global browser host broker to a Project session", async () => {
    const authorizer = createHarness(["project.use", "agent.interact"]);
    await expect(
      authorizer.allowsInbound({
        type: "browser.automation.execute.response",
        payload: {
          requestId: "guessed-browser-request",
          ok: false,
          error: {
            code: "browser_execution_failed",
            message: "spoofed",
            retryable: false,
          },
        },
      }),
    ).resolves.toBe(false);
  });

  it("uses the classified approval leaf and treats deny as non-authorizing", async () => {
    const authorizer = createHarness(["project.use", "approval.file", "approval.command"]);
    await expect(
      authorizer.allowsInbound({
        type: "agent_permission_response",
        agentId: "agent-a",
        requestId: "file-request",
        response: { behavior: "allow" },
      }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "agent_permission_response",
        agentId: "agent-a",
        requestId: "command-request",
        response: { behavior: "allow" },
      }),
    ).resolves.toBe(false);
    await expect(
      authorizer.allowsInbound({
        type: "agent_permission_response",
        agentId: "agent-a",
        requestId: "command-request",
        response: { behavior: "deny" },
      }),
    ).resolves.toBe(true);
  });

  it("answers a tool outside the named classes through approval.other", async () => {
    // Without this leaf the request maps to nothing and no level can ever answer
    // it, which reads to the user as a prompt that hangs forever.
    const withoutLeaf = createHarness(["project.use", "approval.file", "approval.command"]);
    await expect(
      withoutLeaf.allowsInbound({
        type: "agent_permission_response",
        agentId: "agent-a",
        requestId: "other-request",
        response: { behavior: "allow" },
      }),
    ).resolves.toBe(false);
    const withLeaf = createHarness(["project.use", "approval.other"]);
    await expect(
      withLeaf.allowsInbound({
        type: "agent_permission_response",
        agentId: "agent-a",
        requestId: "other-request",
        response: { behavior: "allow" },
      }),
    ).resolves.toBe(true);
  });

  it("requires terminal.use for both terminal IDs and workspace-scoped creation", async () => {
    const authorizer = createHarness(["project.use", "terminal.use"]);
    await expect(
      authorizer.allowsInbound({
        type: "capture_terminal_request",
        terminalId: "terminal-a",
        requestId: "capture-a",
        stripAnsi: true,
      }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "capture_terminal_request",
        terminalId: "terminal-b",
        requestId: "capture-b",
        stripAnsi: true,
      }),
    ).resolves.toBe(false);
  });
});

describe("managed workspace.create", () => {
  it("requires the leaf and an explicit existing Project with an exact owned source root", async () => {
    const authorizer = createHarness(["project.use", "workspace.create"]);
    for (const source of [
      { kind: "directory" as const, projectId: "project-a", path: "/work/a" },
      { kind: "worktree" as const, projectId: "project-a" },
      { kind: "worktree" as const, projectId: "project-a", cwd: "/work/a" },
    ]) {
      await expect(
        authorizer.allowsInbound({
          type: "workspace.create.request",
          requestId: "allowed",
          source,
        }),
      ).resolves.toBe(true);
    }
    for (const source of [
      { kind: "directory" as const, path: "/work/a" },
      { kind: "directory" as const, projectId: "new-project", path: "/work/a" },
      { kind: "directory" as const, projectId: "project-b", path: "/work/b" },
      { kind: "directory" as const, projectId: "project-a", path: "/work/b" },
      { kind: "directory" as const, projectId: "project-a", path: "/work/a/child" },
      { kind: "worktree" as const, projectId: "project-b" },
      { kind: "worktree" as const, projectId: "project-a", cwd: "/work/b" },
      { kind: "worktree" as const, cwd: "/work/a" },
    ]) {
      await expect(
        authorizer.allowsInbound({
          type: "workspace.create.request",
          requestId: "denied",
          source,
        }),
      ).resolves.toBe(false);
    }
    await expect(
      createHarness(["project.use", "agent.create"]).allowsInbound({
        type: "workspace.create.request",
        requestId: "old-grant",
        source: { kind: "directory", projectId: "project-a", path: "/work/a" },
      }),
    ).resolves.toBe(false);
  });

  it("rejects symlink source and generated-destination escapes while allowing the normal worktree root", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "managed-workspace-create-"));
    const projectA = path.join(root, "project-a");
    const projectB = path.join(root, "project-b");
    const clisbotHome = path.join(root, "clisbot");
    await Promise.all([mkdir(projectA), mkdir(projectB), mkdir(clisbotHome)]);
    execFileSync("git", ["init", "-b", "main"], { cwd: projectA, stdio: "pipe" });
    const link = path.join(projectA, "foreign-link");
    await symlink(projectB, link, process.platform === "win32" ? "junction" : "dir");
    const authorizer = createHarness(["project.use", "workspace.create"], {
      projectA,
      projectB,
    });
    try {
      await expect(
        authorizer.allowsInbound({
          type: "workspace.create.request",
          requestId: "symlink",
          source: { kind: "directory", projectId: "project-a", path: link },
        }),
      ).resolves.toBe(false);
      await expect(authorizer.allowsWorktreeDestination(projectA, clisbotHome)).resolves.toBe(true);
      const destination = await getClisbotWorktreesRoot(projectA, clisbotHome);
      await mkdir(path.dirname(destination), { recursive: true });
      await symlink(projectB, destination, process.platform === "win32" ? "junction" : "dir");
      await expect(authorizer.allowsWorktreeDestination(projectA, clisbotHome)).resolves.toBe(
        false,
      );
    } finally {
      authorizer.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("managed resource denial explanations", () => {
  it("explains terminal permission denial inside a visible project", async () => {
    const authorizer = createHarness(["project.use", "agent.interact"]);
    const message = {
      type: "create_terminal_request" as const,
      requestId: "denied",
      workspaceId: "workspace-a",
      cwd: "/work/a",
    };
    await expect(authorizer.allowsInbound(message)).resolves.toBe(false);
    await expect(authorizer.denialCode(message)).resolves.toBe("access_denied");
    await expect(
      authorizer.denialCode({
        type: "capture_terminal_request",
        requestId: "capture",
        terminalId: "terminal-a",
      }),
    ).resolves.toBe("access_denied");
  });
  it.each(["workspace-b", "missing-workspace"])(
    "does not disclose foreign or missing target %s",
    async (workspaceId) => {
      const authorizer = createHarness(["project.use"]);
      await expect(
        authorizer.denialCode({
          type: "create_terminal_request",
          requestId: "denied",
          workspaceId,
          cwd: "/work/a",
        }),
      ).resolves.toBe("resource_not_found");
    },
  );
  it("keeps unknown and foreign terminal IDs indistinguishable", async () => {
    const authorizer = createHarness(["project.use"]);
    for (const terminalId of ["terminal-b", "missing-terminal"]) {
      await expect(
        authorizer.denialCode({
          type: "capture_terminal_request",
          requestId: "capture",
          terminalId,
        }),
      ).resolves.toBe("resource_not_found");
    }
  });
});

it("authorizes retained file tokens by the owning archived Agent, never the supplied cwd", async () => {
  const authorizer = createHarness(["project.use"], { archivedAgent: true });
  const request = {
    type: "file_download_token_request" as const,
    requestId: "download",
    cwd: "/work/a",
    path: "uploads/file/file.txt",
  };
  await expect(authorizer.allowsInbound({ ...request, agentId: "agent-a" })).resolves.toBe(true);
  await expect(authorizer.allowsInbound({ ...request, agentId: "agent-b" })).resolves.toBe(false);
  await expect(authorizer.allowsInbound({ ...request, agentId: "agent-legacy" })).resolves.toBe(
    false,
  );
});

describe("Terminal and Terminal profiles", () => {
  const profileOnly = ["project.use", "terminal.profile.use"] as const;
  const create = (profileId?: string) => ({
    type: "create_terminal_request" as const,
    cwd: "/work/a",
    workspaceId: "workspace-a",
    requestId: "create",
    ...(profileId === undefined ? {} : { profileId }),
  });
  afterEach(() => forgetTerminalLaunch("terminal-a"));

  it("launches only granted profiles, and never a shell, from Terminal profiles alone", async () => {
    const authorizer = createHarness(profileOnly, {}, { terminalProfiles: ["claude"] });
    await expect(authorizer.allowsInbound(create("claude"))).resolves.toBe(true);
    await expect(authorizer.allowsInbound(create("codex"))).resolves.toBe(false);
    await expect(authorizer.allowsInbound(create())).resolves.toBe(false);
  });

  it("lets Terminal launch a shell and every profile", async () => {
    const authorizer = createHarness(["project.use", "terminal.use"]);
    await expect(authorizer.allowsInbound(create())).resolves.toBe(true);
    await expect(authorizer.allowsInbound(create("anything"))).resolves.toBe(true);
  });

  it("reaches a running terminal by how it was launched: a profile terminal, not a shell", async () => {
    const authorizer = createHarness(profileOnly, {}, { terminalProfiles: "*" });
    await authorizer.ready();
    const capture = {
      type: "capture_terminal_request" as const,
      terminalId: "terminal-a",
      requestId: "capture",
      stripAnsi: true,
    };
    // Unrecorded counts as a shell, so a lost record fails closed.
    await expect(authorizer.allowsInbound(capture)).resolves.toBe(false);
    recordTerminalLaunch("terminal-a", { profileId: "claude" });
    await expect(authorizer.allowsInbound(capture)).resolves.toBe(true);
    expect(authorizer.allowsTerminalSync("terminal-a")).toBe(true);
  });

  it("delivers the reply to a profile launch to a user without the shell", async () => {
    const authorizer = createHarness(profileOnly, {}, { terminalProfiles: ["claude"] });
    await expect(authorizer.allowsInbound(create("claude"))).resolves.toBe(true);
    recordTerminalLaunch("terminal-a", { profileId: "claude" });
    const reply = (terminalId: string) =>
      ({
        type: "create_terminal_response",
        payload: {
          terminal: { id: terminalId, name: "Claude", cwd: "/work/a", workspaceId: "workspace-a" },
          error: null,
          requestId: "create",
        },
      }) as never;
    expect(authorizer.allowsOutbound(reply("terminal-a"))).toBe(true);
    // A CLI that exited at once still answers its requester.
    expect(authorizer.allowsOutbound(reply("terminal-gone"))).toBe(true);
    // A shell's reply is not a profile user's to see.
    forgetTerminalLaunch("terminal-a");
    expect(authorizer.allowsOutbound(reply("terminal-a"))).toBe(false);
  });

  it("needs the terminal rule on both the cwd's Project and the workspace's", async () => {
    const authorizer = createHarness(["project.use", "terminal.use"]);
    await expect(
      authorizer.allowsInbound({ ...create(), cwd: "/work/b", workspaceId: "workspace-a" }),
    ).resolves.toBe(false);
    await expect(
      authorizer.allowsInbound({ ...create(), cwd: "/work/a", workspaceId: "workspace-b" }),
    ).resolves.toBe(false);
  });

  it("admits terminal lists with Terminal profiles, leaving each terminal to its own rule", async () => {
    const authorizer = createHarness(profileOnly, {}, { terminalProfiles: ["claude"] });
    await expect(
      authorizer.allowsInbound({
        type: "subscribe_terminals_request",
        cwd: "/work/a",
        workspaceId: "workspace-a",
      } as never),
    ).resolves.toBe(true);
    await expect(authorizer.allowsWorkspaceTerminals("workspace-a")).resolves.toBe(true);
    await expect(
      createHarness(["project.use"]).allowsWorkspaceTerminals("workspace-a"),
    ).resolves.toBe(false);
  });
});

describe("Project creation and Add project folder search", () => {
  const hostCreator = {
    daemonPrivileges: ["project.use", "workspace.manage"] as ProjectPrivilege[],
  };
  const previous = {
    allow: process.env.CLISBOT_PROJECT_FOLDERS_ALLOW,
    deny: process.env.CLISBOT_PROJECT_FOLDERS_DENY,
  };
  beforeEach(() => {
    process.env.CLISBOT_PROJECT_FOLDERS_ALLOW = "/free/**";
    process.env.CLISBOT_PROJECT_FOLDERS_DENY = "/free/secret/**";
  });
  afterEach(() => {
    for (const [key, value] of [
      ["CLISBOT_PROJECT_FOLDERS_ALLOW", previous.allow],
      ["CLISBOT_PROJECT_FOLDERS_DENY", previous.deny],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const add = (cwd: string) => ({ type: "project.add.request" as const, cwd, requestId: "add" });

  it("creates where the Host policy and the grant's rules allow, never inside a Project", async () => {
    const authorizer = createHarness(["project.use"], {}, hostCreator);
    await expect(authorizer.allowsInbound(add("/free/app"))).resolves.toBe(true);
    await expect(authorizer.allowsInbound(add("/free/secret/keys"))).resolves.toBe(false);
    await expect(authorizer.allowsInbound(add("/elsewhere/app"))).resolves.toBe(false);
    await expect(authorizer.allowsInbound(add("/work/a/nested"))).resolves.toBe(false);
    const narrowed = createHarness(
      ["project.use"],
      {},
      {
        ...hostCreator,
        projectFolders: [
          { allow: [`${path.resolve("/free/qc").replaceAll("\\", "/")}/**`], deny: [] },
        ],
      },
    );
    await expect(narrowed.allowsInbound(add("/free/qc/app"))).resolves.toBe(true);
    await expect(narrowed.allowsInbound(add("/free/app"))).resolves.toBe(false);
  });

  it("searches folders only for a Host creator, and only where it may create or on the way", async () => {
    const search = { type: "directory_suggestions_request" as const, query: "a", requestId: "s" };
    await expect(createHarness(["project.use"]).allowsInbound(search)).resolves.toBe(false);
    const authorizer = createHarness(["project.use"], {}, hostCreator);
    await expect(authorizer.allowsInbound(search)).resolves.toBe(true);
    const entries = ["/free/app", "/free", "/", "/elsewhere", "/work/a/sub", "/free/secret/x"].map(
      (folder) => ({ path: folder, kind: "directory" as const }),
    );
    const visible = await authorizer.filterProjectFolderSearch(entries);
    expect(visible.map((entry) => entry.path)).toEqual(["/free/app", "/free", "/"]);
  });
});

describe("managed caller provenance", () => {
  it.each(["agent-a", "agent-b", "missing-agent"])(
    "checks caller %s before creation can inherit workspace state or provenance",
    async (callerAgentId) => {
      const authorizer = createHarness(["project.use", "agent.create", "workspace.create"]);
      const expected = callerAgentId === "agent-a";
      await expect(
        authorizer.allowsInbound({
          type: "create_agent_request",
          requestId: "caller-agent",
          projectId: "project-a",
          workspaceId: "workspace-a",
          callerAgentId,
          config: { provider: "codex", cwd: "/work/a", model: "gpt-5.6", thinkingOptionId: "high" },
          labels: {},
        }),
      ).resolves.toBe(expected);
      await expect(
        authorizer.allowsInbound({
          type: "workspace.create.request",
          requestId: "caller-workspace",
          callerAgentId,
          source: { kind: "directory", projectId: "project-a", path: "/work/a" },
        }),
      ).resolves.toBe(expected);
    },
  );
});

describe("provider usage access", () => {
  it("uses provider configuration grants without opening daemon configuration or other agent scopes", async () => {
    const authorizer = createHarness(["project.use"]);
    await authorizer.ready();
    expect(authorizer.canReadUsageProvider("codex")).toBe(true);
    expect(authorizer.canReadUsageProvider("claude")).toBe(false);
    expect(authorizer.canReadUsageProvider(undefined)).toBe(false);
    await expect(
      authorizer.allowsInbound({ type: "usage.list_reports.request", requestId: "all" }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "usage.list_reports.request",
        requestId: "mine",
        agentId: "agent-a",
      }),
    ).resolves.toBe(true);
    await expect(
      authorizer.allowsInbound({
        type: "usage.list_reports.request",
        requestId: "other",
        agentId: "agent-b",
      }),
    ).resolves.toBe(false);
    await expect(
      authorizer.allowsInbound({ type: "get_daemon_config_request", requestId: "config" }),
    ).resolves.toBe(false);
    expect(
      authorizer.allowsOutbound({
        type: "usage.list_reports.response",
        payload: { requestId: "all", error: null },
      }),
    ).toBe(true);
  });
  it("denies usage without project use even if a provider configuration is listed", async () => {
    const authorizer = createHarness([]);
    await authorizer.ready();
    expect(authorizer.canReadUsageProvider("codex")).toBe(false);
    await expect(
      authorizer.allowsInbound({ type: "provider.usage.list.request", requestId: "legacy" }),
    ).resolves.toBe(false);
    await expect(
      authorizer.allowsInbound({ type: "usage.list_reports.request", requestId: "modern" }),
    ).resolves.toBe(false);
  });
});

it("a Project grant never delegates the daemon's saved-host credentials", async () => {
  const authorizer = createHarness([
    "project.use",
    "workspace.create",
    "agent.interact",
    "agent.create",
  ]);
  for (const message of [
    { type: "hosts.list.request", requestId: "list" },
    { type: "hosts.add.request", requestId: "add", input: { connection: "127.0.0.1:6767" } },
    {
      type: "hosts.update.request",
      requestId: "update",
      registrationId: "saved-private",
      patch: { enabled: true },
    },
    { type: "hosts.remove.request", requestId: "remove", registrationId: "saved-private" },
    {
      type: "hosts.route.open.request",
      requestId: "open",
      serverId: "private-b",
      scopeId: "scope",
    },
    { type: "hosts.link.open.request", requestId: "link", channelId: "scope" },
    { type: "hosts.route.frame.request", routeId: "route", data: "{}", binary: false },
    { type: "hosts.route.close.request", routeId: "route" },
  ] as const)
    expect(await authorizer.allowsInbound(message)).toBe(false);
});

describe("CB-01: agent configuration on every create path, and unknown types fail closed", () => {
  const FULL_APPROVALS = [
    "approval.file",
    "approval.config",
    "approval.command",
    "approval.command.destructive",
    "approval.channel",
    "approval.other",
  ] as const satisfies readonly ProjectPrivilege[];
  const granted = {
    provider: "codex",
    cwd: "/work/a",
    model: "gpt-5.6",
    thinkingOptionId: "high",
  } as const;

  function agentCreate(
    config: Record<string, unknown>,
    placement: { workspaceId?: string; projectId?: string } = {},
  ) {
    return {
      type: "agent.create.request" as const,
      requestId: "agent-create",
      config: config as typeof granted,
      labels: {},
      ...placement,
    };
  }

  function workspaceCreate(agent: Record<string, unknown> | undefined) {
    return {
      type: "workspace.create.request" as const,
      requestId: "workspace-create",
      source: { kind: "directory" as const, projectId: "project-a", path: "/work/a" },
      ...(agent
        ? {
            agent: { labels: {}, ...agent } as {
              labels: Record<string, string>;
              config: typeof granted;
            },
          }
        : {}),
    };
  }

  it("denies agent.create.request without a workspace or project to a member with no permissions", async () => {
    const none = createHarness([]);
    await expect(none.allowsInbound(agentCreate(granted))).resolves.toBe(false);
    await expect(none.allowsInbound(agentCreate({ ...granted, cwd: "/etc" }))).resolves.toBe(false);
    // Even with agent.create, a cwd outside every granted Project is refused.
    const creator = createHarness(["project.use", "agent.create"]);
    await expect(creator.allowsInbound(agentCreate({ ...granted, cwd: "/etc" }))).resolves.toBe(
      false,
    );
    await expect(creator.allowsInbound(agentCreate(granted))).resolves.toBe(true);
  });

  it("checks provider and unattended mode on agent.create.request with a workspaceId", async () => {
    const creator = createHarness(["project.use", "agent.create"]);
    const inWorkspace = { workspaceId: "workspace-a" };
    await expect(creator.allowsInbound(agentCreate(granted, inWorkspace))).resolves.toBe(true);
    await expect(
      creator.allowsInbound(agentCreate({ ...granted, provider: "claude" }, inWorkspace)),
    ).resolves.toBe(false);
    await expect(
      creator.allowsInbound(agentCreate({ ...granted, modeId: "full-access" }, inWorkspace)),
    ).resolves.toBe(false);
    await expect(
      creator.allowsInbound(agentCreate({ ...granted, cwd: "/work/b" }, inWorkspace)),
    ).resolves.toBe(false);
    await expect(
      createHarness(["project.use", "agent.create", ...FULL_APPROVALS]).allowsInbound(
        agentCreate({ ...granted, modeId: "full-access" }, inWorkspace),
      ),
    ).resolves.toBe(true);
  });

  it("checks the initial agent of workspace.create.request against the grant", async () => {
    const creator = createHarness(["project.use", "workspace.create", "agent.create"]);
    await expect(creator.allowsInbound(workspaceCreate(undefined))).resolves.toBe(true);
    await expect(creator.allowsInbound(workspaceCreate({ config: granted }))).resolves.toBe(true);
    for (const config of [
      { ...granted, provider: "claude" },
      { ...granted, model: "gpt-unknown" },
      { ...granted, modeId: "full-access" },
      { ...granted, cwd: "/work/b" },
      { ...granted, cwd: "/etc" },
    ]) {
      await expect(creator.allowsInbound(workspaceCreate({ config }))).resolves.toBe(false);
    }
    await expect(
      creator.allowsInbound(workspaceCreate({ config: granted, projectId: "project-b" })),
    ).resolves.toBe(false);
    // Creating the workspace alone does not grant creating its agent.
    await expect(
      createHarness(["project.use", "workspace.create"]).allowsInbound(
        workspaceCreate({ config: granted }),
      ),
    ).resolves.toBe(false);
  });

  it("checks sessionMode on send_agent_message_request like a mode change", async () => {
    const send = (sessionMode?: string) => ({
      type: "send_agent_message_request" as const,
      requestId: "send",
      agentId: "agent-a",
      text: "hello",
      ...(sessionMode === undefined ? {} : { sessionMode }),
    });
    const member = createHarness(["project.use", "agent.interact"]);
    await expect(member.allowsInbound(send())).resolves.toBe(true);
    await expect(member.allowsInbound(send("auto"))).resolves.toBe(true);
    await expect(member.allowsInbound(send("full-access"))).resolves.toBe(false);
    await expect(member.allowsInbound(send("full-auto-accept"))).resolves.toBe(false);
    await expect(
      createHarness(["project.use", "agent.interact", ...FULL_APPROVALS]).allowsInbound(
        send("full-access"),
      ),
    ).resolves.toBe(true);
  });

  it("denies message types that are not explicitly allowed for a Project-scoped session", async () => {
    const member = createHarness(["project.use", "agent.create", "agent.interact"]);
    for (const message of [
      { type: "shutdown_server_request", requestId: "shutdown" },
      { type: "restart_server_request", requestId: "restart" },
      { type: "plugin.list.request", requestId: "plugins" },
      { type: "daemon.update.request", requestId: "update" },
    ] as const) {
      await expect(member.allowsInbound(message)).resolves.toBe(false);
    }
    await expect(
      member.allowsInbound({
        type: "hub.execution.agent.create.request",
        requestId: "hub-create",
        executionId: "execution",
        provider: "claude",
        cwd: "/work/a",
        prompt: "hi",
      }),
    ).resolves.toBe(false);
  });

  it("leaves an unrestricted (owner/admin) session unchanged", async () => {
    const owner = new ManagedResourceAuthorizer(
      new SessionAuthorization([]),
      {} as ProjectRegistry,
      {} as WorkspaceRegistry,
      {} as AgentManager,
      {} as ConstructorParameters<typeof ManagedResourceAuthorizer>[4],
      null,
      { isUnattendedConfiguration: async () => true },
    );
    await expect(owner.allowsInbound(agentCreate({ ...granted, cwd: "/etc" }))).resolves.toBe(true);
    await expect(
      owner.allowsInbound({ type: "shutdown_server_request", requestId: "shutdown" }),
    ).resolves.toBe(true);
  });
});
