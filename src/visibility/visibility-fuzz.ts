/**
 * Visibility fuzz (CR audit tool 1.7, session P1-e). Test code: the server
 * does not import this file.
 *
 * Plays seeded matches through `Match`, choosing each move at random from the
 * legal intents in the seats' snapshots. After every applied intent it takes
 * the Corp, Runner and spectator snapshots exactly as a client receives them
 * (after `redactSecretIds`) and walks each one as JSON for a card id or a card
 * title that viewer may not see.
 *
 * The oracle (`hiddenFrom`) is built from the raw engine state and the
 * Comprehensive Rules (pin v26.03), not from `getPublicView`,
 * `seatVisibility` (`hiddenCards`), which are what is under test.
 *
 * Hidden classes and the rule each one follows:
 * - `hand`: HQ and the grip are hidden from the other player (CR 10.2.2a).
 *   The Corp sees the grip while a card says it is revealed (CR 10.2.3b).
 * - `deck`: R&D and the stack are hidden zones, from both players
 *   (CR 4.1.5, CR 10.2.2a). An id there is hidden too, so the deck's order is.
 * - `facedown_installed`: facedown installed or hosted cards (CR 1.21.1,
 *   CR 10.2.2a). Their controller may look at them (CR 1.21.2a).
 * - `facedown_archives`: facedown cards in Archives (CR 1.21.1, CR 10.2.2a).
 * - `facedown_set_aside`: cards set aside facedown (CR 4.8.6, CR 4.8.7).
 * - `facedown_other`: any other facedown card in a public zone (CR 1.21.1,
 *   CR 4.1.4).
 *
 * Exceptions:
 * - a card a player is looking at (`lookedBy`) is open to that player only
 *   (CR 1.21.2, CR 1.21.6);
 * - the card the Runner is accessing, and the cards they accessed this breach,
 *   are open to the Runner (CR 7.3.1a);
 * - a card the engine marks `revealing` is open to every viewer, id and
 *   title, until the ability finishes or it moves (CR 1.21.3, CR 1.21.6);
 * - a card that says "While the Runner is accessing this card in R&D, they
 *   must reveal it" is open to every viewer while the Runner accesses it in
 *   R&D, for the whole access (CR 1.21.7);
 * - a revealed or exposed card is open to both players while it is shown
 *   (CR 1.21.3, CR 1.21.4). The engine records a reveal as titles without ids
 *   (`state.reveals`), so a title revealed by this intent is allowed for every
 *   viewer at this step only. A look (`state.looks`) is allowed the same way,
 *   for the player who looked only (CR 1.21.2). The record of a reveal stays
 *   open: a title in the game's reveal record may appear in `view.reveals`
 *   and in the "reveals" part of a log line at any later step (CR 1.21.3).
 * - the spectator sees open information only (CR 10.2.3a): a card is open to
 *   the spectator when it is open to both players, leaving out looks, which
 *   are not shown to anyone else (CR 1.21.2). A card the Runner accesses from
 *   HQ is open to both players, so to the spectator too; one from R&D is not.
 *
 * A location stays open: the id of a facedown card in a public zone is not a
 * leak (CR 1.21.1, CR 4.1.4). Only an id in a hand or a deck is.
 *
 * Snapshots name cards by refs, not engine ids (engine `seatRefs`). Each
 * snapshot is read back in engine ids with the engine's `fromSeatRefs`, as
 * the match reads an intent, before the checks above.
 *
 * Following (`followed`, CR 1.12.1, CR 10.2.2a): a card that moves from one
 * zone to another is a new object, so no name a viewer saw for it before may
 * name it after the move; and a card in a deck, or in a hand that is not the
 * viewer's, cannot be told apart from one sighting to the next (CR 4.1.5,
 * CR 4.1.6, CR 10.2.2b), so no name may name it at two steps. The oracle
 * counts objects from the raw state itself (`ObjectTracker`), the play area
 * as one zone (CR 4.6.1), and takes as a name any ref of the snapshot's
 * state and any engine id.
 *
 * Matching. A snapshot leaks a hidden card when:
 * - `id`: a string equals or contains the id of a card in a hidden hand or
 *   deck, or an object key is that id;
 * - `title` (linked): an object names a hidden card (a string field equal to
 *   its id, or the object is keyed by its id) and a string field of that same
 *   object holds the card's title; or one string holds both the id and the title;
 * - `title` (only copy): a string holds a title that only hidden cards carry
 *   for this viewer, and no copy of that title is open to the viewer before or
 *   after the intent. Such a title can only name the hidden card. A string
 *   already present at the same path in the viewer's previous snapshot is not
 *   checked again, so the log and other history are judged once, when they
 *   are written.
 * The same title on an open copy is not a leak. Titles match on word boundaries.
 *
 * Shape (`shape`, CR 10.2.2a, 10.2.2b): names are not the only tell. What
 * the snapshot works out while a choice is open (its labels, legal entries,
 * counts) can follow a hidden card. Once for each choice that opens, each
 * viewer's snapshot is built a second time from a twin board, where the
 * cards hidden from that viewer in hands and decks trade definitions within
 * each side (ids, zones and what the viewer may see stay the same).
 * Everything the viewer may see is the same on both boards, so the two
 * snapshots must be the same. A difference is reported at its path, with the class of the cards traded.
 * The twin keeps the open choice as the engine made it. What the engine
 * decided when the choice opened (its options, how many, and whether the
 * twin opens it too) is checked apart (`checkOpening`): when an intent opens
 * a choice, the same intent is replayed on a twin of the board before it,
 * and the board, legal plays and glossary each viewer is then shown must be
 * the same on both. Not checked: an intent that opens no choice on the real
 * board (so a choice only the twin would open), a pending ability or step
 * a hidden card adds, the log, and a card the engine wrongly revealed (it is
 * kept, not traded). Facedown installed and Archives cards are not traded,
 * and the log page is not a viewer here.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  agendaPointBand,
  fromSeatRefs,
  HQ_RANDOM_CANDIDATE,
  instantiateCard,
  loadCardCatalog,
  seatRefs,
  setAbilityFireSink,
  type GameState,
  type Intent,
} from "netrunner-engine";
import { learnToPlaySetup, mulberry32, setupForOpening } from "../setup/decks.js";
import { createMatch, forgetMatch, MatchError, type Match, type SeatSnapshot } from "../match/match.js";

export type Viewer = "corp" | "runner" | "spectator";
const VIEWERS: readonly Viewer[] = ["corp", "runner", "spectator"];

export type HiddenClass =
  "hand" | "deck" | "facedown_installed" | "facedown_archives" | "facedown_set_aside" | "facedown_other";

/** The rule each hidden class follows (CR v26.03). */
export const CLASS_RULES: Record<HiddenClass, string> = {
  hand: "CR 10.2.2a",
  deck: "CR 4.1.5, CR 10.2.2a",
  facedown_installed: "CR 1.21.1, CR 10.2.2a",
  facedown_archives: "CR 1.21.1, CR 10.2.2a",
  facedown_set_aside: "CR 4.8.6, CR 4.8.7",
  facedown_other: "CR 1.21.1, CR 4.1.4",
};

