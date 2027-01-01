/**
 * One match. No sockets. The server adapts a connection to these methods.
 * Closing a connection must not delete the match.
 */
import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  abilityCost,
  abilityFirePaused,
  applyIntent,
  autoWalk,
  basicRemoveTagCreditCost,
  basicTrashResourceCost,
  breakActionPrice,
  corpInstallCostToPay,
  createGame,
  fromSeatRefs,
  getPublicView,
  hiddenCards,
  hostedCardViews,
  keySeatRefs,
  playActionPrice,
  queryLegality,
  rezActionPrice,
  runActionPrice,
  runnerInstallCostToPay,
  runnerTraceLink,
  runnerTrashCostForCard,
  seatPayload,
  seatRefs,
  STEPS,
  toSeatRefs,
  traceStrength,
  withGripTrashDiscount,
  type GameEvent,
  type GameState,
  type HiddenCards,
  type Intent,
  type PublicView,
} from "netrunner-engine";
import type { MatchOpening } from "../setup/decks.js";
import { openStop } from "./open-stops.js";
import { printedTextFor } from "../cards/printed.js";
import { cardImageUrl } from "../cards/card-images.js";
import { printingCodeFor } from "../cards/printing-codes.js";
import {
  cardIr,
  internalBoard,
  invariantReport,
  problemKeys,
  type CardIr,
  type InvariantWire,
} from "../debug/inspect.js";
import { boardChanges, boardFacts, engineState, type BoardChanges, type EngineStateWire } from "../debug/changes.js";
import { defaultIndex, legalPlacement, type LegalAnchor, type LegalGroup } from "./legal-anchors.js";

export const PROTOCOL_VERSION = 1;
const CHAT_LIMIT = 500;

export type Seat = "corp" | "runner";
export type ViewerRole = Seat | "spectator" | "log" | "debug";
export type ChatRoom = "table" | "spectator";
export type HostEnd = "concede" | "intentional_draw" | "judge";

export interface MatchLabels {
  tournamentId?: string;
  round?: number;
  table?: number;
  game?: number;
  format?: string;
}

export interface ChatLine {
  seq: number;
  room: ChatRoom;
  from: ViewerRole;
  text: string;
}

export interface ChatPort {
  post(matchId: string, line: ChatLine): void;
  history(matchId: string, room: ChatRoom): ChatLine[];
}

class MemoryChat implements ChatPort {
  private readonly lines = new Map<string, ChatLine[]>();

  post(matchId: string, line: ChatLine): void {
    const list = this.lines.get(matchId) ?? [];
    list.push(line);
    this.lines.set(matchId, list);
  }

  history(matchId: string, room: ChatRoom): ChatLine[] {
    return (this.lines.get(matchId) ?? []).filter((line) => line.room === room);
  }
}

export interface GameLogEntry {
  seq: number;
  seat: ViewerRole | "host";
  kind: "intent" | HostEnd;
  intent?: Intent;
  /** Client id for a successful intent. Kept so a rewind can still ignore a duplicate submit. */
  intentId?: string;
  /** Winner recorded with a host ending. */
  winner?: Seat | null;
  ok: boolean;
  summary: string;
  /** Summary for the other seat and spectators. Omits hidden card titles. */
  publicSummary?: string;
  /**
   * The Corp's line when it may see more than the spectator: an installed
   * card the Runner accessed, which the Corp may look at (CR 7.1.2) though
   * nobody else may (CR 4.6.3, 10.2.2a).
   */
  corpSummary?: string;
  /** The other seat's line when it may see more than the spectator (its own facedown cards). */
  opponentSummary?: string;
  /** Cards one seat looked at during this entry. Only that seat reads them (CR 1.21.2). */
  looked?: { by: Seat; text: string };
  /**
   * Only the acting seat reads this line: it answers a choice the other seat
   * may not know was open, such as a facedown Subliminal Messaging's offer
   * (CR 10.2.2a, 10.2.2b). A reveal it made is in `publicSummary` instead.
   */
  seatOnly?: true;
  /**
   * The other seat reads this line, but a spectator and the log page do not:
   * the choice was open only in the seats' views, such as a grip card's
   * offer the Corp has looked at (CR 1.21.2, 10.2.3a).
   */
  notForSpectators?: true;
  /** Citations that made this intent legal. Omitted when the intent was rejected. */
  cites?: RuleCiteWire[];
}

export interface MatchResult {
  done: boolean;
  winner: Seat | "draw" | null;
  winReason: GameState["winReason"];
  hostEnd: HostEnd | null;
}

/** A Comprehensive Rules citation. The current step is open information (CR 10.2.3a). */
export interface RuleCiteWire {
  number: string;
  id: string;
}

/**
 * The timing step every seat can see.
 * A `pass` step is a priority window (CR 9.2.4).
 */
export interface TimingWire {
  /** Appendix or rule number for the current step, such as `11.2_2_b_ii`. */
  stepNumber: string;
  stepId: string;
  label: string;
  kind: string;
  /** Who may act in this step (CR 9.2.4). */
  priority: "corp" | "runner" | "system";
  activeSide: "corp" | "runner";
}

export interface LegalWire {
  intent: Intent;
  label: string;
  /** A rules action, or an ability printed on a card. */
  source: "basic" | "card";
  /** Card that grants a card ability, when this seat can see its title. */
  card?: string;
  /** Comprehensive Rules citations for this legal intent. */
  cites: RuleCiteWire[];
  /** Which part of the interface offers this intent. */
  group: LegalGroup;
  /**
   * The card or server this intent belongs to. Names only an id this seat may
   * see (CR 10.2.2a, CR 1.21.1); see `src/match/legal-anchors.ts`.
   */
  anchor: LegalAnchor;
  /** Where the intent lands, when it takes a second click. Same visibility as `anchor`. */
  target?: LegalAnchor;
  /** The one intent the primary button takes. Exactly one entry has it when the list is not empty. */
  default?: true;
}

interface GlossaryCard {
  title: string;
  type: string;
  cost: string;
  text: string;
  code?: string;
  /** Link to the card image on NSG's host, for the face that is up. */
  image?: string;
  hosted?: number;
  /** Effect IR for a card this seat can already see. */
  ir?: CardIr[];
  /** Printed text at the cards pin, for comparison with the Effect IR (CR 1.2.1). */
  printed?: string;
  /** Clauses the card data marks as not yet implemented. */
  unsupported?: string[];
}

interface SeatTimings {
  queryLegalityMs: number;
  /** Null until this match has applied an intent. */
  applyIntentMs: number | null;
}

export interface SeatSnapshot {
  v: number;
  viewer: ViewerRole;
  view: unknown;
  legal: LegalWire[];
  log: GameLogEntry[];
  chat: ChatLine[];
  result: MatchResult;
  /** Current timing step and priority holder. The same for every seat (CR 10.2.3a, CR 9.2.4). */
  timing: TimingWire;
  /**
   * Sequence of the latest log entry, including a pass that is left out of `log`.
   * Passing a priority window only advances the step (CR 9.2.4b).
   */
  logPosition: number;
  glossary: Record<string, GlossaryCard>;
  /** Printed card from an access the engine already finished. */
  access?: GlossaryCard;
  /**
   * The engine's run times, for the debug token only. How long the engine
   * took grows with the work over cards a seat may not see, so no seat,
   * spectator or log page receives them (CR 10.2.2a).
   */
  timings?: SeatTimings;
  /** Present when the match started from a debug-built position. */
  scenario?: true;
  /**
   * Both seat snapshots and the internal board. Only the debug token receives
   * this. The board names facedown cards; a seat snapshot does not.
   */
  debug?: {
    corp: SeatSnapshot;
    runner: SeatSnapshot;
    board: ReturnType<typeof internalBoard>;
    /** `checkInvariants` on the current state (verification table V4). */
    invariants: {
      problems: InvariantWire[];
      /** Log entry of the intent the `isNew` marks compare against, or null. */
      afterSeq: number | null;
    };
    /** What the last applied intent changed in the internal board (verification table V6). */
    changes: {
      /** Log entry of that intent, or null when none applied since the match opened or was restored. */
      afterSeq: number | null;
      diff: BoardChanges | null;
    };
    /** Pending abilities, lingering effects, and the run (verification table V6). */
    engine: EngineStateWire;
  };
}

export class MatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MatchError";
  }
}

export interface CreateMatchOptions {
  /** The key of the match's card refs, from its durable record (engine `keySeatRefs`). */
  refKey?: string;
  setup?: () => GameState;
  labels?: MatchLabels;
  chat?: ChatPort;
  id?: string;
  tokens?: { corp: string; runner: string; spectator?: string; log?: string; debug?: string };
  /** Called after the log or chat changes. Disk writes stay outside this class. */
  onRecord?: (match: Match) => void;
  /** The match started from a debug-built position (verification table V3). */
  scenario?: boolean;
  /** How the opening was dealt, for an exported fixture. */
  opening?: MatchOpening;
}

const matches = new Map<string, Match>();

export function createMatch(options: CreateMatchOptions = {}): Match {
  const match = new Match(options);
  matches.set(match.id, match);
  return match;
}

export function getMatch(id: string): Match | undefined {
  return matches.get(id);
}

export function forgetMatch(id: string): void {
  matches.delete(id);
}

export function findMatchByToken(token: string): { match: Match; role: ViewerRole } | undefined {
  for (const match of matches.values()) {
    const role = match.roleForToken(token);
    if (role) return { match, role };
  }
  return undefined;
}

export class Match {
  readonly id: string;
  readonly tokens: { corp: string; runner: string; spectator: string; log: string; debug: string };
  readonly labels: MatchLabels;
  readonly chat: ChatPort;
  /** Started from a debug-built position. Every view says so. */
  readonly scenario: boolean;
  /** How the opening was dealt, when the host knows it. */
  readonly opening: MatchOpening | null;

  private state: GameState;
  /** State before any logged intent. A rewind replays the log from here. */
  private origin: GameState;
  private hostEnd: HostEnd | null = null;
  private readonly log: GameLogEntry[] = [];
  private chatSeq = 0;
  private readonly appliedIntentIds = new Set<string>();
  /** The `viewEpoch` of the last snapshot each seat was given (`intentRefs`). */
  private readonly sentEpoch: Partial<Record<Seat, number>> = {};
  private shownAccess: ShownAccess | null = null;
  private lastApplyMs: number | null = null;
  /** How long the last seat snapshot's `queryLegality` took; the debug token reads it. */
  private lastQueryMs = 0;
  /** Invariant problem keys before the last applied intent. Null until one applies. */
  private problemsBefore: Set<string> | null = null;
  /** Log entry of the intent `problemsBefore` was taken before. */
  private problemsAfterSeq: number | null = null;
  /** What the last applied intent changed. Null until one applies; a restore clears it. */
  private lastChanges: BoardChanges | null = null;
  private queue: Promise<void> = Promise.resolve();
  private readonly onRecord: ((match: Match) => void) | undefined;

