import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ZodType } from "zod";

/**
 * Claude meters `/api/oauth/usage` and `/api/oauth/profile` per login, while every daemon and
 * every plugin process on a machine polls the same `~/.claude` login. State that decides
 * whether to call those endpoints therefore lives on disk, keyed by a hash of the token or the
 * account, so all of them share one budget. The cache is best effort: a read or write that fails
 * behaves like an empty cache.
 */
export function claudeUsageCacheDirectory(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const override = env.CLISBOT_CLAUDE_USAGE_CACHE_DIR;
  if (override) return override;
  return join(env.XDG_CACHE_HOME || join(home, ".cache"), "clisbot", "claude-usage");
}

/** Entries older than this are deleted when the cache is pruned. */
const RETENTION_MS = 30 * 86_400_000;
const PRUNE_EVERY_MS = 3_600_000;
const LOCK_STALE_MS = 30_000;
const LOCK_POLL_MS = 200;

export type CacheKind = "token" | "account";

/** Per directory, so the cheap per-call instances share one pruning schedule per process. */
const lastPruneAt = new Map<string, number>();

export class SharedCache {
  /** Lock and retention ages compare file times, so they use the wall clock, never a test clock. */
  constructor(readonly directory: string) {}

  async read<T>(kind: CacheKind, key: string, schema: ZodType<T>): Promise<T | null> {
    try {
      const raw = JSON.parse(await fs.readFile(this.path(kind, key), "utf8"));
      const parsed = schema.safeParse(raw);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async write(kind: CacheKind, key: string, value: unknown): Promise<void> {
    const target = this.path(kind, key);
    const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
      await fs.rename(temporary, target);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      console.warn({ err: error, directory: this.directory }, "Claude usage cache write failed");
    }
    await this.pruneOccasionally();
  }

  /**
   * Run `task` while holding a cross-process lock named after `key`. When another process holds
   * the lock, wait for it to finish (up to `waitMs`) and return null so the caller re-reads what
   * that process wrote instead of calling the API a second time.
   */
  async exclusive<T>(key: string, task: () => Promise<T>, waitMs = 16_000): Promise<T | null> {
    const lock = this.path("account", `lock:${key}`).replace(/\.json$/, ".lock");
    if (!(await this.acquire(lock))) {
      await this.waitForRelease(lock, waitMs);
      return null;
    }
    try {
      return await task();
    } finally {
      await fs.rm(lock, { force: true }).catch(() => {});
    }
  }

  private async acquire(lock: string): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
        await (await fs.open(lock, "wx", 0o600)).close();
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return true;
        if (!(await this.isStale(lock))) return false;
        // A process that died mid-request leaves its lock behind.
        await fs.rm(lock, { force: true }).catch(() => {});
      }
    }
    return false;
  }

  private async isStale(lock: string): Promise<boolean> {
    try {
      return Date.now() - (await fs.stat(lock)).mtimeMs > LOCK_STALE_MS;
    } catch {
      return true;
    }
  }

  private async waitForRelease(lock: string, waitMs: number): Promise<void> {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      try {
        await fs.stat(lock);
      } catch {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  }

  private path(kind: CacheKind, key: string): string {
    const digest = createHash("sha256").update(key).digest("hex").slice(0, 40);
    return join(this.directory, `${kind}-${digest}.json`);
  }

  private async pruneOccasionally(): Promise<void> {
    const now = Date.now();
    if (now - (lastPruneAt.get(this.directory) ?? 0) < PRUNE_EVERY_MS) return;
    lastPruneAt.set(this.directory, now);
    try {
      for (const name of await fs.readdir(this.directory)) {
        const file = join(this.directory, name);
        const { mtimeMs } = await fs.stat(file);
        if (now - mtimeMs > RETENTION_MS) await fs.rm(file, { force: true });
      }
    } catch {
      // Pruning is housekeeping; a failure leaves old entries for the next attempt.
    }
  }
}
