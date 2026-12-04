/**
 * The text a plugin error carries across the process boundary. Only a string crosses, so the
 * `cause` chain is folded in here: undici's `fetch failed` says nothing on its own, and the
 * reason (DNS, proxy, TLS, timeout) lives in `cause`.
 */
export function describePluginError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts = [error.message];
  const seen = new Set<unknown>([error]);
  let cause: unknown = error.cause;
  while (cause instanceof Error && !seen.has(cause) && parts.length < 4) {
    seen.add(cause);
    const code = (cause as NodeJS.ErrnoException).code;
    const text =
      code && !cause.message.includes(code) ? `${code}: ${cause.message}` : cause.message;
    // Skip a cause the message already quotes, e.g. an error that wraps its own cause's text.
    if (text && !parts.some((part) => part.includes(text))) parts.push(text);
    cause = cause.cause;
  }
  return parts.length === 1 ? parts[0]! : `${parts[0]} (cause: ${parts.slice(1).join("; ")})`;
}
