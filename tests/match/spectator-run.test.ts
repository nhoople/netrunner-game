/**
 * A spectator sees the run as the players do: which server is attacked and
 * the run's phase are open information (CR 10.2.3a, 10.2.3b), so the table
 * shows every seat the same "Run on … · phase" line.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyAction, instantiateCard } from "netrunner-engine";
import { boardModel, type SeatWire } from "../../client/src/board.js";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";

const SEED = 42;

test("a spectator sees the run's server and phase, as the Corp and the Runner do (CR 10.2.3a)", () => {
  const match = createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      Object.assign(state, { activeSide: "runner", timingKey: "runner.takeAction" });
      state.runner.clicks = 4;
      const ran = applyAction(state, { type: "basic_run", serverId: "hq" });
      if (!ran.ok) throw new Error(ran.error);
      return ran.state;
    },
  });
  const labels = (["corp", "runner", "spectator"] as const).map((role) => {
    const board = boardModel(match.snapshotForRole(role) as SeatWire);
    assert.equal(board.servers.find((server) => server.id === "hq")?.underRun, true, role);
    return board.runLabel;
  });
  assert.match(labels[2] ?? "", /^Run on HQ · /);
  assert.deepEqual(labels, [labels[0], labels[0], labels[0]]);
});

test("a spectator sees the run's position at an unrezzed ice, but not the ice (CR 10.2.3a, 10.2.2a)", () => {
  const match = createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      // Unrezzed Tollbooth protecting HQ: installed facedown, hidden from the
      // Runner and the spectator (CR 4.6.3, 10.2.2a).
      state.cards["hq-ice"] = instantiateCard("tollbooth", "hq-ice", "server:hq:ice");
      state.servers.hq.ice = ["hq-ice"];
      Object.assign(state, { activeSide: "runner", timingKey: "runner.takeAction" });
      state.runner.clicks = 4;
      const ran = applyAction(state, { type: "basic_run", serverId: "hq" });
      if (!ran.ok) throw new Error(ran.error);
      return ran.state;
    },
  });
  type Wire = { view: { run?: { attackedServerId?: string; position?: number | null } | null } };
  const corp = (match.snapshotForRole("corp") as Wire).view.run;
  const spectator = match.snapshotForRole("spectator") as Wire;
  // The attacked server and the Runner's position are open (CR 10.2.3a).
  assert.equal(spectator.view.run?.attackedServerId, "hq");
  assert.equal(spectator.view.run?.position, 0);
  assert.equal(spectator.view.run?.position, corp?.position);
  // The ice in that position stays facedown to the spectator and the
  // Runner: neither its title nor its card id reaches them (CR 10.2.2a).
  assert.doesNotMatch(JSON.stringify(spectator), /tollbooth/i);
  assert.doesNotMatch(JSON.stringify(match.snapshotForRole("runner")), /tollbooth/i);
  assert.match(JSON.stringify(match.snapshotForRole("corp")), /Tollbooth/);
});
