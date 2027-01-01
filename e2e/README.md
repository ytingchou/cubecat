# Integration tests (jsdom — not real-browser E2E)

These are **jsdom integration tests**, not true end-to-end tests in a
real browser. They render the real React components
(`PivotGrid`, `CanvasPivotGrid`, `PivotDesigner`, `PivotSlicers`,
`PrefilterDialog`) with `react-dom/client` + `act()`, dispatch real DOM
events (clicks, keydowns, checkbox toggles, HTML5 drag-and-drop with a
`dataTransfer` mock), and assert on the resulting DOM and on the
`PivotSpec` / filter callbacks a host app would receive. Export
functions (`exportCsv` / `exportTsv` / `exportXlsx`) are checked for
content and ZIP magic bytes.

Run them with:

```bash
npm run test:e2e
```

They use their own config (`e2e/vitest.config.ts`, jsdom environment,
`@cubecat/core` aliased to source) so the root `npm test` stays
node-only. The only added devDependency is `jsdom`; there is no
@testing-library — `e2e/helpers.tsx` holds the small render/event
helpers.

## Why not Playwright (yet)

Checked on the development machine: no system Chrome/Chromium on
`PATH`, and the `playwright` package is not installed (a Playwright
browser build does exist in `~/.cache/ms-playwright`, but without the
driver package and a served app it cannot be driven). Adding
Playwright properly means a new devDependency, a browser download in
CI (~150 MB), version coupling between the package and the cached
browser revision, and a harness app to serve (the Next.js example or a
dedicated fixture page). That cost was not justified for the
interaction coverage needed now, which jsdom covers deterministically
and fast.

## What jsdom cannot verify

- Real layout, scrolling/virtualization behaviour, and paint output.
  `CanvasPivotGrid` is tested with a recording 2d-context stub
  (asserts `fillText` labels/values, not pixels).
- Real HTML5 drag-and-drop (native drag image, `dragover` throttling,
  drop outside the window) — only the event/dataTransfer contract.
- Clipboard, focus visibility, and browser-specific keyboard behaviour.
- Performance at 300 MB scale — that stays with `npm run bench` and
  manual browser checks.

## Upgrading to Playwright

1. `npm install -D @playwright/test` and
   `npx playwright install chromium` (pin the version so CI downloads
   the matching browser revision; locally, `launchOptions.executablePath`
   can point at an existing `~/.cache/ms-playwright` build).
2. Serve a harness page: reuse `examples/nextjs` (its PivotDemo wires
   grid + designer + slicers) via Playwright's `webServer`, or add a
   minimal Vite fixture under `e2e/harness/` that mounts the same
   components with the fixture data from `e2e/helpers.tsx`.
3. Port the interaction cases one-to-one — they were written against
   user-visible labels/roles (`Filter region`, `Sort by region`,
   `role="alert"`, member buttons) so they map directly to
   `page.getByRole` / `getByLabel` locators. Keep the jsdom suite for
   fast feedback; let Playwright own layout/scroll/canvas-pixel checks.
