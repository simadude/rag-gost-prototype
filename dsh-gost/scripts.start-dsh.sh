#!/usr/bin/env bash
# Запуск DSH Web GUI с новым плагином (после правок бандла): синхронизация в
# профили → перезапуск dsh web (старый процесс держит в памяти прежний код).
set -euo pipefail
WS="${1:-/home/simadude/Downloads/HW/accelerator}"
SRC="$WS/dsh-gost"
for prof in web gost-headless; do
  dst="$HOME/.dsh/profiles/$prof/node_modules/dsh-gost"
  [ -d "$dst" ] || continue
  echo "[gost] синхронизирую $SRC → $dst"
  python3 - "$SRC" "$dst" <<'PY'
import shutil, sys
shutil.rmtree(sys.argv[2])
shutil.copytree(sys.argv[1], sys.argv[2], ignore=shutil.ignore_patterns("__pycache__", "tests"))
PY
done
echo "[gost] старый dsh web (если есть):"
pgrep -af "bin.js web" || true
echo "[gost] остановите его в терминале, где он запущен (Ctrl-C), и запустите снова: dsh web"
