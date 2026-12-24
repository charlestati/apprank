#!/bin/bash

# One local collection cycle, run from a machine Apple will actually answer.
#
# Why this exists: Apple rate-limits the public iTunes endpoints per IP, and
# every Cloudflare Worker egresses from a shared pool that is already spent, so
# the deployed collector is throttled to a standstill (see CLAUDE.md, invariant
# 4). This runs the *same* collector code under `wrangler dev` with remote D1
# and R2 bindings, so the observations it writes carry the same normaliser, the
# same provenance and the same idempotent keys as the scheduler's own.
#
# It is deliberately not a second scheduler. It crawls only what D1 says is
# due, at the fixed SPACING below rather than lib/pacing.ts's adaptive rate,
# and ends the cycle on the first throttle, crawl or step alike.
#
# Exit status, which is the only thing a scheduler sees:
#   0  everything due was collected and verify passed
#   1  verify found an inconsistency, or the cycle could not start
#   2  verify could not read the database, so nothing was checked
#   3  verify passed, but the cycle was throttled, stopped with work still due,
#      or lost a unit it did reach (a refused search, a failed fan-out). On GitHub Actions there is one cron a day, so this red run is the
#      alert that a day went partly uncollected; loop.sh logs it and tries
#      again an interval later.
#   4  the port was held: another cycle is still running, and this one
#      collected nothing
set -uo pipefail

# launchd starts jobs with a minimal PATH, not the interactive shell's, so
# `npx` is absent and every wrangler call fails with "command not found".
# Resolve the toolchain explicitly rather than depending on inherited env.
for candidate in "$HOME/.vite-plus/bin" /opt/homebrew/bin /usr/local/bin; do
  [ -x "$candidate/npx" ] && PATH="$candidate:$PATH" && break
done
export PATH

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COLLECTOR="$ROOT/apps/collector"
CONFIG="wrangler.localcrawl.jsonc"
PORT="${APPRANK_REFRESH_PORT:-8799}"
BASE="http://localhost:$PORT/admin/run"
LOG_DIR="${APPRANK_LOG_DIR:-$HOME/Library/Logs/apprank}"
STATE_DIR="$LOG_DIR/state"
# Seconds between fetches. Apple documents the Search API at "approximately 20
# calls per minute (subject to change)", so 3.75s is 16/min: inside the stated
# limit with room to spare, and above the 3s spacing developers report as
# reliable. Reputation of the egress IP binds harder than the number does, so
# treat this as the operating point to walk back from, not a target: the first
# throttle ends the cycle, and loop.sh tries again an INTERVAL later.
SPACING="${APPRANK_REFRESH_SPACING:-3.75}"
# The step loop gets its own, slower value. The two loops look alike and are
# not: a keyword search takes Apple ~2.7s to answer, so the crawl loop is paced
# largely by its own latency and lands near 10s a unit whatever this is set to.
# The app-level pulls (lookup, reviews, charts) return small bodies fast, so
# there the sleep is the whole interval, and at 3.75s they drew a 403 and an
# abandoned batch within five minutes. Slow the loop that actually throttles,
# not the one that does not.
STEP_SPACING="${APPRANK_REFRESH_STEP_SPACING:-10}"
# Ceilings on one cycle, in units. Measured: a crawl costs ~10s (Apple's own
# latency, mostly) and a step ~13s, so these two are roughly 83 and 17 minutes
# of wall clock. The workflow's timeout-minutes keeps more than that, for the
# warm-up, the daily fan-out and the ERROR_PAUSE retries around them.
#
# The pair ceiling has to clear the tracked set or the tail is never reached:
# ordering is overdue-age x storefront weight, so a cap below the set count
# starves the lowest-weighted storefront every run rather than sharing the
# shortfall. Nothing is lost when it does bind, since an uncrawled pair stays
# due, but it is silent, so keep this above the pair count.
#
# A stalled request burns an iteration too, so the margin over the pair count
# has to cover the cycle's misses as well: 387 pairs and 25 stalls came within
# eight iterations of the former ceiling of 420.
MAX_UNITS="${APPRANK_REFRESH_MAX_UNITS:-500}"
# Consecutive stalls that mean the dev session is wedged rather than slow. A
# stall is either a request that timed out or one that came back as a 500. Both
# count, because D1 has twice now gone away mid-crawl (an "internal error" for
# a few minutes, a dropped connection once) and a single such answer used to
# end the whole cycle with 135 pairs still due.
MAX_MISSES="${APPRANK_REFRESH_MAX_MISSES:-3}"
# Seconds to wait after a 500 before trying again. Longer than SPACING on
# purpose: a D1 blip lasts minutes, not seconds, and three retries at crawl
# pace would all land inside the same outage.
ERROR_PAUSE="${APPRANK_REFRESH_ERROR_PAUSE:-60}"
MAX_STEPS="${APPRANK_REFRESH_MAX_STEPS:-80}"

