import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageReport } from "@clisbot/plugin/server/usage";
import type { UsageInput } from "../shared/input.js";
import { discover, fetchUsage } from "./usage.js";
import { isolateUsageCache } from "./test-cache.js";
import { MIN_USAGE_INTERVAL_MS } from "./usage-reading.js";

const cacheDirectory = isolateUsageCache().directory;
const PROFILE = "https://api.anthropic.com/api/oauth/profile";
const USAGE = "https://api.anthropic.com/api/oauth/usage";

/** One Claude home whose `.credentials.json` a rotation tool can swap between accounts. */
let claudeHome: string;
let now: number;
const lookup = () => ({
  claudeHome,
  home: claudeHome,
  env: {},
  platform: "linux" as const,
  now: () => now,
});

beforeEach(() => {
  claudeHome = mkdtempSync(join(tmpdir(), "claude-rotation-"));
  now = Date.parse("2026-12-04T08:00:00Z");
});
afterEach(() => {
  rmSync(claudeHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function useAccount(
  name: string,
  plan: { subscriptionType?: string; rateLimitTier?: string } = { subscriptionType: "max" },
): void {
  writeFileSync(
    join(claudeHome, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: `token-${name}`, ...plan } }),
  );
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function usageBody(fiveHour: number) {
  return {
    five_hour: { utilization: fiveHour, resets_at: "2026-12-04T10:00:00Z" },
    seven_day: { utilization: 40, resets_at: "2026-12-08T00:00:00Z" },
  };
}

/** A Claude API double: the token decides the account, `usage` decides each usage answer. */
function claudeApi(usage: (token: string) => Response | Promise<Response>) {
  const calls = { profile: 0, usage: [] as string[] };
  const api: typeof fetch = async (url, init) => {
    const token = new Headers(init?.headers).get("Authorization")!.replace("Bearer token-", "");
    if (url.toString() === PROFILE) {
      calls.profile++;
      return json({
        account: { uuid: `${token}-account`, email: `${token}@example.test` },
        organization: { uuid: `${token}-org` },
      });
    }
    if (url.toString() !== USAGE) throw new Error(`Unmocked fetch: ${url.toString()}`);
    calls.usage.push(token);
    return usage(token);
  };
  return { api, calls };
}

function fiveHourPct(report: UsageReport): number | null | undefined {
  if (report.status !== "available") throw new Error(`Expected numbers, got ${report.status}`);
  return report.windows.find((window) => window.id === "five_hour")?.usedPct;
}

async function onlyAccount(api: typeof fetch) {
  const accounts = await discover({ kind: "global" }, lookup(), api);
  expect(accounts).toHaveLength(1);
  return accounts[0]!;
}

it("uses only opted-in Claude profiles globally and keeps session discovery isolated", async () => {
  const pool = join(claudeHome, "account-profiles");
  const names = ["alice", "bob", "carol"];
  useAccount("old");
  for (const name of [...names, "unlisted"]) {
    const dir = join(pool, name + "@example.test");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "token-" + name } }),
    );
  }
  const { api } = claudeApi((token) => json(usageBody([0, 100, 10][names.indexOf(token)]!)));
  const global = () => discover({ kind: "global" }, lookup(), api);
  const select = (active: string) =>
    writeFileSync(join(pool, "selected.json"), JSON.stringify({ active }));
  select("carol@example.test");
  expect((await onlyAccount(api)).label).toBe("old@example.test");
  writeFileSync(join(pool, "usage.json"), JSON.stringify(names.map((n) => n + "@example.test")));
  const cards = await global();
  expect(cards.map((c) => c.label)).toEqual([
    "alice@example.test",
    "bob@example.test",
    "● Active · carol@example.test",
  ]);
  expect(
    await Promise.all(
      cards.map(async (c) => fiveHourPct(await fetchUsage(c.input as UsageInput, api, lookup()))),
    ),
  ).toEqual([0, 100, 10]);
  const firstLabel = (items: typeof cards) =>
    items.map((card) => card.label ?? "").sort((a, b) => a.localeCompare(b))[0];
  expect(firstLabel(cards)).toBe("● Active · carol@example.test");
  select("bob@example.test");
  const next = await global();
  expect(firstLabel(next)).toBe("● Active · bob@example.test");
  expect(next.map((c) => c.key)).toEqual(cards.map((c) => c.key));
  expect(next.map((c) => c.label)).toEqual([
    "alice@example.test",
    "● Active · bob@example.test",
    "carol@example.test",
  ]);
  const session = await discover(
    {
      kind: "session",
      provider: "claude",
      env: { CLAUDE_CONFIG_DIR: join(pool, "alice@example.test") },
    },
    { ...lookup(), claudeHome: undefined },
    api,
  );
  expect(session.map((c) => c.label)).toEqual(["alice@example.test"]);
  writeFileSync(join(pool, "usage.json"), JSON.stringify(["../old"]));
  expect((await onlyAccount(api)).label).toBe("old@example.test");
});

