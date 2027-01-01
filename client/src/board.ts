/**
 * Layout for the product client. Titles come only from the seat snapshot.
 * CR 10.2.2a: facedown cards, HQ, R&D, the grip, and the stack are hidden
 * information. This module never reads a deck list.
 */

/**
 * A field the host left out and one set to `undefined` here mean the same:
 * the card does not show it.
 */
interface WireCard {
  id?: string;
  title?: string | null;
  type?: string;
  code?: string | undefined;
  /** Image link on NSG's host; the client loads and caches it from there. */
  image?: string | undefined;
  rezzed?: boolean;
  faceup?: boolean;
  hosted?: number | undefined;
  /** Recurring credits left on a card in a server, open to every seat (CR 1.10.4, 10.2.3a). */
  recurringCredits?: number | null;
  strength?: number;
}

interface GlossaryCard {
  title: string;
  type: string;
  cost?: string;
  text?: string;
  code?: string;
  image?: string;
}

/** What one slot draws. A field that is absent or `undefined` is not drawn. */
export interface SlotFace {
  empty: boolean;
  hidden: boolean;
  title: string;
  type?: string | undefined;
  code?: string | null;
  image?: string | null;
  text?: string | undefined;
  rezzed: boolean;
  hosted?: number | undefined;
  recurring?: number | undefined;
}

interface SidedFace extends SlotFace {
  side: "corp" | "runner";
}

interface InstallingFace extends SidedFace {
  facedown: boolean;
}

interface PileView {
  identity: SlotFace;
  credits: number;
  clicks: number;
  agendaPoints: number;
  tags: number;
  link: number;
  handCount: number;
  deckCount: number;
  discard: SlotFace;
  score: SlotFace[];
  installed: { programs: SlotFace[]; hardware: SlotFace[]; resources: SlotFace[] };
}

interface ServerColumn {
  id: string;
  name: string;
  underRun: boolean;
  central: boolean;
  face: SlotFace;
  root: SlotFace[];
  /** Innermost ice first, outermost last (toward the Runner). */
  ice: SlotFace[];
}

export interface BoardModel {
  viewer: string;
  seesHand: boolean;
  handLabel: string;
  hand: SlotFace[];
  corp: PileView;
  runner: PileView;
  servers: ServerColumn[];
  runLabel: string | null;
  access: SlotFace | null;
  /**
   * Cards in a play area while they are installed (CR 8.5.16a), Corp's
   * first. Every seat sees them; a facedown card's face only where the
   * snapshot gives it (CR 10.2.2a, 10.2.3b).
   */
  beingInstalled: InstallingFace[];
  /**
   * Events and operations in play with credits on them (Overclock). Every seat
   * sees the card and its credits (CR 1.9.5a, 8.6.7a, 10.2.3a).
   */
  playedWithCredits: SidedFace[];
  removed: SlotFace[];
  setAside: SlotFace[];
  badPublicity: number;
  badPublicityFund: number;
  /** What the last psi game's bids were, once revealed (CR 10.14.4). */
  bids: string | null;
  /** That tags wait to be prevented (Qianju PT, CR 10.2.3a). */
  tagsWaiting: string | null;
  result: string | null;
  timing: string;
  priority: string;
}

type Glossary = Record<string, GlossaryCard>;

function serverName(id: string): string {
  if (id === "hq") return "HQ";
  if (id === "rd") return "R&D";
  if (id === "archives") return "Archives";
  if (id.startsWith("remote-")) return `Remote ${id.slice("remote-".length)}`;
  return id || "Server";
}

function serverRank(id: string): number {
  if (id === "hq") return 0;
  if (id === "rd") return 1;
  if (id === "archives") return 2;
  const n = Number(id.slice("remote-".length));
  return 10 + (Number.isFinite(n) ? n : 0);
}

export function orderedServers<T extends { id: string }>(servers: T[]): T[] {
  return [...servers].sort((a, b) => serverRank(a.id) - serverRank(b.id));
}

