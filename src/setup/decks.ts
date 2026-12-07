/**
 * Null Signal System Gateway learn-to-play lists.
 * Starter cards are before the "STOP HERE" divider. The expanded list adds the booster cards after it.
 *
 * Corp: https://nullsignal.games/players/learn-to-play/learn-to-play-corp/
 * Runner: https://nullsignal.games/players/learn-to-play/learn-to-play-runner/
 */
import {
  deckbuildingReport,
  loadCardCatalog,
  setupGame,
  type DeckbuildingReport,
  type GameState,
} from "netrunner-engine";
import { scenarioSetup, type Scenario } from "./scenario.js";

const CORP_IDENTITY = "the-syndicate-profit-over-principle";
const RUNNER_IDENTITY = "the-catalyst-convention-breaker";

/** Quantities from the Corp learn-to-play starter list. 34 cards. */
const CORP_DECK: Record<string, number> = {
  "offworld-office": 3,
  "send-a-message": 2,
  "superconducting-hub": 2,
  "nico-campaign": 2,
  "urtica-cipher": 2,
  "regolith-mining-license": 2,
  "bran-1-0": 2,
  diviner: 2,
  karuna: 2,
  palisade: 3,
  tithe: 2,
  whitespace: 2,
  "seamless-launch": 2,
  "government-subsidy": 2,
  "hedge-fund": 3,
  "manegarm-skunkworks": 1,
};

/** Booster cards after the Corp "STOP HERE" divider. 10 cards. */
const CORP_BOOSTER: Record<string, number> = {
  "orbital-superiority": 2,
  funhouse: 2,
  "public-trail": 2,
  "predictive-planogram": 2,
  retribution: 1,
  "amaze-amusements": 1,
};

/** Quantities from the Runner learn-to-play starter list. 30 cards. */
const RUNNER_DECK: Record<string, number> = {
  "tread-lightly": 2,
  "creative-commission": 2,
  vrcation: 2,
  overclock: 2,
  jailbreak: 3,
  "sure-gamble": 3,
  "docklands-pass": 1,
  pennyshaver: 1,
  cleaver: 2,
  carmen: 2,
  unity: 2,
  mayfly: 2,
  "red-team": 1,
  "telework-contract": 2,
  "smartware-distributor": 2,
  "verbal-plasticity": 1,
};

/** Booster cards after the Runner "STOP HERE" divider. 10 cards. */
const RUNNER_BOOSTER: Record<string, number> = {
  "wildcat-strike": 2,
  "mutual-favor": 2,
  "dzmz-optimizer": 2,
  leech: 2,
  conduit: 2,
};

export type LearnToPlayList = "starter" | "expanded";

function merged(base: Record<string, number>, extra: Record<string, number>): Record<string, number> {
  const out = { ...base };
  for (const [id, count] of Object.entries(extra)) out[id] = (out[id] ?? 0) + count;
  return out;
}

function flat(list: Record<string, number>): string[] {
  const ids: string[] = [];
  for (const [slug, count] of Object.entries(list)) {
    for (let n = 0; n < count; n++) ids.push(slug);
  }
  return ids;
}

export function learnToPlayDeck(
  side: "corp" | "runner",
  list: LearnToPlayList = "starter",
): { identityId: string; cards: string[] } {
  const corp = list === "expanded" ? merged(CORP_DECK, CORP_BOOSTER) : CORP_DECK;
  const runner = list === "expanded" ? merged(RUNNER_DECK, RUNNER_BOOSTER) : RUNNER_DECK;
  if (side === "corp") return { identityId: CORP_IDENTITY, cards: flat(corp) };
  return { identityId: RUNNER_IDENTITY, cards: flat(runner) };
}

/** A card the catalog loaded. Declaration fields are already written onto it. */
type CatalogCard = {
  id: string;
  title?: string;
  type: string;
  subtypes?: string[];
  side: "corp" | "runner";
  faction?: string;
  influence?: number;
  agendaPoints?: number;
  deckLimit?: number;
  deckLimitOne?: boolean;
  minimumDeckSize?: number;
  influenceLimit?: number;
  zeroInfluenceIfIceInDeckLte?: number;
  zeroInfluenceIfCardsInDeckGte?: number;
  zeroInfluenceIfAssetsInDeckGte?: number;
  zeroInfluenceIfNonAllianceFactionCardsGte?: { threshold?: number };
  zeroInfluenceIfCardCopiesGte?: { cardId: string; threshold: number };
  /** Adam: Compulsive Hacker starts with this many directives installed (CR 1.5.3). */
  startWithDirectiveCards?: number;
};

