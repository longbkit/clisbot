import type { ProviderOptions } from "@clisbot/protocol/agent-types";
import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";

export interface ProviderOptionIssue {
  path: Array<string | number>;
  message: string;
}

export class ProviderOptionsValidationError extends Error {
  readonly code = "provider_options_invalid" as const;

  constructor(
    readonly provider: string,
    readonly issues: ProviderOptionIssue[],
  ) {
    const details = issues
      .map((issue) => `${formatProviderOptionPath(issue.path)}: ${issue.message}`)
      .join("; ");
    super(`Invalid providerOptions for '${provider}': ${details}`);
    this.name = "ProviderOptionsValidationError";
  }
}

export class ToolPolicyUnsupportedError extends Error {
  readonly code = "tool_policy_unsupported" as const;

  constructor(
    readonly provider: string,
    reason?: string,
  ) {
    super(
      reason ??
        `Provider '${provider}' cannot preapprove exact MCP tools for unattended execution; select Claude, Codex, or OpenCode`,
    );
    this.name = "ToolPolicyUnsupportedError";
  }
}

/** Told which option keys a provider did not recognize and dropped, as `a.b` paths. */
export type UnknownProviderOptionsWarning = (provider: string, keys: string[]) => void;

function emitUnknownProviderOptionsWarning(provider: string, keys: string[]): void {
  process.emitWarning(
    `Ignoring providerOptions '${provider}' does not recognize: ${keys.join(", ")}`,
    { code: "PROVIDER_OPTIONS_UNRECOGNIZED" },
  );
}

/**
 * Validates options against a provider's strict schema. A key the schema does not know is
 * dropped with a warning instead of failing: an older Hub or client sends composer values as
 * legacy `featureValues` (folded into these options), including ones this provider never had,
 * such as `auto_accept` for Claude or Codex. A 2.2.5 Host ignored them; refusing them made every
 * Agent create from such a Hub fail. An invalid value for a known key still fails.
 */
export function validateProviderOptions<T extends ProviderOptions>(
  provider: string,
  schema: z.ZodType<T>,
  options: ProviderOptions | undefined,
  warn: UnknownProviderOptionsWarning = emitUnknownProviderOptionsWarning,
): T | undefined {
  if (options === undefined) return undefined;
  const known = stripUnknownProviderOptions(provider, schema, options, warn);
  const parsed = schema.safeParse(known);
  if (parsed.success) return parsed.data;
  throw new ProviderOptionsValidationError(provider, flattenZodIssues(parsed.error.issues));
}

/**
 * `options` without the keys `schema` reports as unrecognized, at any depth; other problems are
 * left for validation. Warns once with every dropped key. Safe on a patch, whose `null` values
 * fail validation but never hide an unrecognized key.
 */
export function stripUnknownProviderOptions(
  provider: string,
  schema: z.ZodType,
  options: ProviderOptions,
  warn: UnknownProviderOptionsWarning = emitUnknownProviderOptionsWarning,
): ProviderOptions {
  const dropped: string[] = [];
  let candidate = options;
  // Each pass removes what one parse reports; a nested object can surface only once its parent is valid.
  for (let pass = 0; pass < 8; pass += 1) {
    const parsed = schema.safeParse(candidate);
    if (parsed.success) break;
    const unknown = parsed.error.issues.filter((issue) => issue.code === "unrecognized_keys");
    if (unknown.length === 0) break;
    candidate = structuredClone(candidate);
    for (const issue of unknown) {
      const owner = valueAt(candidate, issue.path);
      if (!isPlainObject(owner)) continue;
      for (const key of issue.keys) {
        delete owner[key];
        dropped.push([...issue.path, key].map(String).join("."));
      }
    }
  }
  if (dropped.length > 0) warn(provider, dropped);
  return candidate;
}

/** The warning as a log line on the provider's logger. */
export function warnUnknownOptions(logger: {
  warn: (details: Record<string, unknown>, message: string) => void;
}): UnknownProviderOptionsWarning {
  return (provider, keys) =>
    logger.warn({ provider, keys }, "Ignoring provider options this provider does not recognize");
}

function valueAt(root: unknown, path: readonly PropertyKey[]): unknown {
  let value = root;
  for (const segment of path) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<PropertyKey, unknown>)[segment];
  }
  return value;
}

function flattenZodIssues(
  issues: z.core.$ZodIssue[],
  prefix: PropertyKey[] = [],
): ProviderOptionIssue[] {
  return issues.flatMap((issue) => {
    const path = [...prefix, ...issue.path];
    if (issue.code === "invalid_union") {
      return flattenZodIssues(issue.errors.flat(), path);
    }
    return [
      {
        path: path.map((segment) =>
          typeof segment === "symbol" ? (segment.description ?? String(segment)) : segment,
        ),
        message: issue.message,
      },
    ];
  });
}

function formatProviderOptionPath(path: Array<string | number>): string {
  return path.reduce<string>((formatted, segment) => {
    if (typeof segment === "number") return `${formatted}[${segment}]`;
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(segment)
      ? `${formatted}.${segment}`
      : `${formatted}[${JSON.stringify(segment)}]`;
  }, "providerOptions");
}

/** Plain objects merge recursively; all other values replace the base value. */
export function mergeProviderOptions(
  base: ProviderOptions | undefined,
  override: ProviderOptions | undefined,
): ProviderOptions | undefined {
  if (base === undefined && override === undefined) return undefined;
  const merged: ProviderOptions = { ...base };
  for (const [key, value] of Object.entries(override ?? {})) {
    const previous = merged[key];
    Object.defineProperty(merged, key, {
      value:
        isPlainObject(previous) && isPlainObject(value)
          ? mergeProviderOptions(previous, value)
          : value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return merged;
}

function isPlainObject(value: unknown): value is ProviderOptions {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Rejects a live patch that changes a key the running session cannot apply (one the provider
 * reads only when it opens). A key whose value already matches the session's is not a change.
 */
export function assertChangesAreLive(input: {
  provider: string;
  patch: ProviderOptions;
  current: ProviderOptions | undefined;
  live: readonly string[];
}): void {
  const issues = Object.entries(input.patch)
    .filter(
      ([key, value]) =>
        !input.live.includes(key) &&
        !isDeepStrictEqual(input.current?.[key] ?? null, value ?? null),
    )
    .map(([key]) => ({
      path: [key],
      message: "cannot change on a running session; it applies when the agent is opened",
    }));
  if (issues.length > 0) throw new ProviderOptionsValidationError(input.provider, issues);
}
