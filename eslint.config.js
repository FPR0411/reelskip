import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import prettier from "eslint-config-prettier/flat";
import globals from "globals";

export default defineConfig([
  globalIgnores([
    "**/node_modules/**",
    ".tmp/**",
    ".models/**",
    ".runtime/**",
    ".venv/**",
    "**/__pycache__/**",
    "data/**",
    "runs/**",
    "dist/**",
    "coverage/**",
    "extension/asr/vendor/**",
    "prompt/data/**",
    "prompt/runs/**",
  ]),
  prettier,
  {
    name: "reelskip/javascript",
    files: ["**/*.{js,cjs,mjs}"],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: "latest",
    },
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
    rules: {
      curly: ["error", "all"],
      eqeqeq: ["error", "always"],
      "no-var": "error",
      "one-var": ["error", "never"],
      "prefer-const": "error",
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }],
    },
  },
  {
    name: "reelskip/node",
    files: [
      "eslint.config.js",
      "scripts/**/*.{js,cjs,mjs}",
      "tests/**/*.{js,cjs,mjs}",
      "server/*.{js,cjs,mjs}",
      "prompt/**/*.{js,cjs,mjs}",
    ],
    languageOptions: {
      globals: globals.node,
    },
  },
  {
    name: "reelskip/prompt-lab-browser",
    files: ["prompt/ui/*.js"],
    languageOptions: {
      globals: { ...globals.browser, process: "off", Buffer: "off", global: "off" },
    },
  },
  {
    name: "reelskip/prompt-browser-e2e",
    files: ["prompt/tests/browser-e2e.mjs"],
    languageOptions: {
      globals: { document: "readonly", innerWidth: "readonly" },
    },
  },
  {
    name: "reelskip/extension-worker",
    files: ["extension/background.js", "extension/lib/**/*.js"],
    languageOptions: {
      globals: { ...globals.worker, chrome: "readonly" },
    },
  },
  {
    name: "reelskip/browser",
    files: [
      "extension/content.js",
      "extension/content-controller.js",
      "extension/player-core.js",
      "extension/timeline.js",
      "extension/danmaku.js",
      "extension/options.js",
      "extension/popup.js",
      "extension/popup-view.js",
      "extension/player-panel.js",
      "extension/player-assets.js",
      "extension/offscreen.js",
      "extension/asr/engine.js",
      "extension/asr/pool.js",
      "extension/asr/cues.js",
      "server/site/stats.js",
      "server/site/assets/navigation.js",
    ],
    languageOptions: {
      globals: { ...globals.browser, chrome: "readonly" },
    },
  },
  {
    files: ["extension/asr/worker.js"],
    languageOptions: { globals: globals.worker },
  },
  {
    name: "reelskip/classic-scripts",
    files: [
      "extension/content.js",
      "extension/content-controller.js",
      "extension/player-core.js",
      "extension/timeline.js",
      "extension/danmaku.js",
      "extension/popup-view.js",
      "extension/player-panel.js",
      "extension/player-assets.js",
      "server/site/stats.js",
      "server/site/assets/navigation.js",
    ],
    languageOptions: { sourceType: "script" },
  },
]);
