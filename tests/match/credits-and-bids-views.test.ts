/**
 * Credits on cards, revealed bids and tags waiting to be prevented are open
 * information: the Corp, the Runner and a spectator all see them (CR 1.9.5a,
 * 10.2.3a). A bid is secret until both are in (CR 10.14.2, 10.2.2a).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { refillRecurringCredits, type GameState, type Intent } from "netrunner-engine";
import { boardModel, type SeatWire } from "../../client/src/board.js";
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

const ROLES = ["corp", "runner", "spectator"] as const;
type Role = (typeof ROLES)[number];
type SideView = {
  credits: number;
  creditsOnCards: Array<{ cardId: string; hostedCredits: number | null; recurringCredits: number | null }>;
};
type BoardView = {
  self?: SideView;
  opponent?: SideView;
  corp?: SideView;
  runner?: SideView;
  tagsPreventedNextTime: number;
  revealedBids: unknown;
  servers: Array<{ id: string; ice: Array<Record<string, unknown>>; root: Array<Record<string, unknown>> }>;
};

/** What `role` is sent, with both sides named the same way for every role. */
function sees(match: Match, role: Role) {
  const snapshot = match.snapshotForRole(role) as unknown as {
    view: BoardView;
    glossary: Record<string, { title?: string }>;
  };
  const { view, glossary } = snapshot;
  const side = (seat: Seat): SideView =>
    (role === "spectator" ? view[seat] : role === seat ? view.self : view.opponent)!;
  const onCards = (seat: Seat) =>
    side(seat).creditsOnCards.map(({ cardId, hostedCredits, recurringCredits }) => [
      glossary[cardId]?.title,
      hostedCredits,
      recurringCredits,
    ]);
  // Card ids are drawn afresh for each match, so a card goes by its title here.
  const all = JSON.stringify({ ...snapshot, glossary: undefined }).replace(
    /obj[0-9a-f]{16}/g,
    (id) => glossary[id]?.title ?? "an unseen card",
  );
  return { view, side, onCards, all };
}

test("every seat and a spectator see the credits on the Runner's cards (CR 1.9.5a, 1.10.4, 10.2.3a)", () => {
  const state = board("runner", {}, { installed: [{ card: "cyberfeeder" }, { card: "kati-jones" }] });
  const kati = state.runner.installed.find((id) => state.cards[id]!.title === "Kati Jones")!;
  state.cards[kati]!.hostedCredits = 6;
  refillRecurringCredits(state, "runner");
  const match = matchOn(state);
  for (const role of ROLES) {
    const shown = sees(match, role).onCards("runner");
    assert.deepEqual(
      shown.map(([title, hosted, recurring]) => [title, hosted ?? 0, recurring ?? 0]).sort(),
      [
        ["Cyberfeeder", 0, 1],
        ["Kati Jones", 6, 0],
      ],
      role,
    );
  }
});

test("every seat and a spectator see the recurring credits on a rezzed card in a server (CR 1.10.4, 10.2.3a)", () => {
  const state = board(
    "corp",
    { installed: [{ card: "primary-transmission-dish", server: "remote-1", rezzed: true }] },
    {},
  );
  refillRecurringCredits(state, "corp");
  const match = matchOn(state);
  for (const role of ROLES) {
    const root = sees(match, role).view.servers.find((server) => server.id === "remote-1")!.root;
    assert.deepEqual(
      root.map((card) => card.recurringCredits),
      [3],
      role,
    );
  }
});

