import { z, type ZodType } from "zod";
import type { SharedCache } from "./shared-cache.js";
import { claudeApiRequest, rateLimitedError, retryAfterMs } from "./http.js";

/** At most one `/api/oauth/usage` call per account in this window, across all processes. */
export const MIN_USAGE_INTERVAL_MS = 180_000;
/** A previous reading stands in for a failed call only while it is younger than this. */
export const STALE_READING_LIMIT_MS = 6 * 3_600_000;
/** Cooldown after a 429 that carries no Retry-After. */
const DEFAULT_COOLDOWN_MS = 300_000;

const UsageRecordSchema = z.object({
  snapshot: z
    .object({
      observedAt: z.number(),
      response: z.unknown(),
      plan: z.string().nullable().optional(),
    })
    .optional(),
  cooldownUntil: z.number().optional(),
});
type UsageRecord = z.infer<typeof UsageRecordSchema>;

export type UsageReading<T> =
  /** Measured by this call. */
  | { kind: "fresh"; response: T }
  /** Measured by any process within the minimum interval. */
  | { kind: "recent"; response: T; observedAt: number }
  /** The last good measurement, shown because a new one could not be taken. */
  | { kind: "stale"; response: T; observedAt: number; reason: string }
  | { kind: "rejected"; status: number };

interface ReadingContext<T> {
  cache: SharedCache;
  fetchApi: typeof fetch;
  now: () => number;
  schema: ZodType<T>;
  plan?: string | null;
}

/** The usage for `usageKey`, measured with `token` only when no process measured it recently. */
export async function readUsage<T>(
  usageKey: string,
  token: string,
  context: ReadingContext<T>,
): Promise<UsageReading<T>> {
  // Two rounds: when another process held the lock but recorded nothing (its call failed
  // without a cooldown), measure here instead of failing.
  for (let round = 0; round < 2; round += 1) {
    const cached = await fromCache(usageKey, context);
    if (cached) return cached;
    const measured = await context.cache.exclusive(usageKey, async () => {
      // Another process may have finished a call between the read and taking the lock.
      return (await fromCache(usageKey, context)) ?? measure(usageKey, token, context);
    });
    if (measured) return measured;
  }
  return staleOrThrow(
    await readRecord(usageKey, context),
    context,
    new Error("Another process is still refreshing Claude usage. Try again shortly."),
  );
}

/** The last good measurement for an account, if one is young enough to show. */
export async function lastReading<T>(
  usageKey: string,
  context: Omit<ReadingContext<T>, "fetchApi" | "plan">,
): Promise<{ response: T; observedAt: number; plan: string | null } | null> {
  const snapshot = (await readRecord(usageKey, context))?.snapshot;
  if (!snapshot || context.now() - snapshot.observedAt > STALE_READING_LIMIT_MS) return null;
  const parsed = context.schema.safeParse(snapshot.response);
  return parsed.success
    ? { response: parsed.data, observedAt: snapshot.observedAt, plan: snapshot.plan ?? null }
    : null;
}

async function readRecord(
  usageKey: string,
  context: Pick<ReadingContext<unknown>, "cache">,
): Promise<UsageRecord | null> {
  return context.cache.read("account", usageKey, UsageRecordSchema);
}

async function fromCache<T>(
  usageKey: string,
  context: ReadingContext<T>,
): Promise<UsageReading<T> | null> {
  const record = await readRecord(usageKey, context);
  const now = context.now();
  const snapshot = record?.snapshot;
  if (snapshot && now - snapshot.observedAt < MIN_USAGE_INTERVAL_MS) {
    const parsed = context.schema.safeParse(snapshot.response);
    if (parsed.success)
      return { kind: "recent", response: parsed.data, observedAt: snapshot.observedAt };
  }
  const cooldownUntil = record?.cooldownUntil;
  if (cooldownUntil !== undefined && cooldownUntil > now)
    return staleOrThrow(record, context, rateLimitedError(cooldownUntil - now), "rate limited");
  return null;
}

async function measure<T>(
  usageKey: string,
  token: string,
  context: ReadingContext<T>,
): Promise<UsageReading<T>> {
  const record = await readRecord(usageKey, context);
  let response: Response;
  try {
    response = await claudeApiRequest(context.fetchApi, "usage", token);
  } catch (error) {
    return staleOrThrow(record, context, error, "Claude unreachable");
  }
  if (response.status === 401 || response.status === 403)
    return { kind: "rejected", status: response.status };
  if (response.status === 429) {
    const now = context.now();
    const waitMs = retryAfterMs(response.headers.get("retry-after"), now);
    const until = now + Math.max(waitMs ?? DEFAULT_COOLDOWN_MS, MIN_USAGE_INTERVAL_MS);
    await context.cache.write("account", usageKey, { ...record, cooldownUntil: until });
    // Report the wait Claude asked for; the minimum interval is our own pacing.
    return staleOrThrow(record, context, rateLimitedError(waitMs), "rate limited");
  }
  if (!response.ok)
    return staleOrThrow(
      record,
      context,
      new Error(`Claude usage API returned ${response.status}`),
      `Claude returned ${response.status}`,
    );
  const body: unknown = await response.json();
  const parsed = context.schema.parse(body);
  const next: UsageRecord = {
    snapshot: {
      observedAt: context.now(),
      response: body,
      ...(context.plan ? { plan: context.plan } : {}),
    },
  };
  await context.cache.write("account", usageKey, next);
  return { kind: "fresh", response: parsed };
}

function staleOrThrow<T>(
  record: UsageRecord | null | undefined,
  context: Pick<ReadingContext<T>, "now" | "schema">,
  error: unknown,
  reason = "refresh failed",
): UsageReading<T> {
  const snapshot = record?.snapshot;
  if (snapshot && context.now() - snapshot.observedAt <= STALE_READING_LIMIT_MS) {
    const parsed = context.schema.safeParse(snapshot.response);
    if (parsed.success)
      return { kind: "stale", response: parsed.data, observedAt: snapshot.observedAt, reason };
  }
  throw error;
}