export interface Hidden {
  cls: HiddenClass;
  /** The id itself is secret (a hand or a deck), not just the face. */
  idHidden: boolean;
  title: string;
}

type Card = GameState["cards"][string];
type Seat = "corp" | "runner";

/**
 * Whether the Corp sees the grip: the Runner is tagged and a Corp identity or
 * installed card says the grip is revealed while they are (CR 10.2.3b). Read
 * from the card flag, ignoring blanking, so it errs toward allowing.
 */
function gripOpen(state: GameState): boolean {
  if ((state.runner.tags ?? 0) <= 0) return false;
  const flagged = (id: string) =>
    Boolean((state.cards[id] as { revealGripWhileRunnerTagged?: unknown } | undefined)?.revealGripWhileRunnerTagged);
  return flagged(state.corp.identityId) || state.runner.installed.some(flagged);
}

function seatHidden(state: GameState, seat: Seat, card: Card, grip: boolean, forSpectator = false): Hidden | null {
  if (card.type === "identity") return null;
  const title = card.title;
  // Looking (CR 1.21.2, CR 1.21.6). A look is not shown to anyone else, so
  // it never makes a card open to the spectator.
  if (card.lookedBy === seat && !forSpectator) return null;
  // A revealed card is open to both players, and so to the spectator, until
  // the ability finishes or the card moves (CR 1.21.3, CR 1.21.6, CR 10.2.3a).
  if ((card as { revealing?: boolean }).revealing) return null;
  const run = state.run as
    { accessingCardId?: string | null; accessedCardIds?: string[]; endedTheRun?: boolean } | null | undefined;
  // "While the Runner is accessing this card in R&D, they must reveal it"
  // (Behold!, Ganked!, Increased Drop Rates): a static ability, so the card
  // stays revealed to both players, and so to the spectator, for the whole
  // access, after the ability that recorded the reveal has finished
  // (CR 1.21.7, CR 1.21.3, CR 10.2.3a). Ending the run ends the access
  // (CR 6.1.4a), and with it the reveal.
  if (
    card.mustRevealWhenAccessedFromRd &&
    card.zone === "corp:rd" &&
    run?.accessingCardId === card.id &&
    !run.endedTheRun
  )
    return null;
  // Accessing, and the rest of the breach (CR 7.3.1a). Only the Runner looks
  // at the card: accessing does not turn it faceup, so the spectator does
  // not see it (CR 7.1.2, 4.6.3).
  if (
    seat === "runner" &&
    !forSpectator &&
    run &&
    (run.accessingCardId === card.id || run.accessedCardIds?.includes(card.id))
  ) {
    return null;
  }
  // Decks: hidden from both players, ids included (CR 4.1.5, CR 10.2.2a).
  // A card in a deck is neither faceup nor facedown (CR 1.21.1a).
  if (state.corp.deck.includes(card.id) || state.runner.deck.includes(card.id)) {
    return { cls: "deck", idHidden: true, title };
  }
  // Hands (CR 10.2.2a). The flag says nothing here either (CR 1.21.1a).
  if (state.corp.hand.includes(card.id) || state.runner.hand.includes(card.id)) {
    if (card.side === seat) return null;
    if (seat === "corp" && grip && state.runner.hand.includes(card.id)) return null;
    return { cls: "hand", idHidden: true, title };
  }
  // Public zones (CR 4.1.4): faceup cards are open to all (CR 1.21.1).
  if (card.rezzed || card.faceup) return null;
  if (card.zone === "removed-from-game") return null; // CR 4.9.6
  // Set aside from R&D while the other player arranges it (Shiro,
  // Cataloguer): no one else may see it, its owner included, and which card
  // was placed when is secret, ids too (CR 8.3.3, 8.3.3a, 4.8.7).
  if (
    card.lookedBy !== undefined &&
    card.lookedBy !== seat &&
    (state.turn.rdLookedCards.includes(card.id) || state.turn.rdArrangePlaced.includes(card.id))
  ) {
    return { cls: "facedown_set_aside", idHidden: true, title };
  }
  // A player may look at facedown cards they control (CR 1.21.2a).
  if (card.side === seat) return null;
  const zone = String(card.zone);
  if (zone === "corp:archives") return { cls: "facedown_archives", idHidden: false, title };
  if (zone.endsWith(":set-aside")) return { cls: "facedown_set_aside", idHidden: false, title };
  if (zone.startsWith("server:") || zone.startsWith("hosted:") || zone === "runner:installed") {
    return { cls: "facedown_installed", idHidden: false, title };
  }
  if (zone === "corp:hq" || zone === "runner:grip" || zone === "corp:rd" || zone === "runner:stack") {
    // In a hidden zone's place but not in the player's list: taken out while
    // an ability resolves. Treat it as the zone it came from.
    return zone.endsWith("rd") || zone.endsWith("stack")
      ? { cls: "deck", idHidden: true, title }
      : { cls: "hand", idHidden: true, title };
  }
  return { cls: "facedown_other", idHidden: false, title };
}

/** Cards `viewer` may not see, by id. The spectator sees what both players see (CR 10.2.3a). */
export function hiddenFrom(state: GameState, viewer: Viewer): Map<string, Hidden> {
  const out = new Map<string, Hidden>();
  const grip = gripOpen(state);
  for (const card of Object.values(state.cards)) {
    if (viewer === "spectator") {
      const corp = seatHidden(state, "corp", card, grip, true);
      const runner = seatHidden(state, "runner", card, grip, true);
      const hidden = corp && runner ? (corp.idHidden ? corp : runner) : (corp ?? runner);
      if (hidden) out.set(card.id, hidden);
    } else {
      const hidden = seatHidden(state, viewer, card, grip);
      if (hidden) out.set(card.id, hidden);
    }
  }
  return out;
}

/** Titles of cards open to the viewer. */
function openTitles(state: GameState, hidden: Map<string, Hidden>): Set<string> {
  const out = new Set<string>();
  for (const card of Object.values(state.cards)) if (!hidden.has(card.id)) out.add(card.title);
  return out;
}

// ---------------------------------------------------------------- walking

export interface Leak {
  viewer: Viewer;
  kind: "id" | "title" | "followed" | "engine_id" | "stale_ref" | "shape";
  cls: HiddenClass;
  /** Snapshot path with array indices as `[]`, card-id keys as `{id}`, remotes as `remote-N`. */
  path: string;
}

export function leakKey(leak: Leak): string {
  return `${leak.viewer} ${leak.kind} ${leak.cls} ${leak.path}`;
}

