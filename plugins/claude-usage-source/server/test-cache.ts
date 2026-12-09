import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";

/**
 * Give every test its own shared usage cache. Without this, tests that reuse a token see each
 * other's cached identities and readings, and the cache lands in the real `~/.cache`.
 */
export function isolateUsageCache(): { directory: () => string } {
  let directory = "";
  let previous: string | undefined;
  beforeEach(() => {
    previous = process.env.CLISBOT_CLAUDE_USAGE_CACHE_DIR;
    directory = mkdtempSync(join(tmpdir(), "claude-usage-cache-"));
    process.env.CLISBOT_CLAUDE_USAGE_CACHE_DIR = directory;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.CLISBOT_CLAUDE_USAGE_CACHE_DIR;
    else process.env.CLISBOT_CLAUDE_USAGE_CACHE_DIR = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory: () => directory };
}
