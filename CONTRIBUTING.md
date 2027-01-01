# Contributing to CubeCat

Thanks for helping build the open pivot grid. Humans and AI agents are
both first-class contributors here.

## Setup (2 minutes)

```bash
git clone <repo> && cd cubecat
npm install
npm run verify   # build + test + bench; all green means you're ready
```

Node ≥ 20. No other tooling required.

## Picking work

- `docs/ROADMAP.md` is the parity matrix vs Excel / DevExpress / AG Grid.
  Anything marked ❌ or 🚧 is fair game; comment on the issue first for
  large pieces.
- Issues labeled `good first issue` are scoped to one sitting.
- AI agents: read `AGENTS.md` first — it lists invariants and commands.

## Pull requests

1. Branch from `main`, keep PRs focused (one feature/fix).
2. `npm run verify` green. Kernel changes need a test; performance
   changes need before/after `npm run bench` numbers in the PR body.
3. Update `CHANGELOG.md` under *Unreleased*.
4. Spec changes update `schemas/pivot-spec.schema.json` in the same PR.
5. Conventional-commit style titles: `feat(core): …`, `fix(react): …`,
   `perf(core): …`, `docs: …`.

## Design principles

- **Spec first.** New capability = new PivotSpec surface + kernel support
  + validation + schema, then UI. Never UI-only state.
- **Memory is a feature.** Retained bytes are reported by
  `table.memoryBytes()`; regressions need justification.
- **Excel semantics by default** (blank ≠ 0, grand totals, show-as
  wording), DevExpress performance as the bar, then surpass both.
- **No dependencies in core.** React package peers only.

## Code of conduct

Be kind. See `CODE_OF_CONDUCT.md`.