export interface LeakExample extends Leak {
  format: FuzzFormat;
  seed: number;
  step: number;
  card: string;
  value: string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const titlePatterns = new Map<string, RegExp>();
function titlePattern(title: string): RegExp {
  let re = titlePatterns.get(title);
  if (!re) {
    re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(title)}($|[^\\p{L}\\p{N}])`, "u");
    titlePatterns.set(title, re);
  }
  return re;
}

function mentions(text: string, title: string): boolean {
  return text.includes(title) && titlePattern(title).test(text);
}

interface CheckContext {
  viewer: Viewer;
  state: GameState;
  hidden: Map<string, Hidden>;
  /** Hidden id → for `id` checks. */
  secretIds: Map<string, Hidden>;
  /** Title → hidden cards that carry it, when no copy is open now or before. */
  onlyHidden: Map<string, Hidden>;
  /** Titles of cards open to the viewer now or before the intent. */
  open: Set<string>;
  /** Titles revealed by this intent (CR 1.21.3). */
  revealed: Set<string>;
  /** Titles in the game's reveal record, which every player saw (CR 1.21.3). */
  recorded: Set<string>;
  /** `path\0value` pairs from the previous snapshot. */
  previous: Set<string>;
  seen: Set<string>;
  found: Array<Leak & { card: string; value: string }>;
}

function normalizeKey(key: string, state: GameState): string {
  if (state.cards[key]) return "{id}";
  if (/^remote-\d+$/.test(key)) return "remote-N";
  return key;
}

function report(ctx: CheckContext, kind: Leak["kind"], hidden: Hidden, path: string, value: string): void {
  ctx.found.push({ viewer: ctx.viewer, kind, cls: hidden.cls, path, card: hidden.title, value: value.slice(0, 160) });
}

function walk(ctx: CheckContext, value: unknown, path: string, keyedBy: string | null): void {
  if (typeof value === "string") {
    checkString(ctx, value, path);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walk(ctx, item, `${path}[]`, null);
    return;
  }
  if (!value || typeof value !== "object") return;
  const entries = Object.entries(value as Record<string, unknown>);
  // Linked title: the object names a hidden card and holds its title.
  const named = new Set<string>();
  if (keyedBy) named.add(keyedBy);
  for (const [, item] of entries) {
    if (typeof item === "string" && ctx.hidden.has(item)) named.add(item);
  }
  for (const id of named) {
    const hidden = ctx.hidden.get(id)!;
    if (ctx.revealed.has(hidden.title)) continue;
    for (const [key, item] of entries) {
      if (typeof item === "string" && item !== id && mentions(item, hidden.title)) {
        report(ctx, "title", hidden, `${path}.${normalizeKey(key, ctx.state)}`, item);
      }
    }
  }
  for (const [key, item] of entries) {
    const childPath = path ? `${path}.${normalizeKey(key, ctx.state)}` : normalizeKey(key, ctx.state);
    const secret = ctx.secretIds.get(key);
    if (secret) report(ctx, "id", secret, childPath, key);
    walk(ctx, item, childPath, ctx.hidden.has(key) ? key : null);
  }
}

/**
 * True when `title` is named in a record of a reveal: the view's reveal
 * record, or the "reveals" part of a log line. Both players saw it when it
 * was revealed (CR 1.21.3), so the record stays open after the reveal ends
 * (CR 1.21.6 ends the showing, not the knowing).
 */
function inRevealRecord(ctx: CheckContext, path: string, text: string, title: string): boolean {
  if (!ctx.recorded.has(title)) return false;
  if (path.startsWith("view.reveals[]")) return true;
  if (path !== "log[].summary") return false;
  const at = text.indexOf(" reveals ");
  return at >= 0 && mentions(text.slice(at), title);
}

function checkString(ctx: CheckContext, text: string, path: string): void {
  const pair = `${path}\0${text}`;
  ctx.seen.add(pair);
  for (const [id, hidden] of ctx.secretIds) {
    if (text.includes(id)) report(ctx, "id", hidden, path, text);
  }
  // One string holding a hidden card's id and title (the id may be a
  // facedown card's open location).
  for (const [id, hidden] of ctx.hidden) {
    if (hidden.idHidden || !text.includes(id) || text === id) continue;
    if (!ctx.revealed.has(hidden.title) && mentions(text, hidden.title)) report(ctx, "title", hidden, path, text);
  }
  if (ctx.previous.has(pair)) return;
  for (const [title, hidden] of ctx.onlyHidden) {
    const unmasked = withoutLongerOpenTitles(ctx, text, title);
    if (mentions(unmasked, title) && !inRevealRecord(ctx, path, text, title)) report(ctx, "title", hidden, path, text);
  }
}

/**
 * `text` without the open titles that hold `title` as a word: "Flux
 * Capacitor" (open) names no hidden "Capacitor".
 */
function withoutLongerOpenTitles(ctx: CheckContext, text: string, title: string): string {
  let out = text;
  for (const open of ctx.open) {
    if (open !== title && mentions(open, title)) out = out.split(open).join(" ");
  }
  return out;
}

/**
 * Leaks in one viewer's snapshot. `before` is the hidden map from the state
 * before the intent, so a title open on either side of the intent is not a
 * leak. Returns the `path\0value` set for the next call's `previous`.
 */
export function checkSnapshot(
  viewer: Viewer,
  state: GameState,
  snapshot: SeatSnapshot,
  before: { hidden: Map<string, Hidden>; open: Set<string> } | null,
  revealed: Set<string>,
  previous: Set<string>,
): {
  leaks: Array<Leak & { card: string; value: string }>;
  seen: Set<string>;
  hidden: Map<string, Hidden>;
  open: Set<string>;
} {
  const hidden = hiddenFrom(state, viewer);
  const open = openTitles(state, hidden);
  const secretIds = new Map<string, Hidden>();
  for (const [id, h] of hidden) if (h.idHidden) secretIds.set(id, h);
  const onlyHidden = new Map<string, Hidden>();
  for (const h of hidden.values()) {
    if (open.has(h.title) || before?.open.has(h.title) || revealed.has(h.title)) continue;
    onlyHidden.set(h.title, h);
  }
  const ctx: CheckContext = {
    viewer,
    state,
    hidden,
    secretIds,
    onlyHidden,
    open: new Set([...open, ...(before?.open ?? [])]),
    revealed,
    recorded: new Set((state.reveals ?? []).flatMap((event) => event.cards.map((card) => card.title))),
    previous,
    seen: new Set(),
    found: [],
  };
  walk(ctx, snapshot, "", null);
  return { leaks: ctx.found, seen: ctx.seen, hidden, open };
}

// ---------------------------------------------------------------- following

/**
 * The zone a card's location belongs to: the play area is one zone
 * (CR 4.6.1), every other zone its own (CR 4.1.1). The oracle's own rule.
 */
function objectZone(zone: string): string {
  const playArea =
    zone.startsWith("server:") ||
    zone.startsWith("hosted:") ||
    zone === "runner:installed" ||
    zone.endsWith(":play-area");
  return playArea ? "play-area" : zone;
}

/** Counts each card's objects from the raw state: a new one per move between zones (CR 1.12.1). */
class ObjectTracker {
  private readonly at = new Map<string, { zone: string; object: number }>();

  /** Note where every card is now. Call once per applied step. */
  note(state: GameState): void {
    for (const card of Object.values(state.cards)) {
      const zone = objectZone(String(card.zone));
      const was = this.at.get(card.id);
      if (!was) this.at.set(card.id, { zone, object: 0 });
      else if (was.zone !== zone) this.at.set(card.id, { zone, object: was.object + 1 });
    }
  }

  object(cardId: string): number {
    return this.at.get(cardId)?.object ?? 0;
  }
}

/**
 * Whether `viewer` may tell this card apart from one view to the next: a
 * card in a deck is not visible to either player (CR 4.1.5), and one in a
 * hand only to its owner (CR 4.1.6), nor a facedown card in Archives by
 * anyone but the Corp (CR 4.4.2, CR 4.4.6c). An identity is in the play
 * area from the start (CR 4.6.1), whatever zone its card was dealt to. A
 * card hosted facedown without being installed only by its controller (CR
 * 1.13.7d).
 */
function trackable(card: Card, viewer: Viewer): boolean {
  if (card.type === "identity") return true;
  const zone = String(card.zone);
  if (zone === "corp:rd" || zone === "runner:stack") return false;
  if (zone === "corp:hq" || zone === "runner:grip") return viewer === card.side;
  // Archives is not ordered, and its facedown cards are the Corp's to see (CR 4.4.2, CR 4.4.6c).
  if (zone === "corp:archives" && !card.faceup) return viewer === "corp";
  // Cards hosted facedown without being installed are not ordered and can be
  // freely arranged by their controller (CR 1.13.7d): only that seat may
  // tell them apart (Bookmark, Glenn Station).
  if (zone.startsWith("hosted:") && !card.installedOnHost && !card.faceup) {
    return viewer === card.side;
  }
  return true;
}

interface Sighting {
  cardId: string;
  object: number;
  step: number;
  trackable: boolean;
}

/** Every name in `snapshot` that names a card, with the card: its refs, and any engine id. */
function namesIn(state: GameState, viewer: Viewer, snapshot: SeatSnapshot): Map<string, string> {
  const text = JSON.stringify(snapshot);
  const out = new Map<string, string>();
  const has = (name: string) => titlePattern(name).test(text);
  for (const [ref, id] of seatRefs(state, viewer).byRef) if (text.includes(ref) && has(ref)) out.set(ref, id);
  for (const id of Object.keys(state.cards)) if (text.includes(id) && has(id)) out.set(id, id);
  return out;
}

/**
 * The `followed` check (CR 1.12.1, 10.2.2a): remembers every name each
 * viewer was shown for a card, and flags one that names the card again as
 * a new object, or names it at another step while it sits where the viewer
 * cannot tell cards apart.
 */
export class FollowWatch {
  readonly objects = new ObjectTracker();
  private readonly seen: Record<Viewer, Map<string, Sighting>> = {
    corp: new Map(),
    runner: new Map(),
    spectator: new Map(),
  };

  /** Call after each applied step, before `check`. */
  note(state: GameState): void {
    this.objects.note(state);
  }

  check(
    viewer: Viewer,
    state: GameState,
    snapshot: SeatSnapshot,
    step: number,
  ): Array<Leak & { card: string; value: string }> {
    const found: Array<Leak & { card: string; value: string }> = [];
    const hidden = hiddenFrom(state, viewer);
    const text = JSON.stringify(snapshot);
    // No snapshot names a card by its engine id: card ids come from the
    // seed, so one id could give away the deal (CR 10.2.2a).
    for (const card of Object.values(state.cards)) {
      if (text.includes(card.id) && titlePattern(card.id).test(text)) {
        found.push({
          viewer,
          kind: "engine_id",
          cls: hidden.get(card.id)?.cls ?? "facedown_other",
          path: "{engine id}",
          card: card.title,
          value: card.id,
        });
      }
    }
    // Every ref is one of this state's: a ref kept from an earlier state
    // would tie an old object to a new one (CR 1.12.1).
    const current = seatRefs(state, viewer).byRef;
    for (const ref of new Set(text.match(/obj[0-9a-f]{16}/g) ?? [])) {
      if (!current.has(ref)) {
        found.push({ viewer, kind: "stale_ref", cls: "facedown_other", path: "{stale ref}", card: "", value: ref });
      }
    }
    for (const [name, cardId] of namesIn(state, viewer, snapshot)) {
      const card = state.cards[cardId]!;
      const now: Sighting = { cardId, object: this.objects.object(cardId), step, trackable: trackable(card, viewer) };
      const was = this.seen[viewer].get(name);
      this.seen[viewer].set(name, now);
      if (!was || was.cardId !== cardId) continue;
      const newObject = was.object !== now.object;
      const resighted = was.step !== step && !(was.trackable && now.trackable);
      if (!newObject && !resighted) continue;
      const cls: HiddenClass =
        hidden.get(cardId)?.cls ??
        (String(card.zone) === "corp:rd" || String(card.zone) === "runner:stack"
          ? "deck"
          : now.trackable
            ? "facedown_other"
            : "hand");
      found.push({
        viewer,
        kind: "followed",
        cls,
        path: newObject ? "{new object}" : "{same hidden card}",
        card: card.title,
        value: name,
      });
    }
    return found;
  }
}

// ---------------------------------------------------------------- decks

/**
 * `featured` deals Standard decks built around `FEATURED_CARDS`, so the fuzz
 * reaches cards random Startup decks seldom draw.
 */
export const FUZZ_FORMATS = ["learn_to_play", "startup", "featured"] as const;
export type FuzzFormat = (typeof FUZZ_FORMATS)[number];

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CARDS = join(ROOT, "vendor/cards-data");

function readCards<T>(rel: string): T {
  return JSON.parse(readFileSync(join(CARDS, rel), "utf8")) as T;
}

interface DefLike {
  id: string;
  type: string;
  side: Seat;
  faction?: string;
  agendaPoints?: number;
  deckLimit?: number;
  deckLimitOne?: boolean;
  minimumDeckSize?: number;
}

/** Gateway starter identities play only their own lists (CR 1.4.1a). */
const STARTER_IDENTITIES = new Set(["the-syndicate-profit-over-principle", "the-catalyst-convention-breaker"]);
const NEUTRAL = new Set(["neutral-corp", "neutral-runner"]);

/**
 * Cards the `featured` format puts in its decks, 3 copies of each that fits
 * the identity (or the identity itself), because random Startup decks seldom
 * reach them: the cards cut B1 changed what a seat sees for (Hermes, Synapse
 * Global, Conduit, IP Enforcement).
 */
const FEATURED_CARDS = ["synapse-global-faster-than-thought", "ip-enforcement", "hermes", "conduit"];

type PoolName = "startup" | "standard";

const pools = new Map<PoolName, { cards: DefLike[]; maxThrees: number }>();

/** The current pool of `name`, less its bans (CR 1.4.8). */
function formatPool(name: PoolName): { cards: DefLike[]; maxThrees: number } {
  const cached = pools.get(name);
  if (cached) return cached;
  const format = readCards<{ snapshots: { cardPoolId: string; restrictionId?: string }[] }>(
    `formats/formats/${name}.json`,
  );
  const snapshot = format.snapshots.at(-1)!;
  const cardPool = readCards<{ waves: string[] }>(`formats/card-pools/${snapshot.cardPoolId}.json`);
  const pool = readCards<{ waves: Record<string, { cards: string[] }> }>("rules/pool.json");
  const restriction = snapshot.restrictionId
    ? readCards<{ banned?: string[]; max3PointAgendas?: number }>(`formats/restrictions/${snapshot.restrictionId}.json`)
    : {};
  const maxThrees = restriction.max3PointAgendas ?? Infinity;
  const banned = new Set(restriction.banned ?? []);
  const catalog = loadCardCatalog();
  const out: DefLike[] = [];
  for (const wave of cardPool.waves) {
    for (const id of pool.waves[wave]?.cards ?? []) {
      const def = catalog.get(id) as DefLike | undefined;
      if (def && !banned.has(id)) out.push(def);
    }
  }
  const built = { cards: out, maxThrees };
  pools.set(name, built);
  return built;
}

/**
 * A random Startup deck: identity, then in-faction and neutral cards only (no
 * influence spent), agendas first to the agenda band (CR 1.4.6), at the
 * identity's minimum size (CR 1.4.3), within copy limits (CR 1.4.7) and the
 * format's 3-point agenda cap (CR 1.4.8). Legal by construction: the game's
 * `reviewSubmittedDeck` charges influence for in-faction cards, so it is not
 * used here.
 */
function startupDeck(
  side: Seat,
  random: () => number,
  poolName: PoolName = "startup",
  featured: readonly string[] = [],
): { identityId: string; cards: string[] } {
  const { cards: pool, maxThrees: startupMaxThrees } = formatPool(poolName);
  const defs = pool.filter((def) => def.side === side);
  const identities = defs.filter((def) => def.type === "identity" && !STARTER_IDENTITIES.has(def.id));
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
  // A featured card of this side picks the identity: itself, or one of its
  // faction, so the card goes in without influence.
  const feature = defs.filter((def) => featured.includes(def.id));
  for (let attempt = 0; attempt < 100; attempt++) {
    const lead = feature.length > 0 ? pick(feature) : undefined;
    const identity =
      lead?.type === "identity"
        ? lead
        : pick(lead ? identities.filter((def) => def.faction === lead.faction) : identities);
    const size = identity.minimumDeckSize ?? (side === "corp" ? 45 : 40);
    const usable = defs.filter(
      (def) => def.type !== "identity" && (def.faction === identity.faction || NEUTRAL.has(def.faction ?? "")),
    );
    const counts = new Map<string, number>();
    const cards: string[] = [];
    let threes = 0;
    const add = (def: DefLike): boolean => {
      const have = counts.get(def.id) ?? 0;
      if (have >= (def.deckLimitOne ? 1 : (def.deckLimit ?? 3))) return false;
      if (def.agendaPoints === 3 && threes >= startupMaxThrees) return false;
      counts.set(def.id, have + 1);
      if (def.agendaPoints === 3) threes += 1;
      cards.push(def.id);
      return true;
    };
    for (const def of usable.filter((d) => feature.includes(d))) {
      if (def.type !== "agenda") while (add(def));
    }
    if (side === "corp") {
      const band = agendaPointBand(size);
      if (!band) continue;
      const agendas = usable.filter((def) => def.type === "agenda");
      let points = 0;
      for (let tries = 0; tries < 300 && points < band.min; tries++) {
        const def = pick(agendas);
        if (points + (def.agendaPoints ?? 0) > band.max) continue;
        if (add(def)) points += def.agendaPoints ?? 0;
      }
      if (points < band.min) continue;
    }
    const others = usable.filter((def) => def.type !== "agenda");
    for (let tries = 0; tries < 3000 && cards.length < size; tries++) add(pick(others));
    if (cards.length < size) continue;
    return { identityId: identity.id, cards };
  }
  throw new Error(`could not build a Startup ${side} deck`);
}

export function setupFor(format: FuzzFormat, seed: number): () => GameState {
  if (format === "learn_to_play") return () => learnToPlaySetup(seed, "starter");
  const random = mulberry32(seed ^ 0x5eed);
  const [pool, featured] = format === "featured" ? (["standard", FEATURED_CARDS] as const) : (["startup", []] as const);
  const corp = startupDeck("corp", random, pool, featured);
  const runner = startupDeck("runner", random, pool, featured);
  return setupForOpening({ seed, corp, runner });
}

// ---------------------------------------------------------------- shape

/**
 * A twin of `state` for `viewer`: each side's cards in hands and decks that
 * the viewer may not see, ids included, pass their definitions one place
 * along (CR 10.2.2a). Ids, zones and looks stay, so all the viewer may see
 * is the same. Null when no side has two different such cards to trade.
 */
function twinFor(
  state: GameState,
  viewer: Viewer,
  keep: ReadonlySet<string> = new Set(),
): { twin: GameState; cls: HiddenClass } | null {
  const hidden = hiddenFrom(state, viewer);
  const twin = structuredClone(state) as GameState;
  let traded: HiddenClass | null = null;
  for (const side of ["corp", "runner"] as const) {
    const ids = Object.values(state.cards)
      .filter((card) => card.side === side && hidden.get(card.id)?.idHidden && !keep.has(card.id))
      .map((card) => card.id)
      .sort();
    const defs = ids.map((id) => state.cards[id]!.defId);
    if (new Set(defs).size < 2) continue;
    ids.forEach((id, i) => {
      const was = state.cards[id]!;
      const card = instantiateCard(defs[(i + 1) % defs.length]!, id, was.zone);
      card.faceup = was.faceup;
      if (was.lookedBy) card.lookedBy = was.lookedBy;
      if (was.rezzed !== undefined) card.rezzed = was.rezzed;
      twin.cards[id] = card;
    });
    traded = traded === "hand" || ids.some((id) => hidden.get(id)?.cls === "hand") ? "hand" : "deck";
  }
  return traded ? { twin, cls: traded } : null;
}

/** The first path where two JSON values differ, with array indices as `[]`; null when they are the same. */
function firstDifference(a: unknown, b: unknown, path = ""): string | null {
  if (a === b) return null;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return path || "(root)";
  if (Array.isArray(a) !== Array.isArray(b)) return path || "(root)";
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${path}.length`;
    for (let i = 0; i < a.length; i++) {
      const at = firstDifference(a[i], b[i], `${path}[]`);
      if (at) return at;
    }
    return null;
  }
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(ra), ...Object.keys(rb)])].sort();
  for (const key of keys) {
    if (!(key in ra) || !(key in rb)) return `${path}.${key}`;
    const at = firstDifference(ra[key], rb[key], `${path}.${key}`);
    if (at) return at;
  }
  return null;
}

