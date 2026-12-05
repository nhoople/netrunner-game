/**
 * A spectator sees the run as the players do: which server is attacked and
 * the run's phase are open information (CR 10.2.3a, 10.2.3b), so the table
 * shows every seat the same "Run on … · phase" line.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyAction } from "netrunner-engine";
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