/** Public ice lists the outermost piece first. Draw from the server toward the Runner. */
export function iceFromServerTowardRunner<T>(ice: readonly T[]): T[] {
  return [...ice].reverse();
}

function seatSeesHand(viewer: string): boolean {
  return viewer === "corp" || viewer === "runner";
}

function hiddenCount(count: number): string {
  if (!count) return "empty";
  if (count === 1) return "1 card";
  return `${count} cards`;
}

function slotFace(card: WireCard | null | undefined, glossary: Glossary, fallback: string): SlotFace {
  if (!card) {
    return { empty: true, hidden: false, title: "empty", rezzed: false };
  }
  const known = card.id ? glossary[card.id] : undefined;
  const title = card.title || known?.title || "";
  if (!title) {
    return {
      empty: false,
      hidden: true,
      title: fallback,
      rezzed: Boolean(card.rezzed),
      hosted: card.hosted,
      recurring: card.recurringCredits || undefined,
    };
  }
  return {
    empty: false,
    hidden: false,
    title,
    type: card.type || known?.type,
    code: known?.code ?? card.code ?? null,
    image: known?.image ?? card.image ?? null,
    text: known?.text,
    rezzed: Boolean(card.rezzed),
    hosted: card.hosted,
    recurring: card.recurringCredits || undefined,
  };
}

interface CardCredits {
  cardId: string;
  hostedCredits: number | null;
  recurringCredits: number | null;
}

interface Pile {
  identity?: string;
  identityId?: string;
  credits?: number;
  clicks?: number;
  scorePoints?: number;
  tags?: number;
  link?: number;
  hand?: string[];
  handCount?: number;
  deckCount?: number;
  discardPileTop?: WireCard | null;
  scoreArea?: Array<string | WireCard>;
  installed?: Array<string | WireCard>;
  /** The engine's play area for that side (getPublicView). */
  playArea?: WireCard[];
  /** Credits on the cards of that side, open to every seat (CR 1.9.5a, 10.2.3a). */
  creditsOnCards?: CardCredits[];
}

interface ServerWire {
  id: string;
  ice?: WireCard[];
  root?: WireCard[];
}

interface View {
  self?: Pile;
  opponent?: Pile;
  corp?: Pile;
  runner?: Pile;
  servers?: ServerWire[];
  run?: { attackedServerId?: string; phase?: string; breaching?: boolean; accessingCardId?: string };
  removedFromGame?: WireCard[];
  setAside?: WireCard[];
  badPublicity?: number;
  badPublicityFund?: number;
  tagsPreventedNextTime?: number;
  revealedBids?: { runner: number; corp: number | "even" | "odd"; corpGuessed: boolean } | null;
  turnNumber?: number;
  activeSide?: string;
}

export interface SeatWire {
  viewer?: string;
  view?: View;
  glossary?: Glossary;
  access?: GlossaryCard;
  result?: { done?: boolean; winner?: string; hostEnd?: string; winReason?: string };
  timing?: { stepNumber?: string; label?: string; priority?: string };
}

function pileFor(view: View, viewer: string, side: "corp" | "runner"): Pile {
  if (viewer !== "corp" && viewer !== "runner") {
    return (side === "corp" ? view.corp : view.runner) ?? {};
  }
  if (viewer === side) return view.self ?? {};
  return view.opponent ?? {};
}

function asCard(entry: string | WireCard): WireCard {
  return typeof entry === "string" ? { id: entry } : entry;
}

/** `card` with the credits the snapshot says are on it. */
function withCredits(card: WireCard, pile: Pile): WireCard {
  const credits = pile.creditsOnCards?.find((entry) => entry.cardId === card.id);
  if (!credits) return card;
  return {
    ...card,
    hosted: credits.hostedCredits || undefined,
    recurringCredits: credits.recurringCredits,
  };
}

