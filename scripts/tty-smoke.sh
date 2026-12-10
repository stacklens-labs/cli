#!/usr/bin/env bash
# Terminal smoke test of a compiled `stacklens` binary: does `stacklens login` survive reading a real terminal?
#
#   bash scripts/tty-smoke.sh <path-to-binary>
#
# Why (TASK-4058, 10.12.2026): `curl -fsSL https://stacklens.ai/install.sh | sh` on a Mac printed the sign-in screen,
# then "Press Enter to open the browser…" and a Bun stack trace. The installer hands `stacklens init` the terminal as
# `< /dev/tty`; Linux reads that fine, macOS did not. Unit tests run under Node with a fake stdin and cannot see it, so
# this runs the real binary inside a pseudo-terminal (`script`), against a local stub of the device-code API, in two
# ways: stdin from `/dev/tty` and stdin from the terminal's own device (`/dev/ttys003`), which is what the installer
# passes since this fix. The binary must print the Enter prompt and still be running 4 s later in both.
set -u
bin="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
[ -x "$bin" ] || { echo "not an executable: $1" >&2; exit 2; }
work="$(mktemp -d)"
port=8765

node -e '
require("http").createServer((q, s) => {
  q.resume(); q.on("end", () => {
    s.setHeader("content-type", "application/json");
    if (q.url.endsWith("/device/code")) {
      s.end(JSON.stringify({ device_code: "d", user_code: "ABCD-EFGH", verification_uri: "http://127.0.0.1/cli",
        verification_uri_complete: "http://127.0.0.1/cli?code=ABCD-EFGH", expires_in: 600, interval: 5 }));
    } else { s.statusCode = 400; s.end(JSON.stringify({ error: "authorization_pending" })); }
  });
}).listen('"$port"', "127.0.0.1");' </dev/null >/dev/null 2>&1 &
stub=$!
trap 'kill $stub 2>/dev/null; rm -rf "$work"' EXIT
sleep 1

fail=0
for mode in dev-tty own-device; do
  if [ "$mode" = dev-tty ]; then dev='/dev/tty'; else dev='/dev/$(ps -o tty= -p $$ | tr -d " ")'; fi
  {
    echo "cd '$work'"
    # CI=true would put the CLI in agent mode (JSON, no prompt): the check is about a person's terminal
    echo "env -u CI -u GITHUB_ACTIONS HOME='$work' STACKLENS_API_URL=http://127.0.0.1:$port BROWSER=true '$bin' login < $dev &"
    echo 'p=$!; sleep 4'
    echo 'if kill -0 $p 2>/dev/null; then echo SMOKE_ALIVE; kill $p; else wait $p; echo SMOKE_EXITED=$?; fi'
  } > "$work/inner.sh"
  out="$work/$mode.log"
  # BSD script (macOS): script -q file command…   util-linux: script -q -c "command" file
  if [ "$(uname)" = Darwin ]; then script -q "$out" sh "$work/inner.sh" </dev/null >/dev/null 2>&1
  else script -qfc "sh $work/inner.sh" "$out" </dev/null >/dev/null 2>&1; fi
  clean="$(sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g' "$out" | tr -d '\r')"
  if printf %s "$clean" | grep -q "Press Enter" && printf %s "$clean" | grep -q SMOKE_ALIVE; then
    echo "PASS $mode"
    [ -n "${GITHUB_ACTIONS:-}" ] && echo "::notice title=tty-smoke ${SMOKE_LABEL:-}::PASS $mode"
  else
    echo "FAIL $mode"; printf '%s\n' "$clean" | tail -25; fail=1
    # Annotations are readable without signing in to GitHub; the job log is not.
    if [ -n "${GITHUB_ACTIONS:-}" ]; then
      body="$(printf '%s\n' "$clean" | tail -25 | sed 's/%/%25/g' | awk '{printf "%s%%0A", $0}')"
      echo "::error title=tty-smoke ${SMOKE_LABEL:-} FAIL $mode::$body"
    fi
  fi
done
exit $fail