mkdir -p "$LOG_DIR" "$STATE_DIR"
LOG="$LOG_DIR/refresh-$(date -u +%Y-%m-%d).log"
# Every line goes to both the log file and stderr. The file is what the local
# loop keeps; stderr is what a CI job shows. Logging only to a file made a
# failed run completely opaque when the artifact upload found nothing.
say() {
  printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$LOG" >&2
}

# Strip the keyword out of a response body before it is logged. This log ships
# as a CI artifact, and on a public repository both artifacts and job logs are
# readable by anyone with the run URL, and the tracked keyword set is the
# operator's ASO strategy and has no business being published with it. Applied
# to every body logged whole, not only the ones known to carry the field today.
#
# `threw` goes too: it is a raw exception message, written by whatever failed,
# and nothing promises it names no term. The same text is in fetch_error.message
# for whoever can read the database.
redact() {
  printf '%s' "$1" | sed -E \
    -e 's/"keyword":"([^"\\]|\\.)*"/"keyword":"<redacted>"/g' \
    -e 's/"threw":"([^"\\]|\\.)*"/"threw":"<redacted, see fetch_error>"/g'
}

# The first line of an error body. wrangler's dev middleware answers a thrown
# error with the whole stack, and the frames name nothing the log needs: the
# message is the diagnosis, and the file already keeps the full wrangler log.
headline() {
  redact "$1" | head -n 1
}

cd "$COLLECTOR" || { say "FATAL cannot cd to $COLLECTOR"; exit 1; }
[ -f "$CONFIG" ] || { say "FATAL missing $CONFIG"; exit 1; }
# A config written before WORK_LOOP existed starts the Durable Object's own
# alarm loop beside this script, which fetches past SPACING and sometimes the
# very unit this script is on (CLAUDE.md, invariant 4). The file is generated
# once on a laptop and never per cycle, so an old one has to be refused here.
grep -q '"WORK_LOOP": "off"' "$CONFIG" || {
  say "FATAL $CONFIG predates WORK_LOOP; regenerate it: D1_DATABASE_ID=... node scripts/local-refresh/write-config.mjs"
  exit 1
}
[ -f .dev.vars ] || { say "FATAL missing .dev.vars (ADMIN_TOKEN)"; exit 1; }
TOKEN="$(sed -n 's/^ADMIN_TOKEN=//p' .dev.vars | head -1)"
[ -n "$TOKEN" ] || { say "FATAL ADMIN_TOKEN empty"; exit 1; }

# A previous cycle still running, or one that died and left a workerd child
# behind, holds the port; refuse rather than fight it. Not a success: this cycle
# collected nothing, and answering 0 let an orphan turn every later cycle into
# a green no-op. Its own code, so a supervisor can tell an overlap (which clears
# by itself) from a failure.
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  say "SKIP port $PORT already in use: a cycle is still running, or left a process behind (lsof -nP -iTCP:$PORT)"
  exit 4
fi

say "=== cycle start ==="
# One log per cycle. A shared daily file made the readiness grep match the
# *previous* cycle's "Ready on" line, so the warm-up fired at a server that had
# not started yet and the whole cycle failed in under a second.
DEV_LOG="$LOG_DIR/wrangler-$(date -u +%Y%m%dT%H%M%S).log"
# No TTY under launchd: wrangler dev is an interactive command, and left to
# infer that for itself it stalls part-way through establishing the remote
# binding session. Say so explicitly and give it a closed stdin.
npx wrangler dev -c "$CONFIG" --port "$PORT" \
  --show-interactive-dev-session=false </dev/null >>"$DEV_LOG" 2>&1 &
DEV_PID=$!
cleanup() {
  kill "$DEV_PID" 2>/dev/null
  # wrangler spawns a supervisor and workerd children; the group goes together.
  pkill -P "$DEV_PID" 2>/dev/null
  wait "$DEV_PID" 2>/dev/null
}
trap cleanup EXIT