/** `match`'s snapshot for `viewer`, built from `state` instead of the match's own. Changes nothing. */
function snapshotOn(match: Match, state: GameState, viewer: Viewer): SeatSnapshot {
  // Its own `sentEpoch`, so building this snapshot does not move the real match's (`intentRefs`).
  const copy = Object.assign(Object.create(Object.getPrototypeOf(match) as object) as object, match, {
    state,
    sentEpoch: {},
  });
  return (copy as Match).snapshotForRole(viewer);
}

/**
 * Whether `viewer`'s snapshot follows a card it may not see: it differs on
 * the twin board (`twinFor`). The real snapshot is built again here, so both
 * are read the same way.
 */
export function checkShape(
  match: Match,
  state: GameState,
  viewer: Viewer,
): (Leak & { card: string; value: string }) | null {
  const twin = twinFor(state, viewer);
  if (!twin) return null;
  const real = snapshotOn(match, state, viewer);
  const other = snapshotOn(match, twin.twin, viewer);
  const path = firstDifference(real, other);
  if (!path) return null;
  return { viewer, kind: "shape", cls: twin.cls, path, card: "(twin)", value: path };
}

/** What a viewer is shown of the board and the plays open to it; the log differs on a twin match, which has no history. */
function shown(snapshot: SeatSnapshot): unknown {
  return { view: snapshot.view, legal: snapshot.legal, glossary: snapshot.glossary };
}

