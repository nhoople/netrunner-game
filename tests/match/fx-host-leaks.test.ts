/**
 * Three choices that told a seat about hidden cards (FX-host-leaks; engine
 * fix in the pin this test lands with):
 *
 * - Spree: "Host 1 installed trojan program on a piece of ice protecting
 *   the attacked server." The Runner's option named an unrezzed ice by its
 *   title. The Runner may not see it (CR 10.2.2a), so it is named by where
 *   it is. A card installed facedown has no subtypes (CR 2.16.4), but it was
 *   offered as a trojan, and the offer told the Corp what it was.
 * - Madani: "Host any number of programs from your grip faceup on this
 *   hardware." Whether the Runner was asked, and how many options the Corp
 *   saw, followed how many programs the grip held (CR 10.2.2a, 10.2.2b).
 * - Chrysopoeian Skimming: "The Corp may reveal an agenda from HQ." The
 *   Corp was asked only when HQ held an agenda (CR 10.2.2a, 10.2.2b).
 *
 * Each other seat, and a spectator, must be shown the same choice, and read
 * the same log line for the pick, whichever hidden cards are there.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyAction, evalEffect, instantiateCard } from "netrunner-engine";
import type { Effect, GameState, Intent } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";

const SEED = 42;

type Seen = {
  view: {
    pendingChoice?: {
      chooser: string;
      prompt?: string;
      options: Array<{ id: string; label: string }>;
    } | null;
  };
  log?: Array<{ summary: string }>;
  legal: Array<{ intent: Intent }>;
};

type Role = "corp" | "runner" | "spectator";

const snap = (match: ReturnType<typeof createMatch>, role: Role) => match.snapshotForRole(role) as unknown as Seen;

/** What a seat is shown of the open choice: who chooses, the prompt and the option labels. */
function choiceShown(match: ReturnType<typeof createMatch>, role: Role) {
  const choice = snap(match, role).view.pendingChoice;
  return choice ? { chooser: choice.chooser, prompt: choice.prompt, labels: choice.options.map((o) => o.label) } : null;
}

/** The chooser picks the option whose label matches; each other seat's last log line after it. */
async function pickAndRead(
  match: ReturnType<typeof createMatch>,
  chooser: "corp" | "runner",
  label: RegExp,
  readers: readonly Role[],
): Promise<string[]> {
  const own = snap(match, chooser);
  const options = own.view.pendingChoice?.options ?? [];
  const index = options.findIndex((o) => label.test(o.label));
  assert.ok(index >= 0, `no option matching ${label}: ${options.map((o) => o.label).join(" | ")}`);
  const pick = own.legal.filter((entry) => entry.intent.type === "choose_option")[index];
  assert.ok(pick, "the pick is a listed move");
  await match.submit(match.tokens[chooser], `pick-${index}`, pick.intent);
  return readers.map((role) => snap(match, role).log?.at(-1)?.summary ?? "");
}

function put(state: GameState, defId: string, id: string, zone: Parameters<typeof instantiateCard>[2]) {
  state.cards[id] = instantiateCard(defId, id, zone);
  return state.cards[id]!;
}

// --- Chrysopoeian Skimming -------------------------------------------------

function skimming(withAgenda: boolean) {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      state.corp.hand = [];
      put(state, "hedge-fund", "hq-1", "corp:hq");
      put(state, withAgenda ? "hostile-takeover" : "hedge-fund", "hq-2", "corp:hq");
      state.corp.hand.push("hq-1", "hq-2");
      const event = put(state, "chrysopoeian-skimming", "skim-1", "runner:grip");
      const reveal = {
        op: "do",
        action: {
          kind: "may_corp_reveal_agenda_from_hq",
          then: { op: "do", action: { kind: "gain_credits", side: "runner", amount: 0 } },
          else: { op: "do", action: { kind: "gain_credits", side: "runner", amount: 0 } },
        },
      } as unknown as Effect;
      const opened = evalEffect({ state, sourceId: event.id }, reveal);
      assert.equal(opened.ok, true);
      return state;
    },
  });
}

test("Chrysopoeian Skimming: the Runner and a spectator are shown the same Corp choice whether HQ holds an agenda or not (CR 10.2.2a, 10.2.2b)", () => {
  for (const role of ["runner", "spectator"] as const) {
    const without = choiceShown(skimming(false), role);
    assert.equal(without?.chooser, "corp", `${role}: the Corp is asked with no agenda in HQ`);
    assert.deepEqual(without, choiceShown(skimming(true), role), role);
  }
});

test("Chrysopoeian Skimming: when the Corp declines, the Runner and a spectator read the same line whether HQ holds an agenda or not (CR 10.2.2b)", async () => {
  const readers = ["runner", "spectator"] as const;
  const without = await pickAndRead(skimming(false), "corp", /decline/i, readers);
  const withAgenda = await pickAndRead(skimming(true), "corp", /decline/i, readers);
  assert.deepEqual(without, withAgenda);
  assert.ok(
    without.every((line) => !/hedge|takeover/i.test(line)),
    without.join(" | "),
  );
});

