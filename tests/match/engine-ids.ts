/**
 * A seat's snapshot with each card named by its engine id again, so a test
 * can ask which cards the seat may hold by the ids the test dealt.
 *
 * The match names every card in a snapshot by a ref that changes when the
 * card becomes a new object (engine `seatRefs`; CR 1.12.1, 10.2.2a). This
 * turns the refs back with the engine's own `fromSeatRefs`, as the match does
 * for an intent. An id the seat may not hold is still left out.
 * `tests/visibility/followed-card.test.ts` checks the refs themselves.
 */
import { fromSeatRefs, hiddenCards, seatRefs, type GameState } from "netrunner-engine";
import type { Match, SeatSnapshot } from "../../src/match/match.js";

export type SeatRole = "corp" | "runner" | "spectator" | "log";

/** The engine state behind a match. Test-only reach into a private field. */
export function engineState(match: Match): GameState {
  return (match as unknown as { state: GameState }).state;
}

/**
 * `value`, sent to `role`, with its refs turned back into engine ids, so a
 * check that a seat holds no hidden card's id still fails on a leaked ref.
 * A legal intent may name a card the seat may pick but not see (one in its
 * own R&D, CR 4.1.5): that ref stays as sent, as the old wire cloaked it.
 */
export function inEngineIds<T>(match: Match, role: SeatRole, value: T): T {
  const state = engineState(match);
  // The log page reads what a spectator may.
  const viewer = role === "log" ? "spectator" : role;
  const refs = seatRefs(state, viewer);
  const all = fromSeatRefs(value, refs);
  const sent = value as { legal?: Array<{ intent: unknown }> };
  const read = all as { legal?: Array<{ intent: unknown }> };
  if (!Array.isArray(sent?.legal) || !Array.isArray(read?.legal)) return all;
  const secret = hiddenCards(state, viewer).ids;
  const seen = new Map([...refs.byRef].filter(([, id]) => !secret.has(id)));
  const legal = sent.legal.map((entry, i) => ({
    ...read.legal![i],
    intent: fromSeatRefs(entry.intent, { byId: refs.byId, byRef: seen }),
  }));
  return { ...all, legal } as T;
}

/** `role`'s snapshot in engine ids. */
export function engineSnapshot(match: Match, role: SeatRole): SeatSnapshot {
  return inEngineIds(match, role, match.snapshotForRole(role));
}
