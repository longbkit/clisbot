/**
 * The turn a channel Steer names. A Host with the input queue (`hostInputQueue`)
 * refuses a Steer that names no turn while one runs (`strictSteer` in
 * `server/agent/agent-prompt.ts`), so a follow-up sent mid-turn was refused on
 * every attempt and dead-lettered once the drain gave up. The Hub names the
 * running turn it reads from the Host.
 *
 * The daemon fingerprints the whole request, turn included, under the message
 * id (`server/message-receipts`). Every attempt of a message therefore names the
 * turn its first attempt recorded, from any Hub process: a delivered message
 * replayed after a restart, a lost acknowledgement or on another replica is
 * answered as delivered, not as `agent_request_key_conflict`. The record is kept
 * after success for exactly that replay. It is dropped once every attempt that
 * began sending is known not to have reached the agent (the Host never saw it),
 * and at once when the Host refuses the Steer: an attempt with an unknown
 * outcome otherwise keeps the turn for good. A refusal proves no attempt of the
 * message reached the agent: the Host checks the message's receipt first, and
 * answers a delivered one as delivered and one in flight as unconfirmed, never
 * with a refusal. From 2.2.2 it frees the refused attempt's receipt, so the next
 * attempt reads the turn again. Kept, the dead turn was named on every later
 * attempt and refused every time ("Active turn changed before steering could
 * be delivered"), so the message could never be sent (2026-12-02).
 *
 * A Steer can still be refused: the Host's snapshot can call the agent idle
 * while it holds a run (a turn still starting, one the Host is still closing),
 * the turn can end between the read and the send, or the provider cannot steer.
 * The Hub then queues the follow-up behind the running turn
 * (`SteerRefusedError`, `bindings/conversation-flow.ts`) instead of retrying it
 * into a dead letter.
 *
 * A Host before 2.2.2 keeps a refused attempt's receipt, so the queued message
 * is refused again when it is sent and dead-letters: no Hub-side order closes
 * that window, only the Host update does.
 */

import { HostNotReachedError } from "./enrolled-client.js";

/** No turn: the agent was idle, so the Steer starts one. */
export type SteerTurn = string | null;

/** Durable in the Hub (`db/channel-steer-targets.ts`); each method is atomic. */
export interface SteerTargetStore {
  /** `undefined` when nothing is recorded for the message. */
  find(agentId: string, messageId: string): Promise<SteerTurn | undefined>;
  /** Record `turn` unless one is recorded (first writer wins). */
  claim(agentId: string, messageId: string, turn: SteerTurn): Promise<void>;
  /** Count an attempt about to send; the recorded turn, `undefined` when none. */
  begin(agentId: string, messageId: string): Promise<SteerTurn | undefined>;
  /** Count a begun attempt naming `turn` as undelivered; forget the record once all are. */
  undelivered(agentId: string, messageId: string, turn: SteerTurn): Promise<void>;
  /** The Host refused an attempt naming `turn`: forget the record if it still names it. */
  refused(agentId: string, messageId: string, turn: SteerTurn): Promise<void>;
}

/** Refusals the Host gives before the provider sees the prompt (`agent-prompt.ts`, `agent-manager.ts`). */
const STEER_REFUSALS = [
  "Active turn changed before steering could be delivered",
  "Active turn identity is unavailable",
  "This provider cannot steer this active turn",
  "Exact turn steering is unavailable",
  "Exact turn steering is disabled on this Host",
];

const REMEMBERED_LIMIT = 1_000;

/** The Host's running turn, `null` when the agent is not running. */
export function runningTurnOf(agent: Record<string, unknown> | undefined): SteerTurn {
  if (agent?.["status"] !== "running") return null;
  const activeTurn = agent["activeTurn"];
  const turnId =
    typeof activeTurn === "object" && activeTurn !== null && "turnId" in activeTurn
      ? activeTurn.turnId
      : undefined;
  // Sending now would be refused, and a Host before 2.2.2 keeps a refused attempt's receipt,
  // so the message could never be sent again. Not sending leaves it to the ingress retry.
  if (typeof turnId !== "string" || turnId === "")
    throw new Error("The running turn cannot be named yet; wait a moment.");
  return turnId;
}

export function isSteerRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return STEER_REFUSALS.some((refusal) => message.startsWith(refusal));
}

/**
 * Why a follow-up did not reach the agent and waits for its turn to end:
 * `refused` = the Host refused the Steer (the turn changed, or could not be
 * named); `unsteerable` = the provider cannot steer at all; `running` = it was
 * to be delivered only once the agent is idle, and the Host said it is running,
 * so nothing was sent.
 */
export type SteerRefusalKind = "refused" | "unsteerable" | "running";

/**
 * A channel follow-up that did not reach the agent's running turn, before the
 * agent saw it. Nothing was delivered and the Host freed the receipt, so the
 * message waits for that turn to end and goes as the next prompt.
 */