describe("a login whose credentials a tool swaps between accounts", () => {
  it("keeps showing the card's own account, marked, instead of the new account's numbers", async () => {
    const { api, calls } = claudeApi((token) => json(usageBody(token === "alice" ? 12 : 88)));
    useAccount("alice", { subscriptionType: "pro", rateLimitTier: "default_1x" });
    const alice = await onlyAccount(api);
    expect(alice).toMatchObject({ key: "alice-account.alice-org", label: "alice@example.test" });
    const initial = await fetchUsage(alice.input as UsageInput, api, lookup());
    expect(fiveHourPct(initial)).toBe(12);
    expect(initial).toMatchObject({ planLabel: "Pro 1x" });

    useAccount("bob", { subscriptionType: "max", rateLimitTier: "default_claude_max_20x" });
    now += 60_000;
    const report = await fetchUsage(alice.input as UsageInput, api, lookup());
    expect(fiveHourPct(report)).toBe(12);
    expect(report).toMatchObject({
      planLabel: "Pro 1x",
      observedAt: "2026-12-04T08:00:00.000Z",
      details: [
        {
          id: "last_reading",
          value: "1m ago · login switched to bob@example.test",
          tone: "warning",
        },
      ],
    });
    // Bob's token was identified but never used to measure Alice's card.
    expect(calls.usage).toEqual(["alice"]);

    const bob = await onlyAccount(api);
    expect(bob).toMatchObject({ key: "bob-account.bob-org", label: "bob@example.test" });
    const bobReport = await fetchUsage(bob.input as UsageInput, api, lookup());
    expect(fiveHourPct(bobReport)).toBe(88);
    expect(bobReport).toMatchObject({ planLabel: "Max 20x" });
  });

  it("says the login switched when the card's account has no reading to show", async () => {
    const { api, calls } = claudeApi(() => json(usageBody(12)));
    useAccount("alice");
    const alice = await onlyAccount(api);
    useAccount("bob");
    await expect(fetchUsage(alice.input as UsageInput, api, lookup())).rejects.toThrow(
      "This Claude login now belongs to bob@example.test. Refresh the usage list.",
    );
    expect(calls.usage).toEqual([]);
  });

  it("gives one login one card even when a later profile call fails", async () => {
    const { api } = claudeApi(() => json(usageBody(12)));
    useAccount("alice");
    const first = await onlyAccount(api);
    const failing: typeof fetch = async () => json({}, 429);
    const sessionScope = { kind: "session" as const, provider: "claude", env: {} };
    const again = await discover(sessionScope, lookup(), failing);
    expect(again.map((account) => account.key)).toEqual([first.key]);
  });
});