# Wait for wrangler's own readiness line rather than probing HTTP: the port
# accepts connections before the remote D1/R2 session is established, so an
# early request can block for minutes.
for _ in $(seq 1 60); do
  grep -q "Ready on" "$DEV_LOG" 2>/dev/null && break
  sleep 2
done
if ! grep -q "Ready on" "$DEV_LOG" 2>/dev/null; then
  say "FATAL dev server never came up; see $DEV_LOG"
  exit 1
fi

# A crawl answers in about three seconds and a step in a little over ten, so
# this ceiling is not a latency allowance: it is how long a *stalled* request
# costs before the loop can retry it. The remote D1 and R2 bindings fail inside
# the dev session often enough to matter (hundreds of "internal error;
# reference=" lines in a normal cycle, a couple of dozen of which never answer
# at all), and at the former 300s a run spent two of its three and a half hours
# waiting on them and was killed by the workflow timeout with the step queue
# still draining. Short enough that a stall is cheap, long enough that a slow
# answer is not mistaken for one; MAX_MISSES still ends a wedged session.
#
# Above the collector's own 60s limit on one Apple request, so that a hung
# search comes back as an answer naming its pair rather than as silence.
REQUEST_TIMEOUT="${APPRANK_REFRESH_REQUEST_TIMEOUT:-75}"
# The two calls that are not one paced fetch, and must not inherit that
# ceiling. The warm-up opens the remote-binding session cold, and the daily
# fan-out recomputes cadence and difficulty across every tracked pair before it
# queues anything; both have answered in under ten seconds so far, and both
# grow with the tracked set. Cutting either short costs the whole day rather
# than one unit, which is the wrong side to be wrong on: they happen once per
# cycle, so a generous ceiling costs nothing until it is needed.
SLOW_TIMEOUT="${APPRANK_REFRESH_SLOW_TIMEOUT:-300}"
# The token goes to curl on stdin, never on its command line: argv is readable
# by every process on the machine through ps, which collect.yml goes out of its
# way to avoid by writing it to .dev.vars rather than the environment.
post() {
  printf 'Authorization: Bearer %s\n' "$TOKEN" |
    curl -s --max-time "${2:-$REQUEST_TIMEOUT}" -X POST -H @- "$BASE?job=$1"
}

# First authenticated call opens the remote-binding session and can take far
# longer than a steady-state one. Spend that latency on a job that touches no
# Apple endpoint, so a slow start never looks like a throttle.
#
# Retried like every other D1-backed request here, and for a stronger reason:
# this is the one that opens the session cold, so it is the likeliest to catch
# a dropped connection, and it fires before a single pair has been crawled. A
# 2026-09-11 run died here on "Network connection lost" and lost the whole day,
# which no later retry can give back (CLAUDE.md, invariant 1). Cadence only
# reads state and recomputes intervals, so a repeat costs nothing but the call.
warm_tries=0
while :; do
  warm="$(post cadence "$SLOW_TIMEOUT")"
  case "$warm" in
    *'"ok":true'*) say "warm-up ok"; break ;;
  esac
  warm_tries=$((warm_tries + 1))
  if [ "$warm_tries" -ge "$MAX_MISSES" ]; then
    say "FATAL warm-up failed $warm_tries times: $(headline "${warm:-<empty response>}")"
    exit 1
  fi
  say "warm-up failed (try $warm_tries of $MAX_MISSES), pausing ${ERROR_PAUSE}s: $(headline "${warm:-<empty response>}")"
  sleep "$ERROR_PAUSE"
done