/**
 * Whether what the engine decided as `intent` opened a choice (its options,
 * how many, or whether it opened) follows a card `viewer` may not see
 * (CR 10.2.2a, 10.2.2b). `before` is the board before the intent and `after`
 * the board it led to. The intent is replayed on a twin of `before` where
 * the cards hidden from `viewer`, before and after, trade definitions
 * (`twinFor`); the cards the intent names and every card `viewer` may see
 * once it applied stay as they are. What `viewer` is shown must then be the
 * same on both boards.
 */
async function checkOpening(
  match: Match,
  before: GameState,
  after: GameState,
  seat: Seat,
  intent: Intent,
  viewer: Viewer,
): Promise<(Leak & { card: string; value: string }) | null> {
  const named = JSON.stringify(fromSeatRefs(intent, seatRefs(before, seat)));
  const seenAfter = hiddenFrom(after, viewer);
  // The card being accessed is part of the action: the Runner sees it and
  // plays on it (CR 7.1), so it is kept as it is, like a card the intent names.
  const accessed = new Set([...runAccess(before), ...runAccess(after)]);
  const keep = new Set(
    Object.keys(before.cards).filter((id) => named.includes(id) || accessed.has(id) || !seenAfter.get(id)?.idHidden),
  );
  const twin = twinFor(before, viewer, keep);
  if (!twin) return null;
  const other = createMatch({ setup: () => twin.twin, scenario: true });
  try {
    try {
      await other.submit(other.tokens[seat], "fuzz-twin", intent);
    } catch (error) {
      if (!(error instanceof MatchError)) throw error;
      const path = "opening.(intent rejected on the twin)";
      return { viewer, kind: "shape", cls: twin.cls, path, card: "(twin)", value: path };
    }
    const real = shown(snapshotOn(match, after, viewer));
    const replayed = shown(other.snapshotForRole(viewer));
    const path = firstDifference(real, replayed);
    if (!path) return null;
    return { viewer, kind: "shape", cls: twin.cls, path: `opening${path}`, card: "(twin)", value: path };
  } finally {
    forgetMatch(other.id);
  }
}

