import type { Logger } from "pino";

/** One live provider runtime, as the cap sees it. */
export interface ResidentRuntime {
  agentId: string;
  lastActivityAt: number;
  /** Nothing would be cut short by closing it: the idle collectors' own test. */
  closable: boolean;
}

export interface ResidentRuntimeHost {
  /** Every live runtime the cap counts, closes already under way left out. */
  listResident(): ResidentRuntime[];
  /** Close an idle runtime; false when it was no longer closable. */
  closeIdle(agentId: string): Promise<boolean>;
}

/**
 * At most `limit` provider runtimes stay resident on this Host
 * (`agents.residency.maxResidentRuntimes`). Each runtime is a provider process
 * (a Claude Code process holds about 300 MB), and the idle windows alone let a
 * busy Host pile up more than its memory holds. When a runtime is about to
 * start, or the limit drops, or a sweep runs, the least recently active idle
 * runtimes close until the count fits. Only a runtime the idle collectors would
 * close is ever closed; when none is, the new runtime still starts. The cap
 * never refuses work.
 */
export class ResidentRuntimeCap {
  private limit: number | undefined;

  constructor(
    private readonly host: ResidentRuntimeHost,
    private readonly logger: Pick<Logger, "info" | "warn">,
  ) {}

  setLimit(limit: number | undefined): void {
    this.limit = limit;
    this.enforce(0, "limit changed");
  }

  /**
   * Close idle runtimes so `starting` more fit under the limit. Returns at once:
   * the closes run on their agents' own lifecycle lanes, so the runtime that
   * asked for room starts without waiting on another process to exit.
   */
  enforce(starting: number, reason: string): void {
    const limit = this.limit;
    if (limit === undefined) return;
    const resident = this.host.listResident();
    const excess = resident.length + starting - limit;
    if (excess <= 0) return;
    const victims = resident
      .filter((runtime) => runtime.closable)
      .sort((a, b) => a.lastActivityAt - b.lastActivityAt)
      .slice(0, excess);
    if (victims.length < excess && starting > 0) {
      this.logger.warn(
        { limit, resident: resident.length, closable: victims.length, reason },
        "Resident runtime cap reached and nothing else is idle; starting the runtime anyway",
      );
    }
    for (const { agentId } of victims) {
      void this.closeIdle(agentId, limit, reason);
    }
  }

  private async closeIdle(agentId: string, limit: number, reason: string): Promise<void> {
    try {
      if (await this.host.closeIdle(agentId))
        this.logger.info(
          { agentId, limit, reason },
          "Closed idle agent session to stay within the resident runtime cap",
        );
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "Failed to close an idle runtime for the cap");
    }
  }
}
