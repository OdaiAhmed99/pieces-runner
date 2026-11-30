#!/usr/bin/env bash
# Builds the Activepieces engine and the configured pieces from a pinned ref.
#
#   scripts/build.sh                 full build (engine + every piece in runner.config.json)
#   scripts/build.sh --only <name>   rebuild one piece (used by add-piece.sh)
#
# Env overrides (used by the Dockerfile build args):
#   ACTIVEPIECES_REF   overrides activepiecesRef in runner.config.json
#   PIECES             comma-separated list, overrides pieces in runner.config.json
#   AP_REPO_URL        defaults to https://github.com/activepieces/activepieces.git
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG="$ROOT/runner.config.json"
BUILD_DIR="$ROOT/.build"
AP_DIR="$BUILD_DIR/activepieces"
REPO_URL="${AP_REPO_URL:-https://github.com/activepieces/activepieces.git}"
ONLY=""

if [[ "${1:-}" == "--only" ]]; then
  ONLY="${2:?--only needs a piece name}"
fi

die() { echo "build.sh: ERROR: $*" >&2; exit 1; }
log() { echo "build.sh: $*"; }

command -v node >/dev/null || die "node is required"
command -v git  >/dev/null || die "git is required"
command -v bun  >/dev/null || die "bun is required (npm i -g bun@1.4.x)"
[[ -f "$CONFIG" ]] || die "missing $CONFIG"

cfg() { node -e "const c=require('$CONFIG');const v=$1;process.stdout.write(Array.isArray(v)?v.join(' '):String(v??''))"; }

REF="${ACTIVEPIECES_REF:-$(cfg 'c.activepiecesRef')}"
if [[ -n "${PIECES:-}" ]]; then PIECE_LIST="${PIECES//,/ }"; else PIECE_LIST="$(cfg 'c.pieces')"; fi
[[ -n "$REF" && "$REF" != "<pinned tag or commit>" ]] || die "activepiecesRef is not pinned"
[[ "$REF" != "main" && "$REF" != "master" ]] || die "refusing to build from an unpinned branch ($REF); use a tag or commit"
[[ -n "$ONLY" ]] && PIECE_LIST="$ONLY"
[[ -n "$PIECE_LIST" ]] || die "no pieces configured"

# 1. Fetch the pinned ref ---------------------------------------------------
mkdir -p "$BUILD_DIR"
if [[ ! -d "$AP_DIR/.git" ]]; then
  log "cloning $REPO_URL"
  git init -q "$AP_DIR"
  git -C "$AP_DIR" remote add origin "$REPO_URL"
fi
CURRENT="$(git -C "$AP_DIR" rev-parse -q HEAD 2>/dev/null || true)"
if [[ -z "$ONLY" || -z "$CURRENT" ]]; then
  log "fetching ref $REF"
  git -C "$AP_DIR" fetch -q --depth 1 origin "$REF" 2>/dev/null \
    || git -C "$AP_DIR" fetch -q --depth 1 origin "refs/tags/$REF:refs/tags/$REF" \
    || die "cannot fetch ref $REF"
  git -C "$AP_DIR" -c advice.detachedHead=false checkout -q -f FETCH_HEAD
  git -C "$AP_DIR" clean -qfdx -e node_modules
fi
COMMIT="$(git -C "$AP_DIR" rev-parse HEAD)"
log "activepieces at $REF ($COMMIT)"

# Resolve piece short names to package dirs.
declare -A PIECE_DIR PIECE_PKG
for name in $PIECE_LIST; do
  dir=""
  for base in community core; do
    if [[ -f "$AP_DIR/packages/pieces/$base/$name/package.json" ]]; then dir="$AP_DIR/packages/pieces/$base/$name"; fi
  done
  [[ -n "$dir" ]] || die "piece '$name' not found under packages/pieces/{community,core} at $REF"
  PIECE_DIR[$name]="$dir"
  PIECE_PKG[$name]="$(node -p "require('$dir/package.json').name")"
done

# 2. Install only what the engine, the CLI bundler and the chosen pieces need
FILTERS=(--filter activepieces --filter @activepieces/engine --filter @activepieces/cli)
for name in $PIECE_LIST; do FILTERS+=(--filter "${PIECE_PKG[$name]}"); done
log "installing dependencies"
(cd "$AP_DIR" && bun install --ignore-scripts "${FILTERS[@]}") >"$BUILD_DIR/install.log" 2>&1 \
  || { tail -30 "$BUILD_DIR/install.log"; die "bun install failed"; }

