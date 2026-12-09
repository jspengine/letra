#!/usr/bin/env bash
# Uso: run.sh <pasta-do-pacote> <bin> ; imprime linhas RESULT|...
set -u
PKG="$1"; BIN="$2"; NAME=$(basename "$PKG")
ROOT=$(pwd); OUT="$ROOT/out"; mkdir -p "$OUT"
(cd "$PKG" && npm pack --pack-destination "$OUT" >/dev/null 2>&1)
TGZ=$(ls "$OUT"/spike-"$NAME"-*.tgz 2>/dev/null | head -1)
[ "$NAME" = node-sqlite ] && TGZ=$(ls "$OUT"/spike-node-sqlite-*.tgz | head -1)
now() { node -e 'console.log(Date.now())'; }
report() { # modo, status, ms, logfile
  local w=no g=no
  grep -q "ExperimentalWarning" "$4" && w=yes
  grep -qiE "node-gyp|gyp ERR|prebuild-install|no prebuilt|prebuild.*(fail|404)" "$4" && g=yes
  echo "RESULT|$NAME|$BIN|$1|$2|$3|warning=$w|native_build_error=$g"
}
# --- npx (cache limpo) ---
export npm_config_cache="$(mktemp -d)"
L="$OUT/$NAME-$BIN-npx.log"; s=$(now)
npx --yes --package="$TGZ" "$BIN" >"$L" 2>&1; rc=$?
e=$(now); st=ok; { [ $rc -ne 0 ] || ! grep -qx ok "$L"; } && st=FAIL
report npx $st $((e-s)) "$L"; [ $st = FAIL ] && tail -15 "$L"
# --- npm i -g (cache limpo) ---
export npm_config_cache="$(mktemp -d)"
L="$OUT/$NAME-$BIN-global.log"; s=$(now)
npm i -g "$TGZ" >"$L" 2>&1; rc=$?
e=$(now); ms=$((e-s))
if [ $rc -eq 0 ]; then "$BIN" >>"$L" 2>&1; rc=$?; fi
st=ok; { [ $rc -ne 0 ] || ! grep -qx ok "$L"; } && st=FAIL
report global $st $ms "$L"; [ $st = FAIL ] && tail -15 "$L"
npm rm -g "spike-$NAME" >/dev/null 2>&1
exit 0
