/** Types for scripts/fresh-builds.mjs, the `prestart` build check. */

/** A step that is due: an npm script (or `install`) and why. */
export interface DueStep {
  script: "fetch-engine" | "install" | "build:engine" | "build:client";
  why: string;
}

/** The steps due in the game at `root`, in the order to run them. */
export declare function dueSteps(root?: string): DueStep[];
