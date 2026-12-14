import { discoverOmp, piAuthPath, readHarness, type StoreLookup } from "./stores.js";
import { formatWait } from "./http.js";
import {
  cachedTokenIdentity,
  identifyToken,
  readClaudeConfigIdentity,
  type ClaudeIdentity,
} from "./identity.js";
import { claudeUsageCacheDirectory, SharedCache } from "./shared-cache.js";
import { lastReading, readUsage } from "./usage-reading.js";
import type { UsageInput } from "../shared/input.js";
import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  type UsageAccount,
  type UsageScope,
  windowFromUsedPct,
  type UsageReport,
  type UsageWindow,
  type UsageDetail,
} from "@clisbot/plugin/server/usage";

const ApiNumberSchema = z.coerce.number().finite();

const execFileAsync = promisify(execFile);
const CLAUDE_KEYCHAIN_TIMEOUT_MS = 2_000;
const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";

const ClaudeCredentialsSchema = z.object({
  claudeAiOauth: z
    .object({
      accessToken: z.string().optional(),
      expiresAt: z.number().optional(),
      refreshToken: z.string().optional(),
      subscriptionType: z.string().optional(),
      rateLimitTier: z.string().optional(),
    })
    .optional(),
});

const ClaudeUsageWindowSchema = z.object({
  utilization: ApiNumberSchema,
  resets_at: z.string().nullish(),
});

// Model- and surface-scoped weekly limits live in a `limits[]` array rather than a
// top-level `seven_day_<model>` key. Entries are validated one at a time (see
// scopedLimitsFromResponse) so a single malformed or newly-shaped entry cannot take down
// the windows that already parsed from the top-level keys.
const ClaudeScopeLabelSchema = z
  .object({ id: z.string().nullish(), display_name: z.string().nullish() })
  .nullish();

const ClaudeLimitSchema = z.object({
  kind: z.string(),
  percent: ApiNumberSchema.nullish(),
  resets_at: z.string().nullish(),
  scope: z.object({ model: ClaudeScopeLabelSchema, surface: ClaudeScopeLabelSchema }).nullish(),
});

const ClaudeUsageResponseSchema = z.object({
  five_hour: ClaudeUsageWindowSchema.nullish(),
  seven_day: ClaudeUsageWindowSchema.nullish(),
  seven_day_opus: ClaudeUsageWindowSchema.nullish(),
  seven_day_omelette: ClaudeUsageWindowSchema.nullish(),
  // Deliberately permissive: an additive section must never regress the top-level
  // windows, so shape validation happens per entry rather than here.
  limits: z.array(z.unknown()).nullish(),
  extra_usage: z
    .object({
      is_enabled: z.boolean().optional(),
    })
    .nullish(),
});

type ClaudeCredentials = z.infer<typeof ClaudeCredentialsSchema>;
type ClaudeUsageResponse = z.infer<typeof ClaudeUsageResponseSchema>;
type ClaudeLimit = z.infer<typeof ClaudeLimitSchema>;

const SCOPED_WEEKLY_KIND = "weekly_scoped";

interface ClaudeCredentialRecord {
  expires?: number;
  oauth: { accessToken: string } & NonNullable<ClaudeCredentials["claudeAiOauth"]>;
}

function buildClaudePlan(
  subscriptionType: string | undefined,
  rateLimitTier: string | undefined,
): string | null {
  if (!subscriptionType) return null;
  const label = subscriptionType.charAt(0).toUpperCase() + subscriptionType.slice(1);
  const tier = rateLimitTier?.split("_").pop();
  return tier ? `${label} ${tier}` : label;
}

/**
 * A weekly limit scoped to one model or one surface, normalized away from whichever
 * shape of the response described it.
 *
 * The API describes the same limit two ways during the migration: a legacy top-level
 * `seven_day_<model>` key, and an entry in `limits[]`. Everything downstream works on
 * this one representation so the two shapes are reconciled exactly once, in
 * `reconcileScopedLimits`, rather than at each place a window is built.
 */