# 3. Engine (esbuild bundle; this ref has no Nx, see NOTES.md) ---------------
if [[ -z "$ONLY" ]]; then
  log "building engine"
  (cd "$AP_DIR" && node packages/server/engine/esbuild.config.mjs) >"$BUILD_DIR/engine.log" 2>&1 \
    || { cat "$BUILD_DIR/engine.log"; die "engine build failed"; }
  mkdir -p "$ROOT/engine"
  cp "$AP_DIR/dist/packages/engine/main.js" "$ROOT/engine/main.js"
  cp "$AP_DIR/dist/packages/engine/main.js.map" "$ROOT/engine/main.js.map"
fi
# Ship the Activepieces license of this ref next to the built engine and pieces (MIT notice).
mkdir -p "$ROOT/engine"
cp "$AP_DIR/LICENSE" "$ROOT/engine/ACTIVEPIECES-LICENSE"

# 4. Pieces: tsc build via turbo (pulls in framework/common/shared), then the
#    official CLI bundler, which inlines workspace + third-party code.
TURBO_FILTERS=(--filter=@activepieces/cli)
for name in $PIECE_LIST; do TURBO_FILTERS+=("--filter=${PIECE_PKG[$name]}"); done
log "building pieces: $PIECE_LIST"
(cd "$AP_DIR" && node_modules/.bin/turbo run build "${TURBO_FILTERS[@]}" --output-logs=errors-only) >"$BUILD_DIR/pieces.log" 2>&1 \
  || { tail -60 "$BUILD_DIR/pieces.log"; die "piece build failed"; }

mkdir -p "$ROOT/pieces"
for name in $PIECE_LIST; do
  dir="${PIECE_DIR[$name]}"
  pkg="${PIECE_PKG[$name]}"
  log "bundling $pkg"
  (cd "$dir" && NODE_PATH="$AP_DIR/packages/cli/node_modules:$AP_DIR/node_modules" \
      node "$AP_DIR/dist/packages/cli/src/index.js" pieces bundle) >>"$BUILD_DIR/pieces.log" 2>&1 \
    || { tail -30 "$BUILD_DIR/pieces.log"; die "bundling $name failed"; }
  version="$(node -p "require('$dir/dist/package.json').version")"
  main="$(node -p "require('$dir/dist/package.json').main")"
  [[ -f "$dir/dist/$main" ]] || die "bundle for $name has no entry $main"
  # The engine resolves <AP_CUSTOM_PIECES_PATHS>/pieces/<package>-<version>/package.json.
  rm -rf "$ROOT/pieces/$pkg-"*
  dest="$ROOT/pieces/$pkg-$version"
  mkdir -p "$dest"
  cp -r "$dir/dist/." "$dest/"
  if node -e "process.exit(Object.keys(require('$dest/package.json').dependencies||{}).length?0:1)"; then
    log "installing external deps for $pkg"
    (cd "$dest" && npm install --omit=dev --no-package-lock --no-audit --no-fund >/dev/null) || die "npm install failed for $name"
  fi
done

# 5. Manifest --------------------------------------------------------------
node - "$ROOT" "$REF" "$COMMIT" <<'JS'
const fs = require('fs'), path = require('path')
const [root, ref, commit] = process.argv.slice(2)
const piecesDir = path.join(root, 'pieces', '@activepieces')
const pieces = {}
for (const d of fs.existsSync(piecesDir) ? fs.readdirSync(piecesDir) : []) {
  const p = JSON.parse(fs.readFileSync(path.join(piecesDir, d, 'package.json'), 'utf8'))
  const short = p.name.replace('@activepieces/piece-', '')
  pieces[short] = { package: p.name, version: p.version, dir: path.join('pieces', '@activepieces', d) }
}
const config = JSON.parse(fs.readFileSync(path.join(root, 'runner.config.json'), 'utf8'))
const missing = (process.env.PIECES ? process.env.PIECES.split(',') : config.pieces).filter((n) => !pieces[n])
if (missing.length) { console.error('build.sh: ERROR: pieces missing after build: ' + missing.join(', ')); process.exit(1) }
const manifest = { activepiecesRef: ref, commit, builtAt: new Date().toISOString(), node: process.version,
  engine: fs.existsSync(path.join(root, 'engine/main.js')) ? 'engine/main.js' : null, pieces }
fs.writeFileSync(path.join(root, 'build-manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log('build.sh: wrote build-manifest.json (' + Object.keys(pieces).length + ' pieces)')
JS
