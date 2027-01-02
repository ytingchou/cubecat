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

## Playwright (real browser)

Real-browser coverage now lives in `../e2e-playwright/`
(`npm run test:e2e:browser`, headless Chromium against the Next.js
example). These jsdom tests remain the fast, deterministic layer;
Playwright covers real layout, native drag-and-drop events,
downloads, and console-error freedom. See
`../e2e-playwright/README.md` for setup and the browser-download
workaround used on the development VM.

## What jsdom cannot verify

- Real layout, scrolling/virtualization behaviour, and paint output.
  `CanvasPivotGrid` is tested with a recording 2d-context stub
  (asserts `fillText` labels/values, not pixels).
- Real HTML5 drag-and-drop (native drag image, `dragover` throttling,
  drop outside the window) — only the event/dataTransfer contract.
- Clipboard, focus visibility, and browser-specific keyboard behaviour.
- Performance at 300 MB scale — that stays with `npm run bench` and
  manual browser checks.
