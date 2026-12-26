import { z } from "zod";

// Clisbot-only: how long idle provider runtimes stay resident, and how many may.
// Each field is optional and falls back to the daemon's default.
export const AgentResidencyConfigSchema = z.object({
  /** Close a provider-certified idle session after this many minutes; 0 never does. */
  idleCloseMinutes: z.union([z.literal(0), z.number().int().min(5).max(10_080)]).optional(),
  /** Collect an idle runtime after this many minutes when `idleRuntimeCleanup` is on. */
  idleRuntimeCleanupMinutes: z.number().int().min(5).max(10_080).optional(),
  /** At most this many provider runtimes stay resident; idle ones close to make room. */
  maxResidentRuntimes: z.number().int().min(1).max(1_000).optional(),
});

export type AgentResidencyConfig = z.infer<typeof AgentResidencyConfigSchema>;
