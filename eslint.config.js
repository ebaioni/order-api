// ESLint flat config. Prettier owns formatting; ESLint only checks code quality.
import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import globals from "globals";

export default [
  js.configs.recommended,
  // Turns off every rule that would fight Prettier's formatting.
  prettier,
  {
    files: ["**/*.js"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: globals.node,
    },
    // Readability rules on top of the recommended set. They come after
    // `prettier` on purpose: it switches `curly` off, but `curly: all` is safe
    // with Prettier (only the multi-line/multi-or-nest variants conflict).
    rules: {
      curly: ["error", "all"], // every if/else body in braces
      "no-nested-ternary": "error", // if/else instead of a ? b : c ? d : e
      eqeqeq: ["error", "always"],
      "prefer-const": "error",
      "no-var": "error",
      "object-shorthand": "error",
      "no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
];