// --- Madani ----------------------------------------------------------------

const MADANI_GRIPS = {
  two: ["corroder", "gordian-blade", "sure-gamble"],
  one: ["corroder", "sure-gamble", "sure-gamble"],
  none: ["sure-gamble", "sure-gamble", "sure-gamble"],
} as const;

function madani(grip: keyof typeof MADANI_GRIPS) {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      const host = put(state, "madani", "madani-1", "runner:installed");
      state.runner.installed.push(host.id);
      state.runner.hand = [];
      MADANI_GRIPS[grip].forEach((defId, i) => {
        put(state, defId, `grip-${i + 1}`, "runner:grip");
        state.runner.hand.push(`grip-${i + 1}`);
      });
      const opened = evalEffect({ state, sourceId: host.id }, {
        op: "do",
        action: { kind: "host_all_programs_from_grip" },
      } as unknown as Effect);
      assert.equal(opened.ok, true);
      return state;
    },
  });
}

test("Madani: the Corp and a spectator are shown the same Runner choice whether the grip holds two programs, one or none (CR 10.2.2a, 10.2.2b)", () => {
  for (const role of ["corp", "spectator"] as const) {
    const two = choiceShown(madani("two"), role);
    assert.equal(two?.chooser, "runner", role);
    assert.deepEqual(choiceShown(madani("one"), role), two, `${role}: one program vs two`);
    assert.deepEqual(choiceShown(madani("none"), role), two, `${role}: no program vs two`);
  }
});

test("Madani: when the Runner hosts nothing, the Corp and a spectator read the same line whether the grip holds a program or not (CR 10.2.2b)", async () => {
  const readers = ["corp", "spectator"] as const;
  const withProgram = await pickAndRead(madani("one"), "runner", /^(none|done)$/i, readers);
  const without = await pickAndRead(madani("none"), "runner", /^(none|done)$/i, readers);
  assert.deepEqual(without, withProgram);
});

// --- Spree -----------------------------------------------------------------

function spree(hush: "faceup" | "facedown" | "none" = "faceup") {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      // Unrezzed Enigma protecting HQ: facedown, hidden from the Runner (CR 4.6.3, 10.2.2a).
      const ice = put(state, "enigma", "hq-ice", "server:hq:ice");
      ice.faceup = false;
      ice.rezzed = false;
      state.servers.hq.ice = [ice.id];
      const host = put(state, "spree", "spree-1", "runner:installed");
      state.runner.installed.push(host.id);
      if (hush !== "none") {
        const trojan = put(state, "hush", "hush-1", "runner:installed");
        // Facedown, as Apex installs a card: no subtypes, so no trojan (CR 2.16.4, 8.1.4a).
        trojan.faceup = hush === "faceup";
        state.runner.installed.push(trojan.id);
      }
      Object.assign(state, { activeSide: "runner", timingKey: "runner.takeAction" });
      state.runner.clicks = 4;
      const ran = applyAction(state, { type: "basic_run", serverId: "hq" });
      if (!ran.ok) throw new Error(ran.error);
      const opened = evalEffect({ state: ran.state, sourceId: host.id }, {
        op: "do",
        action: { kind: "host_installed_trojan_on_attacked_ice" },
      } as unknown as Effect);
      assert.equal(opened.ok, true);
      return ran.state;
    },
  });
}

test("Spree: the Runner's option names the unrezzed ice by where it is, not as Enigma; neither the Runner nor a spectator reads its title (CR 10.2.2a)", () => {
  const match = spree();
  const runner = choiceShown(match, "runner");
  assert.equal(runner?.chooser, "runner");
  assert.ok(
    runner!.labels.some((label) => /Hush/.test(label) && /HQ/.test(label)),
    runner!.labels.join(" | "),
  );
  for (const role of ["runner", "spectator"] as const) {
    const wire = JSON.stringify(snap(match, role));
    assert.ok(!/enigma/i.test(wire), `${role}'s snapshot names the unrezzed ice`);
  }
});

test("Spree: with only a facedown Hush installed, the Corp and a spectator are shown what they are shown with no trojan at all (CR 2.16.4, 10.2.2a, 10.2.2b)", () => {
  // The same setup with Hush faceup does open the choice, so the run reached Spree.
  assert.equal(choiceShown(spree("faceup"), "corp")?.chooser, "runner");
  for (const role of ["corp", "spectator"] as const) {
    const facedown = spree("facedown");
    assert.deepEqual(choiceShown(facedown, role), choiceShown(spree("none"), role), role);
    assert.ok(!/hush/i.test(JSON.stringify(snap(facedown, role))), `${role}'s snapshot names the facedown card`);
  }
});
