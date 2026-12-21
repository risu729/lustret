"""Run only inside the isolated controller namespace. All state is temporary."""

import hashlib
import io
import json
import os
import subprocess
import sys
import zipfile
from pathlib import Path

from synthetic import VERSIONS, pack
from trial import CHROME, WORK, require_isolated

require_isolated()
assert Path.cwd() == Path.home() == WORK
assert not any(Path("/opt/google/chrome/extensions").iterdir())
assert not any(WORK.iterdir())
assert len(os.sched_getaffinity(0)) == 1 and os.nice(0) >= 15
print("One CPU, nice >=15, isolated", flush=True)
for name in ("registration", "packages", "fixed", "guest"):
    Path(name).mkdir()
    Path(name).chmod(0o700 if name == "guest" else 0o755)
child = ["/bin/bash", "/trial/child.sh"]
# Refuse to start or pack anything before both role preflights succeed.
for name in ("fixed/dummy.json", "browse.crx", "pateat", "role"):
    Path(name).touch()
    Path(name).chmod(0o444)
for role in ("probe-helper", "probe-browser"):
    subprocess.run([*child, role], check=True, timeout=15)
if sys.argv[1] == "check":
    sys.exit(0)
assert sys.argv[1] == "run"
for name in ("fixed/dummy.json", "browse.crx", "pateat", "role"):
    Path(name).unlink()

go = "/opt/go/bin/go"
env = dict(
    os.environ,
    GOENV="off",
    GOROOT="/opt/go",
    GOTOOLCHAIN="local",
    GOPROXY="off",
    GOSUMDB="off",
    GOCACHE="/work/go-cache",
    GOPATH="/work/go-path",
    GOMAXPROCS="1",
    CGO_ENABLED="0",
    GOTMPDIR="/tmp",
)
subprocess.run([go, "version"], check=True, env=env)
subprocess.run(
    [
        go,
        "build",
        "-trimpath",
        "-buildvcs=false",
        "-mod=readonly",
        "-ldflags=-s -w",
        "-p=1",
        "-o",
        "/work/",
        "./cmd/pateat",
        "./cmd/role",
    ],
    cwd="/trial/go",
    env=env,
    timeout=280,
    check=True,
)
for binary in ("role", "pateat"):
    headers = subprocess.check_output(
        ["/usr/bin/readelf", "--wide", "--program-headers", str(WORK / binary)],
        text=True,
    )
    assert "INTERP" not in headers and "DYNAMIC" not in headers
    print(binary, "static ELF verified", flush=True)
for src in (
    "cmd/role/main.go",
    "cmd/pateat/main.go",
    "internal/receipt/receipt.go",
    "go.mod",
):
    source = (Path("/trial/go") / src).read_bytes()
    print(src, "SHA-256", hashlib.sha256(source).hexdigest(), flush=True)
version = Path("/trial/chrome.lock").read_text().split()[1].split("-")[0]
actual = subprocess.check_output(
    [CHROME, "--version"], text=True, stderr=subprocess.DEVNULL
).strip()
assert actual == f"Google Chrome {version}"
print(actual, flush=True)
raw = {}
ids = {}
args = {}
for label in VERSIONS:
    extension = pack(label, 18891)
    data = extension.crx.read_bytes()
    assert data.startswith(b"Cr24\x03\0\0\0")
    end = 12 + int.from_bytes(data[8:12], "little")
    # The local Chrome packer puts an 18-byte SignedData field last.
    assert (
        data[end - 18 : end - 16] == b"\x0a\x10"
        and data[end : end + 4] == b"PK\x03\x04"
    )
    eid = (
        data[end - 16 : end]
        .hex()
        .translate(str.maketrans("0123456789abcdef", "abcdefghijklmnop"))
    )
    assert eid == extension.id
    with zipfile.ZipFile(io.BytesIO(data[end:])) as bundle:
        assert bundle.testzip() is None
        version = json.loads(bundle.read("manifest.json"))["version"]
        assert version == extension.version
    raw[label] = data
    ids[label] = eid
    args[label] = [version, eid, hashlib.sha256(data).hexdigest(), str(len(data))]
assert len(set(ids.values())) == 3 and not any(WORK.rglob("*.pem"))


def descriptor(path, version):
    return (
        json.dumps(
            {"external_crx": path, "external_version": version}, separators=(",", ":")
        )
        + "\n"
    ).encode()


fixed = Path("fixed") / (ids["A"] + ".json")
fixed.write_bytes(descriptor("/opt/lustret/browse.crx", args["A"][0]))
fixed.chmod(0o444)
browse = Path("browse.crx")
browse.write_bytes(raw["A"])
browse.chmod(0o444)
reg = Path("registration")
pkg = Path("packages")


