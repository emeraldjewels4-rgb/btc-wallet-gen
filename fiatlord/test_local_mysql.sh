#!/usr/bin/env bash
#
# Regression harness for local_mysql.sh.
#
# Drives the real script against stub mysqld / mysqladmin / mysql binaries, so it
# needs no MySQL install, no network and no live server. It copies the script
# into a throwaway "checkout" and asserts the properties that matter:
#
#   * state is rooted at fiatlord/.local/mysql, never under node_modules;
#   * a legacy node_modules datadir is moved out and then reused, not re-initialised;
#   * a fresh start initialises exactly one datadir;
#   * starting twice does not re-initialise or start a second server;
#   * the server is started with --no-defaults --skip-networking and never with
#     --port or --bind-address;
#   * the schema is applied through the local socket/pipe;
#   * stop, status, seed and reset behave, and reset refuses without --force.
#
# Usage: bash fiatlord/test_local_mysql.sh

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" >/dev/null 2>&1 && pwd)"
SCRIPT="$HERE/local_mysql.sh"
[ -f "$SCRIPT" ] || { printf 'error: no %s\n' "$SCRIPT" >&2; exit 2; }

TMP="$(mktemp -d "${TMPDIR:-/tmp}/web9999-mysql.XXXXXX")"
export STUB_LOG="$TMP/calls.log"
export STUB_STATE="$TMP/stub-state"
mkdir -p "$TMP/bin" "$STUB_STATE"
: >"$STUB_LOG"

cleanup() {
  if [ -f "$STUB_STATE/running.pid" ]; then
    kill -TERM "$(cat "$STUB_STATE/running.pid")" 2>/dev/null || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

pass=0
fail=0
ok() { pass=$((pass + 1)); printf 'ok   %s\n' "$1"; }
bad() { fail=$((fail + 1)); printf 'FAIL %s\n' "$1"; }
check() {
  local description="$1"
  shift
  if "$@"; then ok "$description"; else bad "$description"; fi
}
expect_ok() {
  local description="$1"
  shift
  if "$@" >>"$TMP/output.log" 2>&1; then ok "$description"; else bad "$description"; fi
}
expect_fail() {
  local description="$1"
  shift
  if "$@" >>"$TMP/output.log" 2>&1; then bad "$description"; else ok "$description"; fi
}
has() { grep -qF -- "$2" "$1"; }
hasnt() { ! grep -qF -- "$2" "$1"; }
count_starts() {
  # Server starts, excluding the one-shot --initialize-insecure run.
  grep -c -- '^mysqld .*--pid-file=' "$STUB_LOG" 2>/dev/null || true
}
count_inits() {
  grep -c -- '^mysqld .*--initialize-insecure' "$STUB_LOG" 2>/dev/null || true
}

# ---------------------------------------------------------------- stub server
cat >"$TMP/bin/mysqld" <<'STUB'
#!/usr/bin/env bash
printf 'mysqld %s\n' "$*" >> "$STUB_LOG"
datadir=""
pidfile=""
for arg in "$@"; do
  case "$arg" in
    --datadir=*) datadir="${arg#*=}" ;;
    --pid-file=*) pidfile="${arg#*=}" ;;
  esac
done
case " $* " in
  *" --initialize-insecure "*)
    mkdir -p "$datadir/mysql"
    : >"$datadir/mysql/user.ibd"
    exit 0
    ;;
esac
printf '%s\n' "$$" >"$STUB_STATE/running.pid"
[ -n "$pidfile" ] && printf '%s\n' "$$" >"$pidfile"
trap 'rm -f "$STUB_STATE/running.pid" "$pidfile"; exit 0' TERM INT
while :; do sleep 1; done
STUB

cat >"$TMP/bin/mysqladmin" <<'STUB'
#!/usr/bin/env bash
printf 'mysqladmin %s\n' "$*" >> "$STUB_LOG"
case " $* " in
  *" shutdown "*)
    if [ -f "$STUB_STATE/running.pid" ]; then
      kill -TERM "$(cat "$STUB_STATE/running.pid")" 2>/dev/null || true
    fi
    exit 0
    ;;
  *" ping "*)
    if [ -f "$STUB_STATE/running.pid" ] && kill -0 "$(cat "$STUB_STATE/running.pid")" 2>/dev/null; then
      echo "mysqld is alive"
      exit 0
    fi
    exit 1
    ;;
