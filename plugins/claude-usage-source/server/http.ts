const CLAUDE_OAUTH_BETA = "oauth-2025-04-20";
const REQUEST_TIMEOUT_MS = 15_000;

/** GET one of Claude's OAuth endpoints. A transport failure names its cause (DNS, proxy, timeout). */
export async function claudeApiRequest(
  fetchApi: typeof fetch,
  endpoint: "usage" | "profile",
  token: string,
): Promise<Response> {
  try {
    return await fetchApi(`https://api.anthropic.com/api/oauth/${endpoint}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "anthropic-beta": CLAUDE_OAUTH_BETA,
      },
    });
  } catch (error) {
    const cause = describeCause(error);
    if (!cause) throw error;
    throw new Error(`Claude ${endpoint} request failed: ${cause}`, { cause: error });
  }
}

/**
 * `fetch failed` alone does not say why. Undici puts the reason in `cause`
 * (`getaddrinfo ENOTFOUND`, `UND_ERR_CONNECT_TIMEOUT`, a proxy refusal), so surface it.
 */
function describeCause(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  if (error.name === "TimeoutError") return `timed out after ${REQUEST_TIMEOUT_MS / 1000}s`;
  const cause = error.cause;
  if (!(cause instanceof Error)) return null;
  const code = (cause as NodeJS.ErrnoException).code;
  const detail =
    code && !cause.message.includes(code) ? `${code}: ${cause.message}` : cause.message;
  return `${error.message} (${detail})`;
}

export function retryAfterMs(header: string | null, now: number): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

export function rateLimitedError(waitMs: number | null): Error {
  const when = waitMs === null ? "later" : `in ${formatWait(waitMs)}`;
  return new Error(`Rate limited by Claude. Try again ${when}.`);
}

export function formatWait(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return minutes < 60 ? `${minutes}m` : `${Math.ceil(minutes / 60)}h`;
}
