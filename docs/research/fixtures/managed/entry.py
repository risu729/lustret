"""Assert each role's private namespace and run just the intended process."""

import json
import os
import sys
from pathlib import Path

role = sys.argv[1]
browser = role in ("browser", "probe-browser")
uid = 10001 if browser else 10002
assert __debug__ and sys.dont_write_bytecode and os.getuid() == os.geteuid() == uid
assert os.getgid() == os.getegid() == uid and Path.cwd() == Path("/work")
assert len(os.sched_getaffinity(0)) == 1 and os.nice(0) >= 15
assert os.readlink("/proc/self/ns/net") != os.environ["TRIAL_PARENT_NETWORK"]
assert [
    row.split(":")[0].strip()
    for row in Path("/proc/net/dev").read_text().splitlines()[2:]
] == ["lo"]
assert len(Path("/proc/net/route").read_text().splitlines()) == 1
status = dict(
    line.split(":", 1) for line in Path("/proc/self/status").read_text().splitlines()
)
for key in ("Uid", "Gid"):
    assert status[key].split() == [str(uid)] * 4
assert not os.getgroups() and not status["Groups"].split()
for key in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"):
    assert status[key].strip() == "0000000000000000"
assert status["NoNewPrivs"].strip() == "1"
mounts = {
    row[1]: (row[2], row[3].split(","))
    for row in (
        line.split() for line in Path("/proc/self/mounts").read_text().splitlines()
    )
}
for name in ["/tmp", "/dev/shm", "/run", "/work", "/etc/opt"]:
    assert mounts[name][0] == "tmpfs" and "rw" in mounts[name][1]
for name in [
    "/trial",
    "/opt/google/chrome",
    "/opt/google/chrome/extensions",
    "/opt/lustret/browse.crx",
]:
    assert "ro" in mounts[name][1]
for name in ["/usr/share/google-chrome/extensions", "/var/lib/lustret/pateat"]:
    meta = Path(name).stat()
    assert mounts[name][0] == "tmpfs" and meta.st_mode & 0o7777 == 0o755
    assert meta.st_uid == meta.st_gid == uid
    assert ("ro" if browser else "rw") in mounts[name][1]
    assert os.access(name, os.W_OK) == (not browser)
fixed = Path("/opt/google/chrome/extensions")
assert fixed.stat().st_mode & 0o7777 == 0o755
(one,) = fixed.iterdir()
assert one.stat().st_mode & 0o7777 == 0o444
assert Path("/opt/lustret/browse.crx").stat().st_mode & 0o7777 == 0o444
if role.startswith("probe-"):
    print(
        "Namespace OK",
        role,
        uid,
        "all four IDs match, no groups, five zero capability masks, NoNewPrivs=1",
        flush=True,
    )
    sys.exit(0)
if not browser:
    assert role in ("check", "install") and len(sys.argv) == 6
    assert not any(Path.cwd().iterdir())
    program = "/opt/lustret/role"
    os.execve(program, [program, "pateat", *sys.argv[1:]], {"GOMAXPROCS": "1"})

assert not Path("/opt/lustret/pateat").exists()
assert not Path("/opt/lustret/role").exists()


def probe_extensions():
    import http.server
    import threading
    import time

    from synthetic import VERSIONS, Local, observe
    from trial import Extension, Trial

    entries = json.load(sys.stdin)
    active = entries["expected"]
    extensions = {
        k: Extension(v, VERSIONS[k], Path("/unused")) for k, v in entries["ids"].items()
    }
    profile = Path("/work/profile")
    assert not any(Path("/work").rglob("*.pem"))
    with http.server.ThreadingHTTPServer(("127.0.0.1", 18891), Local) as server:
        server.allowed = {
            f"/{slot}/{event}"
            for slot in VERSIONS
            for event in ("install", "startup", "update")
        }
        server.events = []
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            order = active + [name for name in VERSIONS if name not in active]
            start = time.monotonic()
            with Trial.browser(profile) as chrome:
                # A launch returns before Chrome has installed the two CRXs.
                # Separate startup readiness from the challenge-response budget.
                ready = None
                while time.monotonic() - start < 15:
                    if set(active) <= {s.partition("/")[0] for s in server.events}:
                        ready = round(time.monotonic() - start, 2)
                        break
                    time.sleep(0.08)
                answers = []
                for name in order:
                    if observe(chrome, extensions[name], 7 if name in active else 1.15):
                        answers.append(name)
                time.sleep(0.30)
            assert not any(profile.glob("Singleton*"))
            print(
                json.dumps(
                    {"answers": answers, "events": server.events, "readySeconds": ready}
                ),
                flush=True,
            )
        finally:
            server.shutdown()
            thread.join()


probe_extensions()
