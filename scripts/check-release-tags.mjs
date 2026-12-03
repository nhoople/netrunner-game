/**
 * Release tags on master: every `v*` tag must point at a commit that master
 * contains. A tag on a pull request's branch head, not on the squash commit
 * that merged it, ships code master never reviewed or kept (engine v1.148.5
 * did, and leaked hidden ids). CI's `test` job runs this on every push, tag
 * and pull request. The game has no release tags yet; CI builds on `v*` tags,
 * so the check is in place before the first one.
 *
 *   node scripts/check-release-tags.mjs [--branch origin/master]
 *
 * Exits 1 and names each tag master does not contain. KNOWN_OFF_MASTER is
 * empty and stays so. The engine's scripts/check-release-tags.mjs
 * (engine #1116) is the model: the same rule and the same message.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Tag → the commit it points at, for tags off master before this check.
 * None: the game had no release tags when the check was added.
 */
export const KNOWN_OFF_MASTER = {};

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/**
 * Each `v*` tag in the repository at `cwd` whose commit `branch` does not
 * contain, other than a `known` tag still at its recorded commit, as
 * `{ tag, commit }`.
 */
export function tagsOffBranch(cwd, branch, known = KNOWN_OFF_MASTER) {
  git(cwd, "rev-parse", "--verify", "--quiet", `${branch}^{commit}`);
  const out = [];
  for (const line of git(
    cwd,
    "for-each-ref",
    "--format=%(refname:short) %(*objectname) %(objectname)",
    "refs/tags/v*",
  ).split("\n")) {
    if (!line) continue;
    // An annotated tag's commit is %(*objectname); a lightweight one's is
    // %(objectname), and its %(*objectname) is empty.
    const [tag, ...ids] = line.split(" ").filter(Boolean);
    const commit = ids[0];
    if (known[tag] === commit) continue;
    try {
      git(cwd, "merge-base", "--is-ancestor", commit, branch);
    } catch {
      out.push({ tag, commit });
    }
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--branch");
  const branch = at >= 0 ? process.argv[at + 1] : "origin/master";
  const off = tagsOffBranch(process.cwd(), branch);
  const tags = git(process.cwd(), "tag", "--list", "v*").split("\n").filter(Boolean).length;
  if (off.length > 0) {
    console.error(`Release tag(s) not on ${branch}:`);
    for (const { tag, commit } of off) console.error(`  ${tag} -> ${commit.slice(0, 12)}`);
    console.error(
      "\nTag a release only on the squash commit that merged its pull request, " +
        "after the REST API shows it merged. Release tags are protected: the " +
        "release-tags ruleset blocks deleting or moving one, so a wrong tag stays. " +
        "Ask Nathaniel. If master has the same tree under another commit, list the " +
        "tag as known here and in the meta repo's .claude/skills/sync/off-branch-tags.txt " +
        "with that commit; otherwise tag the merge commit as the next patch version " +
        "(docs/git-hygiene.md in the meta repo).",
    );
    process.exit(1);
  }
  console.log(`${tags} release tags, all on ${branch} (or known since before this check).`);
}