export class SteerRefusedError extends Error {
  readonly kind: SteerRefusalKind;
  constructor(
    readonly agentId: string,
    refusal: unknown,
  ) {
    super(refusal instanceof Error ? refusal.message : String(refusal), { cause: refusal });
    this.name = "SteerRefusedError";
    this.kind = refusalKindOf(refusal);
  }
}

/** A delivery meant for an idle agent found it running: nothing was sent. */
export class TurnStillRunningError extends Error {
  constructor(readonly agentId: string) {
    super("The agent is still running a turn; the message waits for it to end.");
    this.name = "TurnStillRunningError";
  }
}

function refusalKindOf(refusal: unknown): SteerRefusalKind {
  if (refusal instanceof TurnStillRunningError) return "running";
  const message = refusal instanceof Error ? refusal.message : String(refusal);
  return message.startsWith("This provider cannot steer this active turn") ||
    message.startsWith("Exact turn steering is disabled on this Host")
    ? "unsteerable"
    : "refused";
}

/** The turn to name: the recorded one, else the Host's, recorded first. */
export async function resolveSteerTurn(
  store: SteerTargetStore,
  agentId: string,
  messageId: string | undefined,
  read: () => Promise<SteerTurn>,
): Promise<SteerTurn> {
  if (messageId === undefined) return read();
  const recorded = await store.find(agentId, messageId);
  if (recorded !== undefined) return recorded;
  await store.claim(agentId, messageId, await read());
  const claimed = await store.find(agentId, messageId);
  if (claimed === undefined) throw new Error("The Steer target changed; this message is retried.");
  return claimed;
}

/**
 * Count this attempt right before it sends. A record forgotten or replaced since
 * the turn was resolved means another attempt settled it: send nothing now.
 */
export async function beginSteerTurn(
  store: SteerTargetStore,
  agentId: string,
  messageId: string | undefined,
  turn: SteerTurn,
): Promise<void> {
  if (messageId === undefined) return;
  const recorded = await store.begin(agentId, messageId);
  if (recorded === turn) return;
  // Counted but not sent: say so, or the record could never be forgotten.
  if (recorded !== undefined) await store.undelivered(agentId, messageId, recorded);
  throw new Error("The Steer target changed; this message is retried.");
}

/** After a begun send failed: count it undelivered only when it provably reached no agent. */
export async function settleSteerTurn(
  store: SteerTargetStore,
  agentId: string,
  messageId: string | undefined,
  turn: SteerTurn,
  error: unknown,
): Promise<void> {
  if (messageId === undefined) return;
  if (isSteerRefusal(error)) await store.refused(agentId, messageId, turn);
  else if (error instanceof HostNotReachedError) await store.undelivered(agentId, messageId, turn);
}

/** Count the attempt, send it, and count a failure that provably reached no agent. */
export async function sendNamingSteerTurn(
  store: SteerTargetStore,
  agentId: string,
  messageId: string | undefined,
  turn: SteerTurn,
  send: () => Promise<void>,
): Promise<void> {
  await beginSteerTurn(store, agentId, messageId, turn);
  try {
    await send();
  } catch (error) {
    // Left uncounted, the record only keeps its turn, which is the safe side.
    await settleSteerTurn(store, agentId, messageId, turn, error).catch(() => undefined);
    throw error;
  }
}

/**
 * For a connection with no Hub database (a test, a CLI): survives neither a
 * restart nor another process. The supervisor passes the durable store.
 */
export function createMemorySteerTargets(): SteerTargetStore {
  const records = new Map<string, { turn: SteerTurn; dispatches: number; undelivered: number }>();
  const key = (agentId: string, messageId: string) => JSON.stringify([agentId, messageId]);
  return {
    find: async (agentId, messageId) => records.get(key(agentId, messageId))?.turn,
    claim: async (agentId, messageId, turn) => {
      const k = key(agentId, messageId);
      if (records.has(k)) return;
      records.set(k, { turn, dispatches: 0, undelivered: 0 });
      if (records.size > REMEMBERED_LIMIT) records.delete(records.keys().next().value!);
    },
    begin: async (agentId, messageId) => {
      const record = records.get(key(agentId, messageId));
      if (record === undefined) return undefined;
      record.dispatches += 1;
      return record.turn;
    },
    undelivered: async (agentId, messageId, turn) => {
      const k = key(agentId, messageId);
      const record = records.get(k);
      if (record === undefined || record.turn !== turn) return;
      record.undelivered += 1;
      if (record.undelivered >= record.dispatches) records.delete(k);
    },
    refused: async (agentId, messageId, turn) => {
      const k = key(agentId, messageId);
      if (records.get(k)?.turn === turn) records.delete(k);
    },
  };
}