esac
exit 0
STUB

cat >"$TMP/bin/mysql" <<'STUB'
#!/usr/bin/env bash
printf 'mysql %s\n' "$*" >> "$STUB_LOG"
# Only the file-fed calls read stdin; a `-e` call must never block on the
# harness's own stdin.
case " $* " in
  *" -e "*) ;;
  *)
    if [ ! -t 0 ]; then
      input=""
      read -r -t 1 input || true
      printf 'stdin %s\n' "$input" >> "$STUB_LOG"
    fi
    ;;
esac
exit 0
STUB

chmod +x "$TMP/bin/mysqld" "$TMP/bin/mysqladmin" "$TMP/bin/mysql"

# -------------------------------------------------------------- stub checkout
CHECKOUT="$TMP/checkout"
LEGACY_DATA="$CHECKOUT/node_modules/.fiatlord-mysql/data"
mkdir -p \
  "$CHECKOUT/fiatlord/build/web/api/web9999" \
  "$LEGACY_DATA/mysql"
cp "$SCRIPT" "$CHECKOUT/fiatlord/local_mysql.sh"
chmod +x "$CHECKOUT/fiatlord/local_mysql.sh"
: >"$LEGACY_DATA/mysql/user.ibd"
: >"$LEGACY_DATA/legacy.marker"

LOCAL="$CHECKOUT/fiatlord/local_mysql.sh"
STATE="$CHECKOUT/fiatlord/.local/mysql"
SCHEMA="$CHECKOUT/fiatlord/build/web/api/web9999/schema.sql"
SEED="$CHECKOUT/fiatlord/build/web/api/web9999/seed.sql"
export WEB9999_MYSQL_HOME="$TMP/bin"
unset WEB9999_MYSQL_STATE WEB9999_MYSQL_PIPE WEB9999_DB_NAME WEB9999_SCHEMA WEB9999_SEED

# ------------------------------------------------------------------ 1. syntax
check "local_mysql.sh parses" bash -n "$SCRIPT"
check "this harness parses" bash -n "${BASH_SOURCE[0]:-$0}"

# ------------------------------------------------------------------- 2. paths
paths_out="$(bash "$LOCAL" paths 2>&1)"
check "state path is under fiatlord/.local/mysql" \
  grep -qxF "state    $STATE" <(printf '%s\n' "$paths_out")
check "datadir is under the state root" \
  grep -qxF "data     $STATE/data" <(printf '%s\n' "$paths_out")
check "no managed path mentions node_modules" bash -c '
  ! printf "%s\n" "$1" | grep -E "^(state|data|socket|pid|logs) " | grep -q node_modules
' _ "$paths_out"
check "paths report the legacy datadir before it is moved" has <(printf '%s\n' "$paths_out") "legacy"

# --------------------------------------- 3. first start moves the legacy data
expect_ok "first start exits 0" bash "$LOCAL" start
check "legacy datadir was moved into the state root" test -f "$STATE/data/legacy.marker"
check "legacy datadir was removed from node_modules" \
  test ! -e "$CHECKOUT/node_modules/.fiatlord-mysql/data"
check "migrated datadir is reused, not re-initialised" test "$(count_inits)" = "0"
check "server started once" test "$(count_starts)" = "1"

check "started with --no-defaults" has "$STUB_LOG" "--no-defaults"
check "started with --skip-networking" has "$STUB_LOG" "--skip-networking"
check "started with --local-infile=0" has "$STUB_LOG" "--local-infile=0"
check "started with --skip-name-resolve" has "$STUB_LOG" "--skip-name-resolve"
check "started with a socket or named pipe" bash -c \
  'grep -q -- "^mysqld .*--socket=" "$1"' _ "$STUB_LOG"
