#!/usr/bin/env bash
# Executes the real deploy_main against local disposable Git repositories and
# Docker/backup/lock stubs. No SSH, sudo, Docker daemon or real database is used.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEST_ROOT="$(mktemp -d)"
trap 'rm -rf "$TEST_ROOT"' EXIT
mkdir -p "$TEST_ROOT/bin" "$TEST_ROOT/origin"
TEST_REAL_GIT="$(command -v git)"
export TEST_REAL_GIT

g() { git -C "$TEST_ROOT/origin" -c user.name=synthetic-test -c user.email=synthetic@example.invalid -c commit.gpgsign=false -c core.hooksPath=/dev/null "$@"; }
g init -q -b main
mkdir -p "$TEST_ROOT/origin/drizzle"
printf 'CREATE TABLE base (id integer);\n' >"$TEST_ROOT/origin/drizzle/0000_base.sql"
g add -A; g commit -qm baseline
TEST_OLD="$(g rev-parse HEAD)"
printf 'synthetic application change\n' >"$TEST_ROOT/origin/application.txt"
g add -A; g commit -qm application
TEST_NO_MIGRATION="$(g rev-parse HEAD)"
printf 'CREATE TABLE additive (id integer);\n' >"$TEST_ROOT/origin/drizzle/0001_additive.sql"
g add -A; g commit -qm additive
TEST_NEW="$(g rev-parse HEAD)"

cat >"$TEST_ROOT/bin/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
event() { printf 'event:%s\n' "$*" >>"$TEST_TRACE"; }
printf 'docker %s\n' "$*" >>"$TEST_TRACE"
if [[ "$1" == tag && "$2" == fmcc:prev && "$TEST_CASE" == rollback_tag_failure ]]; then
  event rollback_tag_failure
  exit 102
fi
if [[ "$1" == tag || "$1" == image ]]; then exit 0; fi
if [[ "$1" == inspect ]]; then
  stage="$(cat "$TEST_STAGE")"
  if [[ "$stage" == old || "$TEST_CASE" == migration_success || "$TEST_CASE" == success_original_flag || "$TEST_CASE" == no_migration_success ]]; then
    echo healthy
  else
    echo unhealthy
  fi
  exit 0
