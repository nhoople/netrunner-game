/**
 * The CI visibility fuzz, one format per test file, so `node --test` plays
 * the formats in parallel (TL-test-speed: 97 s in one file). Each file plays
 * its format's CI_FUZZ matches and checks them against the baseline's leaks
 * whose example is in that format. Together the files check what the one
 * run did: a leak the baseline does not list fails in the format that finds
 * it, and a listed leak no longer found fails in the format of its example.
 * The baseline only shrinks.
 */
import assert from "node:assert/strict";
import { CI_FUZZ, leakKey, readBaseline, runFuzz, type FuzzFormat } from "../../src/visibility/visibility-fuzz.js";

export async function checkCiFuzzFormat(format: FuzzFormat): Promise<void> {
  const baseline = readBaseline();
  assert.ok(CI_FUZZ.formats.includes(format), `${format} is not a CI_FUZZ format`);
  const run = await runFuzz([format], CI_FUZZ.seeds, CI_FUZZ.steps);
  const crashes = run.results.filter((result) => result.ended === "crash");
  assert.deepEqual(
    crashes.map((r) => `${r.format}#${r.seed}@${r.steps}: ${r.detail}`),
    [],
  );
  const found = new Set(run.leaks.keys());
  const recorded = new Set(baseline.leaks.map(leakKey));
  const mine = baseline.leaks.filter((leak) => leak.example.format === format).map(leakKey);
  const added = [...found]
    .filter((key) => !recorded.has(key))
    .map((key) => {
      const leak = run.leaks.get(key)!;
      return `${key} (${leak.format}#${leak.seed}@${leak.step} ${leak.card}: ${JSON.stringify(leak.value)})`;
    });
  const gone = mine.filter((key) => !found.has(key));
  assert.deepEqual(added, [], "new visibility leaks");
  assert.deepEqual(gone, [], "fixed leaks still in tests/baselines/visibility-leaks.json: remove them");
  const steps = run.results.reduce((sum, result) => sum + result.steps, 0);
  console.log(
    `visibility fuzz ${format}: ${run.results.length} matches, ${steps} steps, ${run.ms} ms, ${found.size} baselined leaks`,
  );
}
