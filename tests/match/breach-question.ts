/**
 * After a successful run on R&D, HQ or Archives the Runner is asked a hidden
 * question whenever the grip holds a card the Corp cannot see: a Shard there
 * may be installed instead of breaching, and with none, "Breach" is the only
 * option (engine v1.148.26; CR 10.2.2b). Tests about the breach answer it
 * as the Runner would, then go on.
 */
import type { Match } from "../../src/match/match.js";
import { engineSnapshot } from "./engine-ids.js";

/** Answer the Runner's one-option "Breach" question, if that is what is open. */
export async function answerBreachQuestion(match: Match): Promise<void> {
  const legal = engineSnapshot(match, "runner").legal;
  const only = legal.length === 1 ? legal[0] : undefined;
  if (only?.intent.type !== "choose_option" || !/\bBreach (R&D|HQ|Archives)$/.test(only.label)) return;
  await match.submit(match.tokens.runner, "breach-question", only.intent);
}
