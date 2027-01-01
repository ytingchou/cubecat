// Minimal flat config; type-aware rules come from tsc strict mode.
export default [
  { ignores: ["**/dist/**", "node_modules/**", "examples/**"] },
  {
    files: ["packages/*/src/**/*.ts", "packages/*/src/**/*.tsx"],
    rules: {
      "no-console": "warn",
      eqeqeq: ["error", "always", { null: "ignore" }],
    },
  },
];