const NEUTRAL_FACTIONS = new Set(["neutral-corp", "neutral-runner"]);

/**
 * The System Gateway starter identities are for that pack's decks only and
 * are not legal under the full deck construction rules (CR 1.4.1a), so the
 * full rules' ban on out-of-faction cards with no influence cost (CR 1.4.4)
 * does not apply to them: their decks hold other factions' agendas.
 */
const STARTER_IDENTITIES = new Set([CORP_IDENTITY, RUNNER_IDENTITY]);

/**
 * Only out-of-faction cards cost influence. Neutral cards are out-of-faction
 * too, so a neutral card's printed influence still counts (CR 1.4.5).
 */
function inFactionWith(identity: CatalogCard, card: CatalogCard): boolean {
  if (!card.faction || NEUTRAL_FACTIONS.has(card.faction)) return false;
  return card.faction === identity.faction;
}

export interface DeckReview {
  legal: boolean;
  /** Null when the identity itself cannot be read. */
  report: DeckbuildingReport | null;
  problems: string[];
}

/**
 * Deck construction for one seat (CR 1.4.2). The identity is outside the deck
 * (CR 1.4.3a). Size, influence, and agenda points are the engine report
 * (CR 1.4.3, CR 1.4.5, CR 1.4.6). Those limits do not apply once the game
 * has started (CR 3.1.2). Format bans are not part of this check.
 *
 * Extra cards (CR 1.5): Adam brings at least 3 differently named directives
 * outside the deck (`directives`, CR 1.5.3a), which count toward no deck
 * limit (CR 1.5.3c). Jinteki Biotech and Méliès U bring their other copies
 * (CR 1.5.2a, 1.5.2b), which the engine gives every such identity, so they
 * are not listed; an identity in the deck itself is refused (CR 1.4.4).
 */
export function reviewSubmittedDeck(
  side: "corp" | "runner",
  identityId: string,
  cards: readonly string[],
  directives: readonly string[] = [],
): DeckReview {
  const catalog = loadCardCatalog();
  const identity = catalog.get(identityId) as CatalogCard | undefined;
  if (!identity) {
    return { legal: false, report: null, problems: [`unknown identity ${identityId}`] };
  }
  if (identity.type !== "identity") {
    return { legal: false, report: null, problems: [`${identityId} is not an identity`] };
  }
  if (identity.side !== side) {
    return {
      legal: false,
      report: null,
      problems: [`${identityId} is a ${identity.side} identity`],
    };
  }

  const problems: string[] = [];
  const entries = [];
  for (const id of cards) {
    const card = catalog.get(id) as CatalogCard | undefined;
    if (!card) {
      problems.push(`unknown card ${id}`);
      continue;
    }
    if (card.type === "identity") {
      problems.push(`${id} is an identity and is outside the deck (CR 1.4.3a)`);
      continue;
    }
    if (card.side !== side) {
      problems.push(`${id} is not a ${side} card`);
      continue;
    }
    const inFaction = inFactionWith(identity, card);
    if (!inFaction && card.influence === undefined && !STARTER_IDENTITIES.has(identity.id)) {
      problems.push(`${id} is out of faction and has no influence cost (CR 1.4.4)`);
      continue;
    }
    entries.push({
      defId: card.id,
      influence: inFaction ? 0 : card.influence,
      faction: card.faction,
      type: card.type,
      agendaPoints: card.agendaPoints,
      deckLimit: card.deckLimit,
      deckLimitOne: card.deckLimitOne === true ? true : undefined,
      zeroInfluenceIfIceInDeckLte: card.zeroInfluenceIfIceInDeckLte,
      zeroInfluenceIfCardsInDeckGte: card.zeroInfluenceIfCardsInDeckGte,
      zeroInfluenceIfAssetsInDeckGte: card.zeroInfluenceIfAssetsInDeckGte,
      zeroInfluenceIfNonAllianceFactionCardsGte: card.zeroInfluenceIfNonAllianceFactionCardsGte?.threshold,
      zeroInfluenceIfCardCopiesGte: card.zeroInfluenceIfCardCopiesGte,
    });
  }
  problems.push(...directiveProblems(catalog, identity, directives));

  const report = deckbuildingReport(entries, {
    side,
    faction: identity.faction,
    minimumDeckSize: identity.minimumDeckSize,
    influenceLimit: identity.influenceLimit,
  });
  if (report.overLimit.length > 0) {
    problems.push(`over deck limit: ${report.overLimit.join(", ")}`);
  }
  if (report.underMinimum) {
    problems.push(`deck has ${report.deckSize} cards; minimum is ${identity.minimumDeckSize} (CR 1.4.3)`);
  }
  if (report.overInfluence) {
    problems.push(`influence ${report.influence} exceeds ${identity.influenceLimit} (CR 1.4.5)`);
  }
  if (report.agendaOutOfRange) {
    problems.push(
      `agenda points ${report.agendaPoints}; this deck needs ${report.agendaMin}–${report.agendaMax} (CR 1.4.6)`,
    );
  }
  return { legal: problems.length === 0, report, problems };
}

