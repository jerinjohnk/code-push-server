// Flat-config equivalent of the former .eslintrc.json (ESLint 9+ dropped eslintrc).
const tsParser = require("@typescript-eslint/parser");

module.exports = [
  {
    files: ["**/*.ts"],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2022,
      sourceType: "module",
      parserOptions: {
        project: "./tsconfig.json",
      },
    },
    rules: {
      "no-var": "error",
      "prefer-const": "error",
      // caughtErrors: "none" was the default before ESLint 9.
      "no-unused-vars": ["error", { caughtErrors: "none" }],
      eqeqeq: "error",
      "no-eval": "error",
    },
  },
];
