#!/usr/bin/env bash
# Install and exercise the exact release tarball in a temporary project.
set -euo pipefail

tgz=$(realpath "${1:?Supply the release tarball}")
version=${2:?Supply the expected CLI version}
scratch=$(mktemp -d)
pid=
cleanup() {
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
before=$(sha256sum "$tgz")
printf '%s\n' "$before"

cd "$scratch"
npm install --bin-links --offline --ignore-scripts --no-audit --no-fund "$tgz"
cli=./node_modules/.bin/archive-viewer
test "$("$cli" --version)" = "$version"
mkdir fixtures
printf '%s\n' '# Release fixture' '' '## user' 'ReleaseArtifactCanary' '' '## assistant' 'Fixture response.' > fixtures/session.md
args=(--only markdown --md-dir "$scratch/fixtures" --no-auto-discover --host 127.0.0.1 --port 0 --index-db "$scratch/index.sqlite")
"$cli" doctor --strict "${args[@]}" > doctor.json
"$cli" serve "${args[@]}" > server.log 2>&1 &
pid=$!
origin=
for ((attempt=0; attempt<100; attempt++)); do
  origin=$(sed -nE 's/.*listening on (http:\/\/127\.0\.0\.1:[0-9]+).*/\1/p' server.log)
  if [ -n "$origin" ]; then break; fi
  if ! kill -0 "$pid" 2>/dev/null; then cat server.log >&2; exit 1; fi
  sleep .1
done
if [ -z "$origin" ]; then cat server.log >&2; exit 1; fi
curl -fsS --max-time 10 "$origin/healthz" > /dev/null
curl -fsS --max-time 10 "$origin/" > index.html
grep -q 'id="btnSearch"' index.html
curl -fsS --max-time 10 "$origin/assets/app.js" > app.js
test -s app.js
curl -fsS --max-time 10 "$origin/api/sources/markdown/sessions?q=ReleaseArtifactCanary" > search.json
node --input-type=module -e '
  import assert from "node:assert/strict";
  import fs from "node:fs";
  const result = JSON.parse(fs.readFileSync("search.json", "utf8"));
  assert.equal(result.ok, true);
  assert.equal(result.total, 1);
  assert.match(result.items[0].snippet, /ReleaseArtifactCanary/);
'
test "$(sha256sum "$tgz")" = "$before"
printf 'Installed release smoke passed for %s\n' "$version"
