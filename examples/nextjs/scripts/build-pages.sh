#!/usr/bin/env bash
# GitHub Pages static export. The BFF proxy route (app/api) is a
# dynamic server route and cannot be statically exported, so move
# it aside for this build only.
set -euo pipefail
cd "$(dirname "$0")/.."
restore() {
  if [ -d .api-aside ]; then mv .api-aside app/api; fi
}
trap restore EXIT
if [ -d app/api ]; then mv app/api .api-aside; fi
CUBECAT_PAGES=1 npm run build
