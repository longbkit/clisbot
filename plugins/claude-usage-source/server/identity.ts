import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { hashAccountKey } from "@clisbot/plugin/server/usage";
import type { SharedCache } from "./shared-cache.js";
import { claudeApiRequest, rateLimitedError, retryAfterMs } from "./http.js";

/** The account and organization a token meters. Same format whichever source supplied it. */
export interface ClaudeIdentity {
  key: string;
  label?: string;
}

export type TokenIdentity = ClaudeIdentity | { status: number };

const TokenRecordSchema = z.object({
  identity: z.object({ key: z.string().min(1), label: z.string().optional() }).optional(),
  profileCooldownUntil: z.number().optional(),
  rejected: z.object({ status: z.number(), at: z.number() }).optional(),
});
type TokenRecord = z.infer<typeof TokenRecordSchema>;

const ProfileSchema = z.object({
  account: z.object({ uuid: z.string().min(1), email: z.string().optional() }),
  organization: z.object({ uuid: z.string().min(1) }),
});

const ClaudeConfigSchema = z.object({
  oauthAccount: z
    .object({
      accountUuid: z.string().min(1),
      organizationUuid: z.string().min(1),
      emailAddress: z.string().optional(),
    })
    .nullish(),
});

const DEFAULT_PROFILE_COOLDOWN_MS = 300_000;
/** A rejected token is asked again after this, in case the rejection was transient. */
const REJECTION_TTL_MS = 300_000;
const pending = new Map<string, Promise<TokenIdentity>>();

/** What any process last learned about this token, without a network call. */
export async function cachedTokenIdentity(
  token: string,
  cache: SharedCache,
  now: () => number,
): Promise<TokenIdentity | null> {
  return knownIdentity(await cache.read("token", hashAccountKey(token), TokenRecordSchema), now);
}

function knownIdentity(record: TokenRecord | null, now: () => number): TokenIdentity | null {
  if (record?.identity) return record.identity;
  if (record?.rejected && now() - record.rejected.at < REJECTION_TTL_MS)
    return { status: record.rejected.status };
  return null;
}

/**
 * Which account a token belongs to. A token never changes account, so a profile answer is
 * cached on disk for the token's lifetime and shared by every process. Throws when the profile
 * endpoint cannot answer (network failure, 5xx, 429).
 */
export async function identifyToken(
  token: string,
  cache: SharedCache,
  fetchApi: typeof fetch,
  now: () => number,
): Promise<TokenIdentity> {
  const tokenKey = hashAccountKey(token);
  const inFlight = pending.get(tokenKey);
  if (inFlight) return inFlight;
  const request = resolveTokenIdentity(token, tokenKey, cache, fetchApi, now);
  pending.set(tokenKey, request);
  try {
    return await request;
  } finally {
    pending.delete(tokenKey);
  }
}

async function resolveTokenIdentity(
  token: string,
  tokenKey: string,
  cache: SharedCache,
  fetchApi: typeof fetch,
  now: () => number,
): Promise<TokenIdentity> {
  const record = await cache.read("token", tokenKey, TokenRecordSchema);
  const known = knownIdentity(record, now);
  if (known) return known;
  const cooldownUntil = record?.profileCooldownUntil;
  if (cooldownUntil !== undefined && cooldownUntil > now())
    throw rateLimitedError(cooldownUntil - now());

  const response = await claudeApiRequest(fetchApi, "profile", token);
  if (response.status === 401 || response.status === 403) {
    await cache.write("token", tokenKey, { rejected: { status: response.status, at: now() } });
    return { status: response.status };
  }
  if (response.status === 429) {
    const waitMs = retryAfterMs(response.headers.get("retry-after"), now());
    const until = now() + (waitMs ?? DEFAULT_PROFILE_COOLDOWN_MS);
    await cache.write("token", tokenKey, { profileCooldownUntil: until });
    throw rateLimitedError(until - now());
  }
  if (!response.ok) throw new Error(`Claude profile API returned ${response.status}`);
  const profile = ProfileSchema.parse(await response.json());
  const identity: ClaudeIdentity = {
    key: `${profile.account.uuid}.${profile.organization.uuid}`,
    ...(profile.account.email ? { label: profile.account.email } : {}),
  };
  const next: TokenRecord = { identity };
  await cache.write("token", tokenKey, next);
  return identity;
}

export interface ClaudeConfigLookup {
  home?: string;
  env?: NodeJS.ProcessEnv;
  claudeHome?: string;
}

/**
 * The account Claude Code last recorded in its config (`.claude.json`). A file read, no API
 * call, but it can lag the credentials: a tool that swaps `.credentials.json` without rewriting
 * `oauthAccount` leaves the previous account here. Use it only to name a login whose token the
 * profile endpoint could not identify, never to vouch for the numbers a token returns.
 */
export async function readClaudeConfigIdentity(
  lookup: ClaudeConfigLookup,
): Promise<ClaudeIdentity | null> {
  const env = lookup.env ?? process.env;
  const configDir = lookup.claudeHome ?? env.CLAUDE_CONFIG_DIR;
  const file = configDir
    ? join(configDir, ".claude.json")
    : join(lookup.home ?? homedir(), ".claude.json");
  try {
    const parsed = ClaudeConfigSchema.safeParse(JSON.parse(await fs.readFile(file, "utf8")));
    const account = parsed.success ? parsed.data.oauthAccount : null;
    if (!account) return null;
    return {
      key: `${account.accountUuid}.${account.organizationUuid}`,
      ...(account.emailAddress ? { label: account.emailAddress } : {}),
    };
  } catch {
    return null;
  }
}
