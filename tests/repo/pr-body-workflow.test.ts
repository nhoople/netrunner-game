/**
 * The `PR body` workflow (.github/workflows/pr-body.yml) reads the PR's body
 * from the GitHub API when it runs, not from the event that started it. The
 * event holds the body as it was then, so re-running a failed run after
 * fixing the body used to check the old text (TL-slice-check). It still runs
 * the base branch's copy of itself and checks out no PR code.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workflow = readFileSync(".github/workflows/pr-body.yml", "utf8");

test("the PR body check reads today's body from the API, so a re-run after a body fix checks the fixed body", () => {
  assert.match(
    workflow,
    /gh api "repos\/\$GITHUB_REPOSITORY\/pulls\/\$PR" --jq '\.body \/\/ ""' > "\$RUNNER_TEMP\/body-raw\.md"/,
  );
  assert.match(workflow, /< "\$RUNNER_TEMP\/body-raw\.md"/);
  assert.doesNotMatch(workflow, /github\.event\.pull_request\.body/);
});

test("the PR body check runs the base branch's copy of itself and checks out no PR code", () => {
  assert.match(workflow, /^ {2}pull_request_target:$/m);
  assert.doesNotMatch(workflow, /^ {2}pull_request:$/m);
  assert.doesNotMatch(workflow, /actions\/checkout@/);
  assert.doesNotMatch(workflow, /pull_request\.(head|merge_commit)|github\.head_ref|refs\/pull\//);
});