  constructor(options: CreateMatchOptions = {}) {
    this.id = options.id ?? randomBytes(9).toString("base64url");
    this.tokens = {
      corp: options.tokens?.corp ?? randomBytes(18).toString("base64url"),
      runner: options.tokens?.runner ?? randomBytes(18).toString("base64url"),
      spectator: options.tokens?.spectator ?? randomBytes(18).toString("base64url"),
      log: options.tokens?.log ?? randomBytes(18).toString("base64url"),
      debug: options.tokens?.debug ?? randomBytes(18).toString("base64url"),
    };
    this.labels = { ...options.labels };
    this.chat = options.chat ?? new MemoryChat();
    this.onRecord = options.onRecord;
    this.scenario = options.scenario === true;
    this.opening = options.opening ?? null;
    this.state = createGame({
      ...(options.setup ? { setup: options.setup } : {}),
      agendaPointsToWin: 6,
      stopAfterFirstCycle: false,
      // The engine's text log: no seat, record or page reads it, and it grows
      // with every copy of the state (engine TL-log-off).
      log: false,
    });
    // The secret the seats' card refs are keyed with, apart from the seed, so
    // no seat can tell refs apart (engine `seatRefs`; CR 10.2.2a). A durable
    // restart brings the key from its record, so refs stay as they were.
    keySeatRefs(this.state, options.refKey ?? this.state.refKey ?? randomBytes(32).toString("hex"));
    autoWalk(this.state);
    this.passEmptyWindows();
    this.origin = structuredClone(this.state);
  }

  hiddenIds(side: Seat): { hand: string[]; deck: string[] } {
    const player = side === "corp" ? this.state.corp : this.state.runner;
    return { hand: [...player.hand], deck: [...player.deck] };
  }

  seatForToken(token: string): Seat | undefined {
    if (token === this.tokens.corp) return "corp";
    if (token === this.tokens.runner) return "runner";
    return undefined;
  }

  roleForToken(token: string): ViewerRole | undefined {
    if (token === this.tokens.spectator) return "spectator";
    if (token === this.tokens.log) return "log";
    if (token === this.tokens.debug) return "debug";
    return this.seatForToken(token);
  }

  result(): MatchResult {
    return {
      done: this.state.done || this.hostEnd !== null,
      winner: this.state.winner,
      winReason: this.state.winReason,
      hostEnd: this.hostEnd,
    };
  }

  /** The key of this match's card refs, for its durable record. Never sent to a seat. */
  refKey(): string {
    return this.state.refKey!;
  }

  /** Full log for replay. Not sent to clients unfiltered. */
  gameLog(): readonly GameLogEntry[] {
    return this.log;
  }

  /**
   * Run work for this match one at a time. A disconnect does not flush the match.
   */
  enqueue<T>(work: () => T): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Apply one seat's intent. A seat token acts for its own seat. The debug
   * token acts for the seat named in `asSeat` and gets the debug snapshot back;
   * each seat link still receives only its own view (CR 10.2.2a).
   */
  submit(token: string, intentId: string, submitted: Intent, asSeat?: Seat): Promise<SeatSnapshot> {
    return this.enqueue(() => {
      const seat = this.actingSeat(token, asSeat);
      const reply: ViewerRole = this.roleForToken(token) === "debug" ? "debug" : seat;
      if (!intentId) throw new MatchError("Missing intent id");
      if (this.appliedIntentIds.has(intentId)) return this.snapshot(reply);
      this.assertPlaying();
      // The seat names cards by the refs its snapshot gave it (CR 1.12.1,
      // 10.2.2a); the engine and the applied-intent log use engine ids. The
      // refs of the last snapshot built for this seat still resolve however
      // many actions the other seat took since (`intentRefs`).
      const intent = fromSeatRefs(submitted, this.intentRefs(seat));
      const legal = queryLegality(this.state).legal.find(
        (entry) => entry.actor === seat && sameIntent(entry.action, intent),
      );
      if (!legal) {
        this.appendLog({
          seat,
          kind: "intent",
          intent,
          ok: false,
          summary: `${seatLabel(seat)} action rejected`,
        });
        throw new MatchError("That action is not legal for this seat");
      }
      // The chooser's own line reads their option as the engine shows it to
      // them: it does not name a card whose face is hidden from them
      // (CR 8.1.4a, 10.2.2b).
      const offered = describeIntent(
        this.state,
        legal.action,
        legal.action.type === "choose_option" ? seat : undefined,
      );
      const hiddenPick = hiddenChoiceLabel(this.state, seat, legal.action);
      const privatePick = privateChoice(this.state, seat, legal.action);
      const spectatorsNotAsked = choiceHiddenFromSpectator(this.state, legal.action);
      const revealsBefore = lastRevealSeq(this.state);
      const looksBefore = this.state.lookSeq ?? 0;
      const offeredOn = this.state;
      const problemsBefore = problemKeys(this.state);
      const factsBefore = boardFacts(this.state);
      const applyStarted = performance.now();
      const applied = applyIntent(this.state, legal.action);
      this.lastApplyMs = Math.round(performance.now() - applyStarted);
      if (!applied.ok) {
        this.appendLog({
          seat,
          kind: "intent",
          intent: legal.action,
          ok: false,
          summary: `${seatLabel(seat)} action rejected`,
        });
        throw new MatchError("That action is not legal for this seat");
      }
      this.state = applied.state;
      autoWalk(this.state);
      // An access may finish in a window the host passes for a seat with no
      // choice (Pinhole Threading's, after the Corp's last pass): it is this
      // step's access too.
      const accessEvent = lastAccess([...applied.events, ...this.passEmptyWindows()]);
      this.problemsBefore = problemsBefore;
      this.lastChanges = boardChanges(factsBefore, boardFacts(this.state));
      this.appliedIntentIds.add(intentId);
      this.shownAccess = shownAccess(this.state, accessEvent);
      // The Runner's own line names the card only once they access it: a
      // choice before the access (an additional cost to pay, Archives
      // Interface) is not an access (CR 7.1.2, 7.4.3).
      const revealed = `${seatLabel(seat)}: ${legal.action.type === "access_card" && accessEvent ? accessedLabel(this.state, accessEvent.card) : offered}`;
      // A revealed card is shown to all players (CR 1.21.3), so every
      // reader of the log gets the same line.
      const shown = revealedSince(this.state, revealsBefore);
      const other: Seat = seat === "corp" ? "runner" : "corp";
      const paidFor = {
        own: paidForSince(offeredOn, this.state, seat),
        other: paidForSince(offeredOn, this.state, other),
        spectator: paidForSince(offeredOn, this.state, "spectator"),
      };
      this.appendLog({
        seat,
        kind: "intent",
        intent: legal.action,
        intentId,
        ok: true,
        summary: `${revealed}${paidFor.own}${shown}`,
        // A pick the other seat may not know was asked shows only what it
        // revealed or paid for, if anything (CR 1.21.3, 8.6.7a, 10.2.2a).
        ...(privatePick && !shown && !paidFor.spectator ? { seatOnly: true as const } : {}),
        ...(!privatePick && spectatorsNotAsked && !shown ? { notForSpectators: true as const } : {}),
        publicSummary: privatePick
          ? `${seatLabel(seat)}${paidFor.spectator}${shown}`
          : // A spectator whose own view hid the count reads the same line
            // for every pick, whatever the other seat was shown (CR 10.2.2b).
            `${seatLabel(seat)}: ${legal.action.type === "choose_option" && countCollapsed(offeredOn, "spectator") ? "Choose a hidden card" : (hiddenPick ?? describeIntent(this.state, legal.action, "spectator", offeredOn))}${paidFor.spectator}${shown}`,
        ...(privatePick || hiddenPick
          ? {}
          : {
              // The other seat may see more than a spectator: its own facedown
              // cards (CR 1.21.2a, 10.2.3b).
              opponentSummary: `${seatLabel(seat)}: ${describeIntent(this.state, legal.action, other, offeredOn)}${paidFor.other}${shown}`,
            }),
        ...(legal.action.type === "access_card" && accessEvent && accessedInstalled(accessEvent)
          ? { corpSummary: `${seatLabel(seat)}: ${accessedLabel(this.state, accessEvent.card)}${shown}` }
          : {}),
        ...lookedSince(this.state, looksBefore),
        cites: citeWire(legal.cites),
      });
      this.problemsAfterSeq = this.log.length;
      return this.snapshot(reply);
    });
  }

  concede(token: string): Promise<SeatSnapshot> {
    return this.enqueue(() => {
      const seat = this.requireSeat(token);
      this.end(seat, "concede", seat === "corp" ? "runner" : "corp");
      return this.snapshot(seat);
    });
  }

  /**
   * Restore the match to the position after this log entry and drop later entries.
   * Only the log page may do this. Each seat then receives its own view (CR 10.2.3a).
   */
  seek(token: string, seq: number): Promise<SeatSnapshot> {
    return this.enqueue(() => {
      const role = this.requireRole(token);
      if (role !== "log") throw new MatchError("Restore the match from the log page");
      // `seq` numbers the lines the log page reads (`shownLog`).
      const lines = readableEntries(this.log, "log");
      if (!Number.isInteger(seq) || seq < 1 || seq > lines.length) {
        throw new MatchError("Unknown log position");
      }
      const through = lines[seq - 1]!.seq;
      if (through < this.log.length) this.restoreTo(through);
      this.note();
      return this.snapshot(role);
    });
  }

  /** Judge ruling or intentional draw. Same ending path as concede. */
  endByHost(reason: "intentional_draw" | "judge", winner: Seat | null): Promise<MatchResult> {
    return this.enqueue(() => {
      this.end("host", reason, winner);
      return this.result();
    });
  }

  postChat(from: ViewerRole, room: ChatRoom, text: string): Promise<ChatLine> {
    return this.enqueue(() => {
      if (from === "log" || from === "debug") throw new MatchError("This page cannot speak");
      if (room === "table" && from === "spectator") {
        throw new MatchError("Spectators cannot speak at the table");
      }
      if (room === "spectator" && from !== "spectator") {
        throw new MatchError("Only spectators can speak in the spectator room");
      }
      const trimmed = text.trim();
      if (!trimmed) throw new MatchError("Empty message");
      if (trimmed.length > CHAT_LIMIT) throw new MatchError("Message is too long");
      const line: ChatLine = {
        seq: ++this.chatSeq,
        room,
        from,
        text: trimmed,
      };
      this.chat.post(this.id, line);
      this.note();
      return line;
    });
  }

  /** Table and spectator lines, in the order they were sent. */
  chatRecord(): ChatLine[] {
    return [...this.chat.history(this.id, "table"), ...this.chat.history(this.id, "spectator")].sort(
      (a, b) => a.seq - b.seq,
    );
  }

  /**
   * Rebuild this match from a stored log. The opening state is already dealt.
   * Rejected entries stay in the log and are not applied.
   */
  resume(entries: readonly GameLogEntry[], chat: readonly ChatLine[]): void {
    if (this.log.length > 0) throw new MatchError("This match already has a log");
    const replayed = replayEntries(this.origin, entries);
    this.state = replayed.state;
    this.hostEnd = replayed.hostEnd;
    this.shownAccess = replayed.access;
    this.log.push(...entries.map((entry) => structuredClone(entry)));
    for (const entry of this.log) {
      if (entry.intentId) this.appliedIntentIds.add(entry.intentId);
    }
    for (const line of chat) {
      this.chat.post(this.id, line);
      if (line.seq > this.chatSeq) this.chatSeq = line.seq;
    }
  }

  /**
   * The opening and every engine action applied since, for an engine test
   * fixture (verification table V5). Names every hidden card: debug only.
   */
  trace(): { opening: GameState; steps: TraceStep[]; state: GameState; hostEnd: HostEnd | null; live: GameState } {
    const traced = traceEntries(this.origin, this.log);
    return {
      opening: structuredClone(this.origin) as GameState,
      ...traced,
      live: structuredClone(this.state) as GameState,
    };
  }

