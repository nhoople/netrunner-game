import eslint from "@eslint/js";
import { defineConfig } from "eslint/config";
import solid from "eslint-plugin-solid/configs/typescript";
import prettierConfig from "eslint-config-prettier";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig(
  {
    // deps/ and vendor/ are local checkouts of other repos; public/play/ and
    // dist/ are build output; data/ holds match files; test-results/ and
    // playwright-report/ are Playwright output.
    ignores: [
      "deps/**",
      "vendor/**",
      "node_modules/**",
      "dist/**",
      "public/play/**",
      "data/**",
      "test-results/**",
      "playwright-report/**",
    ],
  },
  eslint.configs.recommended,
  tseslint.configs.recommended,
  {
    // Server, scripts, tests and Playwright tests run in Node.
    files: ["src/**/*.ts", "tests/**/*.ts", "scripts/**/*.{ts,mjs}", "*.{js,mjs,ts}", "client/vite.config.ts"],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    // The product client runs in the browser and is written in SolidJS.
    files: ["client/src/**/*.{ts,tsx}"],
    ...solid,
    languageOptions: {
      ...solid.languageOptions,
      globals: { ...globals.browser },
    },
  },
  {
    // Rules that need types. A file no tsconfig.json beside or above it
    // includes is listed in allowDefaultProject; an unlisted one fails lint.
    // typescript-eslint allows 8 such files and its error says so past that.
    files: ["**/*.{ts,tsx}", "scripts/**/*.mjs"],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ["playwright.config.ts", "client/vite.config.ts", "scripts/*.mjs"],
          defaultProject: "tsconfig.json",
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": [
        "error",
        {
          // node:test returns a promise from each of these, and the runner
          // itself waits for it.
          allowForKnownSafeCalls: [
            {
              from: "package",
              package: "node:test",
              name: ["describe", "it", "suite", "test", "only", "skip", "todo"],
            },
          ],
        },
      ],
      "@typescript-eslint/no-misused-promises": "error",
    },
  },
  // Last: turn off the stylistic rules Prettier owns, so the two never disagree.
  prettierConfig,
);
