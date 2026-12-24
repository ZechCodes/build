// The SPA's only lint rule for its source: cyclomatic complexity, capped at 10
// per function (CLAUDE.md "Complexity gates"). No preset, no plugins — style is
// not the point; a function nobody can hold in their head is. The tests get one
// rule of their own, for a wait that silently never waits.
export default [
  {
    files: ["src/**/*.js"],
    languageOptions: { ecmaVersion: 2024, sourceType: "module" },
    rules: { complexity: ["error", 10] },
  },
  {
    files: ["test/**/*.{js,mjs}"],
    languageOptions: { ecmaVersion: 2025, sourceType: "module" },
    linterOptions: { reportUnusedDisableDirectives: "off" },
    rules: { "no-restricted-syntax": ["error", {
      selector: "CallExpression[callee.property.name='waitForFunction'] > :function[async=true]",
      message: "waitForFunction takes an async predicate's promise as truthy and never waits: use waitForAsync (test/browser/asyncPageWait.mjs).",
    }] },
  },
];