  /**
   * A copy of the live engine state for a debug dry run (verification table
   * V7). It names every hidden card, so only the debug page's requests use it.
   * Changing the copy does not touch the match.
   */
  stateCopy(): GameState {
    return structuredClone(this.state) as GameState;
  }

  /** Card refs from `seat`'s snapshot, turned back into engine ids. */
  resolveRefs<T>(value: T, seat: Seat): T {
    return fromSeatRefs(value, this.intentRefs(seat));
  }

  /**
   * How an intent from `seat` names its cards: by the refs of the current
   * state, or by those of the last snapshot this match gave that seat, so an
   * intent built just before the other seat acted still resolves. Refs a
   * seat cannot track change every action (engine `seatRefs`); only the
   * epoch of its latest snapshot resolves, never an older one it has newer
   * refs for, so whether an intent is accepted cannot tell the seat that
   * two refs it holds name the same card (CR 10.2.2b).
   */
  private intentRefs(seat: Seat) {
    const sent = this.sentEpoch[seat];
    return seatRefs(this.state, seat, sent === undefined ? {} : { pastEpochs: [sent] });
  }

  snapshotForToken(token: string): SeatSnapshot {
    return this.snapshot(this.requireRole(token));
  }

  snapshotForRole(role: ViewerRole): SeatSnapshot {
    return this.snapshot(role);
  }

  private requireSeat(token: string): Seat {
    const seat = this.seatForToken(token);
    if (!seat) throw new MatchError("Unknown seat");
    return seat;
  }

  /** The seat an intent acts for. Only the debug page may name a seat. */
  private actingSeat(token: string, asSeat?: Seat): Seat {
    const role = this.requireRole(token);
    if (role === "corp" || role === "runner") {
      if (asSeat && asSeat !== role) throw new MatchError("A seat acts only for itself");
      return role;
    }
    if (role === "debug" && (asSeat === "corp" || asSeat === "runner")) return asSeat;
    if (role === "debug") throw new MatchError("Name the seat this intent acts for");
    throw new MatchError("Unknown seat");
  }

  private requireRole(token: string): ViewerRole {
    const role = this.roleForToken(token);
    if (!role) throw new MatchError("Unknown seat");
    return role;
  }

  /**
   * Replay the kept log from the opening state. Assigns the match only after
   * every kept entry applies.
   */
  private restoreTo(seq: number): void {
    const replayed = replayEntries(this.origin, this.log, seq);
    this.state = replayed.state;
    this.hostEnd = replayed.hostEnd;
    this.shownAccess = replayed.access;
    this.log.splice(seq);
    this.problemsBefore = null;
    this.lastChanges = null;
    this.appliedIntentIds.clear();
    for (const entry of this.log) {
      if (entry.intentId) this.appliedIntentIds.add(entry.intentId);
    }
  }

  private note(): void {
    try {
      this.onRecord?.(this);
    } catch (err) {
      console.error(err);
    }
  }

  private assertPlaying(): void {
    if (this.result().done) throw new MatchError("This game is over");
  }

  private end(seat: ViewerRole | "host", reason: HostEnd, winner: Seat | null): void {
    this.assertPlaying();
    this.hostEnd = reason;
    this.state.done = true;
    this.state.winner = winner;
    const who =
      reason === "concede" && seat !== "host"
        ? `${seatLabel(seat)} concedes`
        : reason === "intentional_draw"
          ? "intentional draw"
          : `judge ruling${winner ? `: ${winner} wins` : ""}`;
    this.appendLog({
      seat,
      kind: reason,
      ok: true,
      summary: who,
      winner,
    });
  }

  private appendLog(entry: Omit<GameLogEntry, "seq">): void {
    this.log.push({ seq: this.log.length + 1, ...entry });
    this.note();
  }

  private snapshot(role: ViewerRole, sent = true): SeatSnapshot {
    if (role === "debug") return this.debugSnapshot();
    if (role === "log") return this.logSnapshot();
    if (sent && role !== "spectator") this.sentEpoch[role] = this.state.viewEpoch ?? 0;
    // What this role may not see, from the engine's one seat filter
    // (CR 1.21, 10.2). The view, the legal plays, the glossary and the log
    // all read it.
    const hidden = hiddenFor(this.state, role);
    const legalityStarted = performance.now();
    const rooms: ChatRoom[] = role === "spectator" ? ["table", "spectator"] : ["table"];
    const legality = queryLegality(this.state);
    this.lastQueryMs = Math.round(performance.now() - legalityStarted);
    const view = role === "spectator" ? spectatorView(this.state, hidden) : seatView(this.state, role, hidden);
    // A legal intent may name a card this seat may not see but may pick,
    // such as one in its own R&D: it is named by its ref before the rest of
    // the body is filtered, so it survives (CR 4.1.5, 10.2.2a).
    const refs = seatRefs(this.state, role === "spectator" ? "spectator" : role);
    const legal = this.legalFor(role, legality).map((entry) => ({
      ...entry,
      intent: toSeatRefs(entry.intent, refs),
    }));
    const body = {
      v: PROTOCOL_VERSION,
      viewer: role,
      view,
      legal,
      log: shownLog(this.log, role),
      logPosition: readableEntries(this.log, role).length,
      chat: rooms.flatMap((room) => this.chat.history(this.id, room)).sort((a, b) => a.seq - b.seq),
      result: this.result(),
      // Each role is shown the step its own view is at, not the engine's
      // true step, so a hidden access stop reads as a plain one to a viewer
      // the choice is hidden from (CR 7.1.2, 10.2.2a, 10.2.2b). The two seats'
      // views are at the true step today.
      timing: shownTimingWire(legality, (view as { timingKey: string }).timingKey),
      glossary: glossary(this.state, hidden),
      ...(this.scenario ? { scenario: true as const } : {}),
      ...(this.shownAccess && mayLookAtAccess(this.shownAccess, role) ? { access: this.shownAccess.card } : {}),
    };
    // Every card id this role may not hold is taken out, keys included, and
    // every other card is named by its ref, so the seat cannot follow a card
    // it saw into a zone that hides it (CR 1.12.1, 4.1.5, 10.2.2a).
    return seatPayload(this.state, role === "spectator" ? "spectator" : role, body, hidden) as SeatSnapshot;
  }

  /** Corp's view, Runner's view, and the internal board. Not a seat. */
  private debugSnapshot(): SeatSnapshot {
    // Only the debug token reads the engine's run times (`SeatSnapshot.timings`).
    const corp = this.snapshot("corp", false);
    const corpTimings: SeatTimings = { queryLegalityMs: this.lastQueryMs, applyIntentMs: this.lastApplyMs };
    const runner = this.snapshot("runner", false);
    const runnerTimings: SeatTimings = { queryLegalityMs: this.lastQueryMs, applyIntentMs: this.lastApplyMs };
    return {
      ...corp,
      viewer: "debug",
      legal: [],
      timings: corpTimings,
      debug: {
        corp: { ...corp, timings: corpTimings },
        runner: { ...runner, timings: runnerTimings },
        board: internalBoard(this.state),
        invariants: {
          problems: invariantReport(this.state, this.problemsBefore),
          afterSeq: this.problemsBefore === null ? null : this.problemsAfterSeq,
        },
        changes: {
          afterSeq: this.lastChanges === null ? null : this.problemsAfterSeq,
          diff: this.lastChanges,
        },
        engine: engineState(this.state),
      },
    };
  }

  /** The log page sees the shared record and the open timing step, not either hand. */
  private logSnapshot(): SeatSnapshot {
    const legality = queryLegality(this.state);
    // The log page is shown the step a spectator's view is at, so a hidden
    // access stop reads as a plain one (CR 7.1.2, 10.2.2a, 10.2.2b).
    const timingKey = getPublicView(this.state, "spectator").timingKey;
    // It names no card today; it goes through the same filter as a
    // spectator's, so it never can (CR 10.2.3a).
    return seatPayload(this.state, "spectator", {
      v: PROTOCOL_VERSION,
      viewer: "log",
      view: {
        timingKey,
        turnNumber: this.state.turnNumber,
        activeSide: this.state.activeSide,
      },
      legal: [],
      log: shownLog(this.log, "log"),
      logPosition: readableEntries(this.log, "log").length,
      chat: [],
      result: this.result(),
      timing: shownTimingWire(legality, timingKey),
      glossary: {},
      ...(this.scenario ? { scenario: true as const } : {}),
    } as SeatSnapshot);
  }

  /**
   * A pass step whose actor has no other legal action is resolved immediately.
   * Paid abilities and rezzes still wait. The click is not written to the game log.
   */
  /** Pass the windows no seat has a choice in; the events of those passes. */
  private passEmptyWindows(): GameEvent[] {
    const events: GameEvent[] = [];
    this.state = settleEmptyWindows(this.state, undefined, events);
    return events;
  }

  private legalFor(role: ViewerRole, legality = queryLegality(this.state)): LegalWire[] {
    if (role === "spectator" || role === "log") return [];
    const hidden = hiddenFor(this.state, role);
    const entries = playable(this.state, legality)
      .filter((entry) => entry.actor === role)
      .map((entry) => {
        const source = actionSource(entry.action.type);
        const grantId = grantingCardId(this.state, entry.action);
        const grant = grantId ? this.state.cards[grantId] : undefined;
        const card = source === "card" && grant && !hidden.face.has(grant.id) ? grant.title : undefined;
        return {
          intent: entry.action,
          label: describeIntent(this.state, entry.action, role, this.state, hidden),
          source,
          ...(card ? { card } : {}),
          cites: citeWire(entry.cites),
          // The anchor and target skip ids in a hand or deck this seat may not
          // see (CR 10.2.2a, CR 4.1.5).
          ...legalPlacement(this.state, entry.action, hidden.ids),
        };
      });
    const chosen = defaultIndex(entries.map((entry) => entry.intent));
    return entries.map((entry, index) => (index === chosen ? { ...entry, default: true as const } : entry));
  }
}

/**
 * What everyone but the chooser reads when the chosen option names a card
 * they may not see, such as the HQ card the Corp picks to trash (CR 1.21.2).
 * The engine's view for the other seat decides which options those are.
 */
function hiddenChoiceLabel(state: GameState, seat: Seat, intent: Intent): string | undefined {
  if (intent.type !== "choose_option") return undefined;
  // A search of a hidden deck: the other seat sees one hidden option, so
  // every pick reads the same, whatever R&D held (CR 8.7.2e, 10.2.2b).
  if (state.pendingChoice?.optionCountHidden && !state.pendingChoice.shownToOpponent) return "Choose a hidden card";
  const index = state.pendingChoice?.options.findIndex((option) => option.id === intent.optionId) ?? -1;
  if (index < 0) return undefined;
  const other: Seat = seat === "corp" ? "runner" : "corp";
  if (countCollapsed(state, other)) return "Choose a hidden card";
  const shown = getPublicView(state, other).pendingChoice?.options[index];
  if (!shown || !shown.id.startsWith("hidden:")) return undefined;
  return shown.label === "Hidden" ? "Choose a hidden card" : shown.label;
}