// ---------------------------------------------------------------- playing

export interface PlayResult {
  format: FuzzFormat;
  seed: number;
  steps: number;
  rejected: number;
  ended: "done" | "budget" | "no_legal_action" | "crash";
  detail?: string;
  leaks: LeakExample[];
  /**
   * Titles of the cards installed, or hosted on a card, at the start of some
   * step of the match, sorted (TL-test-speed). A card that comes and goes
   * within one step is not seen.
   */
  installed: string[];
  /** Titles of the Corp cards rezzed at some point in the match, sorted. */
  rezzed: string[];
  /**
   * Keys (`card-id#n`) of the card abilities that resolved in the match,
   * sorted, from the engine's ability fire recorder (TL-coverage). The
   * host's trial applies and the twin matches of `checkOpening` are not
   * counted.
   */
  fired: string[];
}

/** Adds the titles of the cards in a server, the rig or hosted on a card in `state`, and of the Corp cards among them that are rezzed. */
function noteCards(state: GameState, installed: Set<string>, rezzed: Set<string>): void {
  for (const card of Object.values(state.cards)) {
    if (card.type === "identity") continue;
    const zone = String(card.zone);
    if (!(zone.startsWith("server:") || zone.startsWith("hosted:") || zone === "runner:installed")) continue;
    installed.add(card.title);
    if (card.side === "corp" && card.rezzed) rezzed.add(card.title);
  }
}

/** The engine state behind the snapshots. Test-only reach into a private field. */
function rawState(match: Match): GameState {
  return (match as unknown as { state: GameState }).state;
}

/** The acting seat's snapshot is the one `submit` sent it; the others are built now. */
function snapshots(match: Match, acted?: { seat: Seat; snapshot: SeatSnapshot }): Record<Viewer, SeatSnapshot> {
  return {
    corp: acted?.seat === "corp" ? acted.snapshot : match.snapshotForRole("corp"),
    runner: acted?.seat === "runner" ? acted.snapshot : match.snapshotForRole("runner"),
    spectator: match.snapshotForRole("spectator"),
  };
}