test("every seat and a spectator see that Qianju PT waits to prevent a tag (CR 10.2.3a)", async () => {
  const state = board("runner", {}, { installed: [{ card: "qianju-pt" }] });
  const match = matchOn(state);
  const waiting = () => ROLES.map((role) => sees(match, role).view.tagsPreventedNextTime);
  assert.deepEqual(waiting(), [0, 0, 0]);
  // Next turn's beginning is when Qianju PT may be used.
  for (let step = 0; step < 40 && waiting()[0] === 0; step += 1) {
    const plays = (["corp", "runner"] as const).flatMap((seat) =>
      seen(match, seat).legal.map((row) => ({ seat, row })),
    );
    const pick =
      plays.find(({ row }) => row.label.includes("Qianju PT")) ??
      plays.find(({ row }) => row.intent.type === "pass_window" || row.intent.type === "discard_to_hand_size") ??
      plays.find(({ row }) => row.intent.type === "basic_gain_credit");
    assert.ok(pick, plays.map(({ row }) => row.label).join(" | "));
    await submit(match, pick.seat, pick.row.intent);
  }
  assert.deepEqual(waiting(), [1, 1, 1]);
});

test("the Runner's bid is the Runner's alone until the Corp's is in, then all three read both (CR 10.14.2, 10.14.4, 10.2.2a)", async () => {
  // The same position, once for each amount the Runner may bid: until the
  // Corp has bid, nothing sent to the Corp or a spectator may differ.
  const before: Record<"corp" | "spectator", string[]> = { corp: [], spectator: [] };
  for (const bid of [0, 1, 2]) {
    const state = board("runner", { hand: ["the-future-perfect"] }, {});
    const match = matchOn(state);
    await submit(match, "runner", (await offer(match, "runner", "Run HQ")).intent);
    for (let step = 0; step < 8 && !match.stateCopy().psi; step += 1) {
      const row = seen(match, "runner").legal.find(({ label }) => /^(Access|Continue)/.test(label));
      assert.ok(row, "the run goes on to the access");
      await submit(match, "runner", row.intent);
    }

    const bids = (seat: Seat) => seen(match, seat).legal.map((row) => row.label);
    assert.deepEqual(bids("runner"), ["Bid 0¢", "Bid 1¢", "Bid 2¢"]);
    assert.deepEqual(bids("corp"), []);
    await submit(match, "runner", (await offer(match, "runner", `Bid ${bid}¢`)).intent);

    assert.deepEqual(bids("runner"), []);
    assert.deepEqual(bids("corp"), ["Bid 0¢", "Bid 1¢", "Bid 2¢"]);
    assert.equal(lastLine(match, "runner"), `Runner: Bid ${bid}¢`);
    for (const role of ["corp", "spectator"] as const) {
      assert.equal(lastLine(match, role), "Runner: Bid in secret");
      assert.equal(sees(match, role).view.revealedBids, null);
      // Nothing is spent before the bids are revealed.
      assert.equal(sees(match, role).side("runner").credits, 20);
      before[role].push(sees(match, role).all);
    }

    await submit(match, "corp", (await offer(match, "corp", "Bid 1¢")).intent);
    for (const role of ROLES) {
      const { view, side } = sees(match, role);
      assert.deepEqual(view.revealedBids, { runner: bid, corp: 1, corpGuessed: false }, role);
      assert.equal(side("runner").credits, 20 - bid, role);
      assert.equal(side("corp").credits, 19, role);
      assert.ok(
        seen(match, role).log.some(({ summary }) => summary === "Corp: Bid 1¢"),
        role,
      );
    }
  }
  for (const role of ["corp", "spectator"] as const) {
    assert.equal(new Set(before[role]).size, 1, `${role} is sent the same whatever the Runner bid`);
  }
});

for (const [card, title, options] of [
  ["push-your-luck", "Push Your Luck", ["Guess even", "Guess odd"]],
  ["rigged-results", "Rigged Results", ["Guess 0¢", "Guess 1¢", "Guess 2¢"]],
] as const) {
  test(`${title}: what the Corp guesses reads as a guess, on the buttons and in every log (CR 10.2.3b)`, async () => {
    const match = matchOn(board("runner", { credits: 0 }, { hand: [card] }));
    await submit(match, "runner", (await offer(match, "runner", `Play ${title}`)).intent);
    await submit(match, "runner", (await offer(match, "runner", "Bid 2¢")).intent);
    assert.deepEqual(
      seen(match, "corp").legal.map((row) => row.label),
      options,
    );
    await submit(match, "corp", (await offer(match, "corp", options[1])).intent);
    for (const role of ROLES) {
      assert.ok(
        seen(match, role).log.some(({ summary }) => summary === `Corp: ${options[1]}`),
        role,
      );
    }
  });
}