interface ScopedLimit {
  dimension: "model" | "surface";
  /** The API's own identifier. Null on every response observed so far. */
  id: string | null;
  /** Display name, or the id when the API sends no display name. */
  name: string;
  usedPct: number | null;
  resetsAt: string | null;
}

// Windows that describe no particular model or surface.
const UNSCOPED_WINDOWS: ReadonlyArray<{
  field: "five_hour" | "seven_day";
  id: string;
  label: string;
  shortLabel: string;
  summary: boolean;
}> = [
  { field: "five_hour", id: "five_hour", label: "Session", shortLabel: "5h", summary: true },
  { field: "seven_day", id: "weekly", label: "Weekly", shortLabel: "wk", summary: true },
];

// Scoped windows from before `limits[]` existed. Declaring the dimension here is what
// stops a *surface* named "Omelette" from being mistaken for the legacy Omelette *model*
// window: these keys are model-scoped by definition.
const LEGACY_SCOPED_WINDOWS: ReadonlyArray<{
  field: "seven_day_opus" | "seven_day_omelette";
  name: string;
}> = [
  { field: "seven_day_opus", name: "Opus" },
  { field: "seven_day_omelette", name: "Omelette" },
];

/** Fold a name down to the characters an id is allowed to carry. */
function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/**
 * Whether two descriptions denote the same limit. This is the single definition of
 * identity for scoped limits; nothing else may compare them, and in particular nothing
 * may compare display labels, which are presentation rather than identity.
 *
 * - Different dimensions are never the same limit, so a surface and a model sharing a
 *   name stay apart.
 * - When both sides carry the API's own id, that id decides, so `fable-pro` and
 *   `fable_pro` stay apart.
 * - Otherwise fall back to the normalized name, which is the only link available between
 *   a legacy key (never has an id) and its `limits[]` counterpart.
 */
function isSameLimit(a: ScopedLimit, b: ScopedLimit): boolean {
  if (a.dimension !== b.dimension) return false;
  if (a.id && b.id) return a.id === b.id;
  return normalizeName(a.name) === normalizeName(b.name);
}

/**
 * Merge the legacy and `limits[]` descriptions into one limit per identity.
 *
 * A `limits[]` entry wins on identity because that is the representation the API is
 * migrating towards, so a limit keeps the same window id whichever shape carried it.
 * Its values are nullable though, so each field falls back to the legacy twin instead of
 * discarding a number the response did contain.
 */
function reconcileScopedLimits(
  legacy: ScopedLimit[],
  fromLimitsArray: ScopedLimit[],
): ScopedLimit[] {
  const reconciled = [...legacy];
  for (const limit of fromLimitsArray) {
    const index = reconciled.findIndex((candidate) => isSameLimit(candidate, limit));
    if (index === -1) {
      reconciled.push(limit);
      continue;
    }
    const twin = reconciled[index];
    reconciled[index] = {
      ...limit,
      usedPct: limit.usedPct ?? twin?.usedPct ?? null,
      resetsAt: limit.resetsAt ?? twin?.resetsAt ?? null,
    };
  }
  return reconciled;
}

function scopedLimitFromLegacy(
  spec: (typeof LEGACY_SCOPED_WINDOWS)[number],
  window: z.infer<typeof ClaudeUsageWindowSchema>,
): ScopedLimit {
  return {
    dimension: "model",
    id: null,
    name: spec.name,
    usedPct: window.utilization,
    resetsAt: window.resets_at ?? null,
  };
}

/** The scope of a `limits[]` entry, or null when it names nothing renderable. */
function scopedLimitFromEntry(limit: ClaudeLimit): ScopedLimit | null {
  for (const dimension of ["model", "surface"] as const) {
    const entry = limit.scope?.[dimension];
    const id = entry?.id?.trim() || null;
    const name = entry?.display_name?.trim() || id;
    if (name) {
      return {
        dimension,
        id,
        name,
        usedPct: limit.percent ?? null,
        resetsAt: limit.resets_at ?? null,
      };
    }
  }
  return null;
}

