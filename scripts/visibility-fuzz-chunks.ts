/**
 * The full visibility fuzz split into CI jobs (TL-test-speed). Each job of
 * `.github/workflows/visibility-fuzz.yml` plays one format and a run of
 * seeds and writes `--json`; `npm run fuzz:visibility -- --merge <dir>`
 * reads them back as one run, the same as playing them all in one job.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { FUZZ_FORMATS, leakKey, type FuzzFormat, type LeakExample } from "../src/visibility/visibility-fuzz.js";

/** One match of a chunk, as `--json` writes it: its leaks counted, not listed. */
export interface ChunkResult {
  format: FuzzFormat;
  seed: number;
  steps: number;
  rejected: number;
  ended: "done" | "budget" | "no_legal_action" | "crash";
  detail?: string;
  leaks: number;
  /** Titles of the cards it installed, and rezzed (PlayResult). */
  installed: string[];
  rezzed: string[];
  /** Keys of the card abilities that resolved (PlayResult). */
  fired: string[];
}

/** What `--json` writes. */
export interface Chunk {
  steps: number;
  results: ChunkResult[];
  leaks: LeakExample[];
  ms: number;
}

export interface MergedRun {
  results: ChunkResult[];
  /** Each leak key once, with the first match that found it in the order one run plays them. */
  leaks: Map<string, LeakExample>;
  /** The longest chunk, since the jobs run side by side. */
  ms: number;
}

/** The order one run plays matches in: format as FUZZ_FORMATS lists them, then seed. */
function order(a: { format: FuzzFormat; seed: number }, b: { format: FuzzFormat; seed: number }): number {
  return FUZZ_FORMATS.indexOf(a.format) - FUZZ_FORMATS.indexOf(b.format) || a.seed - b.seed;
}

export function mergeChunks(chunks: readonly Chunk[]): MergedRun {
  const results = chunks.flatMap((chunk) => chunk.results).sort(order);
  const seen = new Set<string>();
  for (const result of results) {
    const key = `${result.format}#${result.seed}`;
    if (seen.has(key)) throw new Error(`${key} was played by two chunks`);
    seen.add(key);
  }
  const leaks = new Map<string, LeakExample>();
  for (const leak of chunks.flatMap((chunk) => chunk.leaks).sort(order)) {
    const key = leakKey(leak);
    if (!leaks.has(key)) leaks.set(key, leak);
  }
  return { results, leaks, ms: Math.max(0, ...chunks.map((chunk) => chunk.ms)) };
}

/**
 * The matches the chunks were meant to play and did not, or the chunks that
 * played another step budget. Empty when together they are the default run.
 */
export function missingFrom(
  chunks: readonly Chunk[],
  formats: readonly FuzzFormat[],
  seeds: readonly number[],
  steps: number,
): string[] {
  const problems = chunks
    .filter((chunk) => chunk.steps !== steps)
    .map((chunk) => `a chunk played ${chunk.steps} steps`);
  const played = new Set(chunks.flatMap((chunk) => chunk.results.map((r) => `${r.format}#${r.seed}`)));
  for (const format of formats)
    for (const seed of seeds) if (!played.has(`${format}#${seed}`)) problems.push(`${format}#${seed} not played`);
  return problems;
}

export function readChunks(dir: string): Chunk[] {
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".json"));
  if (files.length === 0) throw new Error(`no chunk files in ${dir}`);
  return files.map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as Chunk);
}

/** The cards a run installed and rezzed, each title once, sorted, per format and in all. */
export interface CardsSeen {
  installed: string[];
  rezzed: string[];
}

export function cardsSeen(results: readonly Pick<ChunkResult, "installed" | "rezzed">[]): CardsSeen {
  // A chunk file written before the lists existed has neither.
  const installed = new Set(results.flatMap((r) => r.installed ?? []));
  const rezzed = new Set(results.flatMap((r) => r.rezzed ?? []));
  return { installed: [...installed].sort(), rezzed: [...rezzed].sort() };
}

/** Each ability key a run fired once, sorted. */
export function abilitiesFired(results: readonly Pick<ChunkResult, "fired">[]): string[] {
  // A chunk file written before the list existed has none.
  return [...new Set(results.flatMap((r) => r.fired ?? []))].sort();
}

/** The fuzz summary's abilities section, as Markdown: how many abilities each format fired, then the keys. */
export function abilitiesSummary(results: readonly ChunkResult[]): string {
  const lines = ["## Card abilities the fuzz fired", "", "| Format | Abilities fired |", "|---|---|"];
  for (const format of FUZZ_FORMATS) {
    const played = results.filter((r) => r.format === format);
    if (played.length > 0) lines.push(`| ${format} | ${abilitiesFired(played).length} |`);
  }
  const all = abilitiesFired(results);
  lines.push(`| all | ${all.length} |`, "");
  lines.push(`Fired (${all.length}, \`card-id#n\` by the ability's index on the card): ${all.join(", ")}`, "");
  return `${lines.join("\n")}\n`;
}

/** The fuzz summary's cards section, as Markdown: how many cards each format installed and rezzed, then the lists. */
export function cardsSummary(results: readonly ChunkResult[]): string {
  const lines = [
    "## Cards the fuzz installed (or hosted) and rezzed",
    "",
    "| Format | Installed or hosted | Rezzed |",
    "|---|---|---|",
  ];
  for (const format of FUZZ_FORMATS) {
    const seen = cardsSeen(results.filter((r) => r.format === format));
    if (seen.installed.length > 0) lines.push(`| ${format} | ${seen.installed.length} | ${seen.rezzed.length} |`);
  }
  const all = cardsSeen(results);
  lines.push(`| all | ${all.installed.length} | ${all.rezzed.length} |`, "");
  lines.push(`Installed or hosted (${all.installed.length}): ${all.installed.join(", ")}`, "");
  lines.push(`Rezzed (${all.rezzed.length}): ${all.rezzed.join(", ")}`, "");
  return `${lines.join("\n")}\n`;
}