/** The bids of the last psi game this turn. The host sends them only once both are revealed (CR 10.14.4). */
function bidsLine(bids: View["revealedBids"]): string | null {
  if (!bids) return null;
  const corp = bids.corpGuessed ? `Corp guessed ${bids.corp}` : `Corp bid ${bids.corp}¢`;
  return `Bids revealed: Runner bid ${bids.runner}¢, ${corp}`;
}

function tagsWaitingLine(tags: number | undefined): string | null {
  if (!tags) return null;
  return `The next time the Runner would take tags, ${tags} ${tags === 1 ? "is" : "are"} prevented`;
}

function emptyPile(glossary: Glossary, pile: Pile, side: "corp" | "runner", own: boolean): PileView {
  const identityId =
    pile.identityId ??
    Object.entries(glossary).find(([, card]) => card.type === "identity" && card.title === pile.identity)?.[0];
  const handCount = own ? (pile.hand?.length ?? pile.handCount ?? 0) : (pile.handCount ?? 0);
  return {
    identity: identityId
      ? slotFace(withCredits({ id: identityId }, pile), glossary, "Identity")
      : slotFace(pile.identity ? { title: pile.identity, type: "identity" } : null, glossary, "Identity"),
    credits: pile.credits ?? 0,
    clicks: pile.clicks ?? 0,
    agendaPoints: pile.scorePoints ?? 0,
    tags: pile.tags ?? 0,
    link: pile.link ?? 0,
    handCount,
    deckCount: pile.deckCount ?? 0,
    discard: slotFace(pile.discardPileTop, glossary, side === "corp" ? "Archives" : "Heap"),
    score: (pile.scoreArea ?? []).map((entry) => slotFace(withCredits(asCard(entry), pile), glossary, "Agenda")),
    installed: {
      programs: installedOf(pile, glossary, "program"),
      hardware: installedOf(pile, glossary, "hardware"),
      resources: installedOf(pile, glossary, "resource"),
    },
  };
}

function isPlayed(card: WireCard, glossary: Glossary): boolean {
  const type = card.type || (card.id ? glossary[card.id]?.type : undefined);
  return type === "event" || type === "operation";
}

function playedWithCreditsOf(pile: Pile, glossary: Glossary, side: "corp" | "runner"): SidedFace[] {
  return (pile.playArea ?? [])
    .filter((card) => isPlayed(card, glossary))
    .map((card) => ({ ...slotFace(withCredits(card, pile), glossary, "Card"), side }))
    .filter((face) => face.hosted || face.recurring);
}

/**
 * A play area holds a card being installed and an event or operation being
 * played (CR 8.5.16a, 8.6.7a). Events and operations are played faceup, so a
 * facedown card there is always an install.
 */
function beingInstalledOf(pile: Pile, glossary: Glossary, side: "corp" | "runner"): InstallingFace[] {
  return (pile.playArea ?? [])
    .filter((card) => !isPlayed(card, glossary))
    .map((card) => {
      const facedown = card.faceup === false;
      const face = slotFace(card, glossary, "A card (facedown)");
      return { ...face, side, facedown };
    });
}

function installedOf(pile: Pile, glossary: Glossary, type: string): SlotFace[] {
  return (pile.installed ?? [])
    .map((entry) => asCard(entry))
    .filter((card) => {
      const known = card.id ? glossary[card.id] : undefined;
      return (card.type || known?.type) === type;
    })
    .map((card) => slotFace(withCredits(card, pile), glossary, type));
}

function centralFace(server: ServerWire, pile: Pile, you: boolean, glossary: Glossary): SlotFace {
  if (server.id === "hq") {
    const n = you ? (pile.hand?.length ?? pile.handCount ?? 0) : (pile.handCount ?? 0);
    return { empty: n === 0, hidden: n > 0, title: hiddenCount(n), rezzed: false };
  }
  if (server.id === "rd") {
    const n = pile.deckCount ?? 0;
    return { empty: n === 0, hidden: n > 0, title: hiddenCount(n), rezzed: false };
  }
  return slotFace(pile.discardPileTop, glossary, "Archives");
}

