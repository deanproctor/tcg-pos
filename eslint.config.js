import js from "@eslint/js";
import globals from "globals";

/** @type {import("eslint").Linter.Config[]} */
export default [
  // ── Base recommended rules ──────────────────────────────────────────
  js.configs.recommended,

  // ── Extension source files ──────────────────────────────────────────
  {
    files: ["src/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        // Standard browser APIs (fetch, document, navigator, window, …)
        ...globals.browser,
        // Chrome extension APIs (chrome.*, browser.*)
        ...globals.webextensions,
      },
    },
    rules: {
      // ── Style / clarity ──────────────────────────────────────────────
      // "use strict" is redundant in ES modules; flag it.
      "strict": ["warn", "never"],

      // Catch variables that were declared but never read.
      "no-unused-vars": ["warn", {
        "vars": "all",
        "args": "after-used",
        // Ignore variables whose names start with _ (intentional no-ops).
        "varsIgnorePattern": "^_",
        "argsIgnorePattern": "^_",
        // Ignore rest siblings: const { used, ...rest } = obj
        "ignoreRestSiblings": true,
      }],

      // Allow console.warn and console.error (used for operational logging);
      // flag console.log which tends to be debugging noise.
      "no-console": ["warn", { "allow": ["warn", "error"] }],

      // ── Safety ───────────────────────────────────────────────────────
      // Disallow == / != in favour of === / !==
      "eqeqeq": ["error", "smart"],

      // Disallow fall-through in switch cases unless explicitly noted.
      "no-fallthrough": "error",

      // Disallow duplicate case labels.
      "no-duplicate-case": "error",

      // Catch common async mistakes.
      "no-async-promise-executor": "error",
      "no-await-in-loop": "warn",

      // Disable require-atomic-updates: it is designed for multi-threaded environments
      // (Node.js Worker Threads, etc.).  The browser's single-threaded event loop makes
      // these "race conditions" impossible — there is no preemption between awaits.
      "require-atomic-updates": "off",
    },
  },

  // ── Classic MV3 content scripts (non-module script context) ─────────
  {
    files: ["src/content/**/*.js"],
    languageOptions: {
      sourceType: "script",
    },
    rules: {
      "strict": ["warn", "function"],
    },
  },

  // ── Config and tooling scripts (Node context) ───────────────────────
  {
    files: ["eslint.config.js", "scripts/**/*.js"],
    languageOptions: {
      sourceType: "module",
      globals: { ...globals.node },
    },
  },

  // ── Ignore generated output, test tooling, and node_modules ────────
  {
    ignores: [
      "node_modules/",
      "tests/",          // Python files — ESLint doesn't parse them
    ],
  },
];
