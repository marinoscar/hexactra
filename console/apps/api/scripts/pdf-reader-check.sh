#!/usr/bin/env bash
# The PDF reader on the COMPILED API (E58.12, #1234), run by CI after `npm run build`:
#   1. the embedded self-test and the realistic corpus (test/fixtures/file-read/pdf-corpus) read through the real extraction thread
#      of dist/ (worker-host.js starting worker-main.js), as the image runs them;
#   2. the reproduction of the production bug: with the parser (unpdf) taken away, as the image once deleted it, every read must be
#      PARSER_UNAVAILABLE (ours, with the error's name), never PARSE_FAILED. The parser is put back whatever happens.
# From console/apps/api:  bash scripts/pdf-reader-check.sh
set -euo pipefail
cd "$(dirname "$0")/.."
cli=dist/agent-files/extract/self-test.cli.js
corpus=(test/fixtures/file-read/pdf-corpus/*.pdf)
[ -f "$cli" ] || { echo "FAIL: $cli is missing (run npm run build first)" >&2; exit 1; }
[ "${#corpus[@]}" -ge 8 ] || { echo "FAIL: the PDF corpus is missing" >&2; exit 1; }

node "$cli"
node "$cli" "${corpus[@]}"
echo "ok   the self-test and ${#corpus[@]} corpus PDFs read on the compiled API"

parser=
for d in node_modules/unpdf ../../node_modules/unpdf; do [ -d "$d" ] && parser=$d && break; done
[ -n "$parser" ] || { echo "FAIL: unpdf is not installed" >&2; exit 1; }
aside="$(mktemp -d)/unpdf"
mv "$parser" "$aside"
trap 'mv "$aside" "$parser"' EXIT
set +e
out=$(node "$cli" "${corpus[0]}")
status=$?
set -e
echo "$out"
[ "$status" = 1 ] || { echo "FAIL: without its parser the reader did not fail" >&2; exit 1; }
grep '"code":"PARSER_UNAVAILABLE"' <<<"$out" >/dev/null || { echo "FAIL: without its parser the reader did not answer PARSER_UNAVAILABLE" >&2; exit 1; }
grep '"failure":"MODULE_NOT_FOUND"' <<<"$out" >/dev/null || { echo "FAIL: PARSER_UNAVAILABLE without the error's name" >&2; exit 1; }
echo "ok   without its parser the reader answers PARSER_UNAVAILABLE (MODULE_NOT_FOUND), not PARSE_FAILED"
