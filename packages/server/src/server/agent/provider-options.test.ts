import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { createTestLogger } from "../../test-utils/test-logger.js";

import { AgentManager } from "./agent-manager.js";
import { foldFeatureValues } from "./option-controls.js";
import { stripUnknownProviderOptions, validateProviderOptions } from "./provider-options.js";
import { applyClaudeToolPolicy, ClaudeProviderOptionsSchema } from "./providers/claude/options.js";
import { applyCodexToolPolicy, CodexProviderOptionsSchema } from "./providers/codex/options.js";
import {
  buildOpenCodePermissionRules,
  OpenCodeProviderOptionsSchema,
} from "./providers/opencode/options.js";
import { buildProviderRegistry } from "./provider-registry.js";

const hubPolicy = {
  preapproved: [{ kind: "mcp" as const, server: "hub", tool: "finish_execution" }],
};

describe("provider-owned option schemas", () => {
  test("accepts Codex native workspace-write and network policy nesting", () => {
    expect(
      CodexProviderOptionsSchema.parse({
        approval_policy: "never",
        sandbox_mode: "workspace-write",
        sandbox_workspace_write: {
          writable_roots: ["/var/cache/npm"],
          network_access: false,
        },
        web_search: "disabled",
        features: {
          network_proxy: {
            enabled: true,
            domains: { "registry.npmjs.org": "allow", "*": "deny" },
          },
        },
      }),
    ).toMatchObject({
      sandbox_workspace_write: { writable_roots: ["/var/cache/npm"] },
    });
  });

  test("reports the exact invalid Codex option path", () => {
    expect(() =>
      validateProviderOptions("codex", CodexProviderOptionsSchema, {
        sandbox_workspace_write: { writable_roots: ["/tmp", 42] },
      }),
    ).toThrow("providerOptions.sandbox_workspace_write.writable_roots[1]");
  });

  test("accepts Claude permission and fail-closed sandbox settings", () => {
    expect(
      ClaudeProviderOptionsSchema.parse({
        allowedTools: ["Read"],
        disallowedTools: ["Bash(rm *)"],
        extraArgs: { chrome: null, model: "x" },
        sandbox: {
          enabled: true,
          failIfUnavailable: true,
          filesystem: { denyRead: ["~/.ssh/**"] },
          network: {
            allowedDomains: ["api.anthropic.com"],
            allowLocalBinding: false,
            allowUnixSockets: ["/var/run/docker.sock"],
          },
        },
        settings: { permissions: { ask: ["Bash(*)"], deny: ["Edit(.env)"] } },
      }),
    ).toMatchObject({
      extraArgs: { chrome: null, model: "x" },
      sandbox: { enabled: true, failIfUnavailable: true },
    });
  });

  test.each([true, 42, ["x"]])("rejects invalid Claude extra argument values: %j", (value) => {
    expect(() =>
      validateProviderOptions("claude", ClaudeProviderOptionsSchema, {
        extraArgs: { chrome: value },
      }),
    ).toThrow("providerOptions.extraArgs.chrome");
  });

  test("rejects a raw argument list for the SDK argument map", () => {
    expect(() =>
      validateProviderOptions("claude", ClaudeProviderOptionsSchema, {
        extraArgs: ["--chrome"],
      }),
    ).toThrow("providerOptions.extraArgs");
  });

  test("reports the exact invalid Claude option path", () => {
    expect(() =>
      validateProviderOptions("claude", ClaudeProviderOptionsSchema, {
        sandbox: { network: { allowLocalBinding: "yes" } },
      }),
    ).toThrow("providerOptions.sandbox.network.allowLocalBinding");
  });

  test("accepts OpenCode native permission patterns and external_directory", () => {
    expect(
      OpenCodeProviderOptionsSchema.parse({
        permission: {
          bash: { "*": "ask", "git status": "allow" },
          external_directory: { "*": "deny", "/var/cache/npm/**": "allow" },
        },
      }),
    ).toMatchObject({ permission: { bash: { "*": "ask" } } });
  });

  test("reports the exact invalid OpenCode option path", () => {
    expect(() =>
      validateProviderOptions("opencode", OpenCodeProviderOptionsSchema, {
        permission: { bash: { "git status": "sometimes" } },
      }),
    ).toThrow('providerOptions.permission.bash["git status"]');
  });

  test.each([
    ["codex", CodexProviderOptionsSchema, { cwd: "/tmp" }, "cwd"],
    ["claude", ClaudeProviderOptionsSchema, { hooks: {} }, "hooks"],
    ["opencode", OpenCodeProviderOptionsSchema, { mcp: {} }, "mcp"],
  ])("never passes on Clisbot-owned or executable %s keys", (provider, schema, options, key) => {
    const warnings: string[][] = [];
    const parsed = validateProviderOptions(provider, schema, options, (_provider, keys) =>
      warnings.push(keys),
    );
    expect(parsed).toEqual({});
    expect(warnings).toEqual([[key]]);
  });

  test("all schemas reject non-JSON values", () => {
    const unsafe = { permission: { bash: () => true } };
    expect(z.json().safeParse(unsafe).success).toBe(false);
    expect(OpenCodeProviderOptionsSchema.safeParse(unsafe).success).toBe(false);
  });
});

