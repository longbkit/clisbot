import { expect, test } from "vitest";
import { startCreateTiming } from "./create-timing.js";

function logger() {
  const warnings: { fields: unknown; message: string }[] = [];
  return {
    warnings,
    warn: (fields: unknown, message: string) => warnings.push({ fields, message }),
  };
}

test("a slow create names where its time went", () => {
  let now = 0;
  const timing = startCreateTiming(() => now);
  now = 2_000;
  timing.mark("laneWait");
  now = 95_000;
  timing.mark("providerSession");
  const log = logger();
  timing.finish(log, { agentId: "a" });
  expect(log.warnings).toEqual([
    {
      fields: {
        agentId: "a",
        totalMs: 95_000,
        phases: { laneWait: 2_000, providerSession: 93_000 },
      },
      message: "Slow agent create",
    },
  ]);
});

test("a fast create logs nothing", () => {
  let now = 0;
  const timing = startCreateTiming(() => now);
  now = 900;
  timing.mark("providerSession");
  const log = logger();
  timing.finish(log, {});
  expect(log.warnings).toEqual([]);
});
