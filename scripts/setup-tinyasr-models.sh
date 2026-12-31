#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
#
# Copyright (c) 2026 minhquanghp86
# Licensed under the Apache License, Version 2.0 (see LICENSE).
#
# (31/12/2026) Tai model tinyasr tieng Viet (pin commit c2e03f2) vao thu muc model.
# Dung: sh scripts/setup-tinyasr-models.sh [thu-muc-dich]   (mac dinh /data/tinyasr/models)
# Chay trong container add-on: docker exec app_b39feb53_remote_webview_server sh /app/scripts/setup-tinyasr-models.sh
set -eu
DEST="${1:-/data/tinyasr/models}"
BASE="https://raw.githubusercontent.com/dkaraush/tinyasr/c2e03f2/models"
mkdir -p "$DEST"
fetch() {
  name="$1"; sha="$2"
  out="$DEST/$name"
  if [ -f "$out" ] && [ "$(sha256sum "$out" | awk '{print $1}')" = "$sha" ]; then
    echo "[tinyasr] da co $name (sha256 ok)"
    return 0
  fi
  echo "[tinyasr] tai $name ..."
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 -o "$out.part" "$BASE/$name"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$out.part" "$BASE/$name"
  else
    echo "[tinyasr] thieu curl/wget" >&2; exit 1
  fi
  got="$(sha256sum "$out.part" | awk '{print $1}')"
  if [ "$got" != "$sha" ]; then
    echo "[tinyasr] sai sha256 cho $name: $got (mong $sha)" >&2
    rm -f "$out.part"; exit 1
  fi
  mv "$out.part" "$out"
  echo "[tinyasr] xong $name ($(wc -c < "$out") byte)"
}
fetch vi.tzf.gz 3181dd5e2382c447fb09e204b90dd43f5cf93d44dab32ee20bb2b162cee139bb
fetch silero_vad.onnx.gz 4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13
fetch tinypar.tpar.gz e8b35212b43fd673de7fd86ced813fe44a2b126132a52b1c394d227e04917f4c
echo "[tinyasr] model san sang tai $DEST"
