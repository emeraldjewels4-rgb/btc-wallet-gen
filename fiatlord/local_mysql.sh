#!/usr/bin/env bash
#
# Local web9999 MySQL.
#
#   fiatlord/local_mysql.sh [start|stop|status|paths|seed|reset]
#
# The database lives in fiatlord/.local/mysql, never under node_modules: `npm ci`
# replaces node_modules wholesale, and the datadir used to sit inside it. Every
# path below is derived from this script's own location, so a workspace restored
# to a different directory gets the same layout, and starting twice is safe - an
# existing datadir is reused, never re-initialised.
#
# MySQL stays private:
#   * `--skip-networking` is always passed and there is no flag to turn it on,
#     so nothing ever listens on TCP;
#   * `--mysqlx=0` keeps the X plugin off its own port (33060);
#   * `--local-infile=0` and `--skip-name-resolve` are set;
#   * the datadir, the socket/pipe directory and the logs are owner-only;
#   * the server runs with `--no-defaults`, so a global my.cnf cannot add a
#     port or a bind address behind this script's back.
#
# On POSIX the client talks over a unix socket; on Windows over a named pipe.
# The root account has no password because only the local socket/pipe reaches
# it; a local process that can open that socket can still connect, exactly as
# with the previous setup. Do not enable TCP without setting a password first.
#
# The server binary is found in this order: $WEB9999_MYSQL_HOME, `mysqld` on
# PATH, the usual install locations, then a legacy node_modules copy (used only
# to move the data out). Point WEB9999_MYSQL_HOME at the directory that holds
# mysqld (or its bin/) after a restore.

set -euo pipefail

FIATLORD_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" >/dev/null 2>&1 && pwd)"
REPO_DIR="$(cd "$FIATLORD_DIR/.." >/dev/null 2>&1 && pwd)"

STATE_ROOT="${WEB9999_MYSQL_STATE:-$FIATLORD_DIR/.local/mysql}"
DATA_DIR="$STATE_ROOT/data"
RUN_DIR="$STATE_ROOT/run"
LOG_DIR="$STATE_ROOT/log"
PID_FILE="$RUN_DIR/mysqld.pid"
ERR_LOG="$LOG_DIR/mysqld.err"
OUT_LOG="$LOG_DIR/mysqld.out"
SOCKET_FILE="$RUN_DIR/mysql.sock"
PIPE_NAME="${WEB9999_MYSQL_PIPE:-web9999_mysql}"
DB_NAME="${WEB9999_DB_NAME:-web9999}"
SCHEMA_FILE="${WEB9999_SCHEMA:-$FIATLORD_DIR/build/web/api/web9999/schema.sql}"
SEED_FILE="${WEB9999_SEED:-$FIATLORD_DIR/build/web/api/web9999/seed.sql}"

# The old datadir. Only ever read, and only to move it into STATE_ROOT.
LEGACY_STATE="$REPO_DIR/node_modules/.fiatlord-mysql"

# A MySQL client would otherwise try this against the passwordless local root.
unset MYSQL_PWD || true

MYSQLD=""
MYSQL=""
MYSQLADMIN=""

note() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: fiatlord/local_mysql.sh [command] [options]

Commands
  start      Initialise the datadir if needed, start MySQL, apply the schema.
             This is the default. Safe to run on every workspace restore.
  stop       Shut the local server down.
  status     Print whether the local server is running.
  paths      Print the resolved state, datadir, socket/pipe and schema paths.
  seed       Load seed.sql into the database (explicit, never automatic).
  reset      Delete the local state. Requires --force.

Options
  --no-schema   start without applying schema.sql
  --migrate     move a legacy node_modules/.fiatlord-mysql datadir (start does
                this automatically when the new datadir does not exist yet)
  --force       reset: actually delete
  -h, --help    this text

Environment
  WEB9999_MYSQL_HOME   directory holding mysqld (or its bin/)
  WEB9999_MYSQL_STATE  state root, default fiatlord/.local/mysql
  WEB9999_MYSQL_PIPE   Windows named pipe name, default web9999_mysql
  WEB9999_DB_NAME      database name, default web9999
  WEB9999_SCHEMA       schema file, default build/web/api/web9999/schema.sql
  WEB9999_SEED         seed file, default build/web/api/web9999/seed.sql
EOF
}

is_windows() {
  case "$(uname -s 2>/dev/null)" in
    MINGW* | MSYS* | CYGWIN*) return 0 ;;
    *) return 1 ;;
  esac
}