/**
 * True when `viewer`'s view of the open choice has fewer options than the
 * choice: the engine hid how many there are (`choiceCountHiddenFrom`), so
 * every pick must read the same to that viewer, or which position was
 * picked would tell how many hidden cards qualified (CR 10.2.2a, 10.2.2b).
 */
function countCollapsed(state: GameState, viewer: Seat | "spectator"): boolean {
  const real = state.pendingChoice?.options.length ?? 0;
  const shown = getPublicView(state, viewer).pendingChoice?.options.length ?? real;
  return shown < real;
}

/** An option's label as `viewer`'s view shows it: a hidden one reads "Choose a hidden card". */
function shownOptionLabel(state: GameState, viewer: Seat | "spectator", index: number): string | undefined {
  if (countCollapsed(state, viewer)) return "Choose a hidden card";
  const shown = getPublicView(state, viewer).pendingChoice?.options[index];
  if (!shown) return undefined;
  return shown.id.startsWith("hidden:")
    ? shown.label === "Hidden"
      ? "Choose a hidden card"
      : shown.label
    : shown.label;
}

/**
 * True when `seat` answers a choice the engine keeps from the other seat's
 * view altogether: the other seat may not learn it was asked (CR 10.2.2a,
 * 10.2.2b; a facedown Subliminal Messaging's offer, decided 2026-11-21).
 */
function privateChoice(state: GameState, seat: Seat, intent: Intent): boolean {
  if (intent.type !== "choose_option" || !state.pendingChoice) return false;
  const other: Seat = seat === "corp" ? "runner" : "corp";
  return getPublicView(state, other).pendingChoice === null;
}

/**
 * True when a spectator may not learn that the choice `intent` answers was
 * asked, though the other seat may: a spectator sees open information only,
 * never what a player looked at (CR 1.21.2, 10.2.3a). The engine's
 * spectator view decides, as for the seats.
 */
function choiceHiddenFromSpectator(state: GameState, intent: Intent): boolean {
  if (intent.type !== "choose_option" || !state.pendingChoice) return false;
  return getPublicView(state, "spectator").pendingChoice === null;
}

/** Sequence of the engine's latest reveal record (CR 1.21.3). */
function lastRevealSeq(state: GameState): number {
  return (state.reveals ?? []).at(-1)?.seq ?? 0;
}

/** Log text for the cards revealed after `seq`, or an empty string. */
function revealedSince(state: GameState, seq: number): string {
  return (state.reveals ?? [])
    .filter((event) => event.seq > seq)
    .map((event) => ` — ${event.sourceTitle} reveals ${event.cards.map((card) => card.title).join(", ")}`)
    .join("");
}

/** The step's last access (CR 7.2.1), from the events it returned. */
type AccessEvent = Extract<GameEvent, { kind: "access_card" }>;

function lastAccess(events: readonly GameEvent[]): AccessEvent | undefined {
  let last: AccessEvent | undefined;
  for (const event of events) if (event.kind === "access_card") last = event;
  return last;
}

/** The printed card from a finished access, and whether it came from R&D. */
interface ShownAccess {
  card: NonNullable<SeatSnapshot["access"]>;
  fromRd: boolean;
}

/**
 * The card a step accessed and finished accessing, from its `access_card`
 * event: whatever action began the access (a run, an ability's choice,
 * Otoroshi's subroutine), and only if it began (CR 7.1.2). A card still
 * being accessed is shown with the run instead. HQ's random card is the one
 * the engine drew (CR 7.3.4a).
 */
function shownAccess(state: GameState, access: AccessEvent | undefined): ShownAccess | null {
  if (!access || state.run?.accessingCardId === access.card) return null;
  const card = state.cards[access.card];
  if (!card) return null;
  return {
    card: {
      title: card.title,
      type: card.type,
      cost: printedCost(card),
      text: cardRules(card),
      ...printingFields(card),
      ...(card.hostedCredits != null ? { hosted: card.hostedCredits } : {}),
    },
    fromRd: access.from === "corp:rd",
  };
}

/**
 * The Runner looks at the card they access. The Corp may look at it too,
 * except when it is accessed from R&D (CR 7.1.2). Nobody else does.
 */
function mayLookAtAccess(access: ShownAccess, role: ViewerRole): boolean {
  if (role === "runner") return true;
  return role === "corp" && !access.fromRd;
}

/**
 * The Runner accessed a card installed in a server (or hosted there): the
 * Corp may look at it too, the spectator may not (CR 7.1.2, 4.6.3).
 */
function accessedInstalled(access: AccessEvent): boolean {
  return access.from.startsWith("server:") || access.from.startsWith("hosted:");
}

/** The Runner's own line for an access names the card (CR 7.1.2). */
function accessedLabel(state: GameState, cardId: string): string {
  const card = state.cards[cardId];
  return card ? `Access ${card.title}` : "Access a card";
}

/** What a seat looked at after `seq`, for that seat's log line only (CR 1.21.2). */
function lookedSince(state: GameState, seq: number): { looked?: { by: Seat; text: string } } {
  const events = (state.looks ?? []).filter((event) => event.seq > seq);
  const by = events[0]?.by;
  if (!by) return {};
  const text = events
    .filter((event) => event.by === by)
    .map((event) => ` — ${event.sourceTitle} looks at ${event.cards.map((card) => card.title).join(", ")}`)
    .join("");
  return { looked: { by, text } };
}

/**
 * Replay successful log entries from the opening state. Rejected entries stay
 * in the record and do not change the board. `throughSeq` keeps entries up to
 * that position, which is how the log page drops later ones.
 */
function replayEntries(
  origin: GameState,
  entries: readonly GameLogEntry[],
  throughSeq?: number,
): { state: GameState; hostEnd: HostEnd | null; access: ShownAccess | null } {
  let state = structuredClone(origin) as GameState;
  let hostEnd: HostEnd | null = null;
  let access: ShownAccess | null = null;
  for (const entry of entries) {
    if (throughSeq !== undefined && entry.seq > throughSeq) break;
    if (!entry.ok) continue;
    if (entry.kind === "intent") {
      if (!entry.intent) throw new MatchError("Could not restore that position");
      const applied = applyIntent(state, entry.intent);
      if (!applied.ok) throw new MatchError("Could not restore that position");
      state = applied.state;
      autoWalk(state);
      const settled: GameEvent[] = [];
      state = settleEmptyWindows(state, undefined, settled);
      const accessEvent = lastAccess([...applied.events, ...settled]);
      access = shownAccess(state, accessEvent);
      continue;
    }
    hostEnd = entry.kind;
    state.done = true;
    state.winner = entry.winner ?? null;
  }
  return { state, hostEnd, access };
}

/** One engine action the host applied, and the log entry it belongs to (null for a settled empty window). */
export interface TraceStep {
  action: Intent;
  logSeq: number | null;
}

/**
 * Replay the log from the opening and list every engine action the host
 * applied, including the empty windows it passes without a log line. Each
 * step is `applyIntent` then `autoWalk`, so a replay needs no host code.
 */
function traceEntries(
  origin: GameState,
  entries: readonly GameLogEntry[],
): { steps: TraceStep[]; state: GameState; hostEnd: HostEnd | null } {
  let state = structuredClone(origin) as GameState;
  const steps: TraceStep[] = [];
  let hostEnd: HostEnd | null = null;
  for (const entry of entries) {
    if (!entry.ok) continue;
    if (entry.kind !== "intent") {
      // A concede or host ending is not an engine action. The trace stops before it.
      hostEnd = entry.kind;
      break;
    }
    if (!entry.intent) throw new MatchError("Could not trace that log entry");
    const applied = applyIntent(state, entry.intent);
    if (!applied.ok) throw new MatchError("Could not trace that log entry");
    steps.push({ action: entry.intent, logSeq: entry.seq });
    state = applied.state;
    autoWalk(state);
    const passes: Intent[] = [];
    state = settleEmptyWindows(state, passes);
    for (const action of passes) steps.push({ action, logSeq: null });
  }
  return { steps, state, hostEnd };
}

/**
 * A pass step whose actor has nothing to decide is passed for them as host
 * policy. The seat could only pass (CR 9.2.4b, 9.2.7f). The pass goes through
 * the engine's own `pass_window`, so the checkpoint before the next priority
 * runs (CR 9.2.4e, 10.3.3). The pass is not written to the game log.
 *
 * "Nothing to decide" is judged on open information (CR 10.2.2a, 10.2.2b):
 * the seat waits when it has a legal play other than Pass, and also when
 * `openStop` says a facedown or hidden card could give it one. Otherwise
 * whether the game paused would tell the opponent a rez cost, a card type, or
 * that an agenda can be scored.
 *
 * Never passed for a seat: an action window, which has no Pass (CR 9.2.6b),
 * and a seat with pending mandatory abilities, which are legal plays and so
 * keep it from passing (CR 9.2.8e, 9.2.9f).
 */
export function settleEmptyWindows(state: GameState, trace?: Intent[], events?: GameEvent[]): GameState {
  let current = state;
  for (let i = 0; i < 32; i++) {
    if (current.done) return current;
    const legal = playable(current);
    const pass = legal.find((entry) => entry.action.type === "pass_window" && entry.actor !== "system");
    if (!pass) return current;
    const forActor = legal.filter((entry) => entry.actor === pass.actor);
    if (forActor.length !== 1) return current;
    const actor = pass.actor;
    if (actor !== "system" && openStop(current, actor)) return current;
    const before = current.timingKey;
    const applied = applyIntent(current, pass.action);
    if (!applied.ok) return current;
    trace?.push(pass.action);
    events?.push(...applied.events);
    current = applied.state;
    autoWalk(current);
    const again = playable(current).filter((entry) => entry.actor === actor);
    if (current.timingKey === before && again.length === 1 && again[0]?.action.type === "pass_window") {
      return current;
    }
  }
  return current;
}

/**
 * Candidates the engine will accept. Some listed installs cost more than the
 * seat can pay. The trial applies are no move of the match, so the engine's
 * ability fire recorder, when the visibility fuzz opens one, does not count
 * them.
 *
 * The answer is kept per state object (TL-test-speed-2): each seat's
 * snapshot and the empty-window pass asked it of the same state, so one move
 * trial-applied every legal intent three or more times. It holds both seats'
 * plays, as the engine lists them; each caller filters for its seat as
 * before. The kept answer is used only while a hash of the whole state is
 * the one it was worked out for, so a change made to the state in place (a
 * concede, a scenario's step, a test that sets up a position) is never
 * answered from before it. The hash costs about a tenth of the trial applies.
 */
export function playable(state: GameState, legality?: ReturnType<typeof queryLegality>) {
  const key = playableKey(state);
  const kept = playableKept.get(state);
  if (kept?.key === key) return kept.entries;
  const shown = legality ?? queryLegality(state);
  const entries = abilityFirePaused(() => shown.legal.filter((entry) => applyIntent(state, entry.action).ok));
  playableKept.set(state, { key, entries });
  return entries;
}

type PlayableEntry = ReturnType<typeof queryLegality>["legal"][number];

const playableKept = new WeakMap<GameState, { key: string; entries: readonly PlayableEntry[] }>();

/** A hash of the whole state: it is plain JSON, with no Map, Set or class in it. */
function playableKey(state: GameState): string {
  return createHash("sha1").update(JSON.stringify(state)).digest("base64");
}

export function citeWire(cites: readonly { number: string; id: string }[]): RuleCiteWire[] {
  return cites.map((cite) => ({ number: cite.number, id: cite.id }));
}

