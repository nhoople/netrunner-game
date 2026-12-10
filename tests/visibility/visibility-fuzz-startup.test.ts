/** The CI visibility fuzz in startup (see `ci-fuzz.ts`: one file per format, so they run in parallel). */
import { test } from "node:test";
import { checkCiFuzzFormat } from "./ci-fuzz.js";

test("seeded startup matches leak nothing the baseline does not list, and the baseline only shrinks", async () => {
  await checkCiFuzzFormat("startup");
});
