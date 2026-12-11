/**
 * A spectator cannot tell, from what the host sends it during a run, whether
 * the facedown card the Runner accesses has an access ability.
 *
 * While the Runner accesses a card in a remote server, the Runner and the
 * Corp may look at it (CR 7.1.2); nobody else may. A facedown card in play is
 * hidden information (CR 10.2.2a), and a spectator receives open information
 * only (CR 10.2.3a): it cannot learn hidden information without a game
 * effect or rule (CR 10.2.2b). Snare! offers the Corp a choice when it is
 * accessed ("you may pay 4[credit]"); PAD Campaign has no access ability. If
 * the Corp declines, Snare! stays facedown and unrevealed, so a spectator
 * must see the same run in both games: the same number of snapshot messages,
 * each with the same content.
 *
 * This test runs the real host (`src/server.ts`) and connects each seat and a
 * spectator over its WebSocket, as the table does, then counts what reaches
 * the spectator's socket.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import WebSocket from "ws";
import type { Intent } from "netrunner-engine";
import type { LegalWire, SeatSnapshot } from "../../src/match/match.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const SEED = 4242;

let child: ChildProcess | undefined;
let matchDir = "";
let origin = "";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (address === null || typeof address === "string") return reject(new Error("No port"));
      probe.close(() => resolve(address.port));
    });
  });
}

before(async () => {
  matchDir = await mkdtemp(join(tmpdir(), "netrunner-ambush-"));
  const port = await freePort();
  child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: root,
    env: { ...process.env, PORT: String(port), MATCH_DIR: matchDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`the host did not start:\n${output}`)), 30_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(`listening on http://127.0.0.1:${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    };
    child!.stdout?.on("data", onData);
    child!.stderr?.on("data", onData);
  });
  origin = `127.0.0.1:${port}`;
});

after(async () => {
  child?.kill();
  if (matchDir) await rm(matchDir, { recursive: true, force: true });
});

/** One connected client: every message its socket receives, in order. */
class Client {
  readonly messages: Array<Record<string, unknown>> = [];
  private waiters: Array<() => void> = [];
  private constructor(readonly socket: WebSocket) {
    socket.on("message", (raw) => {
      this.messages.push(JSON.parse(raw.toString()) as Record<string, unknown>);
      for (const wake of this.waiters.splice(0)) wake();
    });
  }

  static async open(token: string): Promise<Client> {
    const socket = new WebSocket(`ws://${origin}/?token=${encodeURIComponent(token)}`);
    const client = new Client(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    await client.until(() => client.snapshots().length > 0, "the first snapshot");
    return client;
  }

  snapshots(): SeatSnapshot[] {
    return this.messages.filter((m) => m.type === "snapshot") as unknown as SeatSnapshot[];
  }

  latest(): SeatSnapshot {
    const all = this.snapshots();
    return all[all.length - 1]!;
  }

  until(done: () => boolean, what: string, ms = 10_000): Promise<void> {
    if (done()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
      const check = () => {
        if (done()) {
          clearTimeout(timer);
          resolve();
        } else this.waiters.push(check);
      };
      this.waiters.push(check);
    });
  }

  close(): void {
    this.socket.close();
  }
}

