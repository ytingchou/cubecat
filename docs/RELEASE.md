# Release Process

Steps marked **(manual)** need a human with the relevant account —
automation cannot do them under current permissions.

## 1. Version bump

- Bump `version` in root `package.json` and every
  `packages/*/package.json`; update `@cubecat/*` peer ranges to match.
- Add a `CHANGELOG.md` entry: what changed, measured numbers,
  honest limitations. Never claim unmeasured performance.

## 2. Verify

```bash
npm run verify        # build + test + bench
cd examples/nextjs && npm run build
```

All tests green, bench numbers sane vs the previous release.

## 3. Push source

- Commit locally, then push the snapshot to `main` on
  `ytingchou/cubecat`. **(manual approval)** — each push needs the
  repository owner's approval card.
- `.github/workflows/ci.yml` cannot be pushed by the GitHub App
  (no workflows permission). **(manual, once)** paste it via the
  GitHub web UI; afterwards CI runs build/test/bench on Node 20/22.

## 4. Deploy the demo site (GitHub Pages)

```bash
cd examples/nextjs
CUBECAT_PAGES=1 npm run build   # static export to out/, basePath /cubecat
```

Push `out/` contents (including `.nojekyll`) to the `gh-pages`
branch. **(manual, once)** enable Pages in repo Settings → Pages →
Source: `gh-pages` branch. Live at
https://ytingchou.github.io/cubecat/ — allow ~1 minute for deploy,
then verify `/`, `/big-data/`, `/demos/` return 200. Internal links
must be relative (`big-data/`, not `/big-data`) under the basePath.

## 5. Publish to npm **(manual)**

Packages are publish-ready (`publishConfig.access: public`, files
allowlist, repository/homepage/license). Dry-run first:

```bash
for p in core react next arrow; do
  (cd packages/$p && npm publish --dry-run)
done
```

Real publish needs the owner's npm account login + 2FA, and the
`@cubecat` scope must be owned/created by that account. Publish in
dependency order: core → react → next → arrow. Confirm the project
name before first publish; renaming after is painful.

## 6. GitHub Release **(manual)**

Tag `vX.Y.Z` on the release commit and create a GitHub Release with
the CHANGELOG section as notes. The GitHub App path used for pushes
does not create tags/releases; do it in the web UI or with a
personal token.

## Checklist

- [x] Version + peer ranges bumped (1.0.0, 2027-01-02), CHANGELOG
      finalized, release notes drafted
      (docs/release-notes-v1.0.0.md)
- [x] `npm run verify` green, example build green
      (2027-01-02; also jsdom e2e 19, regression 22,
      Playwright browser e2e 7)
- [ ] Pushed to `main` (approval), remote head verified
- [ ] Pages redeployed and links spot-checked (200s)
- [ ] **Name confirmed (manual, owner)**: "CubeCat" / `@cubecat`
      scope is final — renaming after first publish is painful.
- [ ] **npm scope authorized (manual, owner)**: owner's npm account
      owns/creates the `@cubecat` scope, logged in with 2FA ready.
- [ ] **CI workflow pasted (manual, once, owner)**: paste
      `.github/workflows/ci.yml` via the GitHub web UI (the GitHub
      App has no workflows permission); confirm the first CI run
      is green on Node 20/22 before publishing.
- [x] npm dry-run clean for all four packages (2027-01-02;
      tarball contents checked: `dist` + README only, react
      also `src/styles.css`)
- [ ] Publish in dependency order **(manual, owner authorization)**:
      core -> react -> next -> arrow. Never publish a partial set;
      if a later package fails, fix and publish it before
      announcing — peer ranges require `^1.0.0` siblings.
- [ ] Post-publish verification in a clean environment:
      `mkdir /tmp/smoke && cd /tmp/smoke && npm init -y &&
      npm install @cubecat/core @cubecat/react @cubecat/next
      @cubecat/arrow`, then a smoke script that builds a table,
      pivots it, and imports the React/Next entry points; check
      the npm registry pages show 1.0.0 for all four.
- [ ] Tag `v1.0.0` + GitHub Release created from
      docs/release-notes-v1.0.0.md **(manual)**