export function timingWire(legality: ReturnType<typeof queryLegality>): TimingWire {
  return {
    stepNumber: legality.window.stepNumber,
    stepId: legality.window.stepId,
    label: legality.window.label,
    kind: legality.window.kind,
    priority: legality.priority,
    activeSide: legality.activeSide,
  };
}

/**
 * The step line for a viewer whose view shows a different step than the
 * engine's true one: the step's number, id, label and kind come from that
 * step. Priority is the same at both, so it stays as legality has it.
 */
function shownTimingWire(legality: ReturnType<typeof queryLegality>, timingKey: string): TimingWire {
  const wire = timingWire(legality);
  const step = STEPS[timingKey];
  if (step === undefined || timingKey === legality.window.key) return wire;
  return { ...wire, stepNumber: step.stepNumber, stepId: step.stepId, label: step.label, kind: step.kind };
}

function seatLabel(seat: ViewerRole | "host"): string {
  switch (seat) {
    case "corp":
      return "Corp";
    case "runner":
      return "Runner";
    case "spectator":
      return "Spectator";
    case "log":
      return "Log";
    case "debug":
      return "Debug";
    case "host":
      return "Host";
  }
}

/**
 * The log entries `role` reads. A pass closes the priority window and is kept
 * for replay, not for the record the seats and the log page read (CR 9.2.4b);
 * a seat-only entry is its seat's alone.
 */
function readableEntries(log: readonly GameLogEntry[], role: ViewerRole): GameLogEntry[] {
  return log.filter(
    (entry) =>
      !(entry.ok && entry.intent?.type === "pass_window") &&
      !(entry.seatOnly && role !== entry.seat) &&
      !(entry.notForSpectators && (role === "spectator" || role === "log")),
  );
}

/**
 * The record `role` reads, numbered by its own lines. Numbering by the whole
 * log would show the other seats a gap for each pick they may not know was
 * asked, and how many there were (CR 10.2.2a, 10.2.2b): two facedown
 * Subliminal Messagings make more private picks than the Corp's one stop.
 */
function shownLog(log: readonly GameLogEntry[], role: ViewerRole): GameLogEntry[] {
  return readableEntries(log, role).map((entry, index) => {
    const shown = publicLogEntry(entry);
    const summary =
      role === entry.seat || !entry.publicSummary
        ? shown.summary
        : role === "corp" && entry.corpSummary
          ? entry.corpSummary
          : role !== "spectator" && role !== "log" && entry.opponentSummary
            ? entry.opponentSummary
            : entry.publicSummary;
    // A look is seen by the player looking and no one else (CR 1.21.2).
    const looked = entry.looked && entry.looked.by === role ? entry.looked.text : "";
    return { ...shown, seq: index + 1, summary: `${summary}${looked}` };
  });
}

function publicLogEntry(entry: GameLogEntry): GameLogEntry {
  return {
    seq: entry.seq,
    seat: entry.seat,
    kind: entry.kind,
    ok: entry.ok,
    summary: entry.summary,
    ...(entry.cites?.length ? { cites: entry.cites } : {}),
  };
}

/**
 * What `role` may not see, from the engine's one seat filter
 * (`hiddenCards`, CR 1.21, 10.2): faces, and the card ids it may not hold.
 * The log page reads what a spectator may; the debug page is not a seat.
 */
function hiddenFor(state: GameState, role: ViewerRole): HiddenCards {
  if (role === "debug") return { face: new Set(), ids: new Set() };
  return hiddenCards(state, role === "log" ? "spectator" : role);
}

/**
 * The name a seat should read for a card. A double-sided identity shows the
 * face that is currently faceup (CR 3.1.1a); faces are stored front first,
 * with facade identities following their chosen face and Méliès U its
 * secretly chosen central (CR 2.18.1). Cards from an engine pin that predates
 * identityFaces simply keep their front name.
 */
function displayTitle(card: GameState["cards"][string]): string {
  const faces = (card as { identityFaces?: Array<{ title: string }> }).identityFaces;
  return faces?.[identityFaceIndex(card)]?.title ?? card.title;
}

/** Which face of a double-sided identity is faceup: 0 is the front (CR 3.1.1a). */
function identityFaceIndex(card: GameState["cards"][string]): number {
  const faces = (card as { identityFaces?: Array<{ title: string }> }).identityFaces;
  if (!faces?.length || !card.identityFlipped) return 0;
  let index = 1;
  if (card.chosenIdentityFaceId && card.identityFaceOptions?.length) {
    const chosen = card.identityFaceOptions.findIndex((face) => face.id === card.chosenIdentityFaceId);
    if (chosen >= 0) index = chosen + 1;
  } else if (card.meliesChosenBackFace) {
    index = { hq: 1, rd: 2, archives: 3 }[card.meliesChosenBackFace];
  }
  return faces[index] ? index : 0;
}

/**
 * The printing code and image link for a card a seat may already see. Callers
 * gate on visibility first: the code names the card (CR 10.2.2a).
 */
function printingFields(card: GameState["cards"][string]): { code?: string; image?: string } {
  const code = card.defId ? printingCodeFor(card.defId) : undefined;
  return code ? { code, image: cardImageUrl(code, identityFaceIndex(card)) } : {};
}

function glossary(state: GameState, hidden: HiddenCards): Record<string, GlossaryCard> {
  const out: Record<string, GlossaryCard> = {};
  for (const card of Object.values(state.cards)) {
    if (hidden.face.has(card.id)) continue;
    const ir = cardIr(card);
    const printed = printedTextFor(card.defId);
    const unsupported = (card as { unsupported?: string[] }).unsupported;
    out[card.id] = {
      title: displayTitle(card),
      type: card.type,
      cost: printedCost(card),
      text: cardRules(card),
      ...printingFields(card),
      ...(card.hostedCredits != null ? { hosted: card.hostedCredits } : {}),
      ...(ir.length > 0 ? { ir } : {}),
      ...(printed ? { printed } : {}),
      ...(unsupported?.length ? { unsupported: [...unsupported] } : {}),
    };
  }
  return out;
}

function printedCost(card: GameState["cards"][string]): string {
  const bits: string[] = [];
  if (card.type === "event" || card.type === "operation") {
    bits.push(`play ${card.playCost ?? 0}¢`);
  }
  if (card.type === "agenda") {
    if (card.advancementRequirement != null) bits.push(`advance ${card.advancementRequirement}`);
    if (card.agendaPoints != null) bits.push(`${card.agendaPoints} points`);
  }
  if (card.type === "program" || card.type === "hardware" || card.type === "resource") {
    bits.push(`install ${card.installCost}¢`);
  }
  if (card.rezCost != null && (card.type === "ice" || card.type === "asset" || card.type === "upgrade")) {
    bits.push(`rez ${card.rezCost}¢`);
  }
  if (card.memoryCost != null && card.memoryCost > 0) bits.push(`${card.memoryCost} MU`);
  if (card.trashCost != null) bits.push(`trash ${card.trashCost}¢`);
  if (card.strength != null && (card.type === "ice" || card.type === "program")) {
    bits.push(`strength ${card.strength}`);
  }
  return bits.join(", ");
}

type CardFace = GameState["cards"][string];

interface EffectNode {
  op?: string;
  action?: {
    kind?: string;
    side?: string;
    amount?: number;
    preferNotInstalledThisTurn?: boolean;
    tally?: { count?: string; per?: number; base?: number };
  };
  effects?: EffectNode[];
  options?: Array<{ label?: string }>;
  cond?: { op?: string };
  then?: EffectNode;
}

function cardRules(card: CardFace): string {
  const lines: string[] = [];
  const play = effectSentence(card.onPlay as EffectNode | undefined);
  if (play) lines.push(play);
  const scored = effectSentence(card.onScore as EffectNode | undefined);
  if (scored) lines.push(`When scored, ${lowerFirst(scored)}`);
  const rezzed = effectSentence(card.onRez as EffectNode | undefined);
  if (rezzed) lines.push(`When rezzed, ${lowerFirst(rezzed)}`);
  const turn = effectSentence(card.onTurnBegin as EffectNode | undefined);
  if (turn) lines.push(`At the start of your turn, ${lowerFirst(turn)}`);
  const accessed = effectSentence(card.onAccess as EffectNode | undefined);
  if (accessed) lines.push(`When accessed, ${lowerFirst(accessed)}`);
  const run = effectSentence(card.onSuccessfulRun as EffectNode | undefined);
  if (run) lines.push(`After a successful run, ${lowerFirst(run)}`);
  if (card.subroutines?.length) {
    lines.push(card.subroutines.map((sub) => sub.text).join(" "));
  }
  if (card.breaker) {
    const sub = card.breaker.breaksSubtype === "*" ? "any" : card.breaker.breaksSubtype;
    const many =
      card.breaker.breakMaxSubs && card.breaker.breakMaxSubs > 1
        ? `up to ${card.breaker.breakMaxSubs} ${sub} subroutines`
        : sub === "any"
          ? "any subroutine"
          : `a ${sub} subroutine`;
    const pump = card.breaker.pumpUsesIcebreakerCount
      ? `${card.breaker.pumpCredits}¢: +1 strength for each installed icebreaker.`
      : `${card.breaker.pumpCredits}¢: +${card.breaker.pumpStrength ?? 1} strength.`;
    lines.push(`Break ${many} for ${card.breaker.breakCredits}¢. ${pump}`);
  }
  for (const ability of card.paidAbilities ?? []) {
    if (!ability.label || ability.label.toLowerCase().startsWith("pump ")) continue;
    const once = ability.oncePerTurn ? " Once per turn." : "";
    lines.push(`${ability.label}.${once}`);
  }
  if (card.runEvent) lines.push(runEventSentence(card.runEvent));
  if (card.handSizeBonus) lines.push(`+${card.handSizeBonus} maximum hand size.`);
  if (card.mayRezIceIgnoringCostsOnScoreOrSteal) {
    lines.push("When scored or stolen, you may rez a piece of ice, ignoring all costs.");
  }
  if (card.strengthBonusProtectingRemote) {
    lines.push(`+${card.strengthBonusProtectingRemote} strength while protecting a remote server.`);
  }
  if (card.drawOnHostedEmpty) {
    lines.push(`When the hosted credits are gone, trash this card and draw ${card.drawOnHostedEmpty}.`);
  }
  if (card.approachServerTax) {
    lines.push(
      `When the Runner approaches this server, they spend ${card.approachServerTax.clicks} clicks or ${card.approachServerTax.credits}¢, or end the run.`,
    );
  }
  if (card.bonusAccessOnFirstHqBreachThisTurn) {
    lines.push("The first time you breach HQ each turn, access 1 additional card.");
  }
  if (card.hostedCreditsOnInstall) {
    lines.push(`When you install this card, place ${card.hostedCreditsOnInstall}¢ on it.`);
  }
  if (card.muBonus) lines.push(`+${card.muBonus} MU.`);
  if (card.installCostDiscountIfSuccessfulRunThisTurn) {
    lines.push(
      `Costs ${card.installCostDiscountIfSuccessfulRunThisTurn}¢ less to install if you made a successful run this turn.`,
    );
  }
  if (card.trashAfterBreakingThisRun) {
    lines.push("Trash this card after it breaks a subroutine this run.");
  }
  return lines.join(" ");
}

