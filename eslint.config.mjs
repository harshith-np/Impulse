import js from "@eslint/js";
import globals from "globals";
import react from "eslint-plugin-react";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    // App.jsx is the upstream 25k-line frontend, kept byte-identical to its source; it is not
    // linted here so that upgrades stay a plain file replacement.
    ignores: ["**/node_modules/**", "**/dist/**", "web/src/App.jsx", "e2e/playwright-report/**", "e2e/test-results/**"],
  },
  js.configs.recommended,

  // Backend and end-to-end tests: TypeScript on Node.
  {
    files: ["server/**/*.ts", "e2e/**/*.ts"],
    extends: [...tseslint.configs.recommended],
    languageOptions: { globals: globals.node },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      // The domain layer deliberately passes untyped JSON records from the frontend through.
      "@typescript-eslint/no-explicit-any": "off",
    },
  },

  // Frontend code we own: the storage bridge, entry point and auth screens.
  {
    files: ["web/**/*.{js,jsx}"],
    plugins: { react, "react-hooks": reactHooks },
    languageOptions: {
      globals: globals.browser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    settings: { react: { version: "detect" } },
    rules: {
      "react/jsx-uses-vars": "error",
      "react/jsx-key": "error",
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrors: "none" }],
    },
  },
  { files: ["web/vite.config.js", "*.mjs"], languageOptions: { globals: globals.node } },
);