/**
 * Adam's directives brought outside the deck (CR 1.5.3a): at least as many
 * differently named directives as the identity starts with installed. Any
 * other identity brings none.
 */
function directiveProblems(
  catalog: ReturnType<typeof loadCardCatalog>,
  identity: CatalogCard,
  directives: readonly string[],
): string[] {
  const needed = identity.startWithDirectiveCards ?? 0;
  if (needed === 0) {
    return directives.length > 0 ? [`${identity.id} brings no directives outside the deck (CR 1.5.3a)`] : [];
  }
  const problems: string[] = [];
  const titles = new Set<string>();
  for (const id of directives) {
    const card = catalog.get(id) as CatalogCard | undefined;
    if (!card || card.side !== "runner" || !(card.subtypes ?? []).includes("directive")) {
      problems.push(`${id} is not a directive (CR 1.5.3a)`);
      continue;
    }
    titles.add(card.title ?? card.id);
  }
  if (titles.size < needed) {
    problems.push(
      `${identity.id} needs ${needed} differently named directives outside the deck; got ${titles.size} (CR 1.5.3a)`,
    );
  }
  return problems;
}

interface DeckList {
  identityId: string;
  cards: string[];
  /** Adam's directives, brought outside the deck (CR 1.5.3a). */
  directives?: string[];
}

/** Enough to deal the same opening again. The applied intents are the rest of the match. */
export type MatchOpening =
  | { seed: number; preset: LearnToPlayList }
  | { seed: number; corp: DeckList; runner: DeckList }
  /** A position built on the debug page (verification table V3). Never format-checked. */
  | { seed: number; scenario: Scenario };

export type MatchSetup =
  | { ok: true; setup: () => GameState; opening?: MatchOpening }
  | {
      ok: false;
      status: 400 | 422;
      error: string;
      corp?: DeckReview;
      runner?: DeckReview;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((id) => typeof id === "string");
}

function deckBody(value: unknown): DeckList | null {
  if (!isRecord(value)) return null;
  if (typeof value.identityId !== "string") return null;
  if (!isStringList(value.cards)) return null;
  if (value.directives !== undefined && !isStringList(value.directives)) return null;
  return {
    identityId: value.identityId,
    cards: value.cards,
    ...(value.directives?.length ? { directives: value.directives } : {}),
  };
}

/**
 * No submitted decks starts the learn-to-play match. A submitted pair is
 * checked before the match exists (CR 3.1.2).
 */
export function matchSetupFromBody(body: unknown, seed?: number): MatchSetup {
  if (isRecord(body) && "scenario" in body) {
    return {
      ok: false,
      status: 400,
      error: "A scenario starts from a match's debug page, not here.",
    };
  }
  if (isRecord(body) && body.preset !== undefined) {
    if ("corp" in body || "runner" in body) {
      return {
        ok: false,
        status: 400,
        error: "A preset match does not take submitted decks.",
      };
    }
    const preset = body.preset;
    if (preset === "starter" || preset === "expanded") {
      return opened(() => learnToPlaySetup(seed, preset), seed, { preset });
    }
    return { ok: false, status: 400, error: "Unknown learn-to-play list." };
  }
  if (!isRecord(body) || (!("corp" in body) && !("runner" in body))) {
    return opened(() => learnToPlaySetup(seed), seed, { preset: "starter" });
  }
  const corp = deckBody(body.corp);
  const runner = deckBody(body.runner);
  if (!corp || !runner) {
    return {
      ok: false,
      status: 400,
      error: "A submitted match needs a Corp deck and a Runner deck.",
    };
  }
  const corpReview = reviewSubmittedDeck("corp", corp.identityId, corp.cards, corp.directives);
  const runnerReview = reviewSubmittedDeck("runner", runner.identityId, runner.cards, runner.directives);
  if (!corpReview.legal || !runnerReview.legal) {
    return {
      ok: false,
      status: 422,
      error: "Deck is not legal (CR 1.4).",
      corp: corpReview,
      runner: runnerReview,
    };
  }
  return opened(() => dealSetup(corp, runner, seed, "Submitted decks. First to 6 agenda points."), seed, {
    corp,
    runner,
  });
}