function effectSentence(effect: EffectNode | undefined): string | null {
  if (!effect?.op) return null;
  if (effect.op === "do" && effect.action) return actionSentence(effect.action);
  if (effect.op === "seq") {
    const parts = (effect.effects ?? [])
      .map((item) => effectSentence(item))
      .filter((item): item is string => Boolean(item));
    return parts.length ? parts.join(" ") : null;
  }
  if (effect.op === "choose") {
    const labels = (effect.options ?? [])
      .map((option) => option.label)
      .filter((label): label is string => typeof label === "string" && label.toLowerCase() !== "decline");
    return labels.length ? `you may ${labels.join(" or ")}.` : null;
  }
  if (effect.op === "if") {
    const then = effectSentence(effect.then);
    if (!then) return null;
    if (effect.cond?.op === "clicks_remaining") return `If you have clicks left, ${lowerFirst(then)}`;
    return then;
  }
  return null;
}

function actionSentence(action: NonNullable<EffectNode["action"]>): string | null {
  const amount = action.amount ?? 0;
  switch (action.kind) {
    case "gain_credits":
      return amount > 0 ? `Gain ${amount}¢.` : null;
    case "draw":
      return `Draw ${amount || 1}.`;
    case "place_hosted_credits":
      return `Place ${amount}¢ on this card.`;
    case "take_hosted_credits":
      return amount >= 99 ? "Take all credits from this card." : `Take ${amount}¢ from this card.`;
    case "place_advancements":
      return action.preferNotInstalledThisTurn
        ? `Place ${amount} advancement counters on a card that can be advanced and was not installed this turn.`
        : `Place ${amount} advancement counters.`;
    case "net_damage":
      if (action.tally?.count === "source_advancement_tokens") {
        const base = action.tally.base ?? 0;
        const per = action.tally.per ?? 1;
        return base > 0
          ? `Do ${base} net damage plus ${per} for each advancement token on this card.`
          : `Do ${per} net damage for each advancement token on this card.`;
      }
      return `Do ${amount} net damage.`;
    case "lose_clicks":
      return amount === 1 ? "Lose 1 click." : `Lose ${amount} clicks.`;
    case "lose_credits":
      return `${action.side === "runner" ? "The Runner" : "You"} lose ${amount}¢.`;
    default:
      return null;
  }
}

