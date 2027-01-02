# Real-browser E2E (Playwright)

True end-to-end tests in headless Chromium against the Next.js
example app (the same app deployed to GitHub Pages), complementing
the jsdom integration tests in `../e2e/`.

```bash
npx playwright install chromium   # first run only (~200 MB)
npm run test:e2e:browser
```

The config's `webServer` builds the workspace packages, builds
`examples/nextjs`, and serves it on http://127.0.0.1:3100.

Coverage: page load with zero console errors, HTML5 drag-and-drop
field placement, slicer toggle/clear, DOM header sorting, header
filter member checklist, in-cell editor validation, projection
subset/late-fetch merge, CSV export download.

Environment note (2027-01-02): on the development VM the full
Chrome-for-Testing download repeatedly died mid-transfer through
the egress proxy ("server closed connection" at ~90%); the
headless-shell build was fetched with resumable `curl -C -` and
unpacked into `~/.cache/ms-playwright/chromium_headless_shell-1260`,
which is what Playwright launches headless by default. On a normal
network `npx playwright install chromium` just works; CI should
cache `~/.cache/ms-playwright` keyed on the Playwright version.
