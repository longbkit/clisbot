import { expect, test } from "vitest";
import { ResidentRuntimeCap, type ResidentRuntime } from "./resident-runtimes.js";

function host(runtimes: ResidentRuntime[]) {
  const closed: string[] = [];
  const warnings: Record<string, unknown>[] = [];
  const cap = new ResidentRuntimeCap(
    {
      listResident: () => runtimes.filter((runtime) => !closed.includes(runtime.agentId)),
      closeIdle: async (agentId) => {
        closed.push(agentId);
        return true;
      },
    },
    { info: () => undefined, warn: (fields: Record<string, unknown>) => warnings.push(fields) },
  );
  return { cap, closed, warnings };
}

const runtime = (agentId: string, lastActivityAt: number, closable = true): ResidentRuntime => ({
  agentId,
  lastActivityAt,
  closable,
});

test("without a limit nothing is ever closed", () => {
  const { cap, closed } = host([runtime("a", 1), runtime("b", 2)]);
  cap.enforce(1, "runtime starting");
  expect(closed).toEqual([]);
});

test("makes room for a starting runtime with the least recently active idle ones", () => {
  const { cap, closed } = host([runtime("new", 3), runtime("old", 1), runtime("mid", 2)]);
  cap.setLimit(3);
  expect(closed).toEqual([]);
  cap.enforce(1, "runtime starting");
  expect(closed).toEqual(["old"]);
});

test("skips runtimes that are not idle and says so when the limit cannot be met", () => {
  const { cap, closed, warnings } = host([runtime("busy", 1, false), runtime("idle", 2)]);
  cap.setLimit(1);
  expect(closed).toEqual(["idle"]);
  cap.enforce(1, "runtime starting");
  expect(closed).toEqual(["idle"]);
  expect(warnings).toEqual([{ limit: 1, resident: 1, closable: 0, reason: "runtime starting" }]);
});