/** The run's six phases by their names in the rules (CR 6.9). */
const RUN_PHASE_NAMES: Record<string, string> = {
  initiation: "Initiation Phase",
  approach_ice: "Approach Ice Phase",
  encounter_ice: "Encounter Ice Phase",
  movement: "Movement Phase",
  success: "Success Phase",
  run_ends: "Run Ends Phase",
};

/**
 * Where the run is: its phase, or the breach, which is a step of the
 * Success Phase (CR 6.9.5b). An encounter during the breach (Ganked!) is
 * in the Encounter Ice Phase until it ends (CR 6.5.9a).
 */
function runPhaseName(run: { phase?: string; breaching?: boolean } | undefined): string {
  if (!run?.phase) return "";
  if (run.breaching && run.phase === "success") return "Breach";
  return RUN_PHASE_NAMES[run.phase] ?? run.phase;
}

export function boardModel(snapshot: SeatWire): BoardModel {
  const viewer = snapshot.viewer ?? "";
  const view = snapshot.view ?? {};
  const glossary = snapshot.glossary ?? {};
  const corpPile = pileFor(view, viewer, "corp");
  const runnerPile = pileFor(view, viewer, "runner");
  const seesHand = seatSeesHand(viewer);
  const attacked = view.run?.attackedServerId;
  const servers = orderedServers(view.servers ?? []).map((server) => {
    const central = server.id === "hq" || server.id === "rd" || server.id === "archives";
    const rootCards = server.root ?? [];
    return {
      id: server.id,
      name: serverName(server.id),
      underRun: attacked === server.id,
      central,
      face: central
        ? centralFace(server, corpPile, viewer === "corp", glossary)
        : { empty: rootCards.length === 0, hidden: false, title: serverName(server.id), rezzed: false },
      root: rootCards.map((card) => slotFace(card, glossary, "Card")),
      ice: iceFromServerTowardRunner(server.ice ?? []).map((card) => slotFace(card, glossary, "Ice")),
    };
  });
  const liveId = view.run?.accessingCardId;
  const live = liveId ? slotFace({ id: liveId }, glossary, "Card") : null;
  const printed = snapshot.access;
  const access =
    live && !live.hidden
      ? live
      : printed
        ? slotFace(
            { title: printed.title, type: printed.type, code: printed.code, image: printed.image },
            glossary,
            "Card",
          )
        : live;
  const result = snapshot.result?.done
    ? snapshot.result.winner === "draw" || snapshot.result.winReason === "draw"
      ? "Game over. Draw."
      : `Game over. Winner: ${snapshot.result.winner ?? "none"} ${snapshot.result.hostEnd ?? snapshot.result.winReason ?? ""}`.trim()
    : null;
  const timing = snapshot.timing;
  const turn = `Turn ${view.turnNumber ?? "?"}`;
  const side = view.activeSide === "runner" ? "Runner's turn" : view.activeSide === "corp" ? "Corp's turn" : "";
  const holder =
    timing?.priority === "corp"
      ? "Corp has priority"
      : timing?.priority === "runner"
        ? "Runner has priority"
        : timing?.priority === "system"
          ? "The game is resolving this step"
          : "";
  const self = viewer === "corp" || viewer === "runner" ? view.self : undefined;
  return {
    viewer,
    seesHand,
    handLabel: viewer === "corp" ? "HQ" : viewer === "runner" ? "Grip" : "Hands",
    hand: seesHand ? (self?.hand ?? []).map((id) => slotFace({ id }, glossary, "Card")) : [],
    corp: emptyPile(glossary, corpPile, "corp", viewer === "corp"),
    runner: emptyPile(glossary, runnerPile, "runner", viewer === "runner"),
    servers,
    runLabel: attacked ? [`Run on ${serverName(attacked)}`, runPhaseName(view.run)].filter(Boolean).join(" · ") : null,
    access,
    beingInstalled: [
      ...beingInstalledOf(corpPile, glossary, "corp"),
      ...beingInstalledOf(runnerPile, glossary, "runner"),
    ],
    playedWithCredits: [
      ...playedWithCreditsOf(corpPile, glossary, "corp"),
      ...playedWithCreditsOf(runnerPile, glossary, "runner"),
    ],
    removed: (view.removedFromGame ?? []).map((card) => slotFace(card, glossary, "Card")),
    setAside: (view.setAside ?? []).map((card) => slotFace(card, glossary, "Set aside")),
    badPublicity: view.badPublicity ?? 0,
    badPublicityFund: view.badPublicityFund ?? 0,
    bids: bidsLine(view.revealedBids),
    tagsWaiting: tagsWaitingLine(view.tagsPreventedNextTime),
    result,
    timing: timing ? `Rules ${timing.stepNumber} — ${timing.label}` : "Waiting for the timing step",
    priority: [turn, side, holder].filter(Boolean).join(" · "),
  };
}

