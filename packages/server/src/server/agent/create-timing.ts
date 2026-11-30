import type { Logger } from "pino";

/** A create slower than this logs where its time went. */
export const SLOW_AGENT_CREATE_MS = 10_000;

/**
 * Times the phases of one agent create. A Host under load answered
 * `create_agent_request` after the Hub's 90 s deadline, and nothing said which
 * step (the plugin hook, the provider availability probe, the provider process
 * start, registration) had taken the time. `finish` logs the breakdown once,
 * only for a slow create.
 */
export function startCreateTiming(now: () => number = () => performance.now()) {
  const started = now();
  let last = started;
  const phases: Record<string, number> = {};
  return {
    mark(phase: string): void {
      const at = now();
      phases[phase] = Math.round(at - last);
      last = at;
    },
    finish(logger: Pick<Logger, "warn">, fields: Record<string, unknown>): void {
      const totalMs = Math.round(now() - started);
      if (totalMs < SLOW_AGENT_CREATE_MS) return;
      logger.warn({ ...fields, totalMs, phases }, "Slow agent create");
    },
  };
}