def fingerprints(paths):
    return {
        str(p): (p.stat().st_ino, p.stat().st_mtime_ns, p.read_bytes()) for p in paths
    }


baseline = fingerprints([fixed, browse])


def check_fixed():
    assert list(Path("fixed").iterdir()) == [fixed]
    assert fingerprints([fixed, browse]) == baseline


def installed(label):
    check_fixed()
    if not label:
        assert not any(reg.iterdir()) and not any(pkg.iterdir())
        return {}
    version, eid, sha, _ = args[label]
    config = reg / (eid + ".json")
    package = pkg / (sha + ".crx")
    assert list(reg.iterdir()) == [config] and list(pkg.iterdir()) == [package]
    assert package.read_bytes() == raw[label]
    assert config.read_bytes() == descriptor(
        "/var/lib/lustret/pateat/" + package.name, version
    )
    for name in (config, package):
        assert name.is_file() and not name.is_symlink()
        assert name.stat().st_mode & 0o7777 == 0o444 and name.stat().st_nlink == 1
    return fingerprints([config, package])


def invoke(action, label, want, payload=b""):
    result = subprocess.run(
        [*child, action, *args[label]],
        input=payload,
        capture_output=True,
        check=False,
        timeout=12,
    )
    if result.returncode == 2:
        raise RuntimeError("The role launcher refused the installer")
    if result.returncode != want or result.stdout or result.stderr:
        print(
            "Unexpected helper result",
            action,
            label,
            result.returncode,
            "unexpected output",
            bool(result.stdout or result.stderr),
            flush=True,
        )
        raise RuntimeError("Helper outcome mismatch")
    return result.returncode


def scenario(name, label, reuse=False):
    check_fixed()
    before = installed(label) if reuse else None
    statuses = [invoke("check", label, 0 if reuse else 3)]
    if not reuse:
        statuses.append(invoke("install", label, 0, raw[label]))
        statuses.append(invoke("check", label, 0))
    current = installed(label)
    if reuse:
        assert current == before
    expected = ["A", label]
    message = json.dumps({"expected": expected, "ids": ids}).encode()
    result = subprocess.run(
        [*child, "browser"], input=message, capture_output=True, check=False, timeout=65
    )
    if result.returncode or result.stderr:
        print(
            "Unexpected Chrome fixture status",
            result.returncode,
            "stderr",
            bool(result.stderr),
            flush=True,
        )
        raise RuntimeError("Guest did not close cleanly")
    observed = json.loads(result.stdout)
    print(
        json.dumps({"case": name, "codes": statuses, **observed, "clean": True}),
        flush=True,
    )
    assert observed["answers"] == expected
    assert installed(label) == current


def refused(name, label, payload, previous):
    before = installed(previous)
    invoke("check", label, 3)
    invoke("install", label, 1, payload)
    invoke("check", label, 3)
    assert installed(previous) == before
    if previous:
        invoke("check", previous, 0)
    print("REFUSED", name, "3/1/3; original files unchanged; no launch", flush=True)


installed(None)
invoke("check", "A", 1)
print("REFUSED browse ID collision, check 1; no launch", flush=True)
refused("truncated first transfer", "B1", raw["B1"][:-1], None)
scenario("initial", "B1")
scenario("reuse", "B1", reuse=True)
damaged = raw["B2"][:-1] + bytes([raw["B2"][-1] ^ 1])
refused("changed byte", "B2", damaged, "B1")
refused("trailing byte", "B2", raw["B2"] + b"x", "B1")
scenario("upgrade", "B2")
scenario("restart", "B2", reuse=True)
scenario("approved rollback", "B1")
# Simulate a partial directory pair after testing recovery. Leave it in place.
(package,) = pkg.iterdir()
# Simulate interruption after linking the completed file but before removing
# the temporary name. Only the test driver removes this synthetic extra link.
pending = pkg / ".pending-test"
os.link(package, pending)
invoke("check", "B1", 1)
invoke("install", "B1", 1, raw["B1"])
assert pending.samefile(package)
print("REFUSED pending second link, check/install 1/1; no launch", flush=True)
pending.unlink()
package.unlink()
before = fingerprints(reg.iterdir())
invoke("check", "B1", 1)
invoke("install", "B1", 1, raw["B1"])
assert not any(pkg.iterdir()) and fingerprints(reg.iterdir()) == before
check_fixed()
print("REFUSED partial installed pair, check/install 1/1; no launch", flush=True)
print(
    "PASS 5 clean launches, 3 installations, 2 cache reuses, 6 refusal cases",
    flush=True,
)