crawled=0
throttled=0
units=0
# Whether the cycle ended with work it knows it left behind: a crawl loop that
# stopped before D1 said nothing was due, or a step queue that was not drained.
incomplete=1
# Pairs whose crawl stored nothing, each id between spaces. A later pass that
# collects one takes it off; whatever is left at the end is a rank lost today,
# however smoothly the loop went on past it.
failed_pairs=" "
crawl_due() {
  local misses=0 r pair
  incomplete=1
  while [ "$units" -lt "$MAX_UNITS" ]; do
    units=$((units + 1))
    r="$(post crawl)"
    # The pair id, never the keyword (see redact), because an id means nothing
    # without the database.
    pair="$(printf '%s' "$r" | sed -n 's/.*"pairId":\([0-9]*\).*/\1/p')"
    case "$r" in
      *'"empty":true'*) incomplete=0; say "drained after $crawled pair(s)"; return ;;
      *'"throttled":true'*)
        throttled=1
        say "THROTTLED, stopping this cycle: $(redact "$r")"
        return ;;
      *'"stored":false'*)
        failed_pairs="${failed_pairs/ $pair / }$pair "
        case "$r" in
          *'"retry":true'*)
            # The crawl threw and the collector put the pair aside for a few
            # minutes. One is a bad pair or a blip; a run of them, each a
            # different pair, is a wedged session.
            misses=$((misses + 1))
            say "crawl of pair $pair threw (miss $misses of $MAX_MISSES)"
            [ "$misses" -ge "$MAX_MISSES" ] && { say "stopping after $misses consecutive failed requests"; return; }
            sleep "$ERROR_PAUSE" ;;
          *)
            misses=0
            say "pair $pair stored nothing, see fetch_error"
            sleep "$SPACING" ;;
        esac ;;
      *'"empty":false'*)
        crawled=$((crawled + 1))
        failed_pairs="${failed_pairs/ $pair / }"
        # A crawl that worked clears the miss count: only *consecutive* stalls
        # mean the session is wedged. Without this, two unrelated timeouts half
        # an hour apart abandon a window that was collecting fine.
        misses=0
        say "crawled pair $pair"
        sleep "$SPACING" ;;
      "")
        # An empty body is a timeout, not an answer. `wrangler dev` occasionally
        # stalls a request for the full --max-time; retry rather than give up on
        # a window that cannot be collected later.
        misses=$((misses + 1))
        say "empty response (miss $misses of $MAX_MISSES)"
        [ "$misses" -ge "$MAX_MISSES" ] && { say "stopping after $misses consecutive empty responses"; return; }
        sleep "$SPACING" ;;
      *)
        # A 500, most often D1 failing behind the binding. Treated like a
        # timeout: a transient one clears on retry, and a genuine bug still
        # stops the loop after MAX_MISSES in a row, with its message in the log
        # each time.
        misses=$((misses + 1))
        say "error response (miss $misses of $MAX_MISSES): $(headline "$r")"
        [ "$misses" -ge "$MAX_MISSES" ] && { say "stopping after $misses consecutive failed requests"; return; }
        sleep "$ERROR_PAUSE" ;;
    esac
  done
}
crawl_due

# App-level pulls: metadata lookup, ratings, reviews, charts, compaction, ASC.
#
# These are enqueued by the 03:00 cron into *production's* Durable Object and
# then die there: they hit the same public iTunes endpoints as the crawler, from
# the same blocked Cloudflare addresses, so they throttle, retry, and end in
# `pull_abandoned`. Running the same fan-out here puts them on an IP Apple
# answers. The DO queue is local to this dev session and persists in
# .wrangler/state, so anything a previous cycle left behind drains too.
#
# Once per UTC day, because that is the grain every one of these writes uses.
#
# Retried on failure with the same pause as the crawl loop. The fan-out opens
# with a D1 write, so it is the request most likely to catch an outage, and a
# retry is safe: every pull it queues writes on a per-day key, so the worst a
# duplicate task costs is the fetches, never a second row.
daily_failed=0
DAILY_MARKER="$STATE_DIR/daily-$(date -u +%F).done"
if [ "$throttled" -eq 0 ] && [ ! -f "$DAILY_MARKER" ]; then
  tries=0
  while :; do
    d="$(post daily "$SLOW_TIMEOUT")"
    case "$d" in
      *'"queued"'*) say "daily fan-out queued: $d"; : >"$DAILY_MARKER"; break ;;
    esac
    tries=$((tries + 1))
    if [ "$tries" -ge "$MAX_MISSES" ]; then
      # Nothing was queued, so the drain below finds an empty queue and would
      # call the day complete without its ratings, reviews and charts.
      daily_failed=1
      say "daily fan-out failed $tries times, will retry next cycle: $(headline "${d:-<empty response>}")"
      break
    fi
    say "daily fan-out failed (try $tries of $MAX_MISSES), pausing ${ERROR_PAUSE}s: $(headline "${d:-<empty response>}")"
    sleep "$ERROR_PAUSE"
  done
fi

