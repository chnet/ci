#!/bin/bash
# guard-mutants.sh — every check of the golive-guard is load-bearing.
# For each line of guard.mjs tagged `// G:<id>`, build a copy of the action with that line turned
# into a comment and run test/guard.test.mjs against it. The suite must FAIL for every mutant.
#   Usage: test/guard-mutants.sh <new empty folder> [node binary]
# The folder must not exist; it is created and left in place (the caller removes it).
# Exit 0 = every mutant caught, 1 = a mutant survived, 2 = setup error.
set -u -o pipefail
if [ $# -lt 1 ]; then
  echo "usage: guard-mutants.sh <new empty folder> [node]" >&2
  exit 2
fi
OUT=$1
NODE=${2:-node}
HERE=$(cd "$(dirname "$0")/.." && pwd) || exit 2
SRC=$HERE/.github/actions/golive-guard
if [ -e "$OUT" ]; then
  echo "SETUP STOP $OUT exists" >&2
  exit 2
fi
mkdir -p "$OUT" || exit 2
ids=$(grep -o '// G:[a-z-]*$' "$SRC/guard.mjs" | sed 's#^// G:##') || exit 2
want=$(grep -c '// G:[a-z-]*$' "$SRC/guard.mjs")
uniq_count=$(printf '%s\n' "$ids" | sort -u | grep -c .)
if [ "$want" -lt 20 ] || [ "$want" != "$uniq_count" ]; then
  echo "SETUP STOP tags: $want lines, $uniq_count unique (want >= 20, all unique)" >&2
  exit 2
fi
# control: the unmutated copy must pass
mkdir -p "$OUT/m0/.github/actions/golive-guard" "$OUT/m0/test" || exit 2
cp "$SRC/guard.mjs" "$SRC/zip.mjs" "$SRC/main.mjs" "$OUT/m0/.github/actions/golive-guard/" || exit 2
cp "$HERE/test/guard.test.mjs" "$OUT/m0/test/" || exit 2
if ! "$NODE" --test "$OUT/m0/test/guard.test.mjs" > "$OUT/m0.log" 2>&1; then
  echo "SETUP STOP the unmutated copy fails its tests (see m0.log)" >&2
  exit 2
fi
caught=0
survived=""
for id in $ids; do
  d=$OUT/m-$id
  mkdir -p "$d/.github/actions/golive-guard" "$d/test" || exit 2
  cp "$SRC/zip.mjs" "$SRC/main.mjs" "$d/.github/actions/golive-guard/" || exit 2
  cp "$HERE/test/guard.test.mjs" "$d/test/" || exit 2
  sed "s#^.*// G:$id\$#  // MUTANT: check $id removed#" "$SRC/guard.mjs" > "$d/.github/actions/golive-guard/guard.mjs" || exit 2
  changed=$(diff "$SRC/guard.mjs" "$d/.github/actions/golive-guard/guard.mjs" | grep -c '^>')
  if [ "$changed" != 1 ]; then
    echo "SETUP STOP mutant $id changed $changed lines (want 1)" >&2
    exit 2
  fi
  if "$NODE" --test "$d/test/guard.test.mjs" > "$d.log" 2>&1; then
    survived="$survived $id"
  else
    caught=$((caught + 1))
  fi
done
if [ -n "$survived" ]; then
  echo "MUTANTS FAIL: $caught of $want caught; survived:$survived"
  exit 1
fi
echo "MUTANTS OK: $caught of $want caught"
exit 0