async function post(path: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`http://${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? "" : JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  assert.equal(res.status, 201, JSON.stringify(json));
  return json;
}

type Seats = { corp: string; runner: string; spectator: string };

/**
 * A Corp turn's last click, with `card` the only card in HQ; the Runner's
 * turn follows. The same seed gives the same card ids in both games, so the
 * card in HQ has the same id whatever it is.
 */
async function openGame(card: "snare" | "pad-campaign"): Promise<Seats> {
  const parent = await post("/matches", undefined);
  const debugToken = (parent.seats as { debug: string }).debug;
  const opened = await post("/scenarios", {
    debugToken,
    seed: SEED,
    scenario: {
      turn: "corp",
      start: "action",
      corp: {
        identity: "the-syndicate-profit-over-principle",
        // Enough to pay for Snare! (4) if the Corp wanted to; how the Corp
        // came by them is not what this test is about.
        credits: 10,
        clicks: 1,
        hand: [card],
        deck: ["hedge-fund", "hedge-fund", "hedge-fund"],
      },
      runner: {
        identity: "the-catalyst-convention-breaker",
        credits: 5,
        hand: ["sure-gamble", "sure-gamble", "sure-gamble"],
        deck: ["sure-gamble", "sure-gamble", "sure-gamble"],
      },
    },
  });
  return opened.seats as Seats;
}

type Seat = "corp" | "runner";

interface Played {
  /** Every snapshot the spectator's socket received, from connecting on. */
  spectatorAll: SeatSnapshot[];
  /** How many of those arrived before the Runner's run intent. */
  beforeRun: number;
  /** The Corp's legal intents right after the Runner accessed the card. */
  corpAfterAccess: LegalWire[];
}

/** The Runner's moves through the run: no jack out and no trash. */
const RUNNER_RUN_STEPS = ["continue_run", "pass_window", "access_card", "finish_access", "finish_breach"];
const CORP_TURN_STEPS = ["pass_window", "end_turn", "discard_to_hand_size"];

function viewRun(snap: SeatSnapshot): unknown {
  return (snap.view as { run?: unknown }).run ?? null;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

/**
 * Play one game through the host's sockets: the Corp installs its card in a
 * new remote server and ends its turn; the Runner runs that server, accesses
 * the card, and leaves it. When the Corp is offered Snare!'s payment, it
 * declines. Each seat sends only an intent from its own legal list.
 */
async function play(card: "snare" | "pad-campaign"): Promise<Played> {
  const seats = await openGame(card);
  const spectator = await Client.open(seats.spectator);
  const corp = await Client.open(seats.corp);
  const runner = await Client.open(seats.runner);
  const clients = { corp, runner };
  const used = new Map<string, number>();

  const send = async (seat: Seat, entry: LegalWire): Promise<void> => {
    // The same move gets the same intent id in both games.
    const key = `${seat}:${entry.intent.type}`;
    const n = (used.get(key) ?? 0) + 1;
    used.set(key, n);
    const client = clients[seat];
    const before = client.messages.length;
    const seen = { corp: corp.snapshots().length, runner: runner.snapshots().length };
    client.socket.send(JSON.stringify({ type: "intent", intentId: `${key}:${n}`, intent: entry.intent as Intent }));
    await client.until(
      () => client.messages.slice(before).some((m) => m.type === "snapshot" || m.type === "error"),
      `the host's answer to ${key}`,
    );
    const error = client.messages.slice(before).find((m) => m.type === "error");
    assert.equal(error, undefined, `the host refused ${key}: ${JSON.stringify(error)}`);
    // Each accepted intent reaches both seats; wait for the other seat's copy.
    for (const other of ["corp", "runner"] as const) {
      const c = clients[other];
      await c.until(() => c.snapshots().length > seen[other], `${other}'s snapshot after ${key}`);
    }
  };

  const offered = (seat: Seat, types: readonly string[]): LegalWire | undefined =>
    clients[seat].latest().legal.find((entry) => types.includes(entry.intent.type));

  // The Corp's last click installs the card; then both pass to the Runner's action.
  const install = corp
    .latest()
    .legal.find((e) => e.intent.type === "basic_install" && JSON.stringify(e.intent).includes("new_remote"));
  assert.ok(install, "the Corp may install its card in a new remote server");
  await send("corp", install);
  const isRun = (e: LegalWire) =>
    e.intent.type === "basic_run" && (e.intent as { serverId?: string }).serverId === "remote-1";
  for (let i = 0; i < 40 && !runner.latest().legal.some(isRun); i += 1) {
    const corpStep = offered("corp", CORP_TURN_STEPS);
    const runnerStep = offered("runner", ["pass_window"]);
    assert.ok(corpStep ?? runnerStep, "stuck before the Runner's action");
    await send(corpStep ? "corp" : "runner", (corpStep ?? runnerStep)!);
  }
  const run = runner.latest().legal.find(isRun);
  assert.ok(run, "the Runner may run remote 1");

  await settle();
  const beforeRun = spectator.snapshots().length;
  await send("runner", run);

  let corpAfterAccess: LegalWire[] = [];
  for (let i = 0; i < 60 && viewRun(runner.latest()) !== null; i += 1) {
    // The Corp answers Snare!'s offer, when it has one, before the Runner moves on.
    const decline = corp.latest().legal.find((e) => e.intent.type === "choose_option" && /decline/i.test(e.label));
    if (decline) {
      await send("corp", decline);
      continue;
    }
    const runnerStep = offered("runner", RUNNER_RUN_STEPS);
    const corpStep = offered("corp", ["pass_window"]);
    assert.ok(runnerStep ?? corpStep, "stuck during the run");
    await send(runnerStep ? "runner" : "corp", (runnerStep ?? corpStep)!);
    if (runnerStep?.intent.type === "access_card") corpAfterAccess = corp.latest().legal;
  }
  assert.equal(viewRun(runner.latest()), null, "the run ended");
  // Nothing more is sent; let the spectator's socket drain.
  await settle();
  const spectatorAll = spectator.snapshots();
  for (const client of [spectator, corp, runner]) client.close();
  return { spectatorAll, beforeRun, corpAfterAccess };
}

