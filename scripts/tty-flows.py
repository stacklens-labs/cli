#!/usr/bin/env python3
"""Terminal flows of a `stacklens` build in a real pseudo-terminal, against a local stub of the sign-in API.

    python3 scripts/tty-flows.py ./stacklens            # the compiled binary
    python3 scripts/tty-flows.py node dist/stacklens.mjs

Why (Mac QA 0.1.9, 11.12.2026): two defects only a person at a Mac terminal saw, and the unit tests (Node, fake stdin)
cannot: `stacklens init < /dev/tty` did not take the Enter at "Press Enter to open the browser", the Enter then answered
"Connect Stacklens to them? [Y/n]" with yes; and a Ctrl+C typed the moment the sign-in code appeared did nothing.
Each flow prints PASS or FAIL with the screen; exit 1 if any failed. Python is on every macOS and Linux runner.
"""
import http.server
import json
import os
import pty
import select
import shutil
import signal
import sys
import tempfile
import threading
import time

CMD = sys.argv[1:]
if not CMD:
    sys.exit("usage: tty-flows.py <stacklens command…>")
if os.path.exists(CMD[-1]) and len(CMD) == 1:
    CMD = [os.path.abspath(CMD[0])]
elif len(CMD) > 1:
    CMD = [CMD[0], os.path.abspath(CMD[1]), *CMD[2:]]

WORK = tempfile.mkdtemp()
MARK = os.path.join(WORK, "browser-opened")


class Stub(http.server.BaseHTTPRequestHandler):
    """Device code at once; the key only after the browser was opened (the BROWSER script leaves a mark)."""

    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length") or 0))
        if self.path.endswith("/device/code"):
            b, code = {"device_code": "d", "user_code": "ABCD-EFGH", "verification_uri": "http://127.0.0.1/cli",
                       "verification_uri_complete": "http://127.0.0.1/cli?code=ABCD-EFGH", "expires_in": 600, "interval": 1}, 200
        elif self.path.endswith("/device/token") and os.path.exists(MARK):
            b, code = {"api_key": "sl_stub_not_a_key", "key_id": "k1", "expires_at": "2027-03-01T00:00:00Z",
                       "team": {"id": "t", "name": "QA team"}, "scopes": ["read"], "user": {"email": "qa@example.com"}}, 200
        elif self.path.endswith("/device/token"):
            b, code = {"error": "authorization_pending"}, 400
        else:
            b, code = {"error": "not_in_stub"}, 404
        d = json.dumps(b).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(d)))
        self.end_headers()
        self.wfile.write(d)

    do_GET = do_POST

    def log_message(self, *a):
        pass


server = http.server.HTTPServer(("127.0.0.1", 0), Stub)
threading.Thread(target=server.serve_forever, daemon=True).start()
API = f"http://127.0.0.1:{server.server_port}"

browser = os.path.join(WORK, "browser.sh")
with open(browser, "w") as f:
    f.write(f"#!/bin/sh\ntouch '{MARK}'\n")
os.chmod(browser, 0o755)


def env_for(home):
    # XDG_* too: Ubuntu runners set XDG_CONFIG_HOME, so every flow shared one profile and the flow after the first
    # sign-in found "already signed in" (CI of 0.1.12, test (18)).
    e = {k: v for k, v in os.environ.items() if k not in ("CI", "GITHUB_ACTIONS", "STACKLENS_API_KEY", "SSH_CONNECTION", "SSH_TTY", "SSH_CLIENT") and not k.startswith("XDG_")}
    e.update(HOME=home, STACKLENS_API_URL=API, BROWSER=browser, STACKLENS_NO_UPDATE_CHECK="1", TERM="xterm-256color",
             SHELL="/bin/zsh", NO_COLOR="1", COLUMNS="80")
    return e


def run(shell_cmd, home, steps, timeout=25):
    """Run `sh -c shell_cmd` in a pty. steps: [(text to wait for, bytes to send, delay before sending)]."""
    pid, fd = pty.fork()
    if pid == 0:
        os.execve("/bin/sh", ["sh", "-c", shell_cmd], env_for(home))
    out, t0, i, status = b"", time.time(), 0, None
    while time.time() - t0 < timeout:
        r, _, _ = select.select([fd], [], [], 0.02)
        if r:
            try:
                b = os.read(fd, 4096)
            except OSError:
                b = b""
            if not b:  # the terminal closed: the program ended, collect its status
                status = os.waitpid(pid, 0)[1]
                break
            out += b
        if i < len(steps) and steps[i][0].encode() in out:
            time.sleep(steps[i][2])
            os.write(fd, steps[i][1])
            i += 1
        p, st = os.waitpid(pid, os.WNOHANG)
        if p:
            status = st
            break
    if status is None:
        # Read what is left, then the verdict: still running.
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
        return out.decode(errors="replace").replace("\r", ""), None, time.time() - t0
    try:
        while True:
            r, _, _ = select.select([fd], [], [], 0.1)
            if not r:
                break
            b = os.read(fd, 4096)
            if not b:
                break
            out += b
    except OSError:
        pass
    return out.decode(errors="replace").replace("\r", ""), os.waitstatus_to_exitcode(status), time.time() - t0