// The client uses window ids as React keys, so they must be stable across refreshes and
// unique within a response. An API-supplied id is already an identifier and is used
// verbatim (ids elsewhere carry punctuation too, e.g. MiniMax's `interval_MiniMax-M2.7`);
// only a name fallback is normalized. Normalizing an id would collapse `fable-pro` and
// `fable_pro` into one window.
function scopedWindowId(limit: ScopedLimit): string {
  return `weekly_${limit.dimension}_${limit.id ?? normalizeName(limit.name)}`;
}

// Backstop for the one residual case identity cannot rule out: an entry whose verbatim id
// equals another entry's normalized name. Suffix rather than drop, because a missing bar
// is the bug this change exists to fix.
function uniqueWindowId(candidate: string, taken: Set<string>): string {
  if (!taken.has(candidate)) return candidate;
  for (let suffix = 2; ; suffix += 1) {
    const next = `${candidate}_${suffix}`;
    if (!taken.has(next)) return next;
  }
}

function legacyScopedLimits(resp: ClaudeUsageResponse): ScopedLimit[] {
  const limits: ScopedLimit[] = [];
  for (const spec of LEGACY_SCOPED_WINDOWS) {
    const window = resp[spec.field];
    if (window) limits.push(scopedLimitFromLegacy(spec, window));
  }
  return limits;
}

function unscopedWindows(resp: ClaudeUsageResponse): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const spec of UNSCOPED_WINDOWS) {
    const window = resp[spec.field];
    if (!window) continue;
    windows.push(
      windowFromUsedPct({
        id: spec.id,
        label: spec.label,
        shortLabel: spec.shortLabel,
        summary: spec.summary,
        utilizationPct: window.utilization,
        durationSeconds: spec.field === "five_hour" ? 5 * 3600 : 7 * 86400,
        resetsAt: window.resets_at ?? null,
        tone: toneFromUsedPct(window.utilization),
      }),
    );
  }
  return windows;
}

function scopedWindows(limits: ScopedLimit[]): UsageWindow[] {
  const taken = new Set<string>();
  return limits.map((limit) => {
    const id = uniqueWindowId(scopedWindowId(limit), taken);
    taken.add(id);
    // Emitted even at 0% and inactive: a zero bar answers "how much of this model have I
    // used", and the bar must not come and go between refreshes.
    return windowFromUsedPct({
      id,
      label: `Weekly \u00b7 ${limit.name}`,
      shortLabel: `wk ${limit.name}`,
      utilizationPct: limit.usedPct,
      durationSeconds: 7 * 86400,
      resetsAt: limit.resetsAt,
      tone: toneFromUsedPct(limit.usedPct),
    });
  });
}

type ClaudeKeychainCommandRunner = (args: string[]) => Promise<string | null>;

// Keep this in sync with Claude Code's Keychain account derivation.
const CLAUDE_KEYCHAIN_ACCOUNT_PATTERN = /^[a-zA-Z0-9._-]+$/;
const CLAUDE_KEYCHAIN_FALLBACK_ACCOUNT = "claude-code-user";

export function claudeKeychainAccount(
  user: string = process.env["USER"] || userInfo().username,
): string {
  return CLAUDE_KEYCHAIN_ACCOUNT_PATTERN.test(user) ? user : CLAUDE_KEYCHAIN_FALLBACK_ACCOUNT;
}

