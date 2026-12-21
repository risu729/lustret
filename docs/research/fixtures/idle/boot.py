"""No network, no persistent profile, no host environment."""

import os
import subprocess
import sys
from pathlib import Path

from trial import CHROME, CONFIG, WORK, require_isolated

require_isolated(guest_home=True)
assert Path.cwd() == Path.home() == WORK
assert not any(CONFIG.iterdir())
assert not any(WORK.iterdir())
assert not Path("/root").exists()
mode = sys.argv[1]
if mode in ("probe", "browser"):
    assert not Path("/trial/control.mjs").exists()
    assert not Path("/opt/node").exists()
    assert not Path("/opt/go").exists()
    if mode == "probe":
        print("Nested guest checks passed", flush=True)
        sys.exit(0)
    program = "/opt/lustret/supervisor"
    os.execve(
        program,
        [program],
        {
            "HOME": "/home/guest",
            "PATH": "/usr/bin:/bin",
            "LANG": "C.UTF-8",
            "GOMAXPROCS": "2",
        },
    )

assert mode in ("check", "run")
(WORK / "live").mkdir(mode=0o700)
subprocess.run(["/bin/bash", "/trial/guest.sh", "probe"], timeout=15, check=True)
(WORK / "live").rmdir()
chrome = Path("/trial/chrome.lock").read_text().split()[1].split("-")[0]
assert (
    subprocess.check_output(
        [CHROME, "--version"], text=True, stderr=subprocess.DEVNULL
    ).strip()
    == f"Google Chrome {chrome}"
)
go = "/opt/go/bin/go"
env = dict(
    os.environ,
    GOROOT="/opt/go",
    GOENV="off",
    GOTOOLCHAIN="local",
    GOPROXY="off",
    GOSUMDB="off",
    GOCACHE="/work/go-cache",
    GOPATH="/work/go-path",
    GOMAXPROCS="2",
    CGO_ENABLED="0",
    GOTMPDIR="/tmp",
)
print(subprocess.check_output([go, "version"], env=env, text=True).strip(), flush=True)
subprocess.run(["/opt/node", "--version"], check=True)
print("Chrome", chrome, "loopback-only, tmpfs checks passed", flush=True)
if mode == "check":
    sys.exit(0)
subprocess.run(
    [
        go,
        "build",
        "-p=1",
        "-mod=readonly",
        "-trimpath",
        "-buildvcs=false",
        "-ldflags",
        f"-s -w -X main.product=Chrome/{chrome}",
        "-o",
        "/work/supervisor",
        ".",
    ],
    cwd="/trial/go",
    env=env,
    check=True,
    timeout=145,
)
os.execve("/opt/node", ["/opt/node", "/trial/control.mjs"], os.environ)