test("every seat and a spectator can match the credits on a scored agenda to its card (CR 10.2.3a)", () => {
  const state = board("corp", { score: ["ssl-endorsement"] }, {});
  const agenda = state.corp.scoreArea[0]!;
  state.cards[agenda]!.hostedCredits = 9;
  const match = matchOn(state);
  for (const role of ROLES) {
    const corp = sees(match, role).side("corp") as SideView & { scoreArea: Array<string | { id?: string }> };
    const shown = corp.scoreArea.map((entry) => (typeof entry === "string" ? entry : entry.id));
    assert.deepEqual(
      corp.creditsOnCards.map(({ cardId, hostedCredits }) => [cardId, hostedCredits]),
      [[shown[0], 9]],
      role,
    );
  }
});

test("every seat and a spectator see the credits on a run event while it is active (CR 1.9.5a, 8.6.7a, 10.2.3a)", async () => {
  const match = matchOn(board("runner", {}, { hand: ["overclock"] }));
  await submit(match, "runner", (await offer(match, "runner", "Play Overclock")).intent);
  for (const role of ROLES) {
    const snapshot = match.snapshotForRole(role) as unknown as SeatWire;
    assert.deepEqual(
      boardModel(snapshot).playedWithCredits.map(({ title, hosted, side }) => [title, hosted, side]),
      [["Overclock", 5, "runner"]],
      role,
    );
  }
});

test("the log names a played event once a payment from two places is made (CR 8.6.7a, 10.2.3b)", async () => {
  const state = board("runner", {}, { hand: ["sure-gamble"], installed: [{ card: "prepaid-voicepad" }] });
  refillRecurringCredits(state, "runner");
  const match = matchOn(state);
  await submit(match, "runner", (await offer(match, "runner", "Play Sure Gamble")).intent);
  for (const role of ["corp", "spectator"] as const) assert.doesNotMatch(lastLine(match, role)!, /Sure Gamble/, role);
  const answer = seen(match, "runner").legal.find(({ label }) => /\b1 from /.test(label))!;
  await submit(match, "runner", answer.intent);
  for (const role of ["corp", "spectator"] as const)
    assert.match(lastLine(match, role)!, /1 from .*Play Sure Gamble — 1 click, 5¢/, role);
});

test("the log names a rezzed card once a payment from two places is made (CR 8.1.2e, 10.2.3b)", async () => {
  const state = board(
    "corp",
    {
      installed: [
        { card: "mumba-temple", server: "remote-1", rezzed: true },
        { card: "pad-campaign", server: "remote-2" },
      ],
    },
    {},
  );
  refillRecurringCredits(state, "corp");
  const match = matchOn(state);
  await submit(match, "corp", (await offer(match, "corp", "Draw 1 card")).intent);
  await submit(match, "corp", (await offer(match, "corp", "Rez PAD Campaign")).intent);
  for (const role of ["runner", "spectator"] as const) assert.doesNotMatch(lastLine(match, role)!, /PAD/, role);
  const answer = seen(match, "corp").legal.find(({ label }) => /\b1 from /.test(label))!;
  await submit(match, "corp", answer.intent);
  for (const role of ["runner", "spectator"] as const)
    assert.match(lastLine(match, role)!, /1 from .*Rez PAD Campaign — 2¢/, role);
});