async function runSecurityCommand(args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("security", args, {
      timeout: CLAUDE_KEYCHAIN_TIMEOUT_MS,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** Read Claude Code's account-specific Keychain item, then try the legacy lookup. */
export async function readClaudeKeychainCredentials(
  run: ClaudeKeychainCommandRunner = runSecurityCommand,
  account: string = claudeKeychainAccount(),
  service: string = CLAUDE_KEYCHAIN_SERVICE,
): Promise<unknown | null> {
  const lookups = [
    ["find-generic-password", "-a", account, "-w", "-s", service],
    ["find-generic-password", "-w", "-s", service],
  ];

  for (const args of lookups) {
    const raw = await run(args);
    if (!raw) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const creds = ClaudeCredentialsSchema.safeParse(parsed);
    if (creds.success && creds.data.claudeAiOauth?.accessToken) return parsed;
  }
  return null;
}

interface ClaudeCredentialLookup extends StoreLookup {
  readKeychainCredentials?: (service: string, account: string) => Promise<unknown | null>;
  claudeHome?: string;
}

function claudeCredentialPath(lookup: ClaudeCredentialLookup): string {
  const home = lookup.home ?? homedir();
  const env = lookup.env ?? process.env;
  const claudeHome = lookup.claudeHome ?? env.CLAUDE_CONFIG_DIR ?? join(home, ".claude");
  return join(claudeHome, ".credentials.json");
}

async function keychainCredentialRecord(
  lookup: ClaudeCredentialLookup,
  route = claudeKeychainRoute(lookup),
): Promise<ClaudeCredentialRecord | null> {
  if ((lookup.platform ?? process.platform) !== "darwin") return null;
  const parsed = ClaudeCredentialsSchema.safeParse(
    await (lookup.readKeychainCredentials
      ? lookup.readKeychainCredentials(route.service, route.account)
      : readClaudeKeychainCredentials(undefined, route.account, route.service)),
  );
  return parsed.success ? toCredentialRecord(parsed.data) : null;
}

function profileLabel(identity: ClaudeIdentity, active: string | undefined) {
  return identity.label && identity.label === active
    ? { label: "● Active · " + identity.label }
    : {};
}

export async function discover(
  scope: UsageScope,
  lookup: ClaudeCredentialLookup = {},
  fetchApi: typeof fetch = fetch,
): Promise<UsageAccount[]> {
  if (scope.kind === "session")
    lookup = {
      ...lookup,
      env: scope.env,
      home: scope.env.HOME || scope.env.USERPROFILE || homedir(),
    };
  const pool = scope.kind === "global" ? await managedProfiles(lookup) : null;
  const candidates =
    scope.kind === "global"
      ? await globalRoutes(lookup, pool?.routes)
      : await sessionRoutes(scope, lookup);
  const accounts: UsageAccount[] = [];
  for (const input of candidates) {
    const credentials = await resolveClaudeCredentials(input, lookup);
    if (!credentials) continue;
    const harness = { pi: "Pi", omp: "OMP", claude: "Claude", keychain: "Claude" }[
      input.route.store
    ];
    const provider = input.route.store === "keychain" ? "claude" : input.route.store;
    const login = { harness, providerId: provider, provider };
    const profile = pool && input.route.store === "claude" ? dirname(input.route.path) : null;
    const identity = await identifyLogin(
      input,
      credentials,
      profile ? { ...lookup, claudeHome: profile } : lookup,
      fetchApi,
    );
    if (identity === "unidentified") continue;
    accounts.push(
      identity === "unusable"
        ? // Expired or rejected: fetching reports the problem and never returns numbers.
          { key: hashAccountKey(JSON.stringify(input.route)), ...login, input }
        : {
            ...identity,
            ...login,
            ...profileLabel(identity, profile ? pool?.active : undefined),
            input: { ...input, accountKey: identity.key },
          },
    );
  }
  return accounts;
}

/**
 * The account a login belongs to. One login must always produce the same card key, so a login
 * the profile endpoint cannot identify right now gets no card rather than a second, route-keyed
 * one that would show the same numbers under another name.
 */
async function identifyLogin(
  input: UsageInput,
  credentials: ClaudeCredentialRecord,
  lookup: ClaudeCredentialLookup,
  fetchApi: typeof fetch,
): Promise<ClaudeIdentity | "unusable" | "unidentified"> {
  const now = lookup.now ?? Date.now;
  const cache = usageCache();
  const token = credentials.oauth.accessToken;
  const cached = await cachedTokenIdentity(token, cache, now);
  const configured = () =>
    input.route.store === "claude" || input.route.store === "keychain"
      ? readClaudeConfigIdentity(lookup)
      : Promise.resolve(null);
  if (cached && !("status" in cached)) return cached;
  if (cached || (credentials.expires !== undefined && credentials.expires <= now()))
    return (await configured()) ?? "unusable";
  try {
    const identity = await identifyToken(token, cache, fetchApi, now);
    if (!("status" in identity)) return identity;
    return (await configured()) ?? "unusable";
  } catch (error) {
    const fallback = await configured();
    if (!fallback)
      console.warn({ err: error, store: input.route.store }, "Claude login not identified yet");
    return fallback ?? "unidentified";
  }
}

function usageCache(): SharedCache {
  return new SharedCache(claudeUsageCacheDirectory());
}

function claudeKeychainRoute(lookup: ClaudeCredentialLookup) {
  const env = lookup.env ?? process.env;
  const configDir = env.CLAUDE_CONFIG_DIR;
  // macOS still uses Keychain with CLAUDE_CONFIG_DIR, with an entry keyed to that directory:
  // https://code.claude.com/docs/en/authentication#credential-management
  // Verified in @anthropic-ai/claude-code 2.1.59, package/cli.js: _c() appends the first
  // 8 SHA-256 hex characters of HA() (the NFC-normalized config directory).
  const suffix = configDir ? `-${hashAccountKey(configDir.normalize("NFC")).slice(0, 8)}` : "";
  return {
    store: "keychain" as const,
    service: `${CLAUDE_KEYCHAIN_SERVICE}${suffix}`,
    account: claudeKeychainAccount(env.USER),
  };
}

async function claudeRoute(lookup: ClaudeCredentialLookup): Promise<UsageInput> {
  const route = claudeKeychainRoute(lookup);
  return (await keychainCredentialRecord(lookup, route))
    ? { route }
    : { route: { store: "claude", path: claudeCredentialPath(lookup) } };
}

// A host explicitly lists the profiles it shares. Never scan unrelated login directories.
async function managedProfiles(lookup: ClaudeCredentialLookup) {
  const root = join(dirname(claudeCredentialPath(lookup)), "account-profiles");
  try {
    const names = z
      .array(z.string().regex(/^[a-zA-Z0-9_+.-]+@[a-zA-Z0-9.-]+$/))
      .min(1)
      .max(32)
      .parse(JSON.parse(await fs.readFile(join(root, "usage.json"), "utf8")));
    const active = await fs
      .readFile(join(root, "selected.json"), "utf8")
      .then((raw) => z.object({ active: z.string() }).parse(JSON.parse(raw)).active)
      .catch(() => undefined);
    const routes: UsageInput[] = [];
    for (const name of new Set(names)) {
      const dir = join(root, name);
      if (!(await fs.lstat(dir).catch(() => null))?.isDirectory()) continue;
      const path = join(dir, ".credentials.json");
      if ((await fs.lstat(path).catch(() => null))?.isFile())
        routes.push({ route: { store: "claude", path } });
    }
    return { routes, active };
  } catch {
    return null;
  }
}

async function globalRoutes(
  lookup: ClaudeCredentialLookup,
  profiles?: UsageInput[],
): Promise<UsageInput[]> {
  return [
    ...(profiles ?? [await claudeRoute(lookup)]),
    { route: { store: "pi", path: piAuthPath(lookup) } },
    ...discoverOmp(lookup).map((route) => ({ route })),
  ];
}

async function sessionRoutes(
  scope: Extract<UsageScope, { kind: "session" }>,
  lookup: ClaudeCredentialLookup,
): Promise<UsageInput[]> {
  if (scope.provider === "claude") {
    const env = scope.env;
    const foreign =
      env.ANTHROPIC_BASE_URL &&
      env.ANTHROPIC_BASE_URL.replace(/\/+$/, "") !== "https://api.anthropic.com";
    if (enabled(env.CLAUDE_CODE_USE_BEDROCK) || enabled(env.CLAUDE_CODE_USE_VERTEX) || foreign)
      return [];
    return [await claudeRoute(lookup)];
  }
  if (!scope.model?.startsWith("anthropic/")) return [];
  if (scope.provider === "pi") return [{ route: { store: "pi", path: piAuthPath(lookup) } }];
  if (scope.provider === "omp") return discoverOmp(lookup).map((route) => ({ route }));
  return [];
}

function enabled(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true" || value?.toLowerCase() === "yes";
}

/** Re-read the selected login; the harness owns token refresh. */
export async function resolveClaudeCredentials(
  input: UsageInput,
  lookup: ClaudeCredentialLookup = {},
): Promise<ClaudeCredentialRecord | null> {
  const route = input.route;
  if (route.store === "claude") return readCredentialFile(route.path);
  if (route.store === "keychain")
    return keychainCredentialRecord(lookup, {
      store: "keychain",
      service: route.service ?? CLAUDE_KEYCHAIN_SERVICE,
      account: route.account ?? claudeKeychainAccount(),
    });
  const oauth = await readHarness(route, lookup);
  return oauth ? { oauth: { accessToken: oauth.access }, expires: oauth.expires } : null;
}

async function readCredentialFile(path: string): Promise<ClaudeCredentialRecord | null> {
  if (!existsSync(path)) return null;
  try {
    return toCredentialRecord(
      ClaudeCredentialsSchema.parse(JSON.parse(await fs.readFile(path, "utf8"))),
    );
  } catch {
    return null;
  }
}

function toCredentialRecord(credentials: ClaudeCredentials): ClaudeCredentialRecord | null {
  const oauth = credentials.claudeAiOauth;
  return oauth?.accessToken
    ? { oauth: { ...oauth, accessToken: oauth.accessToken }, expires: oauth.expiresAt }
    : null;
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
  credentialLookup: ClaudeCredentialLookup = {},
): Promise<UsageReport> {
  const credentials = await resolveClaudeCredentials(input, credentialLookup);
  if (!credentials) throw new Error("Claude login store no longer exists");
  const refreshedBy =
    input.route.store === "claude" || input.route.store === "keychain"
      ? "claude"
      : input.route.store;
  if (
    credentials.expires !== undefined &&
    credentials.expires <= (credentialLookup.now ?? Date.now)()
  )
    return unavailable({
      kind: "expired",
      expiresAt: new Date(credentials.expires).toISOString(),
      refreshedBy,
    });
  const { oauth } = credentials;
  const now = credentialLookup.now ?? Date.now;
  const cache = usageCache();
  const plan = buildClaudePlan(oauth.subscriptionType, oauth.rateLimitTier);
  const login = await verifyLogin(oauth.accessToken, input.accountKey, cache, fetchApi, now);
  if (login.kind === "rejected")
    return unavailable({ kind: "rejected", status: login.status, refreshedBy });
  if (login.kind !== "verified") {
    // Never measure with a token that is not proven to be this card's account,
    // and never stamp the new credentials' plan onto the old account's stale card.
    const reading = input.accountKey
      ? await lastReading(input.accountKey, { cache, now, schema: ClaudeUsageResponseSchema })
      : null;
    if (!reading) throw login.error;
    return usageReport(reading.response, reading.plan, {
      observedAt: reading.observedAt,
      staleReason: login.reason,
      now: now(),
    });
  }

  const reading = await readUsage(login.usageKey, oauth.accessToken, {
    cache,
    fetchApi,
    now,
    schema: ClaudeUsageResponseSchema,
    plan,
  });
  if (reading.kind === "rejected")
    return unavailable({ kind: "rejected", status: reading.status, refreshedBy });
  if (reading.kind === "fresh") return usageReport(reading.response, plan);
  return usageReport(reading.response, plan, {
    observedAt: reading.observedAt,
    staleReason: reading.kind === "stale" ? reading.reason : undefined,
    now: now(),
  });
}

/**
 * Scoped limits carried by `limits[]`.
 *
 * Entries are validated one at a time so a single malformed or newly-shaped entry
 * cannot fail the whole response and take the windows that already parsed with it.
 */
function scopedLimitsFromResponse(limits: ClaudeUsageResponse["limits"]): ScopedLimit[] {
  if (!limits) return [];

  const parsed: ScopedLimit[] = [];
  for (const entry of limits) {
    const result = ClaudeLimitSchema.safeParse(entry);
    if (!result.success) {
      console.warn({ err: result.error }, "Skipping unparseable Claude usage limit entry");
      continue;
    }
    if (result.data.kind !== SCOPED_WEEKLY_KIND) continue;

    const limit = scopedLimitFromEntry(result.data);
    if (!limit) {
      console.warn("Skipping scoped Claude usage limit with no resolvable scope name");
      continue;
    }
    parsed.push(limit);
  }
  return parsed;
}

function usageReport(
  resp: ClaudeUsageResponse,
  plan: string | null,
  previous?: { observedAt: number; staleReason?: string; now: number },
): UsageReport {
  const scoped = reconcileScopedLimits(
    legacyScopedLimits(resp),
    scopedLimitsFromResponse(resp.limits),
  );
  const windows = [...unscopedWindows(resp), ...scopedWindows(scoped)];

  if (windows.length === 0) {
    // The response parsed but described nothing. That silence is how the previous
    // shape change went unnoticed, so make it greppable. `warn` and not `debug`
    // because file logging defaults to `info`.
    console.warn("Claude usage response parsed but produced no windows");
  }

  const details: UsageDetail[] = [];
  if (previous?.staleReason) {
    details.push({
      id: "last_reading",
      label: "Last reading",
      value: `${formatWait(previous.now - previous.observedAt)} ago \u00b7 ${previous.staleReason}`,
      tone: "warning",
    });
  }
  const extraUsageEnabled = resp.extra_usage?.is_enabled;
  if (extraUsageEnabled !== undefined) {
    details.push({
      id: "extra_usage",
      label: "Extra usage",
      value: extraUsageEnabled ? "Enabled" : "Disabled",
    });
  }

  return {
    status: "available",
    planLabel: plan ?? undefined,
    ...(previous ? { observedAt: new Date(previous.observedAt).toISOString() } : {}),
    windows,
    balances: [],
    details,
  };
}

type LoginCheck =
  | { kind: "verified"; usageKey: string }
  | { kind: "rejected"; status: number }
  | { kind: "switched" | "unverified"; reason: string; error: Error };

/**
 * Prove which account the token in the login store belongs to before measuring with it. The
 * store is re-read on every fetch, so after a tool swaps `.credentials.json` the token can belong
 * to a different account than the card it is being fetched for.
 */
async function verifyLogin(
  token: string,
  accountKey: string | undefined,
  cache: SharedCache,
  fetchApi: typeof fetch,
  now: () => number,
): Promise<LoginCheck> {
  if (!accountKey) {
    // A card listed without an account (its login was expired or rejected then) measures
    // whatever the store holds now, as before. It asks no extra profile call.
    const known = await cachedTokenIdentity(token, cache, now);
    if (known && "status" in known) return { kind: "rejected", status: known.status };
    return { kind: "verified", usageKey: known?.key ?? `token:${hashAccountKey(token)}` };
  }
  let identity: Awaited<ReturnType<typeof identifyToken>>;
  try {
    identity = await identifyToken(token, cache, fetchApi, now);
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    return { kind: "unverified", reason: "login not verified", error: failure };
  }
  if ("status" in identity) return { kind: "rejected", status: identity.status };
  if (identity.key === accountKey) return { kind: "verified", usageKey: identity.key };
  const other = identity.label ?? "another account";
  return {
    kind: "switched",
    reason: `login switched to ${other}`,
    error: new Error(`This Claude login now belongs to ${other}. Refresh the usage list.`),
  };
}
