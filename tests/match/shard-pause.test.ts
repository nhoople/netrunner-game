/**
 * Eden Shard may be installed from the grip instead of breaching R&D, a
 * choice hidden from the Corp. The run must stop the same way for the Corp
 * and a spectator whatever the grip holds, so the pause does not tell them a
 * Shard is there (CR 10.2.2a, 10.2.2b; engine v1.148.26).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMatch } from "../../src/match/match.js";
import { setupForOpening } from "../../src/setup/decks.js";
import { checkScenario } from "../../src/setup/scenario.js";

interface Legal {
  label: string;
  intent: unknown;
}
interface Seen {
  timing?: { label?: string; priority?: string };
  view?: { run?: { phase?: string } | null };
  legal?: Legal[];
}

/**
 * Play a successful R&D run with `hand` as the grip, taking the Runner's
 * breach or pass and the Corp's pass, and record what the Corp and a
 * spectator see at each step.
 */
async function runRd(hand: string[]) {
  const checked = checkScenario({
    turn: "runner",
    start: "action",
    turnNumber: 2,
    corp: {
      identity: "the-syndicate-profit-over-principle",
      credits: 5,
      hand: ["hedge-fund"],
      deck: ["hedge-fund", "hedge-fund", "hedge-fund"],
    },
    runner: {
      identity: "the-catalyst-convention-breaker",
      credits: 5,
      clicks: 4,
      hand,
      deck: ["sure-gamble", "sure-gamble"],
    },
  });
  if (!checked.ok) throw new Error(checked.error);
  const match = createMatch({
    setup: setupForOpening({ seed: 7, scenario: checked.scenario } as never),
    scenario: true,
  });
  const seen: Record<"corp" | "spectator", string[]> = { corp: [], spectator: [] };
  let ran = false;
  for (let i = 0; i < 40; i++) {
    for (const role of ["corp", "spectator"] as const) {
      const shown = match.snapshotForRole(role) as Seen;
      seen[role].push(
        JSON.stringify({
          step: shown.timing?.label,
          priority: shown.timing?.priority,
          run: shown.view?.run?.phase ?? null,
          legal: (shown.legal ?? []).map((l) => l.label),
        }),
      );
    }
    const runner = (match.snapshotForRole("runner") as Seen).legal ?? [];
    const corp = (match.snapshotForRole("corp") as Seen).legal ?? [];
    let seat: "runner" | "corp";
    let pick: Legal | undefined;
    if (runner.length) {
      seat = "runner";
      if (ran && runner.some((l) => /Gain 1 credit/.test(l.label))) break;
      pick =
        (!ran && runner.find((l) => /Run R&D/.test(l.label))) ||
        runner.find((l) => /Breach|Pass|Continue|Access|Done/i.test(l.label));
      if (pick && /Run R&D/.test(pick.label)) ran = true;
    } else if (corp.length) {
      seat = "corp";
      pick = corp.find((l) => /Pass|Continue|Done/i.test(l.label));
    } else break;
    assert.ok(pick, `no step to take for the ${seat}`);
    await match.submit(match.tokens[seat], `step-${i}`, pick.intent as never);
  }
  assert.ok(ran, "the Runner ran R&D");
  return seen;
}

test("a successful R&D run stops the same way for the Corp and a spectator whether the grip holds Eden Shard (CR 10.2.2a, 10.2.2b)", async () => {
  const without = await runRd(["sure-gamble", "sure-gamble"]);
  const withShard = await runRd(["eden-shard", "sure-gamble"]);
  assert.ok(without.corp.some((line) => line.includes('"run":"success"')));
  assert.deepEqual(withShard.corp, without.corp);
  assert.deepEqual(withShard.spectator, without.spectator);
});