def q(s):
    return "'" + s.replace("'", "'\\''") + "'"


BIN = " ".join(q(x) for x in CMD)
results = []


def report(name, ok, screen):
    results.append(ok)
    print(("PASS " if ok else "FAIL ") + name, flush=True)
    if not ok:
        print("\n".join(screen.splitlines()[-30:]))
    if os.environ.get("GITHUB_ACTIONS"):
        body = "%0A".join(screen.replace("%", "%25").splitlines()[-25:])
        print(f"::{'notice' if ok else 'error'} title=tty-flows {name}::{'PASS' if ok else 'FAIL'}%0A{body}")


# 1. init < /dev/tty: Enter opens the browser, "n" connects nothing.
home = tempfile.mkdtemp(dir=WORK)
os.makedirs(os.path.join(home, ".cursor"))
screen, code, _ = run(f"exec {BIN} init < /dev/tty", home, [("Press Enter", b"\r", 0.3), ("[Y/n]", b"n\r", 0.3)])
rc = os.path.join(home, ".zshrc")
wrote = os.path.exists(os.path.join(home, ".cursor", "mcp.json")) or (os.path.exists(rc) and "stacklens" in open(rc).read())
report("init-dev-tty", code == 0 and os.path.exists(MARK) and "Skipped" in screen and not wrote,
       f"{screen}\n[exit={code} browser_opened={os.path.exists(MARK)} wrote_files={wrote}]")

# 5. Typed ahead in one chunk (Mac QA 0.1.12, F2): "x⏎n⏎" at "[Y/n]" is "Please answer y or n." and then "n", not a
#    question waiting forever with the "n" lost.
def init_flow(name, steps):
    if os.path.exists(MARK):
        os.remove(MARK)
    home = tempfile.mkdtemp(dir=WORK)
    os.makedirs(os.path.join(home, ".cursor"))
    screen, code, _ = run(f"exec {BIN} init < /dev/tty", home, steps, timeout=30)
    rc = os.path.join(home, ".zshrc")
    wrote = os.path.exists(os.path.join(home, ".cursor", "mcp.json")) or (os.path.exists(rc) and "stacklens" in open(rc).read())
    report(name, code == 0 and "Skipped" in screen and not wrote, f"{screen}\n[exit={code} wrote_files={wrote}]")


init_flow("init-typeahead-x-then-n", [("Press Enter", b"\r", 0.3), ("[Y/n]", b"x\rn\r", 0.3)])
# 6. "⏎" at "Press Enter" and "n⏎" right behind it, before the question exists (F2, second form): the sign-in's reader
#    swallowed the "n" and the agents were connected.
init_flow("init-typeahead-n-during-sign-in", [("Press Enter", b"\r", 0.3), ("Waiting for approval", b"n\r", 0.05)])

# 2. Ctrl+C the moment the code appears, four times: 130 within 3 s each time.
for n in range(4):
    if os.path.exists(MARK):
        os.remove(MARK)
    home = tempfile.mkdtemp(dir=WORK)
    screen, code, secs = run(f"exec {BIN} login", home, [("ABCD-EFGH", b"\x03", 0)], timeout=6)
    report(f"ctrl-c-at-code-{n + 1}", code == 130,  # not the bare signal: expect read that as exit 0 (Mac QA 0.1.10)
           f"{screen}\n[exit={code} after {secs:.1f}s]")

# 4. Approved before the Enter at "Press Enter" arrived: that Enter waits in the terminal and must not answer init's
#    "Connect Stacklens to them? [Y/n]", already on screen by then (Mac QA 0.1.11, 4g.2, 3 of 3). The key comes at the
#    first poll (~1 s), the Enter at 2 s, then "n".
open(MARK, "w").close()
home = tempfile.mkdtemp(dir=WORK)
os.makedirs(os.path.join(home, ".cursor"))
screen, code, _ = run(f"exec {BIN} init < /dev/tty", home, [("Press Enter", b"\r", 2.0), ("[Y/n]", b"n\r", 0.3)], timeout=30)
rc = os.path.join(home, ".zshrc")
wrote = os.path.exists(os.path.join(home, ".cursor", "mcp.json")) or (os.path.exists(rc) and "stacklens" in open(rc).read())
report("init-enter-after-approval", code == 0 and "Skipped" in screen and not wrote, f"{screen}\n[exit={code} wrote_files={wrote}]")

# 3. doctor against a server that is not Stacklens: not exit 0.
home = tempfile.mkdtemp(dir=WORK)
screen, code, _ = run(f"STACKLENS_API_URL={API}/nothing STACKLENS_API_KEY=sl_x exec {BIN} doctor", home, [], timeout=20)
report("doctor-404-exit", code not in (0, None) and "Run `stacklens login`" not in screen, f"{screen}\n[exit={code}]")

server.shutdown()
shutil.rmtree(WORK, ignore_errors=True)
sys.exit(0 if all(results) else 1)