check "never passes --port" hasnt "$STUB_LOG" "--port"
check "never passes --bind-address" hasnt "$STUB_LOG" "--bind-address"
check "error log stays inside the state root" has "$STUB_LOG" "$STATE/log/mysqld.err"
check "pid file stays inside the state root" has "$STUB_LOG" "$STATE/run/mysqld.pid"

if case "$(uname -s)" in MINGW* | MSYS* | CYGWIN*) true ;; *) false ;; esac; then
  printf 'note Windows: file modes are emulated, permission bits not asserted\n'
else
  check "state root is owner-only" test "$(stat -c %a "$STATE")" = "700"
  check "datadir is owner-only" test "$(stat -c %a "$STATE/data")" = "700"
  check "run directory is owner-only" test "$(stat -c %a "$STATE/run")" = "700"
fi

# -------------------------------------------------- 4. second start: no wipe
expect_ok "second start exits 0" bash "$LOCAL" start
check "second start does not re-initialise" test "$(count_inits)" = "0"
check "second start does not start a second server" test "$(count_starts)" = "1"
check "datadir survived the second start" test -f "$STATE/data/legacy.marker"

# ------------------------------------------------------ 5. status while running
check "status reports running" bash -c \
  'bash "$1" status 2>&1 | grep -q running' _ "$LOCAL"

# ------------------------------------------------------------- 6. stop keeps data
expect_ok "stop exits 0" bash "$LOCAL" stop
check "status reports stopped" bash -c \
  'bash "$1" status 2>&1 | grep -q stopped' _ "$LOCAL"
check "stop keeps the datadir" test -f "$STATE/data/legacy.marker"

# ---------------------------------------------------------- 7. schema is applied
cat >"$SCHEMA" <<'SQL'
CREATE TABLE IF NOT EXISTS web9999_coins (id INT PRIMARY KEY);
SQL
expect_ok "restart after stop exits 0" bash "$LOCAL" start
check "restart is a second server start" test "$(count_starts)" = "2"
check "restart does not re-initialise" test "$(count_inits)" = "0"
check "schema is applied over the local connection" has "$STUB_LOG" "stdin CREATE TABLE"
check "database is created before the schema" has "$STUB_LOG" "CREATE DATABASE IF NOT EXISTS"
check "client uses the local socket or pipe" bash -c \
  'grep -q -- "^mysql .*--socket=" "$1"' _ "$STUB_LOG"

# ---------------------------------------------------------------- 8. seed only when asked
cat >"$SEED" <<'SQL'
INSERT INTO web9999_coins (id) VALUES (1);
SQL
expect_ok "seed exits 0" bash "$LOCAL" seed
check "seed loads seed.sql" has "$STUB_LOG" "stdin INSERT INTO web9999_coins"
rm -f "$SEED"
expect_fail "seed without a seed file fails" bash "$LOCAL" seed

# ------------------------------------------------------------- 9. reset guards
expect_fail "reset without --force fails" bash "$LOCAL" reset
check "reset without --force keeps the datadir" test -f "$STATE/data/legacy.marker"
expect_ok "reset --force exits 0" bash "$LOCAL" reset --force
check "reset --force removes the state root" test ! -e "$STATE"

# ------------------------------------------------------- 10. fresh initialisation
expect_ok "fresh start exits 0" bash "$LOCAL" start
check "fresh start initialises exactly once" test "$(count_inits)" = "1"
check "fresh start creates the datadir" test -d "$STATE/data/mysql"
check "fresh start applies the schema" has "$STUB_LOG" "stdin CREATE TABLE"
expect_ok "stop after fresh start exits 0" bash "$LOCAL" stop

# -------------------------------------------------------- 11. unhelpful MYSQL_HOME
expect_fail "a MYSQL_HOME without mysqld fails" \
  env WEB9999_MYSQL_HOME="$TMP/bin-empty" bash "$LOCAL" status
check "the failure names WEB9999_MYSQL_HOME" \
  grep -q "WEB9999_MYSQL_HOME" "$TMP/output.log"

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