// Production (2026-12-06): a Hub from before v2.2.6 sends composer values as legacy
// `featureValues`, which this Host folds into providerOptions. It adds `auto_accept` for a Route
// that accepts automatically and copies `plan_mode`/`service_tier` across providers. A 2.2.5
// Host ignored keys a provider did not have; the strict schemas failed every such Agent create
// ("Invalid providerOptions for 'claude': Unrecognized keys").
describe("options an older Hub sends", () => {
  const collect = () => {
    const warnings: { provider: string; keys: string[] }[] = [];
    return {
      warnings,
      warn: (provider: string, keys: string[]) => warnings.push({ provider, keys }),
    };
  };
  const hubFeatureValues = { auto_accept: true, plan_mode: true, service_tier: "fast" };

  test("Claude drops the keys it never had and keeps its own", () => {
    const { warnings, warn } = collect();
    const { providerOptions } = foldFeatureValues({
      featureValues: { ...hubFeatureValues, fast_mode: true },
    });
    expect(
      validateProviderOptions("claude", ClaudeProviderOptionsSchema, providerOptions, warn),
    ).toEqual({
      fast_mode: true,
    });
    expect(warnings).toEqual([
      { provider: "claude", keys: ["auto_accept", "plan_mode", "service_tier"] },
    ]);
  });

  test("Codex keeps plan_mode and service_tier and drops auto_accept", () => {
    const { warnings, warn } = collect();
    const { providerOptions } = foldFeatureValues({ featureValues: hubFeatureValues });
    expect(
      validateProviderOptions("codex", CodexProviderOptionsSchema, providerOptions, warn),
    ).toEqual({
      plan_mode: true,
      service_tier: "fast",
    });
    expect(warnings).toEqual([{ provider: "codex", keys: ["auto_accept"] }]);
  });

  test("a known key with an invalid value still fails, naming only that key", () => {
    const attempt = () =>
      validateProviderOptions(
        "codex",
        CodexProviderOptionsSchema,
        { auto_accept: true, sandbox_mode: "everything" },
        () => undefined,
      );
    expect(attempt).toThrow("providerOptions.sandbox_mode");
    expect(attempt).not.toThrow("auto_accept");
  });

  test("an unknown nested key is dropped with its path", () => {
    const { warnings, warn } = collect();
    expect(
      validateProviderOptions(
        "claude",
        ClaudeProviderOptionsSchema,
        { sandbox: { enabled: true, legacy: 1 } },
        warn,
      ),
    ).toEqual({ sandbox: { enabled: true } });
    expect(warnings).toEqual([{ provider: "claude", keys: ["sandbox.legacy"] }]);
  });

  test("a live patch loses only the unknown keys, so its null removals survive", () => {
    expect(
      stripUnknownProviderOptions(
        "claude",
        ClaudeProviderOptionsSchema,
        { auto_accept: true, fast_mode: null },
        () => undefined,
      ),
    ).toEqual({ fast_mode: null });
  });

  test("an Agent create from such a Hub reaches Claude with the legacy keys dropped", async () => {
    const logger = createTestLogger();
    const registry = buildProviderRegistry(logger, {});
    const manager = new AgentManager({
      logger,
      clients: { claude: registry.claude.createClient(logger) },
      providerDefinitions: { claude: registry.claude },
    });
    const created = await manager.createAgent(
      {
        provider: "claude",
        cwd: "/tmp",
        model: "sonnet",
        providerOptions: foldFeatureValues({ featureValues: hubFeatureValues }).providerOptions,
      },
      undefined,
      { workspaceId: undefined },
    );
    try {
      expect(created.provider).toBe("claude");
    } finally {
      await manager.closeAgent?.(created.id).catch(() => undefined);
    }
  });
});

