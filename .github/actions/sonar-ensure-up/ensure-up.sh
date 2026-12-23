#!/bin/bash
# ensure-up.sh — probe first, then start database + server, then wait for UP. Fail closed:
#   - no fallback ids (an unreadable SSM parameter is an error, not a guess);
#   - a refused start is an error (no "warning and go on");
#   - not UP within WAIT_SECONDS is an error.
# Env: STATUS_URL, SONAR_ID_IN, SONAR_PARAM, DB_ID_IN, DB_PARAM, WAIT_SECONDS, GITHUB_OUTPUT.
# Test hooks: AWS_BIN and CURL_BIN replace the aws and curl binaries; SLEEP_BIN replaces sleep.
set -euo pipefail
AWS=${AWS_BIN:-aws}
CURL=${CURL_BIN:-curl}
SLEEP=${SLEEP_BIN:-sleep}
out() { printf '%s\n' "$1" >> "${GITHUB_OUTPUT:-/dev/null}"; }
die() { printf '::error title=sonar-ensure-up::%s\n' "$1"; exit 1; }

case "${STATUS_URL:-}" in
  https://*/api/system/status) ;;
  *) die "status-url must be https://<host>/api/system/status" ;;
esac
case "${WAIT_SECONDS:-}" in
  '' | *[!0-9]*) die "wait-seconds must be a whole number" ;;
esac

probe() {
  local body
  body=$("$CURL" -fsS --max-time 10 "$STATUS_URL" 2>/dev/null) || return 1
  case "$body" in
    *'"status":"UP"'*) return 0 ;;
    *) return 1 ;;
  esac
}

if probe; then
  printf 'Sonar is UP, nothing started\n'
  out 'started=false'
  exit 0
fi

# param <variable> <ssm name>: sets the variable in this shell (no $( ), so die really stops here)
param() {
  local v
  v=$("$AWS" ssm get-parameter --name "$2" --query Parameter.Value --output text 2>/dev/null) || die "SSM parameter $2 not readable (no fallback)"
  [ -n "$v" ] && [ "$v" != None ] || die "SSM parameter $2 is empty (no fallback)"
  printf -v "$1" '%s' "$v"
}

SONAR_ID=${SONAR_ID_IN:-}
DB_ID=${DB_ID_IN:-}
[ -n "$SONAR_ID${SONAR_PARAM:-}" ] || die "no server id: set sonar-instance-id or sonar-instance-param"
[ -n "$DB_ID${DB_PARAM:-}" ] || die "no database id: set db-instance-id or db-instance-param"
[ -n "$SONAR_ID" ] || param SONAR_ID "$SONAR_PARAM"
[ -n "$DB_ID" ] || param DB_ID "$DB_PARAM"
[[ "$SONAR_ID" =~ ^i-[0-9a-f]{8,17}$ ]] || die "server id has no EC2 instance id form"
[[ "$DB_ID" =~ ^[a-z][a-z0-9-]{0,62}$ ]] || die "database id has no RDS instance id form"

db_state=$("$AWS" rds describe-db-instances --db-instance-identifier "$DB_ID" --query 'DBInstances[0].DBInstanceStatus' --output text 2>/dev/null) || die "database state not readable"
case "$db_state" in
  available | starting) ;;
  stopped) "$AWS" rds start-db-instance --db-instance-identifier "$DB_ID" > /dev/null 2>&1 || die "database start refused" ;;
  *) die "database is $db_state; not starting it from CI" ;;
esac

ec2_state=$("$AWS" ec2 describe-instances --instance-ids "$SONAR_ID" --query 'Reservations[0].Instances[0].State.Name' --output text 2>/dev/null) || die "server state not readable"
case "$ec2_state" in
  running | pending) ;;
  stopped) "$AWS" ec2 start-instances --instance-ids "$SONAR_ID" > /dev/null 2>&1 || die "server start refused" ;;
  *) die "server is $ec2_state; not starting it from CI" ;;
esac
out 'started=true'

waited=0
while [ "$waited" -lt "$WAIT_SECONDS" ]; do
  if probe; then
    printf 'Sonar is UP after %s s\n' "$waited"
    exit 0
  fi
  "$SLEEP" 15
  waited=$((waited + 15))
done
die "Sonar not UP after $WAIT_SECONDS s"
