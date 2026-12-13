#!/usr/bin/env bash
# Container entrypoint: runs the repository's tools/extract/extract.sh with the
# game folder mounted at /game (read-only) and the repository at /work.
set -euo pipefail

if [ ! -d /game/rocketstation_Data ]; then
  echo "error: no game data at /game/rocketstation_Data" >&2
  echo "       mount the Stationeers folder: -v '/path/to/Stationeers:/game:ro'" >&2
  exit 1
fi
if [ ! -f /work/package.json ] || [ ! -f /work/tools/extract/extract.sh ]; then
  echo "error: no Solder repository at /work" >&2
  echo "       mount the repository: -v '/path/to/solder:/work'" >&2
  exit 1
fi
if [ ! -w /work ]; then
  echo "error: /work is not writable; run with -u \"\$(id -u):\$(id -g)\"" >&2
  exit 1
fi
if [ ! -w "$HOME" ]; then
  export HOME=/tmp
fi

export GAME_DIR=/game REPO_DIR=/work VENV_DIR=/opt/venv CECIL_DLL=/opt/cecil/Mono.Cecil.dll
exec bash /work/tools/extract/extract.sh
