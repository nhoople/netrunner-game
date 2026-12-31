/**
 * The price on a button and on a log line is the price the engine charges,
 * with every change and additional cost (CR 1.16.2, 1.16.10b).
 *
 * Each case reads the label the seat is offered, then takes the action and
 * checks that the credits and clicks spent are the ones it named.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { GameState, Intent } from "netrunner-engine";
import { createMatch, type Match } from "../../src/match/match.js";
import { checkScenario, scenarioSetup } from "../../src/setup/scenario.js";

type Seat = "corp" | "runner";
type Seen = { legal: Array<{ intent: Intent; label: string }>; log: Array<{ summary: string }> };
type Side = Record<string, unknown>;

const FILLER = {
  corp: ["hedge-fund", "hedge-fund", "hedge-fund", "hedge-fund"],
  runner: ["cleaver", "cleaver", "cleaver", "cleaver"],
};

/** `turn`'s action phase, with 4 clicks and 20 credits a side unless the case says otherwise. */
function board(turn: Seat, corp: Side, runner: Side): GameState {
  const checked = checkScenario({
    turn,
    start: "action",
    turnNumber: 3,
    corp: {
      identity: "the-syndicate-profit-over-principle",
      credits: 20,
      ...(turn === "corp" ? { clicks: 4 } : {}),
      deck: FILLER.corp,
      ...corp,
    },
    runner: {
      identity: "the-catalyst-convention-breaker",
      credits: 20,
      ...(turn === "runner" ? { clicks: 4 } : {}),
      deck: FILLER.runner,
      ...runner,
    },
  });
  if (!checked.ok) throw new Error(checked.error);
  return scenarioSetup(checked.scenario, 42)();
}

const matchOn = (state: GameState): Match => createMatch({ setup: () => structuredClone(state) });

const seen = (match: Match, role: Seat | "spectator") => match.snapshotForRole(role) as unknown as Seen;

let submitted = 0;
const submit = (match: Match, seat: Seat, intent: Intent) =>
  match.submit(match.tokens[seat], `step-${(submitted += 1)}`, intent);

/** The play `seat` is offered whose label starts with `start`, once the other windows are passed. */
async function offer(match: Match, seat: Seat, start: string) {
  for (let step = 0; step < 12; step += 1) {
    const entry = seen(match, seat).legal.find((row) => row.label.startsWith(start));
    if (entry) return entry;
    const on = (["corp", "runner"] as const)
      .flatMap((role) => seen(match, role).legal.map((row) => ({ role, intent: row.intent })))
      .find(({ intent }) => intent.type === "pass_window" || intent.type === "discard_to_hand_size");
    if (!on) break;
    await submit(match, on.role, on.intent);
  }
  throw new Error(
    `${start} is not offered: ${(["corp", "runner"] as const).flatMap((r) => seen(match, r).legal.map((l) => l.label)).join(" | ")}`,
  );
}

const lastLine = (match: Match, role: Seat | "spectator") => seen(match, role).log.at(-1)?.summary;

/** Take that play. Gives its label, the clicks and credits it took, and the line a spectator's log then shows. */
async function price(match: Match, seat: Seat, start: string) {
  const { label, intent } = await offer(match, seat, start);
  const before = match.stateCopy()[seat];
  await submit(match, seat, intent);
  const after = match.stateCopy()[seat];
  return {
    label,
    spent: { clicks: before.clicks - after.clicks, credits: before.credits - after.credits },
    log: lastLine(match, "spectator"),
  };
}

/** What `price` gives when the label, the log line and the payment agree. `gains` is what the play then gives. */
const agrees = (seat: Seat, label: string, clicks: number, credits: number, gains = 0) => ({
  label,
  spent: { clicks, credits: credits - gains },
  log: `${seat === "corp" ? "Corp" : "Runner"}: ${label}`,
});

const TWO_ICE = [
  { card: "ice-wall", server: "hq" },
  { card: "tithe", server: "hq" },
];

test("installing a third ice on a server says and costs 2 credits, and the first on another server none (CR 8.5.11a)", async () => {
  const state = board("corp", { hand: ["palisade"], installed: TWO_ICE }, {});
  const paid = await price(matchOn(state), "corp", "Install Palisade protecting HQ —");
  assert.equal(paid.label, "Install Palisade protecting HQ — 1 click, 2¢");
  assert.deepEqual(paid.spent, { clicks: 1, credits: 2 });
  assert.equal(paid.log, "Corp: Install a card protecting HQ — 1 click, 2¢", "facedown, so not named (CR 10.2.2a)");
  const labels = seen(matchOn(state), "corp").legal.map((row) => row.label);
  assert.ok(labels.includes("Install Palisade protecting HQ, trashing cards there first — 1 click, up to 2¢"));
  assert.ok(labels.includes("Install Palisade protecting R&D — 1 click"));
});

test("the Corp's basic action to trash a resource says and costs 2 credits, and 2 more with Wireless Net Pavilion (CR 5.2.6g, 1.16.10b)", async () => {
  const casts = { card: "daily-casts" };
  const plain = board("corp", {}, { tags: 1, installed: [casts] });
  assert.deepEqual(
    await price(matchOn(plain), "corp", "Trash Daily Casts"),
    agrees("corp", "Trash Daily Casts — 1 click, 2¢", 1, 2),
  );
  const pavilion = board("corp", {}, { tags: 1, installed: [casts, { card: "wireless-net-pavilion" }] });
  assert.deepEqual(
    await price(matchOn(pavilion), "corp", "Trash Daily Casts"),
    agrees("corp", "Trash Daily Casts — 1 click, 4¢", 1, 4),
  );
});

