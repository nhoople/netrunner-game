/**
 * The pinned data download (scripts/fetch-data.mjs, through
 * scripts/download.mjs): an answer that is wrong only for a moment (HTTP 5xx,
 * 429, a dropped connection) is asked for again, and any other error stops the
 * script at once. Each test runs the real script in a copied folder whose pins
 * name a server on this machine, so nothing reaches the internet.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPTS = fileURLToPath(new URL("../../scripts", import.meta.url));
const RULES = JSON.stringify({ rules: "x".repeat(2000) });
/** The tries scripts/download.mjs makes before it gives up. */
const TRIES = 5;

const work = mkdtempSync(join(tmpdir(), "fetch-data-"));
after(() => rmSync(work, { recursive: true, force: true }));

/** A cards archive shaped like GitHub's: one top folder holding data/. */
const ARCHIVE = (() => {
  const pool = join(work, "cards-1/data/rules/pool.json");
  mkdirSync(dirname(pool), { recursive: true });
  writeFileSync(pool, "{}");
  execFileSync("tar", ["-czf", join(work, "cards.tgz"), "-C", work, "cards-1"]);
  return readFileSync(join(work, "cards.tgz"));
})();

type Answer = (res: ServerResponse, body: Buffer) => void;

const status =
  (code: number): Answer =>
  (res) =>
    res.writeHead(code).end("not the file");
/** The connection drops before any answer. */
const dropped: Answer = (res) => res.destroy();
/** The connection drops after half of the file. */
const cutShort: Answer = (res, body) => {
  res.writeHead(200, { "content-length": body.length });
  res.write(body.subarray(0, body.length / 2), () => res.destroy());
};

interface Result {
  code: number;
  stderr: string;
  /** How many times each path was asked for. */
  asked: Record<string, number>;
  origin: string;
  root: string;
}

/**
 * Runs fetch-data.mjs against a server that gives `path` the listed answers
 * in turn, then the file. With `always`, it gives the last answer forever.
 */
async function fetchData(
  t: TestContext,
  path: "/data/index.json" | "/cards.tgz",
  answers: Answer[],
  always = false,
): Promise<Result> {
  const asked: Record<string, number> = {};
  const server = createServer((req, res) => {
    const url = req.url ?? "";
    const n = (asked[url] = (asked[url] ?? 0) + 1);
    const body = url === "/cards.tgz" ? ARCHIVE : Buffer.from(RULES);
    const answer = url === path ? (answers[n - 1] ?? (always ? answers.at(-1) : undefined)) : undefined;
    if (answer) answer(res, body);
    else res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const root = mkdtempSync(join(work, "game-"));
  cpSync(SCRIPTS, join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "data"));
  const pin = (name: string, value: object) => writeFileSync(join(root, "data", name), JSON.stringify(value));
  pin("cr-pin.json", { tag: "v1", rawBase: origin, files: ["data/index.json"] });
  pin("cards-pin.json", { tag: "v1", archiveUrl: `${origin}/cards.tgz`, required: ["rules/pool.json"] });

  const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      [join(root, "scripts/fetch-data.mjs")],
      { env: { ...process.env, DOWNLOAD_RETRY_WAIT_MS: "1" } },
      (error, _stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stderr }),
    );
  });
  return { code, stderr, asked, origin, root };
}

function assertFetched(result: Result): void {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(readFileSync(join(result.root, "vendor/cr-data/index.json"), "utf8"), RULES);
  assert.equal(readFileSync(join(result.root, "vendor/cards-data/rules/pool.json"), "utf8"), "{}");
}

for (const [what, answer] of [
  ["answers 503", status(503)],
  ["answers 429 (too many requests)", status(429)],
  ["drops the connection", dropped],
  ["drops the connection halfway through the file", cutShort],
] as const) {
  test(`a server that ${what} twice and then sends the rules file: the download succeeds`, async (t) => {
    const result = await fetchData(t, "/data/index.json", [answer, answer]);
    assertFetched(result);
    assert.deepEqual(result.asked, { "/data/index.json": 3, "/cards.tgz": 1 });
  });

  test(`a server that ${what} twice and then sends the cards archive: the download succeeds`, async (t) => {
    const result = await fetchData(t, "/cards.tgz", [answer, answer]);
    assertFetched(result);
    assert.deepEqual(result.asked, { "/data/index.json": 1, "/cards.tgz": 3 });
  });
}

for (const path of ["/data/index.json", "/cards.tgz"] as const) {
  test(`a wrong pin (404 for ${path}) is asked for once and fails, naming the status and the address`, async (t) => {
    const result = await fetchData(t, path, [status(404)], true);
    assert.equal(result.code, 1);
    assert.equal(result.asked[path], 1);
    assert.ok(result.stderr.includes(`Error: HTTP 404 for ${result.origin}${path}\n`), result.stderr);
  });

  test(`a server that always answers 503 for ${path} fails the download after ${TRIES} tries`, async (t) => {
    const result = await fetchData(t, path, [status(503)], true);
    assert.equal(result.code, 1);
    assert.equal(result.asked[path], TRIES);
    assert.ok(result.stderr.includes(`Error: HTTP 503 for ${result.origin}${path}\n`), result.stderr);
    // Each wait is twice the one before (the test's first wait is 1 ms).
    assert.deepEqual(
      [...result.stderr.matchAll(/again in ([\d.]+) s/g)].map((m) => Number(m[1])),
      [0.001, 0.002, 0.004, 0.008],
    );
  });
}

test("a server that always drops the connection fails the download after its tries", async (t) => {
  const result = await fetchData(t, "/data/index.json", [dropped], true);
  assert.equal(result.code, 1);
  assert.equal(result.asked["/data/index.json"], TRIES);
  assert.match(result.stderr, /fetch failed/);
});
