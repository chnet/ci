#!/bin/bash
# scan.sh — Sonar step of the chnet gate: probe, then pinned scan with quality-gate wait.
# Writes GITHUB_OUTPUT status=pass|fail, quality-gate=OK|ERROR|'' and reason. Never starts a server.
# Env: PROJECT, HOST, SONAR_TOKEN, CI_DIR, WORK, GITHUB_OUTPUT. Test hooks: CURL_BIN, NODE_BIN.
set -uo pipefail
CURL=${CURL_BIN:-curl}
NODE=${NODE_BIN:-node}
result() {
  {
    printf 'status=%s\n' "$1"
    printf 'quality-gate=%s\n' "$2"
    printf 'reason=%s\n' "$3"
  } >> "${GITHUB_OUTPUT:-/dev/null}"
  printf 'sonar: %s %s %s\n' "$1" "$2" "$3"
  exit 0
}
[[ "${PROJECT:-}" =~ ^[A-Za-z0-9_.:-]{1,200}$ ]] || result fail '' 'bad sonar-project'
[[ "${HOST:-}" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || result fail '' 'sonar-host must be https://<host> without a path'
[ -n "${SONAR_TOKEN:-}" ] || result fail '' 'SONAR_TOKEN is empty (secret not passed, or not in the environment)'
body=$("$CURL" -fsS --max-time 10 "$HOST/api/system/status" 2>/dev/null) || result fail '' 'Sonar not reachable; start it first (sonar-up, or a caller job with sonar-ensure-up)'
case "$body" in
  *'"status":"UP"'*) ;;
  *) result fail '' 'Sonar not UP; start it first (sonar-up, or a caller job with sonar-ensure-up)' ;;
esac
mkdir -p "$WORK/checks" || result fail '' 'work folder'
"$NODE" "$CI_DIR/tools/run-tool.mjs" sonar-scanner --checks "$WORK/checks" --work "$WORK" -- \
  "-Dsonar.projectKey=$PROJECT" "-Dsonar.host.url=$HOST" -Dsonar.qualitygate.wait=true
st=$("$NODE" -p 'require(process.argv[1]).status' "$WORK/checks/sonar-scanner.json" 2>/dev/null) || result fail '' 'no scanner result'
why=$("$NODE" -p 'require(process.argv[1]).reason' "$WORK/checks/sonar-scanner.json" 2>/dev/null)
if [ "$st" = pass ]; then
  result pass OK ''
fi
result fail ERROR "scan or quality gate failed: ${why:-unknown}"