/** A card id the seat's intent named, through the seat's card refs. */
function intentCardIds(match: Match, seat: Seat, intent: unknown): string[] {
  const state = rawState(match);
  const refs = seatRefs(state, seat).byRef;
  const out: string[] = [];
  const visit = (value: unknown) => {
    if (typeof value === "string") {
      const id = refs.get(value) ?? value;
      if (state.cards[id]) out.push(id);
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") Object.values(value).forEach(visit);
  };
  visit(intent);
  return out;
}

function runAccess(state: GameState): string[] {
  const run = state.run as { accessingCardId?: string | null; accessedCardIds?: string[] } | null | undefined;
  if (!run) return [];
  return [...(run.accessedCardIds ?? []), ...(run.accessingCardId ? [run.accessingCardId] : [])];
}

/**
 * Who submits the intents. `seat` plays through each seat's own link. `debug`
 * plays both seats from the debug page's snapshot and token (verification
 * table V1); the seat links are still checked after every step.
 */
export type FuzzDriver = "seat" | "debug";

type Allowed = Record<Viewer, Set<string>>;
const noneAllowed = (): Allowed => ({ corp: new Set(), runner: new Set(), spectator: new Set() });

/**
 * Runs the oracle over every viewer's snapshot of one match after each
 * applied intent. `playMatch` drives it at random; scenario tests drive it
 * with chosen intents.
 */
export class VisibilityWatch {
  readonly leaks: LeakExample[] = [];
  /** Every leak found, not just the first per key, for scenario tests. */
  readonly all: LeakExample[] = [];
  private readonly firstByKey = new Set<string>();
  private previous: Record<Viewer, Set<string>> = { corp: new Set(), runner: new Set(), spectator: new Set() };
  private before: Record<Viewer, { hidden: Map<string, Hidden>; open: Set<string> } | null> = {
    corp: null,
    runner: null,
    spectator: null,
  };
  snaps: Record<Viewer, SeatSnapshot>;
  steps = 0;
  rejected = 0;
  /** Intents applied so far: a step of the `followed` check. */
  private applied = 0;
  private readonly follow = new FollowWatch();
  /** The open choice each seat's shape was last checked on. */
  private shapeChecked: Record<Viewer, string | null> = { corp: null, runner: null, spectator: null };

  constructor(
    readonly match: Match,
    readonly format: FuzzFormat,
    readonly seed: number,
  ) {
    this.snaps = this.check(-1, noneAllowed());
  }

  get state(): GameState {
    return rawState(this.match);
  }

  private check(
    step: number,
    allowed: Allowed,
    acted?: { seat: Seat; snapshot: SeatSnapshot },
    openings: ReadonlyArray<Leak & { card: string; value: string }> = [],
  ): Record<Viewer, SeatSnapshot> {
    const state = rawState(this.match);
    const snaps = snapshots(this.match, acted);
    const next = { ...this.before };
    this.follow.note(state);
    for (const viewer of VIEWERS) {
      // What the snapshot names, in engine ids, as the match reads an
      // intent. A legal intent may name a card the seat may pick but not see,
      // such as an R&D card to access: its ref says nothing about the card
      // and is not followed (the `followed` check below), so it stays as sent.
      const sent = snaps[viewer];
      const translated = fromSeatRefs(sent, seatRefs(state, viewer));
      const named = {
        ...translated,
        legal: translated.legal.map((entry, i) => ({ ...entry, intent: sent.legal[i]!.intent })),
      };
      const result = checkSnapshot(viewer, state, named, this.before[viewer], allowed[viewer], this.previous[viewer]);
      this.previous[viewer] = result.seen;
      next[viewer] = { hidden: result.hidden, open: result.open };
      const followed = this.follow.check(viewer, state, snaps[viewer], this.applied);
      // The shape check costs two more snapshots, so it runs once for each
      // choice that opens, when what a seat is asked can tell it most.
      const choice = state.pendingChoice ? JSON.stringify(state.pendingChoice) : null;
      const shape = choice && choice !== this.shapeChecked[viewer] ? checkShape(this.match, state, viewer) : null;
      this.shapeChecked[viewer] = choice;
      const opening = openings.filter((leak) => leak.viewer === viewer);
      for (const leak of [...result.leaks, ...followed, ...(shape ? [shape] : []), ...opening]) {
        const example = { ...leak, format: this.format, seed: this.seed, step };
        this.all.push(example);
        const key = leakKey(leak);
        if (this.firstByKey.has(key)) continue;
        this.firstByKey.add(key);
        this.leaks.push(example);
      }
    }
    this.before = next;
    this.snaps = snaps;
    return snaps;
  }

  /**
   * Submit one intent for `seat`, then check every snapshot. Returns false if
   * the match rejected it.
   */
  async submit(seat: Seat, intent: Intent, driver: FuzzDriver = "seat"): Promise<boolean> {
    const match = this.match;
    const step = this.steps++;
    const pre = rawState(match);
    const revealSeq = pre.revealSeq ?? 0;
    const lookSeq = pre.lookSeq ?? 0;
    // Cards the Runner accessed during this intent stay open to them for
    // the breach (CR 7.3.1a); the run may end within the same intent.
    const accessed = [...runAccess(pre), ...(intent.type === "access_card" ? intentCardIds(match, seat, intent) : [])];
    // The board before the intent, for the opening check (`checkOpening`).
    const before = structuredClone(pre) as GameState;
    let acted: { seat: Seat; snapshot: SeatSnapshot } | undefined;
    let applied = true;
    try {
      if (driver === "debug") {
        await match.submit(match.tokens.debug, `fuzz-${step}`, intent, seat);
      } else {
        const snapshot = await match.submit(match.tokens[seat], `fuzz-${step}`, intent);
        acted = { seat, snapshot };
      }
    } catch (error) {
      if (!(error instanceof MatchError)) throw error;
      this.rejected += 1;
      applied = false;
    }
    if (applied) this.applied += 1;
    const state = rawState(match);
    const allowed = noneAllowed();
    for (const event of state.reveals ?? []) {
      if (event.seq <= revealSeq) continue;
      // A reveal shows the card to all players (CR 1.21.3).
      for (const card of event.cards) for (const viewer of VIEWERS) allowed[viewer].add(card.title);
    }
    for (const event of state.looks ?? []) {
      if (event.seq <= lookSeq) continue;
      // A look shows the card to the player looking only (CR 1.21.2).
      for (const card of event.cards) allowed[event.by].add(card.title);
    }
    for (const id of [...accessed, ...runAccess(state)]) {
      const title = state.cards[id]?.title;
      if (title) allowed.runner.add(title);
    }
    // A random card from HQ names no card in the intent; the match shows the
    // card it drew, even when the run ended within the same intent (CR 7.3.1a).
    // Only a title of a card that was in HQ is allowed.
    const shown = (match as unknown as { shownAccess: { card: { title: string } } | null }).shownAccess;
    const inHq = new Set(pre.corp.hand.map((id) => pre.cards[id]?.title));
    if (
      applied &&
      intent.type === "access_card" &&
      intent.cardId === HQ_RANDOM_CANDIDATE &&
      shown &&
      inHq.has(shown.card.title)
    ) {
      allowed.runner.add(shown.card.title);
    }
    const opened =
      applied && driver === "seat" && state.pendingChoice
        ? JSON.stringify(state.pendingChoice) !== JSON.stringify(before.pendingChoice)
        : false;
    const openings: Array<Leak & { card: string; value: string }> = [];
    if (opened) {
      for (const viewer of VIEWERS) {
        // The twin match plays a position that is not this match's: its
        // ability fires are not counted.
        const recording = setAbilityFireSink(null);
        let leak: Awaited<ReturnType<typeof checkOpening>>;
        try {
          leak = await checkOpening(match, before, state, seat, intent, viewer);
        } finally {
          setAbilityFireSink(recording);
        }
        if (leak) openings.push(leak);
      }
    }
    this.check(step, allowed, acted, openings);
    return applied;
  }
}

/**
 * One seeded match. Each step picks a seat with legal intents, then one of
 * that seat's intents, from the snapshots that seat was sent.
 */
export async function playMatch(
  format: FuzzFormat,
  seed: number,
  maxSteps: number,
  driver: FuzzDriver = "seat",
  /** Another opening, such as a scenario position. `format` then only labels the result. */
  setup?: () => GameState,
): Promise<PlayResult> {
  const match = createMatch({ setup: setup ?? setupFor(format, seed) });
  const random = mulberry32((seed * 0x9e3779b1) ^ 0x1e7);
  let ended: PlayResult["ended"] = "budget";
  let detail: string | undefined;
  let watch: VisibilityWatch | undefined;
  const installed = new Set<string>();
  const rezzed = new Set<string>();
  const fired = new Set<string>();
  const outside = setAbilityFireSink((key) => fired.add(key));
  try {
    watch = new VisibilityWatch(match, format, seed);
    while (watch.steps < maxSteps) {
      noteCards(watch.state, installed, rezzed);
      if (match.result().done) {
        ended = "done";
        break;
      }
      const lists =
        driver === "debug"
          ? match.snapshotForRole("debug").debug!
          : { corp: watch.snaps.corp, runner: watch.snaps.runner };
      const options = [
        ...lists.corp.legal.map((entry) => ({ seat: "corp" as const, entry })),
        ...lists.runner.legal.map((entry) => ({ seat: "runner" as const, entry })),
      ];
      if (options.length === 0) {
        ended = "no_legal_action";
        break;
      }
      const choice = options[Math.floor(random() * options.length)]!;
      await watch.submit(choice.seat, choice.entry.intent, driver);
    }
  } catch (error) {
    ended = "crash";
    detail = error instanceof Error ? `${error.message}` : String(error);
  } finally {
    setAbilityFireSink(outside);
    if (watch) noteCards(watch.state, installed, rezzed);
    forgetMatch(match.id);
  }
  return {
    format,
    seed,
    steps: watch?.steps ?? 0,
    rejected: watch?.rejected ?? 0,
    ended,
    ...(detail ? { detail } : {}),
    leaks: watch?.leaks ?? [],
    installed: [...installed].sort(),
    rezzed: [...rezzed].sort(),
    fired: [...fired].sort(),
  };
}

export interface FuzzRun {
  results: PlayResult[];
  /** First example of each leak key, in the order found. */
  leaks: Map<string, LeakExample>;
  ms: number;
}

/**
 * One line saying how far a run has got, for a person watching a long run
 * (TL-run-checks): "game 40 of 75: startup seed 15, done at step 212, 0 leaks,
 * 1830 s since start".
 */
export function progressLine(result: PlayResult, done: number, total: number, ms: number): string {
  const leaks = `${result.leaks.length} leak${result.leaks.length === 1 ? "" : "s"}`;
  return `game ${done} of ${total}: ${result.format} seed ${result.seed}, ${result.ended} at step ${result.steps}, ${leaks}, ${Math.round(ms / 1000)} s since start`;
}

/**
 * Plays each format with each seed, in that order. `onResult`, if given, is
 * called after each match with its result, how many have been played, how
 * many there are in all, and the milliseconds since the run started.
 */
export async function runFuzz(
  formats: readonly FuzzFormat[],
  seeds: readonly number[],
  maxSteps: number,
  onResult?: (result: PlayResult, done: number, total: number, ms: number) => void,
): Promise<FuzzRun> {
  const started = performance.now();
  const results: PlayResult[] = [];
  const leaks = new Map<string, LeakExample>();
  const total = formats.length * seeds.length;
  for (const format of formats) {
    for (const seed of seeds) {
      const result = await playMatch(format, seed, maxSteps);
      results.push(result);
      for (const leak of result.leaks) {
        const key = leakKey(leak);
        if (!leaks.has(key)) leaks.set(key, leak);
      }
      onResult?.(result, results.length, total, performance.now() - started);
    }
  }
  return { results, leaks, ms: Math.round(performance.now() - started) };
}

// ---------------------------------------------------------------- baseline

export const BASELINE_PATH = join(ROOT, "tests/baselines/visibility-leaks.json");

interface BaselineEntry extends Leak {
  rule: string;
  /** First place this leak was seen, for people. Not compared. */
  example: { format: FuzzFormat; seed: number; step: number; card: string; value: string };
}

export interface Baseline {
  /** The CI run the baseline was recorded with. */
  seeds: number[];
  steps: number;
  formats: FuzzFormat[];
  leaks: BaselineEntry[];
  /**
   * Leaks the hand-built scenarios in `visibility-scenarios.test.ts` find,
   * by scenario name. Kept apart from `leaks`, which the seeded run must
   * match exactly. `--write-baseline` keeps this list as it is.
   */
  scenarios?: ScenarioBaselineEntry[];
}

interface ScenarioBaselineEntry extends Leak {
  scenario: string;
  rule: string;
  /** Why the oracle flags it, for people. Not compared. */
  note?: string;
  example: { step: number; card: string; value: string };
}

export function scenarioLeakKey(scenario: string, leak: Leak): string {
  return `${scenario}: ${leakKey(leak)}`;
}

export function readBaseline(): Baseline {
  return JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Baseline;
}

export function baselineFrom(
  run: FuzzRun,
  config: { seeds: number[]; steps: number; formats: FuzzFormat[] },
): Baseline {
  const leaks = [...run.leaks.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, leak]) => ({
      viewer: leak.viewer,
      kind: leak.kind,
      cls: leak.cls,
      path: leak.path,
      rule: CLASS_RULES[leak.cls],
      example: { format: leak.format, seed: leak.seed, step: leak.step, card: leak.card, value: leak.value },
    }));
  return { ...config, leaks };
}

/**
 * The CI run: fixed seeds and steps, sized to the test budget (about 25 s,
 * run beside the other test files). Seed 9 reaches a Learn to play R&D access
 * by step 47. Most of the cost is the
 * game's `playable` trial-applying each legal intent for every seat snapshot.
 */
export const CI_FUZZ = {
  formats: [...FUZZ_FORMATS] as FuzzFormat[],
  seeds: [6, 9],
  steps: 80,
};