describe("exact MCP preapproval mappings", () => {
  test("unsupported providers fail closed with an unattended-execution error", () => {
    const registry = buildProviderRegistry(createTestLogger());
    expect(() =>
      registry.pi.applyToolPolicy(
        {
          provider: "pi",
          cwd: "/tmp",
          mcpServers: { hub: { type: "http", url: "http://127.0.0.1/hub" } },
        },
        hubPolicy,
      ),
    ).toThrow("cannot preapprove exact MCP tools for unattended execution");
  });

  test("Codex enables and approves only the granted server tool", () => {
    expect(
      applyCodexToolPolicy(
        {
          mcp_servers: {
            hub: { url: "http://127.0.0.1/hub" },
            unrelated: { url: "http://127.0.0.1/unrelated" },
          },
        },
        hubPolicy,
      ),
    ).toEqual({
      mcp_servers: {
        hub: {
          url: "http://127.0.0.1/hub",
          enabled_tools: ["finish_execution"],
          default_tools_approval_mode: "prompt",
          tools: { finish_execution: { approval_mode: "approve" } },
        },
        unrelated: { url: "http://127.0.0.1/unrelated" },
      },
    });
  });

  test("Claude adds the exact MCP identity without replacing deny rules", () => {
    expect(
      applyClaudeToolPolicy(
        { allowedTools: ["Read"], disallowedTools: ["Bash", "mcp__hub__reply"] },
        hubPolicy,
      ),
    ).toEqual({
      allowedTools: ["Read", "mcp__hub__finish_execution"],
      disallowedTools: ["Bash", "mcp__hub__reply"],
    });
  });

  test("OpenCode keeps authored ask or deny rules after internal grants", () => {
    expect(
      buildOpenCodePermissionRules(
        {
          permission: {
            hub_finish_execution: "deny",
            bash: "ask",
          },
        },
        hubPolicy,
      ),
    ).toEqual([
      { permission: "hub_finish_execution", pattern: "*", action: "allow" },
      { permission: "hub_finish_execution", pattern: "*", action: "deny" },
      { permission: "bash", pattern: "*", action: "ask" },
    ]);
  });
});

describe("configured provider options", () => {
  test.each(["options", "params"] as const)(
    "Pi imports read sessionDir from config %s",
    async (key) => {
      const dir = mkdtempSync(join(tmpdir(), "provider-options-import-"));
      try {
        const file = join(dir, "native.jsonl");
        writeFileSync(
          file,
          JSON.stringify({
            type: "session",
            version: 3,
            id: "native",
            cwd: "/tmp/options-project",
          }) + "\n",
        );
        const logger = createTestLogger();
        const registry = buildProviderRegistry(logger, {
          providerOverrides: { pi: { [key]: { sessionDir: dir } } },
        });
        const sessions = await registry.pi.createClient(logger).listImportableSessions!({
          cwd: "/tmp/options-project",
        });
        expect(sessions.map((session) => session.providerHandleId)).toEqual([file]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("a provider without option handling ignores the record", async () => {
    const logger = createTestLogger();
    const registry = buildProviderRegistry(logger, {
      isDev: true,
      providerOverrides: { mock: { options: { arbitrary: { base: true } } } },
    });
    const session = await registry.mock
      .createClient(logger)
      .createSession({ provider: "mock", cwd: "/tmp", providerOptions: { more: [1] } });
    expect(session.provider).toBe("mock");
    await session.close();
  });

  test("config options reach Claude and provider validation reaches the create caller", async () => {
    const logger = createTestLogger();
    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: { options: { sandbox: { network: { allowLocalBinding: "yes" } } } },
      },
    });
    const manager = new AgentManager({
      logger,
      clients: { claude: registry.claude.createClient(logger) },
      providerDefinitions: { claude: registry.claude },
    });
    await expect(
      manager.createAgent({ provider: "claude", cwd: "/tmp", model: "sonnet" }, undefined, {
        workspaceId: undefined,
      }),
    ).rejects.toThrow("providerOptions.sandbox.network.allowLocalBinding");
  });
});