fi
[[ "$1" == compose && "$2" == -f ]] || exit 90
shift 3
case "$1" in
  exec)
    [[ "$2" == -T && "$3" == db ]] || exit 91
    shift 3
    case "$1" in
      pg_dump)
        event dump
        [[ "$TEST_CASE" != dump_failure ]] || exit 92
        printf 'synthetic-predeploy-dump-%s\n' "$TEST_CASE"
        # Model a provider payment committed after the snapshot.
        printf 'payment-after-dump:%s\n' "$TEST_CASE" >>"$TEST_DB"
        ;;
      pg_restore)
        if [[ "${2:-}" == --list ]]; then
          event list
          cat >/dev/null
          lines=25; [[ "$TEST_CASE" != short_dump ]] || lines=5
          for ((i=0; i<lines; i++)); do printf 'synthetic archive entry %s\n' "$i"; done
          [[ "$TEST_CASE" != list_failure ]] || exit 93
        else
          event restore
          # A destructive restore would discard all post-dump writes.
          printf 'before-dump\n' >"$TEST_DB"
          content="$(cat)"
          [[ "$content" == "synthetic-predeploy-dump-$TEST_CASE" ]] || exit 94
          event "restore_payload=$content"
          [[ "$TEST_CASE" != restore_failure ]] || exit 95
        fi
        ;;
      psql) event reset_schema; : >"$TEST_DB" ;;
      *) exit 96 ;;
    esac
    ;;
  build)
    event build
    case "$TEST_CASE" in
      build_failure|rollback_checkout_failure|rollback_tag_failure) exit 97 ;;
    esac
    ;;
  up)
    flag="$(sed -n 's/^RUN_MIGRATIONS_ON_STARTUP=//p' "$CMD_DIR/.env")"
    if [[ " $* " == *" --no-build "* ]]; then
      event "up_old:flag=$flag"
      [[ "$(git -C "$CMD_DIR/src" rev-parse HEAD)" == "$TEST_OLD" ]] || exit 98
      printf old >"$TEST_STAGE"
    else
      event "up_new:flag=$flag"
      [[ "$(git -C "$CMD_DIR/src" rev-parse HEAD)" == "$TEST_TARGET" ]] || exit 99
      printf new >"$TEST_STAGE"
      if [[ "$TEST_TARGET" == "$TEST_NEW" ]]; then
        [[ -f "$CMD_DIR/MIGRATION_RECOVERY_REQUIRED" ]] || exit 104
        printf 'write-after-start:%s\n' "$TEST_CASE" >>"$TEST_DB"
      fi
      if [[ "$TEST_CASE" == up_failure ]]; then
        exit 105
      elif [[ "$TEST_CASE" == missing_backup ]]; then
        rm -f "$CMD_BKDIR"/*.dump "$CMD_BKDIR"/*.sha256
      elif [[ "$TEST_CASE" == corrupt_backup ]]; then
        for dump in "$CMD_BKDIR"/*.dump; do printf corrupt >"$dump"; done
      fi
    fi
    ;;
  stop)
    event stop
    [[ "$TEST_CASE" != stop_failure ]] || exit 100
    printf stopped >"$TEST_STAGE"
    ;;
  ps) echo synthetic-container ;;
  *) exit 101 ;;
esac
STUB

cat >"$TEST_ROOT/bin/git" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$TEST_CASE" == rollback_checkout_failure && $# -eq 6 && "$1" == -C && "$3" == checkout && "$4" == --quiet && "$5" == --detach && "$6" == "$TEST_OLD" ]]; then
  printf 'event:rollback_checkout_failure\n' >>"$TEST_TRACE"
  exit 103
fi
exec "$TEST_REAL_GIT" "$@"
STUB

cat >"$TEST_ROOT/bin/sleep" <<'STUB'
#!/usr/bin/env bash
# Health checks execute normally but consume no wall-clock delay in this suite.
exit 0
STUB
chmod 700 "$TEST_ROOT/bin/docker" "$TEST_ROOT/bin/git" "$TEST_ROOT/bin/sleep"

cat >"$TEST_ROOT/driver.sh" <<'DRIVER'
#!/usr/bin/env bash
set -euo pipefail
export CMD_LIB_ONLY=1
# shellcheck source=/dev/null
source "$TEST_DEPLOY_SCRIPT"
acquire_deploy_lock() { printf 'event:lock\n' >>"$TEST_TRACE"; }
run_predeploy_backup() {
  printf 'event:backup_initial\n' >>"$TEST_TRACE"
  [[ "$TEST_CASE" != initial_backup_failure ]]
}
deploy_main command "$TEST_TARGET"
DRIVER

fail() {
  echo "FAIL: $TEST_CASE: $*" >&2
  cat "$TEST_CASE_ROOT/output" "$TEST_TRACE" >&2
  exit 1
}
count_event() { grep -c "^event:$1" "$TEST_TRACE" || true; }
expect_count() { [[ "$(count_event "$1")" == "$2" ]] || fail "expected $2 event(s) $1"; }

run_case() {
  export TEST_CASE="$1" TEST_CASE_ROOT="$TEST_ROOT/$1"
  local expected="$2" prior_flag="${3:-false}" final_flag="${4:-${3:-false}}" status
  export CMD_DIR="$TEST_CASE_ROOT/app" CMD_LOG="$TEST_CASE_ROOT/deploy.log" CMD_BKDIR="$TEST_CASE_ROOT/backups"
  export TEST_TRACE="$TEST_CASE_ROOT/trace" TEST_STAGE="$TEST_CASE_ROOT/stage" TEST_OLD
  export TEST_DB="$TEST_CASE_ROOT/synthetic-db"
  export TEST_TARGET="$TEST_NEW" TEST_DEPLOY_SCRIPT="$SCRIPT_DIR/deploy-app"
  export TEST_NEW
  case "$TEST_CASE" in no_migration_success|no_migration_failure) TEST_TARGET="$TEST_NO_MIGRATION" ;; esac
  mkdir -p "$CMD_DIR" "$CMD_BKDIR"
  : >"$TEST_TRACE"; printf old >"$TEST_STAGE"
  printf 'before-dump\n' >"$TEST_DB"
  git clone --quiet --no-hardlinks "$TEST_ROOT/origin" "$CMD_DIR/src"
  git -C "$CMD_DIR/src" checkout --quiet --detach "$TEST_OLD"
  printf 'services: {app: {}, db: {}}\n' >"$CMD_DIR/docker-compose.yml"
  printf 'RUN_MIGRATIONS_ON_STARTUP=%s\nRENDER_GIT_COMMIT=%s\n' "$prior_flag" "$TEST_OLD" >"$CMD_DIR/.env"
  printf '%s\n' "$TEST_OLD" >"$CMD_DIR/DEPLOYED_SHA"
  if env PATH="$TEST_ROOT/bin:$PATH" bash "$TEST_ROOT/driver.sh" >"$TEST_CASE_ROOT/output" 2>&1; then status=0; else status=$?; fi
  [[ "$status" == "$expected" ]] || fail "expected exit $expected, got $status"
  expect_count lock 1; expect_count backup_initial 1
  [[ "$(sed -n 's/^RUN_MIGRATIONS_ON_STARTUP=//p' "$CMD_DIR/.env")" == "$final_flag" ]] || fail "incorrect persistent migration flag"
  expect_count reset_schema 0; expect_count 'restore$' 0
  grep -Fxq before-dump "$TEST_DB" || fail "original data lost"
  if [[ "$expected" == 0 ]]; then
    [[ "$(cat "$CMD_DIR/DEPLOYED_SHA")" == "$TEST_TARGET" ]] || fail "success did not record exact deployed SHA"
  else
    [[ "$(cat "$CMD_DIR/DEPLOYED_SHA")" == "$TEST_OLD" ]] || fail "failed deploy was recorded as successful"
  fi
}

expect_recovery_marker() {
  local marker="$CMD_DIR/MIGRATION_RECOVERY_REQUIRED"
  [[ -f "$marker" ]] || fail "missing persistent recovery marker"
  [[ "$(stat -c '%a' "$marker")" == 600 ]] || fail "recovery marker permissions"
  grep -Fxq "old=$TEST_OLD" "$marker" || fail "incorrect previous SHA in marker"
  grep -Fxq "candidate=$TEST_NEW" "$marker" || fail "incorrect candidate in marker"
  grep -q '^dump=.' "$marker" || fail "missing dump reference in marker"
}

for scenario in migration_failure rollback_original_flag missing_backup corrupt_backup restore_failure up_failure stop_failure; do
  prior=false; [[ "$scenario" != rollback_original_flag ]] || prior=true
  run_case "$scenario" 1 "$prior" false
  expect_count dump 1; expect_count list 1; expect_count stop 1
  expect_count up_new:flag=true 1; expect_count up_old 0
  expect_recovery_marker
  grep -Fxq "previous_migration_flag=$prior" "$CMD_DIR/MIGRATION_RECOVERY_REQUIRED" || fail "original flag not preserved"
  grep -Fxq "payment-after-dump:$scenario" "$TEST_DB" || fail "post-dump payment lost"
  grep -Fxq "write-after-start:$scenario" "$TEST_DB" || fail "candidate write lost"
  [[ "$(git -C "$CMD_DIR/src" rev-parse HEAD)" == "$TEST_NEW" ]] || fail "candidate checkout must be retained"
  grep -q 'RECOVERY_REQUIRED:' "$CMD_LOG" || fail "missing recovery alert"
  if [[ "$scenario" == stop_failure ]]; then
    grep -q 'app nao foi confirmado parado' "$CMD_LOG" || fail "stop uncertainty not reported"
  else
    [[ "$(cat "$TEST_STAGE")" == stopped ]] || fail "app restarted after migration failure"
  fi
  # Same SHA must not bypass the recovery marker or repeat any provider writes.
  retry_status=0
  env PATH="$TEST_ROOT/bin:$PATH" bash "$TEST_ROOT/driver.sh" >>"$TEST_CASE_ROOT/output" 2>&1 || retry_status=$?
  [[ "$retry_status" == 7 ]] || fail "retry did not fail closed"
  expect_count lock 2; expect_count backup_initial 1; expect_count up_new:flag=true 1
  expect_count reset_schema 0; expect_count 'restore$' 0; expect_count up_old 0
  expect_recovery_marker
done

run_case rollback_checkout_failure 103 true
expect_count stop 0; expect_count up_new 0; expect_count rollback_checkout_failure 1; expect_count up_old 0
[[ "$(cat "$TEST_STAGE")" == old ]] || fail "old running app was changed"
[[ "$(git -C "$CMD_DIR/src" rev-parse HEAD)" == "$TEST_NEW" ]] || fail "failed checkout changed HEAD"
grep -q 'recuperacao interrompida; flag de migracao restaurada' "$CMD_LOG" || fail "flag cleanup not reported"
expect_recovery_marker

run_case rollback_tag_failure 102 true
expect_count stop 0; expect_count up_new 0; expect_count rollback_tag_failure 1; expect_count up_old 0
[[ "$(cat "$TEST_STAGE")" == old ]] || fail "old running app was changed"
[[ "$(git -C "$CMD_DIR/src" rev-parse HEAD)" == "$TEST_OLD" ]] || fail "checkout did not finish before tag failure"
grep -q 'recuperacao interrompida; flag de migracao restaurada' "$CMD_LOG" || fail "flag cleanup not reported"
expect_recovery_marker

for scenario in migration_success success_original_flag; do
  prior=false; [[ "$scenario" != success_original_flag ]] || prior=true
  run_case "$scenario" 0 "$prior"
  expect_count dump 1; expect_count up_new:flag=true 1; expect_count stop 0; expect_count up_old 0
  [[ ! -e "$CMD_DIR/MIGRATION_RECOVERY_REQUIRED" ]] || fail "successful migration left marker"
  grep -Fxq "payment-after-dump:$scenario" "$TEST_DB" || fail "post-dump payment lost"
done

run_case no_migration_success 0
expect_count dump 0; expect_count list 0; expect_count up_new:flag=false 1
[[ ! -e "$CMD_DIR/MIGRATION_RECOVERY_REQUIRED" ]] || fail "unnecessary marker"

run_case no_migration_failure 1
expect_count dump 0; expect_count up_new:flag=false 1; expect_count up_old:flag=false 1
[[ ! -e "$CMD_DIR/MIGRATION_RECOVERY_REQUIRED" ]] || fail "unnecessary marker"
grep -q 'VOLTA CONCLUIDA:' "$CMD_LOG" || fail "normal image rollback regressed"

run_case build_failure 1
expect_count dump 1; expect_count build 1; expect_count up_new 0; expect_count stop 0; expect_count up_old:flag=false 1
[[ ! -e "$CMD_DIR/MIGRATION_RECOVERY_REQUIRED" ]] || fail "safe pre-start rollback left marker"
grep -Fxq 'payment-after-dump:build_failure' "$TEST_DB" || fail "post-dump payment lost"

for scenario in dump_failure list_failure short_dump; do
  run_case "$scenario" 6
  expect_count dump 1; expect_count build 0; expect_count up_new 0
  [[ "$(git -C "$CMD_DIR/src" rev-parse HEAD)" == "$TEST_OLD" ]] || fail "backup failure changed checkout"
  [[ ! -e "$CMD_DIR/MIGRATION_RECOVERY_REQUIRED" ]] || fail "backup failure left marker"
done

run_case initial_backup_failure 6
expect_count dump 0; expect_count build 0; expect_count up_new 0
[[ ! -e "$CMD_DIR/MIGRATION_RECOVERY_REQUIRED" ]] || fail "backup failure left marker"

echo "Contabo deploy rollback: 18 synthetic scenarios and 7 blocked retries; post-dump data preserved; no server, Docker daemon or real database used."