// ---------------------------------------------------------------- legal plays

/** Which part of the interface offers a play. Set by the host. */
type PlayGroup = "basic" | "install" | "play" | "run" | "ability" | "window" | "choice";

/**
 * A place on the board a play points at. The host names only cards this seat
 * may see (CR 10.2.2a); the client takes it as sent.
 */
type PlayAnchor =
  | { kind: "none" }
  | { kind: "card"; cardId: string }
  | { kind: "server"; serverId: string }
  | { kind: "subroutine"; cardId: string; index: number }
  | { kind: "new_remote" };

/**
 * One legal entry as the host sends it. `intent` is opaque: the client sends
 * it back unchanged and never reads its fields.
 */
export interface LegalChoice {
  intent: unknown;
  label: string;
  group?: PlayGroup;
  anchor?: PlayAnchor;
  target?: PlayAnchor;
  default?: boolean;
  source?: string;
  cites?: { id: string; number: string }[];
}

export interface Play {
  /** Position in the snapshot's legal list. */
  index: number;
  label: string;
  group: PlayGroup;
  anchor: PlayAnchor;
  target: PlayAnchor;
  primary: boolean;
}

export interface PlaysModel {
  /** Groups in a fixed order, empty groups left out. */
  groups: { group: PlayGroup; title: string; plays: Play[] }[];
  /** What the primary button takes, or null while the other seat decides. */
  primary: Play | null;
  /** Plays anchored on each card or server id, for lighting them up on the board. */
  byAnchor: Map<string, Play[]>;
}

const GROUP_ORDER: PlayGroup[] = ["window", "choice", "run", "ability", "play", "install", "basic"];
const GROUP_TITLES: Record<PlayGroup, string> = {
  window: "Timing",
  choice: "Choose",
  run: "Run",
  ability: "Card abilities",
  play: "Play",
  install: "Install",
  basic: "Basic actions",
};

function anchorKey(anchor: PlayAnchor): string | null {
  switch (anchor.kind) {
    case "card":
    case "subroutine":
      return `card:${anchor.cardId}`;
    case "server":
      return `server:${anchor.serverId}`;
    case "new_remote":
      return "server:new";
    default:
      return null;
  }
}

export function playsModel(legal: readonly LegalChoice[]): PlaysModel {
  const none: PlayAnchor = { kind: "none" };
  const plays = legal.map((choice, index): Play => ({
    index,
    label: choice.label,
    group: choice.group ?? "choice",
    anchor: choice.anchor ?? none,
    target: choice.target ?? none,
    primary: choice.default === true,
  }));
  const groups = GROUP_ORDER.map((group) => ({
    group,
    title: GROUP_TITLES[group],
    plays: plays.filter((play) => play.group === group),
  })).filter((entry) => entry.plays.length > 0);
  const byAnchor = new Map<string, Play[]>();
  for (const play of plays) {
    const key = anchorKey(play.anchor);
    if (!key) continue;
    byAnchor.set(key, [...(byAnchor.get(key) ?? []), play]);
  }
  return { groups, primary: plays.find((play) => play.primary) ?? null, byAnchor };
}