first_executable() {
  local candidate
  for candidate in "$@"; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

find_mysqld() {
  local candidate
  if [ -n "${WEB9999_MYSQL_HOME:-}" ]; then
    first_executable \
      "$WEB9999_MYSQL_HOME/mysqld" \
      "$WEB9999_MYSQL_HOME/mysqld.exe" \
      "$WEB9999_MYSQL_HOME/bin/mysqld" \
      "$WEB9999_MYSQL_HOME/bin/mysqld.exe" \
      || die "WEB9999_MYSQL_HOME=$WEB9999_MYSQL_HOME holds no mysqld (or bin/mysqld)"
    return 0
  fi

  if command -v mysqld >/dev/null 2>&1; then
    command -v mysqld
    return 0
  fi

  for candidate in \
    /usr/sbin/mysqld \
    /usr/local/mysql/bin/mysqld \
    /opt/homebrew/opt/mysql/bin/mysqld \
    "$LEGACY_STATE/bin/mysqld" \
    "$LEGACY_STATE/bin/mysqld.exe"; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  if is_windows; then
    for candidate in \
      "/c/Program Files/MySQL/MySQL Server "*/bin/mysqld.exe \
      "/c/Program Files/MySQL/"*/bin/mysqld.exe \
      /c/tools/mysql*/bin/mysqld.exe \
      /c/mysql*/bin/mysqld.exe; do
      if [ -x "$candidate" ]; then
        printf '%s\n' "$candidate"
        return 0
      fi
    done
  fi

  die "no mysqld found: set WEB9999_MYSQL_HOME to the MySQL install directory (the one holding mysqld)"
}

resolve_tools() {
  local bin_dir
  MYSQLD="$(find_mysqld)"
  bin_dir="$(dirname "$MYSQLD")"

  MYSQL="$(first_executable "$bin_dir/mysql" "$bin_dir/mysql.exe" || true)"
  if [ -z "$MYSQL" ]; then
    MYSQL="$(command -v mysql 2>/dev/null || true)"
  fi
  MYSQLADMIN="$(first_executable "$bin_dir/mysqladmin" "$bin_dir/mysqladmin.exe" || true)"
  if [ -z "$MYSQLADMIN" ]; then
    MYSQLADMIN="$(command -v mysqladmin 2>/dev/null || true)"
  fi
}

# Connection arguments for every client call: the same socket/pipe the server
# was started with, and nothing that could reach a network.
connection_args() {
  CONN_ARGS=()
  if is_windows; then
    CONN_ARGS=(--protocol=PIPE "--socket=$PIPE_NAME")
  else
    CONN_ARGS=(--protocol=SOCKET "--socket=$SOCKET_FILE")
  fi
}

server_is_running() {
  [ -n "$MYSQLADMIN" ] || return 1
  "$MYSQLADMIN" "${CONN_ARGS[@]}" --connect-timeout=3 --user=root ping >/dev/null 2>&1
}

socket_description() {
  if is_windows; then
    printf 'pipe:%s\n' "$PIPE_NAME"
  else
    printf 'unix:%s\n' "$SOCKET_FILE"
  fi
}

ensure_layout() {
  mkdir -p "$DATA_DIR" "$RUN_DIR" "$LOG_DIR"
  chmod 700 "$STATE_ROOT" "$DATA_DIR" "$RUN_DIR"
  chmod 750 "$LOG_DIR"
}

migrate_legacy() {
  # Move a datadir left inside node_modules. Runs only when the new datadir is
  # absent, so a second start never touches the legacy tree again.
  if [ -d "$DATA_DIR/mysql" ]; then
    return 0
  fi
  if [ ! -d "$LEGACY_STATE" ]; then
    return 0
  fi

  local moved=0
  ensure_layout
  if [ -d "$LEGACY_STATE/data" ] && [ ! -d "$DATA_DIR/mysql" ]; then
    note "moving the legacy datadir out of node_modules"
    note "  from $LEGACY_STATE/data"
    note "  to   $DATA_DIR"
    # Copy then remove: a half-finished move must not destroy the only copy.
    cp -a "$LEGACY_STATE/data/." "$DATA_DIR/"
    rm -rf "$LEGACY_STATE/data"
    moved=1
  fi
  if [ "$moved" = 1 ]; then
    note "legacy datadir moved; node_modules can be replaced safely"
  fi
}

initialise_datadir() {
  if [ -d "$DATA_DIR/mysql" ]; then
    return 0
  fi
  # Anything already there is data this script did not create. Initialising over
  # it is how a restored workspace would lose the database, so refuse instead.
  if [ -n "$(ls -A "$DATA_DIR" 2>/dev/null || true)" ]; then
    die "$DATA_DIR is not empty but has no mysql/ directory: refusing to initialise over it (move it aside, or set WEB9999_MYSQL_STATE)"
  fi

  ensure_layout
  note "initialising an empty datadir at $DATA_DIR"
  local -a args=(--no-defaults --initialize-insecure "--datadir=$DATA_DIR" "--log-error=$ERR_LOG")
  if [ "$(id -u 2>/dev/null || echo 1)" = "0" ]; then
    args+=(--user=root)
  fi
  "$MYSQLD" "${args[@]}"
  [ -d "$DATA_DIR/mysql" ] || die "mysqld --initialize-insecure left no $DATA_DIR/mysql"
}

start_server() {
  if server_is_running; then
    note "mysqld is already running ($(socket_description))"
    return 0
  fi

  # A pid file whose process is gone is a crashed server, not a running one.
  if [ -f "$PID_FILE" ]; then
    note "removing a stale pid file ($PID_FILE)"
    rm -f "$PID_FILE"
  fi

  ensure_layout
  local -a args=(
    --no-defaults
    "--datadir=$DATA_DIR"
    --skip-networking
    --skip-name-resolve
    --local-infile=0
    --mysqlx=0
    "--pid-file=$PID_FILE"
    "--log-error=$ERR_LOG"
  )
  if is_windows; then
    args+=(--enable-named-pipe "--socket=$PIPE_NAME")
  else
    args+=("--socket=$SOCKET_FILE")
  fi

  note "starting mysqld on $(socket_description)"
  if command -v nohup >/dev/null 2>&1; then
    nohup "$MYSQLD" "${args[@]}" </dev/null >>"$OUT_LOG" 2>&1 &
  else
    "$MYSQLD" "${args[@]}" </dev/null >>"$OUT_LOG" 2>&1 &
  fi

  local attempt
  for attempt in $(seq 1 30); do
    if server_is_running; then
      note "mysqld is answering after ${attempt}s"
      return 0
    fi
    sleep 1
  done

  note "mysqld did not answer within 30s; last log lines:"
  tail -n 20 "$ERR_LOG" 2>/dev/null >&2 || true
  tail -n 20 "$OUT_LOG" 2>/dev/null >&2 || true
  die "local MySQL failed to start"
}

apply_schema() {
  [ "$APPLY_SCHEMA" = 1 ] || return 0
  if [ ! -f "$SCHEMA_FILE" ]; then
    note "no schema at $SCHEMA_FILE; database is empty"
    return 0
  fi
  [ -n "$MYSQL" ] || die "no mysql client next to $MYSQLD"

  "$MYSQL" "${CONN_ARGS[@]}" --user=root \
    -e "CREATE DATABASE IF NOT EXISTS \`$DB_NAME\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
  note "applying $SCHEMA_FILE"
  "$MYSQL" "${CONN_ARGS[@]}" --user=root "$DB_NAME" <"$SCHEMA_FILE"
}

load_seed() {
  if [ ! -f "$SEED_FILE" ]; then
    die "no seed at $SEED_FILE"
  fi
  [ -n "$MYSQL" ] || die "no mysql client next to $MYSQLD"
  note "loading $SEED_FILE into $DB_NAME"
  "$MYSQL" "${CONN_ARGS[@]}" --user=root "$DB_NAME" <"$SEED_FILE"
}

stop_server() {
  if ! server_is_running; then
    note "mysqld is not running"
    [ -f "$PID_FILE" ] && rm -f "$PID_FILE"
    return 0
  fi
  [ -n "$MYSQLADMIN" ] || die "no mysqladmin next to $MYSQLD"

  note "shutting mysqld down"
  "$MYSQLADMIN" "${CONN_ARGS[@]}" --connect-timeout=3 --user=root shutdown >/dev/null 2>&1 || true

  local attempt
  for attempt in $(seq 1 30); do
    if ! server_is_running; then
      rm -f "$PID_FILE"
      note "mysqld stopped after ${attempt}s"
      return 0
    fi
    sleep 1
  done
  die "mysqld did not stop within 30s (pid $([ -f "$PID_FILE" ] && cat "$PID_FILE" || echo unknown))"
}

show_paths() {
  note "state    $STATE_ROOT"
  note "data     $DATA_DIR"
  note "socket   $(socket_description)"
  note "pid      $PID_FILE"
  note "logs     $LOG_DIR"
  note "database $DB_NAME"
  if [ -f "$SCHEMA_FILE" ]; then
    note "schema   $SCHEMA_FILE"
  else
    note "schema   $SCHEMA_FILE (missing)"
  fi
  if [ -d "$LEGACY_STATE/data" ] && [ ! -d "$DATA_DIR/mysql" ]; then
    note "legacy   $LEGACY_STATE/data (moved on the next start)"
  fi
}

main() {
  local action="start"
  APPLY_SCHEMA=1
  local force=0

  while [ $# -gt 0 ]; do
    case "$1" in
      start | stop | status | paths | seed | reset) action="$1" ;;
      --no-schema) APPLY_SCHEMA=0 ;;
      --force) force=1 ;;
      -h | --help) usage; return 0 ;;
      *) usage >&2; die "unknown argument: $1" ;;
    esac
    shift
  done

  resolve_tools
  connection_args

  case "$action" in
    paths)
      show_paths
      ;;
    start)
      migrate_legacy
      initialise_datadir
      start_server
      apply_schema
      show_paths
      ;;
    seed)
      start_server
      load_seed
      ;;
    stop)
      stop_server
      ;;
    status)
      if server_is_running; then
        note "running ($(socket_description))"
      else
        note "stopped"
      fi
      ;;
    reset)
      if [ "$force" != 1 ]; then
        die "reset would delete $STATE_ROOT; re-run with --force"
      fi
      stop_server
      rm -rf "$STATE_ROOT"
      note "removed $STATE_ROOT"
      ;;
  esac
}

main "$@"