test("the log never names a facedown card whose install is paid from two places (CR 8.1.4a, 10.2.2a)", async () => {
  const state = board(
    "corp",
    {
      hand: ["enigma"],
      installed: [
        { card: "the-root", server: "remote-1", rezzed: true },
        { card: "ice-wall", server: "hq" },
      ],
    },
    {},
  );
  refillRecurringCredits(state, "corp");
  const match = matchOn(state);
  await submit(match, "corp", (await offer(match, "corp", "Install Enigma protecting HQ —")).intent);
  const answer = seen(match, "corp").legal.find(({ label }) => /\b1 from /.test(label))!;
  await submit(match, "corp", answer.intent);
  assert.equal(sees(match, "corp").view.servers.find(({ id }) => id === "hq")!.ice.length, 2);
  for (const role of ["runner", "spectator"] as const)
    assert.doesNotMatch(JSON.stringify(seen(match, role).log), /Enigma/, role);
});

/** Answer `seat`'s open question with the first option that fits, until it has no more. */
async function answerAll(match: Match, seat: Seat, prefer: RegExp) {
  for (let step = 0; step < 8; step += 1) {
    const open = seen(match, seat).legal.filter(({ intent }) => intent.type === "choose_option");
    if (!open.length) return;
    await submit(match, seat, (open.find(({ label }) => prefer.test(label)) ?? open[0]!).intent);
  }
}

test("the log names a played event once its player has picked the cards it costs (CR 8.6.7a, 10.2.3b)", async () => {
  const match = matchOn(
    board("runner", {}, { hand: ["moshing", "sure-gamble", "cleaver", "corroder", "diesel", "gordian-blade"] }),
  );
  await submit(match, "runner", (await offer(match, "runner", "Play Moshing")).intent);
  for (const role of ["corp", "spectator"] as const) assert.doesNotMatch(lastLine(match, role)!, /Moshing/, role);
  await answerAll(match, "runner", /./);
  for (const role of ["corp", "spectator"] as const) {
    const named = seen(match, role).log.filter(({ summary }) => /Play Moshing/.test(summary));
    assert.equal(named.length, 1, `${role}: ${JSON.stringify(seen(match, role).log.map(({ summary }) => summary))}`);
  }
});

test("the Runner reads what the Corp rezzed when the Runner answers the payment question (CR 8.1.2e, 10.2.3b)", async () => {
  const match = matchOn(
    board(
      "runner",
      { identity: "spark-agency-worldswide-reach", installed: [{ card: "pad-campaign", server: "remote-1" }] },
      { hand: ["stimhack"] },
    ),
  );
  await submit(match, "runner", (await offer(match, "runner", "Play Stimhack on HQ")).intent);
  await submit(match, "corp", (await offer(match, "corp", "Rez PAD Campaign")).intent);
  for (const role of ["runner", "spectator"] as const) assert.doesNotMatch(lastLine(match, role)!, /PAD/, role);
  const answer = seen(match, "runner").legal.find(({ label }) => /\b1 from /.test(label))!;
  await submit(match, "runner", answer.intent);
  for (const role of ["runner", "spectator"] as const)
    assert.match(lastLine(match, role)!, /1 from .*Rez PAD Campaign — 2¢/, role);
});

test("the log does not repeat an ability whose card went back to the grip to pay for it (CR 10.2.2a)", async () => {
  const match = matchOn(
    board(
      "runner",
      { installed: [{ card: "enigma", server: "hq", rezzed: true }] },
      { hand: ["overclock"], installed: [{ card: "peregrine" }] },
    ),
  );
  await submit(match, "runner", (await offer(match, "runner", "Play Overclock on HQ")).intent);
  for (const sub of [1, 2]) {
    await submit(match, "runner", (await offer(match, "runner", `Break subroutine ${sub} with Peregrine`)).intent);
    await answerAll(match, "runner", /\b1 from /);
  }
  await submit(match, "runner", (await offer(match, "runner", "Peregrine: ")).intent);
  const answer = seen(match, "runner").legal.find(({ label }) => /\b1 from /.test(label))!;
  await submit(match, "runner", answer.intent);
  for (const role of ["corp", "spectator"] as const)
    assert.match(lastLine(match, role)!, /^Runner: [^·]*\b1 from [^·]*$/, role);
});
