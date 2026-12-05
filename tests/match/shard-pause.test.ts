/**
 * Eden Shard may be installed from the grip instead of breaching R&D, a
 * choice hidden from the Corp. The run must stop the same way for the Corp
 * and a spectator whatever the grip holds, so the pause does not tell them a
 * Shard is there (CR 10.2.2a, 10.2.2b; engine v1.148.26).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { GameState } from "netrunner-engine";
import { createMatch } from "../../src/match/match.js";
import { setupForOpening } from "../../src/setup/decks.js";
import { checkScenario } from "../../src/setup/scenario.js";

interface Legal {
  label: string;
  intent: unknown;
}
interface Seen {
  timing?: { label?: string; priority?: string };
  view?: { run?: { phase?: string } | null; pendingChoice?: unknown };
  legal?: Legal[];
  log?: Array<{ summary?: string }>;
}

/**
 * Play a successful run on `server` with `hand` as the grip, taking the Runner's
 * breach or pass and the Corp's pass, and record what the Corp and a
 * spectator see at each step.
 */
async function runCentral(server: "R&D" | "HQ" | "Archives", hand: string[]) {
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
          choice: shown.view?.pendingChoice ?? null,
          legal: (shown.legal ?? []).map((l) => l.label),
          log: (shown.log ?? []).map((line) => line.summary),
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
        (!ran && runner.find((l) => l.label.startsWith(`Run ${server} `))) ||
        runner.find((l) => /Breach|Pass|Continue|Access|Done/i.test(l.label));
      if (pick?.label.startsWith(`Run ${server} `)) ran = true;
    } else if (corp.length) {
      seat = "corp";
      pick = corp.find((l) => /Pass|Continue|Done/i.test(l.label));
    } else break;
    assert.ok(pick, `no step to take for the ${seat}`);
    await match.submit(match.tokens[seat], `step-${i}`, pick.intent as never);
  }
  assert.ok(ran, `the Runner ran ${server}`);
  return seen;
}

for (const [shard, server] of [
  ["eden-shard", "R&D"],
  ["utopia-shard", "HQ"],
  ["hades-shard", "Archives"],
] as const) {
  test(`a successful ${server} run stops the same way for the Corp and a spectator whether the grip holds ${shard} (CR 10.2.2a, 10.2.2b)`, async () => {
    const without = await runCentral(server, ["sure-gamble", "sure-gamble"]);
    const withShard = await runCentral(server, [shard, "sure-gamble"]);
    assert.ok(without.corp.some((line) => line.includes('"run":"success"')));
    assert.deepEqual(withShard.corp, without.corp);
    assert.deepEqual(withShard.spectator, without.spectator);
  });
}

/**
 * Play to Eden Shard's offer after a successful R&D run, and return the
 * match with the offer open.
 */
async function atShardOffer() {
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
      hand: ["eden-shard", "sure-gamble"],
      deck: ["sure-gamble", "sure-gamble"],
    },
  });
  if (!checked.ok) throw new Error(checked.error);
  const match = createMatch({
    setup: setupForOpening({ seed: 7, scenario: checked.scenario } as never),
    scenario: true,
  });
  const state = () => (match as unknown as { state: GameState }).state;
  let ran = false;
  for (let i = 0; i < 40 && !state().pendingChoice; i++) {
    const runner = (match.snapshotForRole("runner") as Seen).legal ?? [];
    const corp = (match.snapshotForRole("corp") as Seen).legal ?? [];
    const seat = runner.length ? "runner" : "corp";
    const pick: Legal | undefined =
      seat === "runner"
        ? (!ran && runner.find((l) => l.label.startsWith("Run R&D "))) ||
          runner.find((l) => /Breach|Pass|Continue|Done/i.test(l.label))
        : corp.find((l) => /Pass|Continue|Done/i.test(l.label));
    assert.ok(pick, `no step to take for the ${seat}`);
    if (pick.label.startsWith("Run R&D ")) ran = true;
    await match.submit(match.tokens[seat], `step-${i}`, pick.intent as never);
  }
  const choice = state().pendingChoice;
  assert.equal(state().cards[choice?.sourceId ?? ""]?.title, "Eden Shard");
  return { match, state };
}

test("a spectator does not read the Runner's answer to a grip Shard's offer even when the Corp has looked at the Shard, so the log does not tell the spectator the Shard is there (CR 1.21.2, 10.2.2a, 10.2.3a)", async () => {
  const { match, state } = await atShardOffer();
  const shardId = state().pendingChoice!.sourceId;
  // No card at the engine pin lets the Corp look at the grip without
  // revealing it; this stands in for one (CR 1.21.2).
  state().cards[shardId]!.lookedBy = "corp";
  const logOf = (role: "corp" | "spectator" | "log") =>
    ((match.snapshotForRole(role) as Seen).log ?? []).map((line) => line.summary);
  // The Corp sees the offer; a spectator does not.
  assert.notEqual((match.snapshotForRole("corp") as Seen).view?.pendingChoice ?? null, null);
  assert.equal((match.snapshotForRole("spectator") as Seen).view?.pendingChoice ?? null, null);
  const before = { corp: logOf("corp"), spectator: logOf("spectator"), log: logOf("log") };
  const breach = ((match.snapshotForRole("runner") as Seen).legal ?? []).find((l) => /Breach R&D/.test(l.label));
  assert.ok(breach);
  await match.submit(match.tokens.runner, "shard-answer", breach.intent as never);
  // The Corp, who saw the offer, reads the answer; the spectator and the log
  // page read nothing new from it.
  assert.ok(logOf("corp").length > before.corp.length);
  assert.deepEqual(logOf("spectator"), before.spectator);
  assert.deepEqual(logOf("log"), before.log);
});