/**
 * A ref is an opaque token the host keys with a secret drawn per match
 * (engine `keySeatRefs`), so two matches name the same card differently.
 * Name each ref by the order it first reaches this spectator instead; a
 * spectator watching one match sees only that order.
 */
function canonical(snaps: readonly SeatSnapshot[]): unknown[] {
  const names = new Map<string, string>();
  const rename = (value: unknown): unknown => {
    if (typeof value === "string") {
      return value.replace(/obj[0-9a-f]{16}/g, (ref) => {
        if (!names.has(ref)) names.set(ref, `ref#${names.size + 1}`);
        return names.get(ref)!;
      });
    }
    if (Array.isArray(value)) return value.map(rename);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [rename(k) as string, rename(v)]));
    }
    return value;
  };
  return snaps.map(rename);
}

/** The JSON paths where `a` and `b` differ, at most `max` of them. */
function differences(a: unknown, b: unknown, path = "$", out: string[] = [], max = 8): string[] {
  if (out.length >= max) return out;
  if (JSON.stringify(a) === JSON.stringify(b)) return out;
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
      differences((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`, out, max);
    }
    return out;
  }
  out.push(`${path}: Snare! game ${JSON.stringify(a)} / PAD Campaign game ${JSON.stringify(b)}`);
  return out;
}

let games: Promise<{ snare: Played; pad: Played }> | undefined;
/** Both games, played once for every test in this file, one after the other. */
function bothGames(): Promise<{ snare: Played; pad: Played }> {
  games ??= (async () => ({ snare: await play("snare"), pad: await play("pad-campaign") }))();
  return games;
}

/** The spectator's snapshots from the Runner's run intent to the end of the run, refs renamed. */
function duringRun(game: Played): unknown[] {
  return canonical(game.spectatorAll).slice(game.beforeRun);
}

test("control: the Corp is asked whether to pay 4 credits for an accessed Snare!, and is not asked for PAD Campaign (Snare! printed text, CR 7.1.2)", async () => {
  const { snare, pad } = await bothGames();
  const labels = snare.corpAfterAccess.map((entry) => entry.label);
  assert.ok(
    labels.some((label) => /Snare!/.test(label) && /4/.test(label)),
    `the Corp is offered to pay for Snare!: ${labels.join(" | ")}`,
  );
  assert.ok(
    labels.some((label) => /decline/i.test(label)),
    `the Corp may decline: ${labels.join(" | ")}`,
  );
  assert.equal(
    pad.corpAfterAccess.some((entry) => entry.intent.type === "choose_option"),
    false,
    "PAD Campaign has no access ability",
  );
  // Both runs ended for the spectator too.
  for (const game of [snare, pad]) {
    assert.equal(viewRun(game.spectatorAll.at(-1)!), null);
  }
});

test("a spectator receives as many snapshot messages during the run whether the accessed facedown card is Snare! (declined) or PAD Campaign (CR 10.2.2a, 10.2.2b, 10.2.3a)", async () => {
  const { snare, pad } = await bothGames();
  const a = duringRun(snare);
  const b = duringRun(pad);
  assert.equal(
    a.length,
    b.length,
    `spectator snapshot messages from the run's start to its end: Snare! game ${a.length}, PAD Campaign game ${b.length}`,
  );
});

test("a spectator receives the same snapshot content during the run whether the accessed facedown card is Snare! (declined) or PAD Campaign (CR 7.1.2, 10.2.2a, 10.2.2b, 10.2.3a)", async () => {
  const { snare, pad } = await bothGames();
  const a = duringRun(snare);
  const b = duringRun(pad);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = differences(a[i], b[i]);
    assert.deepEqual(diff, [], `spectator message ${i + 1} of the run differs`);
  }
});
