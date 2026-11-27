#!/usr/bin/env bash
# Adds a piece to runner.config.json and builds only that piece.
#   scripts/add-piece.sh slack
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NAME="${1:?usage: add-piece.sh <piece-name>}"
[[ "$NAME" =~ ^[a-z0-9-]+$ ]] || { echo "add-piece.sh: invalid piece name '$NAME'" >&2; exit 1; }
node -e "
  const fs=require('fs');const f='$ROOT/runner.config.json';const c=JSON.parse(fs.readFileSync(f,'utf8'));
  if(!c.pieces.includes('$NAME')){c.pieces.push('$NAME');fs.writeFileSync(f,JSON.stringify(c,null,2)+'\n');console.log('add-piece.sh: added $NAME to runner.config.json')}
  else console.log('add-piece.sh: $NAME already in runner.config.json; rebuilding it')"
exec "$ROOT/scripts/build.sh" --only "$NAME"