test("Xanadu: rezzing Palisade says and costs 4, 1 more than printed (CR 1.16.2)", async () => {
  const state = board(
    "runner",
    { installed: [{ card: "palisade", server: "hq" }] },
    { installed: [{ card: "xanadu" }] },
  );
  const match = matchOn(state);
  await price(match, "runner", "Run HQ");
  assert.deepEqual(await price(match, "corp", "Rez Palisade"), agrees("corp", "Rez Palisade — 4¢", 0, 4));
});

test("Cortez Chip: rezzing Tithonium says and costs 11, its 9 and the additional 2 (CR 1.16.10b)", async () => {
  const state = board("runner", { installed: [{ card: "tithonium", server: "hq" }] }, { hand: ["cortez-chip"] });
  const match = matchOn(state);
  await price(match, "runner", "Install Cortez Chip");
  await price(match, "runner", "Cortez Chip");
  await price(match, "runner", "Run HQ");
  assert.deepEqual(await price(match, "corp", "Rez Tithonium"), agrees("corp", "Rez Tithonium — 11¢", 0, 11));
});

test("Demolisher: trashing an accessed PAD Campaign says and costs 3, 1 less than printed (CR 1.16.2)", async () => {
  const state = board("runner", { hand: ["pad-campaign"] }, { installed: [{ card: "demolisher" }] });
  const match = matchOn(state);
  await price(match, "runner", "Run HQ");
  await price(match, "runner", "Access a card from HQ");
  // Demolisher then gives 1 credit.
  assert.deepEqual(
    await price(match, "runner", "Trash PAD Campaign"),
    agrees("runner", "Trash PAD Campaign — 3¢", 0, 3, 1),
  );
});

test("Carmen: her install says and costs 5, and 3 after a successful run (CR 1.16.2)", async () => {
  const state = board("runner", { discard: ["hedge-fund"] }, { hand: ["carmen"] });
  assert.deepEqual(
    await price(matchOn(state), "runner", "Install Carmen"),
    agrees("runner", "Install Carmen — 1 click, 5¢", 1, 5),
  );
  state.turn.successfulRunThisTurn = true;
  assert.deepEqual(
    await price(matchOn(state), "runner", "Install Carmen"),
    agrees("runner", "Install Carmen — 1 click, 3¢", 1, 3),
  );
});

test("SYNC: removing a tag says and costs 3 credits (CR 5.2.7g)", async () => {
  const state = board("runner", { identity: "sync-everything-everywhere" }, { tags: 1 });
  assert.deepEqual(
    await price(matchOn(state), "runner", "Remove 1 tag"),
    agrees("runner", "Remove 1 tag — 1 click, 3¢", 1, 3),
  );
});

test("Student Loans: an event with a copy in the heap says and costs 2 more (CR 1.16.10b)", async () => {
  const state = board(
    "runner",
    { installed: [{ card: "student-loans", server: "remote-1", rezzed: true }] },
    { hand: ["sure-gamble"], discard: ["sure-gamble"] },
  );
  assert.deepEqual(
    await price(matchOn(state), "runner", "Play Sure Gamble"),
    agrees("runner", "Play Sure Gamble — 1 click, 7¢", 1, 7, 9),
  );
});

test("Enhanced Login Protocol: the first run each turn says and costs 2 clicks, the second 1 (CR 1.16.10b)", async () => {
  const match = matchOn(board("corp", { clicks: 1, hand: ["enhanced-login-protocol"] }, {}));
  await price(match, "corp", "Play Enhanced Login Protocol");
  assert.deepEqual(await price(match, "runner", "Run Archives"), agrees("runner", "Run Archives — 2 clicks", 2, 0));
  assert.deepEqual(await price(match, "runner", "Run Archives"), agrees("runner", "Run Archives — 1 click", 1, 0));
});

test("a play says its additional click, its agenda to forfeit, or that its X is still to choose (CR 1.16.10b, 8.6.2a)", () => {
  const hand = ["blue-level-clearance", "24-7-news-cycle", "psychographics"];
  const state = board("corp", { hand, score: ["offworld-office", "offworld-office"] }, { tags: 1 });
  const plays = seen(matchOn(state), "corp").legal.filter((row) => row.intent.type === "play_operation");
  assert.deepEqual(plays.map((row) => row.label).sort(), [
    "Play 24/7 News Cycle — 1 click, forfeit an agenda",
    "Play Blue Level Clearance — 2 clicks, 2¢",
    "Play Psychographics — 1 click, X¢",
  ]);
});

test("Patchwork: each play and install says its price with the discount and the card trashed for it, and the log names it as it lies faceup in the heap (CR 1.16.2, 4.4.7b)", async () => {
  const state = board("runner", {}, { hand: ["sure-gamble", "daily-casts"], installed: [{ card: "patchwork" }] });
  const labels = seen(matchOn(state), "runner").legal.map((row) => row.label);
  assert.deepEqual(
    labels.filter((label) => /^(Install|Play)/.test(label)),
    [
      "Install Daily Casts — 1 click, 3¢",
      "Install Daily Casts — 1 click, 1¢, trash Sure Gamble from the grip",
      "Play Sure Gamble — 1 click, 5¢",
      "Play Sure Gamble — 1 click, 3¢, trash Daily Casts from the grip",
    ],
  );
  const match = matchOn(state);
  const paid = await price(match, "runner", "Install Daily Casts — 1 click, 1¢");
  assert.deepEqual(paid.spent, { clicks: 1, credits: 1 });
  const told = "Runner: Install Daily Casts — 1 click, 1¢, trash Sure Gamble from the grip";
  assert.deepEqual([lastLine(match, "corp"), paid.log], [told, told]);
});
