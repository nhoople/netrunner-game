import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { ESLint } from "eslint";

// Lints a snippet in place of a client file's text, with the repo's own
// eslint.config.js, so these tests fail if the Solid or promise rules stop
// applying. The path is a file on disk, because the rules that need types
// refuse a file no tsconfig.json includes.
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

async function lintClient(code: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: repoRoot });
  const [result] = await eslint.lintText(code, { filePath: "client/src/app.tsx" });
  return result!.messages.map((message) => message.ruleId ?? message.message);
}

describe("client lint", () => {
  it("fails a component that destructures its props, because Solid props lose reactivity", async () => {
    const rules = await lintClient(
      ["export function Credits({ count }: { count: number }) {", "  return <span>{count}</span>;", "}", ""].join("\n"),
    );
    assert.deepEqual(rules, ["solid/no-destructure"]);
  });

  it("passes the same component when it reads props.count", async () => {
    const rules = await lintClient(
      ["export function Credits(props: { count: number }) {", "  return <span>{props.count}</span>;", "}", ""].join(
        "\n",
      ),
    );
    assert.deepEqual(rules, []);
  });

  it("fails a promise nobody waits for, and one tested as if it were its answer", async () => {
    const rules = await lintClient(
      [
        "const load = async (): Promise<boolean> => true;",
        "export function start(): string {",
        "  load();",
        '  return load() ? "yes" : "no";',
        "}",
        "",
      ].join("\n"),
    );
    assert.deepEqual(rules, ["@typescript-eslint/no-floating-promises", "@typescript-eslint/no-misused-promises"]);
  });
});