describe("pacing shared through the disk cache", () => {
  it("calls the usage endpoint at most once per account in the minimum interval", async () => {
    let pct = 10;
    const { api, calls } = claudeApi(() => json(usageBody(pct)));
    useAccount("alice");
    const alice = await onlyAccount(api);
    expect(fiveHourPct(await fetchUsage(alice.input as UsageInput, api, lookup()))).toBe(10);

    pct = 20;
    now += MIN_USAGE_INTERVAL_MS - 1;
    // A second daemon has its own fetch and no memory of the first; only the disk is shared.
    const other = claudeApi(() => json(usageBody(pct)));
    const recent = await fetchUsage(alice.input as UsageInput, other.api, lookup());
    expect(fiveHourPct(recent)).toBe(10);
    expect(recent).toMatchObject({ observedAt: "2026-12-04T08:00:00.000Z" });
    expect(other.calls.usage).toEqual([]);

    now += 1;
    expect(fiveHourPct(await fetchUsage(alice.input as UsageInput, other.api, lookup()))).toBe(20);
    expect([...calls.usage, ...other.calls.usage]).toEqual(["alice", "alice"]);
  });

  it("lets one of several concurrent fetches call the endpoint", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { api, calls } = claudeApi(async () => {
      await gate;
      return json(usageBody(33));
    });
    useAccount("alice");
    const alice = await onlyAccount(api);
    const fetches = [1, 2, 3].map(() => fetchUsage(alice.input as UsageInput, api, lookup()));
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const reports = await Promise.all(fetches);
    expect(reports.map(fiveHourPct)).toEqual([33, 33, 33]);
    expect(calls.usage).toEqual(["alice"]);
  });

  it("shows the last reading with its age on a 429 and waits out the cooldown", async () => {
    let limited = false;
    const { api, calls } = claudeApi(() =>
      limited ? json({}, 429, { "Retry-After": "600" }) : json(usageBody(55)),
    );
    useAccount("alice");
    const alice = await onlyAccount(api);
    await fetchUsage(alice.input as UsageInput, api, lookup());

    limited = true;
    now += 4 * 60_000;
    const stale = await fetchUsage(alice.input as UsageInput, api, lookup());
    expect(fiveHourPct(stale)).toBe(55);
    expect(stale).toMatchObject({
      observedAt: "2026-12-04T08:00:00.000Z",
      details: [{ id: "last_reading", value: "4m ago · rate limited" }],
    });

    now += 5 * 60_000;
    expect(fiveHourPct(await fetchUsage(alice.input as UsageInput, api, lookup()))).toBe(55);
    expect(calls.usage).toEqual(["alice", "alice"]);
  });

  it("reports a rate limit as an error only when there is no reading to show", async () => {
    const { api } = claudeApi(() => json({}, 429, { "Retry-After": "120" }));
    useAccount("alice");
    const alice = await onlyAccount(api);
    await expect(fetchUsage(alice.input as UsageInput, api, lookup())).rejects.toThrow(
      "Rate limited by Claude. Try again in 2m.",
    );
  });

  it("names the cause of a failed request", async () => {
    const dns = Object.assign(new Error("getaddrinfo ENOTFOUND api.anthropic.com"), {
      code: "ENOTFOUND",
    });
    const { api } = claudeApi(() => {
      throw new TypeError("fetch failed", { cause: dns });
    });
    useAccount("alice");
    const alice = await onlyAccount(api);
    await expect(fetchUsage(alice.input as UsageInput, api, lookup())).rejects.toThrow(
      "Claude usage request failed: fetch failed (getaddrinfo ENOTFOUND api.anthropic.com)",
    );
  });

  it("asks the profile endpoint once per token across processes", async () => {
    const first = claudeApi(() => json(usageBody(1)));
    const second = claudeApi(() => json(usageBody(1)));
    useAccount("alice");
    await onlyAccount(first.api);
    await onlyAccount(second.api);
    expect([first.calls.profile, second.calls.profile]).toEqual([1, 0]);
    const files = readdirSync(cacheDirectory());
    expect(files.some((name) => name.startsWith("token-"))).toBe(true);
    expect(files.join("\n")).not.toContain("alice");
  });
});
