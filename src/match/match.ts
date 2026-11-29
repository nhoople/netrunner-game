/**
 * One match. No sockets. The server adapts a connection to these methods.
 * Closing a connection must not delete the match.
 */
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  abilityCost,
  agendaPointsFor,
  applyIntent,
  autoWalk,
  createGame,
  effectiveEventPlayCost,
  effectiveOperationExtraClicks,
  getPublicView,
  HQ_RANDOM_CANDIDATE,
  operationAndEventPlayCostIncreaseTotal,
  queryLegality,
  runnerSeesAccessedCard,
  type GameState,
  type Intent,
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
  /** Cards one seat looked at during this entry. Only that seat reads them (CR 1.21.2). */
  looked?: { by: Seat; text: string };
  /**
   * Only the acting seat reads this line: it answers a choice the other seat
   * may not know was open, such as a facedown Subliminal Messaging's offer
   * (CR 10.2.2a, 10.2.2b). A reveal it made is in `publicSummary` instead.
   */
  seatOnly?: true;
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

export interface SeatTimings {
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
  timings: SeatTimings;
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
  private readonly secretRefs = new Map<string, string>();
  private readonly idToRef = new Map<string, string>();
  private shownAccess: ShownAccess | null = null;
  private lastApplyMs: number | null = null;
  /** Invariant problem keys before the last applied intent. Null until one applies. */
  private problemsBefore: Set<string> | null = null;
  /** Log entry of the intent `problemsBefore` was taken before. */
  private problemsAfterSeq: number | null = null;
  /** What the last applied intent changed. Null until one applies; a restore clears it. */
  private lastChanges: BoardChanges | null = null;
  private queue: Promise<void> = Promise.resolve();
  private readonly onRecord?: (match: Match) => void;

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
    const setup = options.setup;
    this.state = createGame({
      setup,
      agendaPointsToWin: 6,
      stopAfterFirstCycle: false,
    });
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
      const intent = this.uncloak(submitted) as Intent;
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
      const offered = describeIntent(this.state, legal.action);
      const hiddenPick = hiddenChoiceLabel(this.state, seat, legal.action);
      const privatePick = privateChoice(this.state, seat, legal.action);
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
      const accessed = drawnAccess(applied, legal.action);
      autoWalk(this.state);
      this.passEmptyWindows();
      this.problemsBefore = problemsBefore;
      this.lastChanges = boardChanges(factsBefore, boardFacts(this.state));
      this.appliedIntentIds.add(intentId);
      this.noteAccess(offeredOn, accessed);
      const revealed = `${seatLabel(seat)}: ${accessed.type === "access_card" ? accessedLabel(this.state, accessed) : offered}`;
      // A revealed card is shown to all players (CR 1.21.3), so every
      // reader of the log gets the same line.
      const shown = revealedSince(this.state, revealsBefore);
      this.appendLog({
        seat,
        kind: "intent",
        intent: legal.action,
        intentId,
        ok: true,
        summary: `${revealed}${shown}`,
        // A pick the other seat may not know was asked shows only what it
        // revealed, if anything (CR 1.21.3, 10.2.2a).
        ...(privatePick && !shown ? { seatOnly: true as const } : {}),
        publicSummary: privatePick
          ? `${seatLabel(seat)}${shown}`
          : `${seatLabel(seat)}: ${hiddenPick ?? describeIntent(this.state, legal.action, "spectator", offeredOn)}${shown}`,
        ...(accessedInstalled(offeredOn, accessed)
          ? { corpSummary: `${seatLabel(seat)}: ${accessedLabel(this.state, accessed)}${shown}` }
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
      if (!Number.isInteger(seq) || seq < 1 || seq > this.log.length) {
        throw new MatchError("Unknown log position");
      }
      if (seq < this.log.length) this.restoreTo(seq);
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

  /** Card refs from a seat's cloaked legal list, turned back into engine ids. */
  resolveRefs<T>(value: T): T {
    return this.uncloak(value) as T;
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

  private noteAccess(before: GameState, action: Intent): void {
    this.shownAccess = shownAccess(before, this.state, action);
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

  private snapshot(role: ViewerRole): SeatSnapshot {
    if (role === "debug") return this.debugSnapshot();
    if (role === "log") return this.logSnapshot();
    const secrets = secretIds(this.state, role);
    const legalityStarted = performance.now();
    const rooms: ChatRoom[] = role === "spectator" ? ["table", "spectator"] : ["table"];
    const legality = queryLegality(this.state);
    const timings = this.timings(legalityStarted);
    const view = role === "spectator" ? spectatorView(this.state) : seatView(this.state, role);
    // The engine log names hidden cards. Players read the host log instead.
    if (view && typeof view === "object" && "log" in view) {
      delete (view as { log?: unknown }).log;
    }
    const legal = this.legalFor(role, legality).map((entry) => ({
      ...entry,
      intent: this.cloak(entry.intent, secrets) as Intent,
    }));
    const body = {
      v: PROTOCOL_VERSION,
      viewer: role,
      view,
      legal,
      log: shownLog(this.log, role),
      logPosition: this.log.length,
      chat: rooms.flatMap((room) => this.chat.history(this.id, room)).sort((a, b) => a.seq - b.seq),
      result: this.result(),
      timing: timingWire(legality),
      timings,
      glossary: glossary(this.state, role, secrets),
      ...(this.scenario ? { scenario: true as const } : {}),
      ...(this.shownAccess && mayLookAtAccess(this.shownAccess, role) ? { access: this.shownAccess.card } : {}),
    };
    return stripSecrets(body, secrets) as SeatSnapshot;
  }

  /** The log page sees the shared record and the open timing step, not either hand. */
  private timings(started: number): SeatTimings {
    return {
      queryLegalityMs: Math.round(performance.now() - started),
      applyIntentMs: this.lastApplyMs,
    };
  }

  /** Corp's view, Runner's view, and the internal board. Not a seat. */
  private debugSnapshot(): SeatSnapshot {
    const corp = this.snapshot("corp");
    const runner = this.snapshot("runner");
    return {
      ...corp,
      viewer: "debug",
      legal: [],
      debug: {
        corp,
        runner,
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

  private logSnapshot(): SeatSnapshot {
    const legalityStarted = performance.now();
    const legality = queryLegality(this.state);
    return {
      v: PROTOCOL_VERSION,
      viewer: "log",
      view: {
        timingKey: this.state.timingKey,
        turnNumber: this.state.turnNumber,
        activeSide: this.state.activeSide,
      },
      legal: [],
      log: shownLog(this.log, "log"),
      logPosition: this.log.length,
      chat: [],
      result: this.result(),
      timing: timingWire(legality),
      timings: this.timings(legalityStarted),
      glossary: {},
      ...(this.scenario ? { scenario: true as const } : {}),
    };
  }

  /**
   * A pass step whose actor has no other legal action is resolved immediately.
   * Paid abilities and rezzes still wait. The click is not written to the game log.
   */
  private passEmptyWindows(): void {
    this.state = settleEmptyWindows(this.state);
  }

  private legalFor(role: ViewerRole, legality = queryLegality(this.state)): LegalWire[] {
    if (role === "spectator" || role === "log") return [];
    const secrets = secretIds(this.state, role);
    const entries = playable(this.state, legality)
      .filter((entry) => entry.actor === role)
      .map((entry) => {
        const source = actionSource(entry.action.type);
        const grantId = grantingCardId(this.state, entry.action);
        const grant = grantId ? this.state.cards[grantId] : undefined;
        const card =
          source === "card" && grant && canSeeTitle(this.state, grant, role, secrets) ? grant.title : undefined;
        return {
          intent: entry.action,
          label: describeIntent(this.state, entry.action, role),
          source,
          ...(card ? { card } : {}),
          cites: citeWire(entry.cites),
          // The anchor and target skip ids in a hand or deck this seat may not
          // see (CR 10.2.2a, CR 4.1.5).
          ...legalPlacement(this.state, entry.action, secrets),
        };
      });
    const chosen = defaultIndex(entries.map((entry) => entry.intent));
    return entries.map((entry, index) => (index === chosen ? { ...entry, default: true as const } : entry));
  }

  /** A secret card id in a legal intent is replaced with a token this match can resolve. */
  private refFor(id: string): string {
    const existing = this.idToRef.get(id);
    if (existing) return existing;
    const token = `ref_${randomBytes(9).toString("base64url")}`;
    this.idToRef.set(id, token);
    this.secretRefs.set(token, id);
    return token;
  }

  private cloak(value: unknown, secrets: Set<string>): unknown {
    if (typeof value === "string") return secrets.has(value) ? this.refFor(value) : value;
    if (Array.isArray(value)) return value.map((item) => this.cloak(item, secrets));
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) out[key] = this.cloak(item, secrets);
      return out;
    }
    return value;
  }

  private uncloak(value: unknown): unknown {
    if (typeof value === "string") return this.secretRefs.get(value) ?? value;
    if (Array.isArray(value)) return value.map((item) => this.uncloak(item));
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) out[key] = this.uncloak(item);
      return out;
    }
    return value;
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
  const shown = getPublicView(state, other).pendingChoice?.options[index];
  if (!shown || !shown.id.startsWith("hidden:")) return undefined;
  return shown.label === "Hidden" ? "Choose a hidden card" : shown.label;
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

/**
 * The access an intent made. Taking HQ's random card (`HQ_RANDOM_CANDIDATE`)
 * names no card: the engine draws it as the access begins (CR 7.3.4a) and
 * names it in the result, even when the access ends the run within the
 * intent. The logged intent keeps the random choice; a replay draws the same
 * card from the same seeded state.
 */
function drawnAccess(applied: { accessedCardId?: string }, intent: Intent): Intent {
  if (intent.type !== "access_card" || intent.cardId !== HQ_RANDOM_CANDIDATE) return intent;
  return applied.accessedCardId ? { type: "access_card", cardId: applied.accessedCardId } : intent;
}

/** The printed card from a finished access, and whether it came from R&D. */
interface ShownAccess {
  card: NonNullable<SeatSnapshot["access"]>;
  fromRd: boolean;
}

function shownAccess(before: GameState, state: GameState, action: Intent): ShownAccess | null {
  if (action.type !== "access_card" || state.run?.accessingCardId) return null;
  const card = state.cards[action.cardId];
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
    fromRd: before.corp.deck.includes(action.cardId),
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
 * The Runner is accessing a card installed in a server (or hosted there):
 * the Corp may look at it too, the spectator may not (CR 7.1.2, 4.6.3).
 */
function accessedInstalled(before: GameState, intent: Intent): boolean {
  if (intent.type !== "access_card") return false;
  const zone = String(before.cards[intent.cardId]?.zone ?? "");
  return zone.startsWith("server:") || zone.startsWith("hosted:");
}

/** The Runner's own line for an access names the card (CR 7.1.2). */
function accessedLabel(state: GameState, intent: Intent): string {
  const card = intent.type === "access_card" ? state.cards[intent.cardId] : undefined;
  return card ? `Access ${card.title}` : describeIntent(state, intent);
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
      const before = state;
      const applied = applyIntent(state, entry.intent);
      if (!applied.ok) throw new MatchError("Could not restore that position");
      state = applied.state;
      const accessed = drawnAccess(applied, entry.intent);
      autoWalk(state);
      state = settleEmptyWindows(state);
      access = shownAccess(before, state, accessed);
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
export function settleEmptyWindows(state: GameState, trace?: Intent[]): GameState {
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
    current = applied.state;
    autoWalk(current);
    const again = playable(current).filter((entry) => entry.actor === actor);
    if (current.timingKey === before && again.length === 1 && again[0]?.action.type === "pass_window") {
      return current;
    }
  }
  return current;
}

/** Candidates the engine will accept. Some listed installs cost more than the seat can pay. */
function playable(state: GameState, legality = queryLegality(state)) {
  return legality.legal.filter((entry) => applyIntent(state, entry.action).ok);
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
 * A pass closes the priority window and is kept for replay, not for the record
 * the seats and the log page read (CR 9.2.4b).
 */
function shownLog(log: readonly GameLogEntry[], role: ViewerRole): GameLogEntry[] {
  const lines: GameLogEntry[] = [];
  for (const entry of log) {
    if (entry.ok && entry.intent?.type === "pass_window") continue;
    if (entry.seatOnly && role !== entry.seat) continue;
    const shown = publicLogEntry(entry);
    const summary =
      role === entry.seat || !entry.publicSummary
        ? shown.summary
        : role === "corp" && entry.corpSummary
          ? entry.corpSummary
          : entry.publicSummary;
    // A look is seen by the player looking and no one else (CR 1.21.2).
    const looked = entry.looked && entry.looked.by === role ? entry.looked.text : "";
    lines.push({ ...shown, summary: `${summary}${looked}` });
  }
  return lines;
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

function secretIds(state: GameState, role: ViewerRole): Set<string> {
  const ids = new Set<string>();
  const hide = (side: Seat) => {
    const player = side === "corp" ? state.corp : state.runner;
    for (const id of player.hand) ids.add(id);
    for (const id of player.deck) ids.add(id);
  };
  if (role === "debug") return ids;
  if (role === "spectator" || role === "log") {
    hide("corp");
    hide("runner");
  } else {
    hide(role === "corp" ? "runner" : "corp");
  }
  const accessing = state.run?.accessingCardId;
  if (accessing) ids.delete(accessing);
  // A revealed card is shown to all players until the ability finishes or the
  // card moves (CR 1.21.3, CR 1.21.6), so its id is not a secret meanwhile:
  // the Corp can pick Invasion of Privacy's or Touch-ups' revealed cards.
  for (const id of [...ids]) {
    if (state.cards[id]?.revealing) ids.delete(id);
  }
  return ids;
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

function glossary(state: GameState, role: ViewerRole, secrets: Set<string>): Record<string, GlossaryCard> {
  const out: Record<string, GlossaryCard> = {};
  for (const card of Object.values(state.cards)) {
    if (!canSeeTitle(state, card, role, secrets)) continue;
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

function canSeeTitle(
  state: GameState,
  card: GameState["cards"][string],
  role: ViewerRole,
  secrets: Set<string>,
): boolean {
  // The Runner looks at the card being accessed, and so does the Corp unless
  // it is accessed from R&D (CR 7.1.2). An installed card the Runner
  // accessed stays visible to them for the rest of the breach (CR 7.3.1a).
  // Accessing does not turn the card faceup, so nobody else sees it.
  if (role === "runner" && runnerSeesAccessedCard(state, card.id)) return true;
  if (card.id === state.run?.accessingCardId) {
    if (role === "corp" && card.zone !== "corp:rd") return true;
  }
  if (secrets.has(card.id)) return false;
  // Removed-from-game cards are open information (CR 4.9.6).
  if (card.zone === "removed-from-game") return true;
  if (card.zone === "corp:rd" || card.zone === "runner:stack") {
    // A card in a deck is neither faceup nor facedown, so the flag says
    // nothing (CR 1.21.1a). The player looking at it sees it (CR 1.21.2).
    if (card.lookedBy) return card.lookedBy === role;
    const deck = card.zone === "corp:rd" ? state.corp.deck : state.runner.deck;
    if (deck.includes(card.id)) return false;
    // Taken from the deck while an ability resolves: seen once revealed (CR 1.21.3).
    return Boolean(card.faceup);
  }
  if (card.type === "identity") return true;
  if (card.rezzed || card.faceup) return true;
  if (role === "corp" && card.side === "corp") return true;
  if (role === "runner" && card.side === "runner") return true;
  return false;
}

/** The card on top of a discard pile. A facedown top omits the card id. */
/** Advancement counters on an installed card are open when the face is not (CR 1.18.1, CR 10.2.3a). */
function advancementField(card: { advancementCounters?: number } | undefined): { advancementCounters?: number } {
  const count = card?.advancementCounters ?? 0;
  return count > 0 ? { advancementCounters: count } : {};
}

/**
 * A faceup or rezzed card's printing is open (CR 10.2.3a). A facedown card keeps its face hidden (CR 10.2.2a).
 * The printing code and its image link name the printing, not the instance.
 */
function visibleFace(card: CardFace | undefined): {
  title: string | null;
  rezzed?: boolean;
  type?: string;
  strength?: number;
  code?: string;
  image?: string;
} {
  if (!card) return { title: null };
  const corpStatus = card.side === "corp" ? { rezzed: Boolean(card.rezzed) } : {};
  if (!card.rezzed && !card.faceup) return { title: null, ...corpStatus };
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

function hostedCardsFor(state: GameState, hostId: string, viewer: Seat | "spectator") {
  const host = state.cards[hostId];
  if (!host) return [];
  return (host.hostedCardIds ?? []).flatMap((hid) => {
    const card = state.cards[hid];
    if (!card) return [];
    const faceOpen =
      viewer === "spectator"
        ? card.faceup
        : card.faceup || card.side === viewer || (viewer === "runner" && runnerSeesAccessedCard(state, hid));
    return [
      {
        id: hid,
        title: faceOpen ? card.title : null,
        type: faceOpen ? card.type : null,
        faceup: card.faceup,
        side: card.side,
        ...(faceOpen ? printingFields(card) : {}),
      },
    ];
  });
}

function decorateInstalledIds(state: GameState, ids: readonly string[], viewer: Seat) {
  return ids.map((id) => {
    const card = state.cards[id];
    const hosted = hostedField(card);
    const hostedCards = hostedCardsFor(state, id, viewer);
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
  viewer: Seat,
) {
  const hosted = hostedField(state.cards[card.id]);
  const hostedCards = card.hostedCards ?? hostedCardsFor(state, card.id, viewer);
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

function seatView(state: GameState, role: Seat) {
  const view = getPublicView(state, role);
  const self = role === "corp" ? state.corp : state.runner;
  const opponent = role === "corp" ? state.runner : state.corp;
  return {
    ...view,
    servers: view.servers.map((server) => ({
      ...server,
      ice: server.ice.map((card) => decorateServerSlot(state, card, role)),
      root: server.root.map((card) => decorateServerSlot(state, card, role)),
    })),
    self: {
      ...view.self,
      discardPileTop: discardPileTop(state, self.discardPile),
      installed: decorateInstalledIds(state, view.self.installed, role),
    },
    opponent: {
      ...view.opponent,
      discardPileCount: opponent.discardPile.length,
      discardPileTop: discardPileTop(state, opponent.discardPile),
      installed: decorateInstalledIds(state, view.opponent.installed, role),
    },
    badPublicity: state.corp.badPublicity ?? 0,
    badPublicityFund: view.badPublicityFund,
    setAside: view.setAside,
    removedFromGame: removedFromGameCards(state),
  };
}

function spectatorView(state: GameState): unknown {
  const corpView = getPublicView(state, "corp");
  const player = (side: Seat) => {
    const p = side === "corp" ? state.corp : state.runner;
    const seat = side === "corp" ? corpView.self : corpView.opponent;
    return {
      clicks: p.clicks,
      credits: p.credits,
      tags: p.tags,
      handCount: p.hand.length,
      deckCount: p.deck.length,
      discardPileCount: p.discardPile.length,
      scorePoints: agendaPointsFor(state, side),
      identityId: p.identityId,
      identity: state.cards[p.identityId] ? displayTitle(state.cards[p.identityId]!) : null,
      link: p.link,
      badPublicity: side === "corp" ? (p.badPublicity ?? 0) : undefined,
      playArea: seat.playArea,
      installed: p.installed.map((id) => {
        const card = state.cards[id];
        const face = visibleFace(card);
        const hostedCards = hostedCardsFor(state, id, "spectator");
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
      scoreArea: p.scoreArea.map((id) => visibleFace(state.cards[id])).filter((face) => face.title),
      discardPileFaceup: p.discardPile
        .filter((id) => state.cards[id]?.faceup)
        .map((id) => state.cards[id]?.title)
        .filter((title): title is string => Boolean(title)),
      discardPileTop: discardPileTop(state, p.discardPile),
    };
  };
  return {
    viewer: "spectator",
    turnNumber: state.turnNumber,
    activeSide: state.activeSide,
    timingKey: state.timingKey,
    done: state.done,
    winner: state.winner,
    badPublicity: state.corp.badPublicity ?? 0,
    badPublicityFund: state.badPublicityFund ?? 0,
    setAside: corpView.setAside.map((card) => ({
      ...card,
      // Spectator sees facedown set-aside as location only (CR 4.8.6 / 4.8.7).
      title: card.faceup ? card.title : null,
      type: card.faceup ? card.type : null,
    })),
    removedFromGame: removedFromGameCards(state),
    corp: player("corp"),
    runner: player("runner"),
    servers: Object.values(state.servers).map((server) => ({
      id: server.id,
      ice: server.ice.map((id) => {
        const card = state.cards[id];
        const hostedCards = hostedCardsFor(state, id, "spectator");
        return {
          id,
          ...visibleFace(card),
          ...advancementField(card),
          ...hostedField(card),
          ...(hostedCards.length ? { hostedCards } : {}),
        };
      }),
      root: server.root.map((id) => {
        const card = state.cards[id];
        const hostedCards = hostedCardsFor(state, id, "spectator");
        return {
          id,
          ...visibleFace(card),
          ...advancementField(card),
          ...hostedField(card),
          ...(hostedCards.length ? { hostedCards } : {}),
        };
      }),
    })),
  };
}

function stripSecrets(value: unknown, secrets: Set<string>): unknown {
  if (typeof value === "string") {
    if (secrets.has(value)) return null;
    let out = value;
    for (const id of secrets) {
      if (out.includes(id)) out = out.split(id).join("[hidden]");
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => stripSecrets(item, secrets));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = stripSecrets(item, secrets);
    }
    return out;
  }
  return value;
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
      return state.runner.installed.find((id) => state.cards[id]?.accessTrashWithVirus);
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
 * `offeredOn` is the board the intent was offered on, when `state` is the
 * board after it. What an install trashes is read from the earlier board.
 */
export function describeIntent(
  state: GameState,
  intent: Intent,
  viewer?: ViewerRole,
  offeredOn: GameState = state,
): string {
  const name = seenTitle(state, "cardId" in intent ? intent.cardId : undefined, viewer);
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
    case "basic_trash_resource":
      return priced(`Trash ${name}`, 1, 0);
    case "basic_install": {
      const card = state.cards[intent.cardId];
      const label = `Install ${name} ${installWhere(intent.destination)}`.trim();
      return priced(`${label}${installTrashNote(offeredOn, intent)}`, 1, card?.installCost ?? 0);
    }
    case "basic_run":
      return priced(`Run ${serverName(intent.serverId)}`, 1, 0);
    case "basic_remove_tag":
      return priced("Remove 1 tag", 1, 2);
    case "play_event": {
      const card = state.cards[intent.cardId];
      const extra =
        typeof card?.playAdditionalClicks === "number" ? card.playAdditionalClicks : card?.playAdditionalClick ? 1 : 0;
      const credits = card ? effectiveEventPlayCost(state, card.playCost, card) : 0;
      return priced(`Play ${name}${onServer(intent)}`, 1 + extra, credits);
    }
    case "play_operation": {
      const card = state.cards[intent.cardId];
      const extra = card ? effectiveOperationExtraClicks(state, card) : 0;
      const credits = card ? (card.playCost ?? 0) + operationAndEventPlayCostIncreaseTotal(state) : 0;
      return priced(`Play ${name}`, 1 + extra, credits);
    }
    case "advance":
      return priced(`Advance ${name}`, 1, 1);
    case "score_agenda":
      return `Score ${name}`;
    case "rez_ice":
    case "rez_asset": {
      const card = state.cards[intent.cardId];
      return priced(`Rez ${name}`, 0, card?.rezCost ?? 0);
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
        describeAbility(text, ability && card ? abilityCost(ability, state, card) : {}),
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
        seenTitle(state, source?.id, viewer) === "a card" ? undefined : source?.title,
        describeAbility(identity?.label ?? "Identity ability", identity ? abilityCost(identity, state, source) : {}),
      );
    }
    case "choose_option": {
      const option = state.pendingChoice?.options.find((item) => item.id === intent.optionId);
      const source = state.cards[state.pendingChoice?.sourceId ?? ""];
      const sourceTitle = seenTitle(state, source?.id, viewer);
      return withCard(sourceTitle === "a card" ? undefined : source?.title, option?.label ?? "Choose");
    }
    case "break_subroutine": {
      const breaker = state.cards[intent.breakerId];
      return priced(
        `Break subroutine ${intent.subIndex + 1} with ${seenTitle(state, breaker?.id, viewer)}`,
        0,
        breaker?.breaker?.breakCredits ?? 0,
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
    case "trash_accessed": {
      const card = state.cards[intent.cardId];
      return priced(`Trash ${name}`, 0, card?.trashCost ?? 0);
    }
    case "discard_to_hand_size":
      return "Discard to hand size";
    case "resolve_sabotage":
      // The Corp may trash only from R&D; HQ cards are picked one at a time (CR 10.12.2).
      return intent.hqCardIds.length === 0
        ? "Sabotage: trash from the top of R&D"
        : "Sabotage: trash the chosen HQ cards";
    default:
      // The pinned engine's Intent type does not include this action yet.
      if ((intent as { type: string }).type === "basic_purge_virus") {
        return priced("Purge virus counters", 3, 0);
      }
      return intent.type.replaceAll("_", " ");
  }
}

/**
 * What a Corp install trashes on the way in. An asset or agenda replaces the
 * one already in the root (CR 8.5.6a); the trash-first form lets the Corp
 * pick other cards there, and trashed ice lowers the install cost (CR 8.5.6b).
 */
function installTrashNote(state: GameState, intent: Extract<Intent, { type: "basic_install" }>): string {
  if (intent.trashFirst) return ", trashing cards there first";
  const destination = intent.destination;
  if (destination.kind !== "remote_root") return "";
  const type = state.cards[intent.cardId]?.type;
  if (type !== "asset" && type !== "agenda") return "";
  const root = state.servers[destination.serverId]?.root ?? [];
  const replaced = root.some((id) => {
    const there = state.cards[id]?.type;
    return there === "asset" || there === "agenda";
  });
  return replaced ? ", trashing the card it replaces" : "";
}

function onServer(intent: Intent): string {
  if (!("serverId" in intent) || !intent.serverId) return "";
  return ` on ${serverName(intent.serverId)}`;
}

function seenTitle(state: GameState, id: string | undefined, viewer?: ViewerRole): string {
  if (!id) return "a card";
  const card = state.cards[id];
  if (!card) return "a card";
  if (viewer && !canSeeTitle(state, card, viewer, secretIds(state, viewer))) return "a card";
  return card.title;
}

function priced(label: string, clicks: number, credits: number, extra: string[] = []): string {
  const parts: string[] = [];
  if (clicks > 0) parts.push(clicks === 1 ? "1 click" : `${clicks} clicks`);
  if (credits > 0 || (clicks === 0 && extra.length === 0)) parts.push(`${credits}¢`);
  parts.push(...extra);
  return `${label} — ${parts.join(", ")}`;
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