# Every step is an Apple fetch from the same address the crawl just got
# throttled on, so a throttled cycle drains nothing (CLAUDE.md, invariant 4).
# The queue persists in .wrangler/state and the next cycle picks it up.
steps=0
step_fails=0
lost_units=0
[ "$throttled" -eq 1 ] && say "skipping the step drain: throttled"
# The queue dies with this dev session on a runner, so a drain that stops short
# leaves units nobody will fetch today.
drained=0
for _ in $(seq 1 "$MAX_STEPS"); do
  [ "$throttled" -eq 1 ] && break
  r="$(post step)"
  case "$r" in
    *'"empty":true'*) drained=1; [ "$steps" -gt 0 ] && say "queue drained after $steps step(s)"; break ;;
    *'"errorClass":"throttled"'*|*'"errorClass":"rate_limited"'*)
      # Back-pressure, not a bad unit: the task is requeued, and retrying it
      # here is the hammering the throttle asked us to stop. Checked before
      # "ok" because a task can record a throttle and still return.
      steps=$((steps + 1)); throttled=1
      say "THROTTLED on a step, stopping this cycle: $(redact "$r")"
      break ;;
    *'"ok":true'*)
      steps=$((steps + 1)); step_fails=0
      say "step: $(redact "$r")"
      sleep "$STEP_SPACING" ;;
    "")
      step_fails=$((step_fails + 1))
      say "step: empty response ($step_fails)"
      [ "$step_fails" -ge 2 ] && { say "stopping drain after repeated empty responses"; break; }
      sleep "$STEP_SPACING" ;;
    *)
      # A step that records a fetch_error still returns and still advances the
      # queue, so one bad unit must not end the drain, only a run of them.
      steps=$((steps + 1)); step_fails=$((step_fails + 1))
      # These classes consume the unit: nothing will fetch it again today. A
      # throw is retried by the queue, and the rest are findings about Apple.
      case "$r" in
        *'"errorClass":"http_error"'*|*'"errorClass":"invalid_body"'*|*'"errorClass":"pull_abandoned"'*)
          lost_units=$((lost_units + 1)) ;;
      esac
      say "step (recorded an error): $(redact "$r")"
      [ "$step_fails" -ge 4 ] && { say "stopping drain after $step_fails failing steps"; break; }
      sleep "$STEP_SPACING" ;;
  esac
done

# A pair that threw was set aside for a few minutes, which the step drain has
# usually outlasted. This is its last chance today.
if [ "$throttled" -eq 0 ] && [ "$failed_pairs" != " " ]; then
  say "second pass for the pairs that failed:$failed_pairs"
  crawl_due
fi

[ "$throttled" -eq 0 ] && [ "$drained" -eq 0 ] && incomplete=1
if [ "$failed_pairs" != " " ] || [ "$daily_failed" -eq 1 ] || [ "$lost_units" -gt 0 ]; then
  incomplete=1
  say "LOST TODAY: pairs:${failed_pairs}daily_failed=$daily_failed step_units=$lost_units"
fi
say "crawled=$crawled throttled=$throttled steps=$steps incomplete=$incomplete"
printf '%s crawled=%s throttled=%s steps=%s incomplete=%s\n' "$(date -u +%FT%TZ)" "$crawled" "$throttled" "$steps" "$incomplete" \
  >>"$STATE_DIR/cycles.tsv"

"$ROOT/scripts/local-refresh/verify.sh" >>"$LOG" 2>&1
verify_status=$?
# 2 is verify's own code for "could not read the database": nothing was
# checked, and nothing is known to be wrong. It still fails the cycle, since an
# unverified day is not a verified one, but the summary must not read as a
# consistency failure when the only fact is that D1 was unreachable.
case "$verify_status" in
  0) say "verify ok" ;;
  2) say "verify skipped: database unreachable (exit 2), nothing checked" ;;
  *) say "verify FAILED (exit $verify_status), see $LOG" ;;
esac
# Keep only the last day of per-cycle wrangler logs.
find "$LOG_DIR" -name 'wrangler-*.log' -mtime +1 -delete 2>/dev/null
# Verify speaks first: an inconsistency in what was written outranks a shortfall
# in how much was. Only a verified cycle is then judged on whether it finished,
# because a green run on a day Apple throttled the first request told nobody
# that the day's ranks were gone (invariant 1).
status="$verify_status"
if [ "$status" -eq 0 ] && { [ "$throttled" -eq 1 ] || [ "$incomplete" -eq 1 ]; }; then
  say "INCOMPLETE: throttled=$throttled, work left or lost=$incomplete; exiting 3"
  status=3
fi
say "=== cycle end ==="
exit "$status"
