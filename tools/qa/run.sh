#!/usr/bin/env bash
set -uo pipefail
# Boot instrumentation, first thing: the 60-minute step budget used to be shared by a boot nobody could see and a script
# nobody could time. Now the boot is timed and capped, so a slow or dead image is named instead of eating the script's time.
# Host evidence: if the runner OOM-kills qemu, no logcat line survives - only the host's own record does.
mkdir -p qa-out
# Bounded teardown. The step used to sit at its 60-minute cap because the action's own shutdown waits on an emulator that
# is already dead; this script returns in about two minutes and then nothing was left to end it. Killing the emulator here
# means the action has nothing to wait for, and whatever hangs, hangs after our evidence is on disk.
#
# The monitors started further down die here too. A monitor that outlives this script holds the step's stdout open, so the
# step ends on that monitor's timeout instead of on this script's exit code - which is exactly what happened on run
# 48514006689, where the script's own last line was at 184s and the job ended 58 minutes later.
MON_PIDS=()
stop_monitors() {
  for p in ${MON_PIDS[@]+"${MON_PIDS[@]}"}; do kill -9 "$p" >/dev/null 2>&1 || true; done
  MON_PIDS=()
  pkill -9 -f 'adb logcat' >/dev/null 2>&1 || true
  pkill -9 -f 'qa-out/top.txt' >/dev/null 2>&1 || true
  pkill -9 -f 'qa-out/hostmem.txt' >/dev/null 2>&1 || true
}
on_exit() {
  rc=$?
  stop_monitors
  timeout 20 adb emu kill >/dev/null 2>&1 || true
  pkill -9 -f qemu-system-x86_64 >/dev/null 2>&1 || true
  exit $rc
}
trap on_exit EXIT
{ echo "== free before the run"; free -m; echo "== cpus"; nproc; echo "== kernel"; uname -a; } > qa-out/host-before.txt 2>&1
{ echo "== oom lines before"; sudo dmesg 2>/dev/null | grep -iE 'oom|killed process|qemu' | tail -20; } >> qa-out/host-before.txt 2>&1 || true
echo "BOOT start $(date -u +%H:%M:%SZ) (t=0s)"
BOOT_T0=$(date +%s)
timeout 120 adb wait-for-device || { echo "::error::no device appeared within 120s"; exit 5; }
echo "BOOT device present at $(( $(date +%s) - BOOT_T0 ))s"
BOOTED=no
for i in $(seq 1 48); do
  if [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; then BOOTED=yes; break; fi
  [ $((i % 10)) -eq 0 ] && echo "BOOT still booting at $(( $(date +%s) - BOOT_T0 ))s"
  sleep 10
done
echo "BOOT boot_completed=$BOOTED after $(( $(date +%s) - BOOT_T0 ))s"
[ "$BOOTED" = "yes" ] || { echo "::error::the emulator never finished booting within 8 minutes"; exit 5; }
APK="${QA_APK:-$(ls android/app/build/outputs/apk/debug/*x86_64*.apk | head -n1)}"
echo "installing $APK"; adb install -r -g "$APK" || { echo "::error::the APK did not install on the device"; exit 5; }
unzip -l "$APK" | grep -E "packs/|assets/public/index" | head; adb shell pm list packages | grep grandmaster
adb shell dumpsys package org.grandmasterforge.app | grep -E "versionName|signatures|Signing" | head -5 || true
adb shell cmd package resolve-activity --brief org.grandmasterforge.app | tail -1
mkdir -p qa-out
# Every monitor is backgrounded with its stdout redirected and its PID kept, so the trap can kill it and the step ends
# on this script's exit code. That is the whole difference between a 25-minute step and a 55-minute one.
adb logcat -v time > qa-out/logcat-live.txt 2>&1 & MON_PIDS+=($!)
( while true; do date -u +%H:%M:%S >> qa-out/hostmem.txt; free -m | sed -n 1,2p >> qa-out/hostmem.txt; sleep 20; done > /dev/null 2>&1 ) & MON_PIDS+=($!)
# Is the emulator itself starved? One sample every 10 s: pegged at 100% means CPU-bound, idle means a real deadlock.
# The whole sampler is redirected, like the two above it. Without that it inherits the step's stdout and keeps the log
# pipe open after the evidence is already on disk, so the step sits there until this timeout expires: that is where the
# 58 minutes went on run 48514006689, where the script's own last line was at 184s and the job ended at 10:34.
( timeout 900 bash -c 'while true; do date +%H:%M:%S >> qa-out/top.txt; timeout 15 adb shell top -n 1 -b -o PID,USER,%CPU,ARGS 2>/dev/null | head -12 >> qa-out/top.txt; sleep 10; done' > /dev/null 2>&1 ) & MON_PIDS+=($!)
QA_OUT=qa-out node tools/qa/qa.mjs 2>&1 | tee qa-out.log
qa_status=${PIPESTATUS[0]}

# The tap crawl runs as its own process with its own budget: every control on every screen tapped like a thumb.
# It is skipped, and the run says so, when the device is already gone: a crawl that cannot attach is not a crawl, and
# "crawl could not attach" must never be the line that hides a dead emulator.
if [ -f qa-out/device-gone.txt ]; then
  echo "crawl skipped: the emulator was already gone before the crawl started" | tee qa-out/crawl.log
  crawl_status=6
else
  QA_CRAWL_BUDGET_MIN=30 QA_OUT=qa-out node tools/qa/crawl.mjs 2>&1 | tee qa-out/crawl.log
  crawl_status=${PIPESTATUS[0]}
fi

# Monitors stop here, before the evidence dump and the gates: nothing should still be writing to qa-out, and nothing
# should be holding the step's stdout open while the gates decide the result.
stop_monitors

# Bounded: an unbounded dump on a stalled emulator can eat the rest of the step budget.
timeout 60 adb logcat -d -t 3000 > qa-out/logcat.txt 2>&1 || echo "logcat dump timed out or failed" >> qa-out/logcat.txt

# Host evidence goes down before any exit gate, so a failed run still says whether qemu was killed or crashed.
sudo dmesg 2>/dev/null | grep -i -E 'oom|killed process|qemu|segfault|trap' | tail -40 > qa-out/dmesg.txt || true
ps aux | grep -c qemu-system > qa-out/qemu-alive.txt || true
free -m > qa-out/host-after.txt 2>&1 || true

# A GitHub annotation is a single line, so a FAIL line printed on the next line never reaches it. These put the first
# few FAIL lines inside the annotation itself, which is the only thing a person reading the run page sees.
fail_summary() { # $1 = log file
  # One line, joined by "; ", because an ::error:: command ends at the end of its own line: anything printed after it
  # never joins the message. 400 characters a line keeps the detector snapshot readable, and it is the part that says
  # which screen the crawl was on.
  [ -f "$1" ] || return 0
  grep '^FAIL' "$1" 2>/dev/null | head -2 | sed 's/^FAIL  *//' | cut -c1-400 | paste -sd '; ' - 2>/dev/null
}
fail_count() { # $1 = log file
  [ -f "$1" ] || { echo 0; return 0; }
  # grep -c prints 0 and exits 1 when nothing matches, so its own 0 is the answer; the || true only silences the status.
  grep -c '^FAIL' "$1" 2>/dev/null | head -1 || true
}
# The job must fail when the run did not: a crashed script or any FAIL check is a failed build, not a green one.
if [ -f qa-out/device-gone.txt ]; then
  echo "::error::the emulator disappeared during the run:"; cat qa-out/device-gone.txt; exit 6
fi
if [ -f qa-out/watchdog.txt ]; then
  echo "::error::QA run was cut short by the ${QA_WATCHDOG_MIN:-20}-minute watchdog; the result is incomplete"; exit 4
fi
if [ "$qa_status" -ne 0 ]; then
  # Name what failed in the annotation itself: "exited 1" alone made three runs unreadable, because a loop budget that
  # ran out and a crash printed the same sentence.
  echo "::error::QA script exited $qa_status with $(fail_count qa-out.log) FAIL line(s): $(fail_summary qa-out.log)"
  grep '^FAIL' qa-out.log || true
  exit "$qa_status"
fi
if grep -q '^FAIL' qa-out.log; then
  echo "::error::QA checks failed ($(fail_count qa-out.log)): $(fail_summary qa-out.log)"
  grep '^FAIL' qa-out.log || true
  exit 1
fi
if [ ! -f qa-out/crawl.json ]; then
  echo "::error::the tap crawl produced no report; a crawl that did not run is not a pass"; exit 4
fi
if [ -f qa-out/crawl-watchdog.txt ]; then
  echo "::error::tap crawl was cut short by its own budget; the crawl is incomplete"; exit 4
fi
if [ "$crawl_status" -ne 0 ] || grep -q '^FAIL' qa-out/crawl.log; then
  if [ "$(fail_count qa-out/crawl.log)" -eq 0 ]; then
    echo "::error::tap crawl exited $crawl_status with no FAIL line of its own to name; the crawl log is the evidence"
  else
    echo "::error::tap crawl found dead or broken controls ($(fail_count qa-out/crawl.log)): $(fail_summary qa-out/crawl.log)"
  fi
  grep '^FAIL' qa-out/crawl.log || true
  exit 1
fi
echo "QA: every check passed and every crawled control answered a tap." 