function runEventSentence(spec: NonNullable<CardFace["runEvent"]>): string {
  const server =
    spec.servers === "any"
      ? "any server"
      : spec.servers === "hq_rd"
        ? "HQ or R&D"
        : spec.servers === "central"
          ? "a central server"
          : String(spec.servers);
  const bits = [`Run ${server}.`];
  if (spec.iceRezCostIncrease) bits.push(`Ice rez costs +${spec.iceRezCostIncrease}¢ during this run.`);
  if (spec.placeEventCredits) bits.push(`You have ${spec.placeEventCredits}¢ to spend during this run.`);
  if (spec.bonusAccess) bits.push(`If successful, access ${spec.bonusAccess} additional card.`);
  const after = effectSentence(spec.onSuccessfulRun as EffectNode | undefined);
  if (after) bits.push(`If successful, ${lowerFirst(after)}`);
  return bits.join(" ");
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** Advancement counters from the view: open when the face is not (CR 4.6.3, 10.2.3a). */
function advancementField(count: number | null | undefined): { advancementCounters?: number } {
  return count && count > 0 ? { advancementCounters: count } : {};
}

/**
 * A card's printing, when the viewer may see its face (CR 10.2.3a); otherwise only its status (CR 10.2.2a).
 * The printing code and its image link name the printing, not the instance.
 */
function visibleFace(
  card: CardFace | undefined,
  hidden: HiddenCards,
): {
  title: string | null;
  rezzed?: boolean;
  type?: string;
  strength?: number;
  code?: string;
  image?: string;
} {
  if (!card) return { title: null };
  const corpStatus = card.side === "corp" ? { rezzed: Boolean(card.rezzed) } : {};
  if (hidden.face.has(card.id)) return { title: null, ...corpStatus };
  return {
    title: card.title,
    ...corpStatus,
    type: card.type,
    ...(card.strength != null ? { strength: card.strength } : {}),
    ...printingFields(card),
  };
}

/** Credit counters on an installed card stay visible when the face does not (CR 1.9.5a, CR 10.2.3a). */
function hostedField(card: { hostedCredits?: number } | undefined): { hosted?: number } {
  const count = card?.hostedCredits ?? 0;
  return count > 0 ? { hosted: count } : {};
}

/** Hosted cards from the engine's filter, with the printing of each one the viewer sees (CR 4.6.5). */
function hostedCardsFor(state: GameState, hostId: string, hidden: HiddenCards) {
  return hostedCardViews(state, hostId, hidden).map((card) => {
    const printed = state.cards[card.id];
    return card.title !== null && printed ? { ...card, ...printingFields(printed) } : card;
  });
}

function decorateInstalledIds(state: GameState, ids: readonly string[], hidden: HiddenCards) {
  return ids.map((id) => {
    const card = state.cards[id];
    const hosted = hostedField(card);
    const hostedCards = hostedCardsFor(state, id, hidden);
    const chosenIceId = card?.chosenIceId;
    const marked =
      hosted.hosted || hostedCards.length || chosenIceId
        ? {
            id,
            ...hosted,
            ...(hostedCards.length ? { hostedCards } : {}),
            ...(chosenIceId ? { chosenIceId } : {}),
          }
        : id;
    return marked;
  });
}

function decorateServerSlot(
  state: GameState,
  card: {
    id: string;
    hostedCards?: Array<{ id: string; title: string | null; type: string | null; faceup: boolean; side: string }>;
  },
  hidden: HiddenCards,
) {
  const hosted = hostedField(state.cards[card.id]);
  const hostedCards = card.hostedCards ?? hostedCardsFor(state, card.id, hidden);
  return {
    ...card,
    ...hosted,
    ...(hostedCards.length ? { hostedCards } : {}),
  };
}

function discardPileTop(
  state: GameState,
  ids: readonly string[],
): { faceup: true; id: string } | { faceup: false } | null {
  const id = ids.at(-1);
  if (!id) return null;
  if (!state.cards[id]?.faceup) return { faceup: false };
  return { faceup: true, id };
}

/** One shared pile. Every viewer may look through it (CR 4.9.1, CR 4.9.6). */
function removedFromGameCards(state: GameState): Array<{
  id: string;
  title: string;
  type: string;
  side: "corp" | "runner";
  code?: string;
  image?: string;
}> {
  return state.removedFromGame.map((id) => {
    const card = state.cards[id];
    return {
      id,
      title: card?.title ?? id,
      type: card?.type ?? "card",
      side: card?.side === "runner" ? "runner" : "corp",
      ...(card ? printingFields(card) : {}),
    };
  });
}

/**
 * The engine's `getPublicView` for `viewer`, its card refs turned back into
 * engine ids so the table can add its extras from the engine state. The
 * snapshot names them by refs again on the way out (`seatPayload`).
 */
function engineView(state: GameState, viewer: Seat | "spectator"): PublicView {
  return fromSeatRefs(getPublicView(state, viewer), seatRefs(state, viewer));
}

/** A seat's view: the engine's `getPublicView` for that seat, with the table's extras. */
/**
 * The credits on `side`'s cards. While a run lasts, the engine counts the
 * credits on the card that began it (Overclock) on the run: they are on that
 * card, and open to every seat (CR 1.9.5a, 10.2.3a).
 */
function creditsOnCards(
  state: GameState,
  side: Seat,
  onCards: PublicView["self"]["creditsOnCards"],
  hidden: HiddenCards,
): PublicView["self"]["creditsOnCards"] {
  const cardId = state.run?.runSourceId;
  const credits = state.run?.eventCredits;
  if (side !== "runner" || !cardId || !credits || seenTitle(state, cardId, hidden) === "a card") return onCards;
  const there = onCards.find((entry) => entry.cardId === cardId);
  return [
    ...onCards.filter((entry) => entry !== there),
    {
      cardId,
      hostedCredits: (there?.hostedCredits ?? 0) + credits,
      recurringCredits: there?.recurringCredits ?? null,
    },
  ];
}

function seatView(state: GameState, role: Seat, hidden: HiddenCards) {
  const view = engineView(state, role);
  const self = role === "corp" ? state.corp : state.runner;
  const opponent = role === "corp" ? state.runner : state.corp;
  return {
    ...view,
    servers: view.servers.map((server) => ({
      ...server,
      ice: server.ice.map((card) => decorateServerSlot(state, card, hidden)),
      root: server.root.map((card) => decorateServerSlot(state, card, hidden)),
    })),
    self: {
      ...view.self,
      discardPileTop: discardPileTop(state, self.discardPile),
      installed: decorateInstalledIds(state, view.self.installed, hidden),
      creditsOnCards: creditsOnCards(state, role, view.self.creditsOnCards, hidden),
    },
    opponent: {
      ...view.opponent,
      discardPileCount: opponent.discardPile.length,
      discardPileTop: discardPileTop(state, opponent.discardPile),
      installed: decorateInstalledIds(state, view.opponent.installed, hidden),
      creditsOnCards: creditsOnCards(state, role === "corp" ? "runner" : "corp", view.opponent.creditsOnCards, hidden),
    },
    badPublicity: state.corp.badPublicity ?? 0,
    badPublicityFund: view.badPublicityFund,
    setAside: view.setAside,
    removedFromGame: removedFromGameCards(state),
  };
}

/**
 * The spectator's view, built from the engine's `getPublicView` for a
 * spectator, who sees open information only (CR 10.2.3a): no hand, no deck,
 * nothing a player looks at or accesses, and no facedown face.
 */
function spectatorView(state: GameState, hidden: HiddenCards): unknown {
  const view = engineView(state, "spectator");
  const player = (side: Seat) => {
    const p = side === "corp" ? state.corp : state.runner;
    // For a spectator the engine's `self` is the Corp and `opponent` the Runner.
    const seat: PublicView["self"] | PublicView["opponent"] = side === "corp" ? view.self : view.opponent;
    return {
      clicks: seat.clicks,
      credits: seat.credits,
      tags: seat.tags,
      handCount: seat.handCount,
      deckCount: seat.deckCount,
      discardPileCount: p.discardPile.length,
      scorePoints: seat.scorePoints,
      identityId: seat.identityId,
      identity: state.cards[p.identityId] ? displayTitle(state.cards[p.identityId]!) : null,
      link: seat.link,
      badPublicity: side === "corp" ? (p.badPublicity ?? 0) : undefined,
      playArea: seat.playArea,
      // Credits on cards are open, and who may spend them is read from the cards (CR 1.10.4, 10.2.3a).
      creditsOnCards: creditsOnCards(state, side, seat.creditsOnCards, hidden),
      installed: seat.installed.map((id) => {
        const card = state.cards[id];
        const face = visibleFace(card, hidden);
        const hostedCards = hostedCardsFor(state, id, hidden);
        return {
          id,
          title: face.title ?? "card",
          type: face.type ?? null,
          ...(face.strength != null ? { strength: face.strength } : {}),
          ...(face.code ? { code: face.code } : {}),
          ...(face.image ? { image: face.image } : {}),
          ...hostedField(card),
          ...(card?.chosenIceId ? { chosenIceId: card.chosenIceId } : {}),
          ...(hostedCards.length ? { hostedCards } : {}),
        };
      }),
      scoreArea: seat.scoreArea
        .map((id) => ({ id, ...visibleFace(state.cards[id], hidden) }))
        .filter((face) => face.title),
      discardPileFaceup: p.discardPile
        .filter((id) => state.cards[id]?.faceup)
        .map((id) => state.cards[id]?.title)
        .filter((title): title is string => Boolean(title)),
      discardPileTop: discardPileTop(state, p.discardPile),
    };
  };
  return {
    viewer: "spectator",
    turnNumber: view.turnNumber,
    activeSide: view.activeSide,
    timingKey: view.timingKey,
    done: view.done,
    winner: view.winner,
    badPublicity: state.corp.badPublicity ?? 0,
    badPublicityFund: view.badPublicityFund,
    // Qianju PT's wait and the bids shown are open information (CR 10.2.3a, 10.14.4).
    tagsPreventedNextTime: view.tagsPreventedNextTime,
    revealedBids: view.revealedBids,
    // The run, its server and phase, is open information (CR 10.2.3a); a card
    // in it the spectator may not see is taken out by `seatPayload`.
    run: view.run,
    // That a player is choosing, and that damage is about to be dealt, is
    // open information (CR 10.2.3a). The engine's spectator view takes out
    // an option that names a card the spectator may not see, even in a
    // choice shown to the chooser's opponent, and a choice whose existence
    // would tell them a hidden card (CR 1.21.2, 10.2.2a; engine v1.148.35).
    pendingChoice: view.pendingChoice,
    pendingDamage: view.pendingDamage,
    // Facedown set-aside cards are open as a location only (CR 4.8.6, 4.8.7).
    setAside: view.setAside,
    removedFromGame: removedFromGameCards(state),
    corp: player("corp"),
    runner: player("runner"),
    servers: view.servers.map((server) => ({
      id: server.id,
      ice: server.ice.map((slot) => {
        const card = state.cards[slot.id];
        const hostedCards = hostedCardsFor(state, slot.id, hidden);
        return {
          id: slot.id,
          ...visibleFace(card, hidden),
          // A rezzed ice's current strength is open (CR 10.2.3a): the
          // engine's view sends it, where the face has the printed value.
          ...(slot.strength != null ? { strength: slot.strength } : {}),
          ...advancementField(slot.advancementCounters),
          ...hostedField(card),
          recurringCredits: slot.recurringCredits,
          ...(hostedCards.length ? { hostedCards } : {}),
        };
      }),
      root: server.root.map((slot) => {
        const card = state.cards[slot.id];
        const hostedCards = hostedCardsFor(state, slot.id, hidden);
        return {
          id: slot.id,
          ...visibleFace(card, hidden),
          ...advancementField(slot.advancementCounters),
          ...hostedField(card),
          recurringCredits: slot.recurringCredits,
          ...(hostedCards.length ? { hostedCards } : {}),
        };
      }),
    })),
  };
}

export function sameIntent(left: Intent, right: Intent): boolean {
  return stable(left) === stable(right);
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

const CARD_ACTION_TYPES = new Set<Intent["type"]>([
  "use_paid_ability",
  "use_identity_ability",
  "break_subroutine",
  "break_bioroid_subroutine",
  "break_bioroid_subroutines",
  "access_rfg_paying_trash_cost",
  "access_trash_from_grip",
  "access_trash_with_virus",
  "access_trash_free",
  "access_trash_paying_printed_cost_from_stealth",
  "access_trash_self_non_agenda_draw",
  "access_host_non_agenda_faceup",
  "access_host_agenda_on_film_critic",
  "prevent_damage",
  "prevent_damage_lose_all_clicks",
  "choose_option",
]);

/** Basic actions are the rules menu. Card actions are printed on a card. */
export function actionSource(type: Intent["type"]): "basic" | "card" {
  return CARD_ACTION_TYPES.has(type) ? "card" : "basic";
}

function grantingCardId(state: GameState, intent: Intent): string | undefined {
  switch (intent.type) {
    case "use_paid_ability":
      return intent.cardId;
    case "use_identity_ability": {
      const corpHas = state.cards[state.corp.identityId]?.paidAbilities?.some((item) => item.id === intent.abilityId);
      return corpHas ? state.corp.identityId : state.runner.identityId;
    }
    case "break_subroutine":
      return intent.breakerId;
    case "break_bioroid_subroutine":
    case "break_bioroid_subroutines":
      return state.run?.encounter?.iceId;
    case "access_rfg_paying_trash_cost":
      return intent.slumsId;
    case "access_trash_paying_printed_cost_from_stealth":
      return intent.lampadesId;
    case "access_trash_self_non_agenda_draw":
      return intent.gourmandId;
    case "access_host_agenda_on_film_critic":
      return intent.hostId;
    case "access_trash_from_grip":
      return state.runner.installed.find((id) => state.cards[id]?.accessTrashFromGrip);
    case "access_trash_with_virus":
      // Freedom Khumalo's ability is on her identity, not an installed card.
      return intent.sourceId ?? state.runner.installed.find((id) => state.cards[id]?.accessTrashWithVirus);
    case "access_host_non_agenda_faceup":
      return state.runner.installed.find((id) => state.cards[id]?.accessHostNonAgendaFaceup);
    case "choose_option":
      return state.pendingChoice?.sourceId;
    default:
      return undefined;
  }
}

function withCard(title: string | undefined, text: string): string {
  if (!title || text.toLowerCase().includes(title.toLowerCase())) return text;
  return `${title}: ${text}`;
}

/**
 * What a payment's last answer paid for, when `reader` can see more of it now
 * than when the payer was asked. The action's own line was written while the
 * card was still hidden; paying for it turned the card faceup or played it
 * (CR 8.1.2e, 8.6.7a, 10.2.3b). Empty while the action still waits, when it
 * could not be completed, and when its card stays hidden or goes out of the
 * reader's sight, as one returned to the grip to pay does (CR 10.2.2a).
 */
function paidForSince(offeredOn: GameState, state: GameState, reader: ViewerRole): string {
  let cost = offeredOn.pendingCost;
  // The answer to a cost's question can itself wait for a payment.
  while (cost?.action.type === "choose_option") cost = cost.credits?.cost;
  if (!cost) return "";
  const cards = Object.values(cost.action)
    .flat()
    .filter((id) => typeof id === "string" && id in state.cards);
  const before = hiddenFor(offeredOn, reader).face;
  const after = hiddenFor(state, reader).face;
  if (cards.some((id) => !before.has(id) && after.has(id))) return "";
  const now = describeIntent(state, cost.action, reader, offeredOn);
  return now === describeIntent(offeredOn, cost.action, reader) ? "" : ` · ${now}`;
}

/**
 * `offeredOn` is the board the intent was offered on, when `state` is the
 * board after it. What an install trashes, and every price, is read from the
 * earlier board: paying can change the price of the same thing next time.
 * The prices come from the engine, which charges them (CR 1.16.10b).
 */
export function describeIntent(
  state: GameState,
  intent: Intent,
  viewer?: ViewerRole,
  offeredOn: GameState = state,
  hidden: HiddenCards | undefined = viewer ? hiddenFor(state, viewer) : undefined,
): string {
  const name = seenTitle(state, "cardId" in intent ? intent.cardId : undefined, hidden);
  switch (intent.type) {
    case "keep_starting_hand":
      return "Keep this hand";
    case "mulligan":
      return "Mulligan — shuffle back and draw 5";
    case "pass_window":
      return "Pass";
    case "basic_gain_credit":
      return priced("Gain 1 credit", 1, 0);
    case "basic_draw":
      return priced("Draw 1 card", 1, 0);
    // The Runner's bid is selected first and stays secret until the Corp's is
    // in; both are then revealed at once (CR 10.14.2, 10.14.6c, 10.2.2a).
    case "psi_runner_bid":
      return viewer === "corp" || viewer === "spectator" || viewer === "log"
        ? "Bid in secret"
        : `Bid ${intent.amount}¢`;
    // Some cards have the Corp guess the Runner's bid instead, spending nothing.
    case "psi_corp_bid":
      if (offeredOn.psi?.corpGuess === "parity") return intent.amount % 2 === 0 ? "Guess even" : "Guess odd";
      return `${offeredOn.psi?.corpGuess ? "Guess" : "Bid"} ${intent.amount}¢`;
    case "basic_trash_resource":
      return resourceTrashLabel(`Trash ${name}`, basicTrashResourceCost(offeredOn, intent.cardId));
    case "basic_install": {
      const label = `Install ${name} ${installWhere(intent.destination)}`.trim();
      return installLabel(`${label}${installTrashNote(offeredOn, intent, viewer)}`, offeredOn, intent, hidden);
    }
    case "basic_run": {
      const { clicks, credits, more } = runActionPrice(offeredOn, intent.serverId);
      return priced(`Run ${serverName(intent.serverId)}`, clicks, credits, more);
    }
    case "basic_remove_tag":
      return priced("Remove 1 tag", 1, basicRemoveTagCreditCost(offeredOn));
    case "play_event":
      return playLabel(`Play ${name}${onServer(intent)}`, offeredOn, intent, hidden);
    case "play_operation":
      return playLabel(`Play ${name}`, offeredOn, intent, hidden);
    case "advance":
      return priced(`Advance ${name}`, 1, 1);
    case "score_agenda":
      return `Score ${name}`;
    case "rez_ice":
    case "rez_asset": {
      const { credits, more } = rezActionPrice(offeredOn, intent.cardId);
      return priced(`Rez ${name}`, 0, credits, more);
    }
    case "use_paid_ability": {
      const card = state.cards[intent.cardId];
      const ability = card?.paidAbilities?.find((item) => item.id === intent.abilityId);
      const hidden = name === "a card";
      const label = (ability?.label ?? name).replaceAll(card?.title ?? "\0", hidden ? "a card" : (card?.title ?? ""));
      const where = onServer(intent);
      const text = where && !label.toLowerCase().includes(where.trim().toLowerCase()) ? `${label}${where}` : label;
      return withCard(
        hidden ? undefined : card?.title,
        describeAbility(text, ability && card ? abilityCost(ability, offeredOn, offeredOn.cards[card.id]) : {}),
      );
    }
    case "use_identity_ability": {
      const identity =
        state.cards[state.corp.identityId]?.paidAbilities?.find((item) => item.id === intent.abilityId) ??
        state.cards[state.runner.identityId]?.paidAbilities?.find((item) => item.id === intent.abilityId);
      const source = state.cards[state.corp.identityId]?.paidAbilities?.some((item) => item.id === intent.abilityId)
        ? state.cards[state.corp.identityId]
        : state.cards[state.runner.identityId];
      return withCard(
        seenTitle(state, source?.id, hidden) === "a card" ? undefined : source?.title,
        describeAbility(
          identity?.label ?? "Identity ability",
          identity ? abilityCost(identity, offeredOn, source) : {},
        ),
      );
    }
    case "choose_option": {
      // The choice was open on the board the pick was offered on; after the
      // pick it is gone (FX-expose). Every seat, the chooser included, reads
      // the option as the engine's view shows it to them: the chooser's own
      // options do not name a card whose face is hidden from them
      // (CR 8.1.4a, 10.2.2b, 10.2.3a).
      const choice = offeredOn.pendingChoice ?? state.pendingChoice;
      const index = choice?.options.findIndex((item) => item.id === intent.optionId) ?? -1;
      const reader = viewer === "log" ? "spectator" : viewer;
      const label =
        reader && reader !== "debug" ? shownOptionLabel(offeredOn, reader, index) : choice?.options[index]?.label;
      const source = offeredOn.cards[choice?.sourceId ?? ""];
      const sourceTitle = seenTitle(offeredOn, source?.id, viewer ? hiddenFor(offeredOn, viewer) : undefined);
      return withCard(sourceTitle === "a card" ? undefined : source?.title, label ?? "Choose");
    }
    case "break_subroutine": {
      const breaker = state.cards[intent.breakerId];
      return priced(
        `Break subroutine ${intent.subIndex + 1} with ${seenTitle(state, breaker?.id, hidden)}`,
        0,
        breakActionPrice(offeredOn, intent.breakerId),
      );
    }
    case "break_bioroid_subroutine":
      return priced(`Break subroutine ${intent.subIndex + 1}`, 1, 0);
    case "break_bioroid_subroutines":
      return priced(`Break ${intent.subIndexes.length} subroutines`, intent.subIndexes.length, 0);
    case "jack_out":
      return "Jack out";
    case "continue_run":
      return "Continue the run";
    case "access_card": {
      const card = state.cards[intent.cardId];
      if (card?.faceup) return `Access ${card.title}`;
      // The run may have ended with this access; the line still says where it was.
      const server = (offeredOn.run ?? state.run)?.attackedServerId;
      if (server === "rd") return "Access the top card of R&D";
      if (server === "hq") return "Access a card from HQ";
      if (server === "archives") return "Access a facedown card in Archives";
      if (server) return `Access a card in ${serverName(server)}`;
      return "Access a card";
    }
    case "finish_breach":
      return "Finish the breach";
    case "finish_access":
      return "Pass (mid-access)";
    case "steal_agenda":
      return `Steal ${name}`;
    case "trash_accessed":
      return priced(`Trash ${name}`, 0, runnerTrashCostForCard(offeredOn, intent.cardId));
    case "discard_to_hand_size":
      return "Discard to hand size";
    case "resolve_sabotage":
      // The Corp may trash only from R&D; HQ cards are picked one at a time (CR 10.12.2).
      return intent.hqCardIds.length === 0
        ? "Sabotage: trash from the top of R&D"
        : "Sabotage: trash the chosen HQ cards";
    // Answers to a prevention question, each on the board it was asked on.
    // Only the one asked may decline (CR 9.2.9c), and either player may be
    // asked about damage: the Corp's cards change it, the Runner's prevent it.
    case "accept_damage": {
      const amount = damageText(offeredOn.pendingDamage);
      return queryLegality(offeredOn).priority === "corp" ? `Leave ${amount} as it is` : `Don't prevent ${amount}`;
    }
    case "prevent_damage":
      return `Prevent ${intent.amount} of ${damageText(offeredOn.pendingDamage)}`;
    case "prevent_damage_lose_all_clicks":
      return `Lose all your clicks to prevent ${damageText(offeredOn.pendingDamage)}`;
    case "accept_tags": {
      const tags = offeredOn.pendingTags?.remaining;
      return tags === undefined ? "Don't prevent the tags" : `Don't prevent the ${tags} ${tags === 1 ? "tag" : "tags"}`;
    }
    case "accept_end_the_run":
      return "Let the run end";
    case "accept_expose":
      // The Corp may look at its own facedown card (CR 1.21.2a); the Runner reads "a card".
      return `Let ${seenTitle(offeredOn, offeredOn.pendingExpose?.cardId, viewer && hiddenFor(offeredOn, viewer))} be exposed`;
    case "accept_installed_trash":
      return "Don't prevent the trash";
    case "trigger_pending_trash_interrupt":
      // Harbinger turns facedown as it is used: every reader saw it faceup (CR 1.21.1).
      return `Use ${seenTitle(offeredOn, intent.cardId, viewer && hiddenFor(offeredOn, viewer))}`;
    // A trace: each player spends in turn, then the two are compared (CR 10.8.6).
    case "boost_trace":
      return `Spend ${intent.credits}¢ on the trace (strength ${traceStrength(offeredOn) + intent.credits})`;
    case "spend_link":
      return `Spend ${intent.amount}¢ on link (link ${runnerTraceLink(offeredOn) + intent.amount})`;
    case "resolve_trace":
      return "Compare trace and link";
    case "access_host_agenda_on_film_critic":
      return `Host ${name} on ${seenTitle(state, intent.hostId, hidden)}`;
    case "access_host_non_agenda_faceup":
      // Cupellation: "Access → 1[credit]: Host the non-agenda card".
      return priced(`Host ${name} faceup`, 0, 1);
    default:
      // The pinned engine's Intent type does not include this action yet.
      if ((intent as { type: string }).type === "basic_purge_virus") {
        return priced("Purge virus counters", 3, 0);
      }
      return intent.type.replaceAll("_", " ");
  }
}

/** "the 1 net damage", for the answers to a prevention question. */
function damageText(damage: GameState["pendingDamage"]): string {
  return damage ? `the ${damage.remaining} ${damage.type} damage` : "the damage";
}

/**
 * What a Corp install trashes on the way in. An asset or agenda replaces the
 * one already in the root (CR 8.5.6a); the trash-first form lets the Corp
 * pick other cards there, and trashed ice lowers the install cost (CR 8.5.6b).
 * Read with `viewer`'s eyes on the board the install was offered on: the
 * note follows the types of the card and of the root's cards, so it is left
 * out where `viewer` may not see either (CR 10.2.2a).
 */
function installTrashNote(
  state: GameState,
  intent: Extract<Intent, { type: "basic_install" }>,
  viewer?: ViewerRole,
): string {
  if (intent.trashFirst) return ", trashing cards there first";
  const destination = intent.destination;
  if (destination.kind !== "remote_root") return "";
  const hidden = viewer ? hiddenFor(state, viewer) : undefined;
  if (hidden?.face.has(intent.cardId)) return "";
  const type = state.cards[intent.cardId]?.type;
  if (type !== "asset" && type !== "agenda") return "";
  const root = state.servers[destination.serverId]?.root ?? [];
  const replaced = root.some((id) => {
    if (hidden?.face.has(id)) return false;
    const there = state.cards[id]?.type;
    return there === "asset" || there === "agenda";
  });
  return replaced ? ", trashing the card it replaces" : "";
}

function onServer(intent: Intent): string {
  if (!("serverId" in intent) || !intent.serverId) return "";
  return ` on ${serverName(intent.serverId)}`;
}

/** A card's title, or "a card" when `hidden` (the reader's hidden set) holds its face. */
function seenTitle(state: GameState, id: string | undefined, hidden?: HiddenCards): string {
  if (!id) return "a card";
  const card = state.cards[id];
  if (!card) return "a card";
  if (hidden?.face.has(card.id)) return "a card";
  return card.title;
}

function priced(label: string, clicks: number, credits: number, extra: string[] = []): string {
  const parts: string[] = [];
  if (clicks > 0) parts.push(clicks === 1 ? "1 click" : `${clicks} clicks`);
  if (credits > 0 || (clicks === 0 && extra.length === 0)) parts.push(`${credits}¢`);
  parts.push(...extra);
  return `${label} — ${parts.join(", ")}`;
}

/** The basic action to install, with every change and additional cost there (CR 8.5.11, 8.5.11a). */
function installLabel(
  label: string,
  offeredOn: GameState,
  intent: Extract<Intent, { type: "basic_install" }>,
  hidden?: HiddenCards,
): string {
  const { cardId, destination } = intent;
  if (offeredOn.cards[cardId]?.side === "corp") {
    const server = destination.kind === "protect" || destination.kind === "remote_root" ? destination.serverId : null;
    const credits = corpInstallCostToPay(offeredOn, cardId, server);
    // Each ice trashed first lowers the cost, and which ones is asked next (CR 8.5.6b, 8.5.11a).
    if (intent.trashFirst && credits > 0) return priced(label, 1, 0, [`up to ${credits}¢`]);
    return priced(label, 1, credits);
  }
  const grip = intent.trashGripForDiscountCardId;
  const board = grip ? withGripTrashDiscount(offeredOn) : offeredOn;
  return priced(label, 1, runnerInstallCostToPay(board, cardId, destination), gripTrash(offeredOn, grip, hidden));
}

/** A play with its additional costs (CR 1.16.10b). An X is chosen as the cost is paid (CR 8.6.2a). */
function playLabel(
  label: string,
  offeredOn: GameState,
  intent: Extract<Intent, { type: "play_event" | "play_operation" }>,
  hidden?: HiddenCards,
): string {
  const grip = intent.type === "play_event" ? intent.trashGripForDiscountCardId : undefined;
  const { clicks, credits, plusX, more } = playActionPrice(offeredOn, intent.cardId, grip);
  const extra = [...more, ...gripTrash(offeredOn, grip, hidden)];
  if (!plusX) return priced(label, clicks, credits, extra);
  return priced(label, clicks, 0, [credits > 0 ? `X + ${credits}¢` : "X¢", ...extra]);
}

/** Patchwork's trash, which its discount asks for: the grip card named only to who may see it (CR 10.2.2a). */
function gripTrash(offeredOn: GameState, cardId: string | undefined, hidden?: HiddenCards): string[] {
  return cardId ? [`trash ${seenTitle(offeredOn, cardId, hidden)} from the grip`] : [];
}

/** The basic action to trash a resource, with its additional costs (CR 5.2.6g). */
function resourceTrashLabel(label: string, cost: ReturnType<typeof basicTrashResourceCost>): string {
  const cards = cost.trashFromHq ?? 0;
  const extra = cards > 0 ? [`trash ${cards} ${cards === 1 ? "card" : "cards"} from HQ`] : [];
  return priced(label, cost.clicks ?? 0, cost.credits ?? 0, extra);
}

function describeAbility(
  label: string,
  cost: { clicks?: number; credits?: number; virusCounters?: number; powerCounters?: number; trashSelf?: boolean },
): string {
  const extra: string[] = [];
  if (cost.virusCounters)
    extra.push(cost.virusCounters === 1 ? "1 virus counter" : `${cost.virusCounters} virus counters`);
  if (cost.powerCounters)
    extra.push(cost.powerCounters === 1 ? "1 power counter" : `${cost.powerCounters} power counters`);
  if (cost.trashSelf) extra.push("trash this card");
  return priced(label, cost.clicks ?? 0, cost.credits ?? 0, extra);
}

function serverName(id: string): string {
  if (id === "hq") return "HQ";
  if (id === "rd") return "R&D";
  if (id === "archives") return "Archives";
  if (id.startsWith("remote-")) return `remote ${id.slice("remote-".length)}`;
  return id;
}

function installWhere(destination: { kind: string; serverId?: string; iceId?: string; hostId?: string }): string {
  if (destination.kind === "installed") return "";
  if (destination.kind === "new_remote") return "in a new remote";
  if (destination.kind === "protect" && destination.serverId) {
    return `protecting ${serverName(destination.serverId)}`;
  }
  if (destination.kind === "remote_root" && destination.serverId) {
    return `in ${serverName(destination.serverId)}`;
  }
  if (destination.kind === "host_ice" || destination.kind === "host_card" || destination.kind === "host_upgrade") {
    return "hosted";
  }
  return "";
}
