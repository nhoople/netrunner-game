/** Types for scripts/check-release-tags.mjs, the release tag check. */

/** Tag → the commit it points at, for tags off master before the check. */
export declare const KNOWN_OFF_MASTER: Record<string, string>;

/**
 * Each `v*` tag in the repository at `cwd` whose commit `branch` does not
 * contain, other than a `known` tag still at its recorded commit.
 */
export declare function tagsOffBranch(
  cwd: string,
  branch: string,
  known?: Record<string, string>,
): Array<{ tag: string; commit: string }>;