function opened(
  setup: () => GameState,
  seed: number | undefined,
  opening: { preset: LearnToPlayList } | { corp: DeckList; runner: DeckList },
): MatchSetup {
  if (seed === undefined) return { ok: true, setup };
  return { ok: true, setup, opening: { seed, ...opening } };
}

/** Deal the opening a stored match recorded. */
export function setupForOpening(opening: MatchOpening): () => GameState {
  if ("preset" in opening) return () => learnToPlaySetup(opening.seed, opening.preset);
  if ("scenario" in opening) return scenarioSetup(opening.scenario, opening.seed);
  return () => dealSetup(opening.corp, opening.runner, opening.seed, "Submitted decks. First to 6 agenda points.");
}

/** Deterministic PRNG (mulberry32) for seeded test shuffles. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface DealtCard {
  id: string;
  slug: string;
}

/**
 * One instance per listed card. The id says which side owns the card and
 * nothing else: an id built from the card's name, or from its place in the
 * list, would tell the other seat what a facedown card is (CR 1.21.1).
 */
export function instancePile(side: "corp" | "runner", defIds: readonly string[], random: () => number): DealtCard[] {
  const used = new Set<string>();
  return defIds.map((slug) => {
    let id: string;
    do {
      const part = Math.floor(random() * 36 ** 6)
        .toString(36)
        .padStart(6, "0");
      id = `${side === "corp" ? "c" : "r"}_${part}`;
    } while (used.has(id));
    used.add(id);
    return { id, slug };
  });
}

/**
 * Set up the game through the engine (CR 1.6): identities in the play area,
 * decks shuffled, Adam's directives installed, then the starting hands.
 */
function dealSetup(corp: DeckList, runner: DeckList, seed: number | undefined, logLine: string): GameState {
  // One seed decides the card ids, the opening shuffle, and every later
  // shuffle and random pick, so the opening and its applied intents replay
  // to the same match. Without a seed the match is still random.
  const random = seed === undefined ? Math.random : mulberry32(seed);
  const corpDealt = instancePile("corp", corp.cards, random);
  const directives = runner.directives ?? [];
  // One pile for the Runner's cards, so a directive's id never repeats a deck card's.
  const runnerDealt = instancePile("runner", [...runner.cards, ...directives], random);
  const deckCards = runnerDealt.slice(0, runner.cards.length);
  const brought = runnerDealt.slice(runner.cards.length);
  const card = (dealt: DealtCard) => ({ id: dealt.id, defId: dealt.slug });
  return setupGame({
    corp: { identityId: corp.identityId, cards: corpDealt.map(card) },
    runner: {
      identityId: runner.identityId,
      cards: deckCards.map(card),
      ...(brought.length ? { directives: brought.map(card) } : {}),
    },
    random,
    agendaPointsToWin: 6,
    label: logLine,
  });
}

/**
 * Full game using the learn-to-play decks. Shuffled, 5-card opening hands,
 * first player Corp, win at 6 agenda points.
 */
export function learnToPlaySetup(seed?: number, list: LearnToPlayList = "starter"): GameState {
  const corp = learnToPlayDeck("corp", list);
  const runner = learnToPlayDeck("runner", list);
  const logLine =
    list === "expanded"
      ? "Expanded learn-to-play start. The Syndicate vs The Catalyst, with the booster cards. First to 6 agenda points."
      : "Learn-to-play start. The Syndicate vs The Catalyst. First to 6 agenda points.";
  return dealSetup(corp, runner, seed, logLine);
}
