"""Shared controls for the isolated delivery experiments."""

import hashlib
import json
import os
import select
import subprocess
import sys
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from importlib import import_module
from pathlib import Path

CHROME = "/opt/google/chrome/chrome"
CONFIG = Path("/opt/google/chrome/extensions")
WORK = Path("/work")


def require_isolated(*, controls=False, guest_home=False):
    """Refuse standalone or optimized invocations before changing anything."""
    if not (
        __debug__
        and sys.dont_write_bytecode
        and os.geteuid() != 0
        and os.getuid() != 0
        and os.environ.get("TRIAL_PARENT_NETWORK")
        and Path(__file__).resolve().parent == Path("/trial")
    ):
        raise SystemExit(
            "Run isolated.sh as an unprivileged user with assertions enabled"
        )
    assert os.readlink("/proc/self/ns/net") != os.environ["TRIAL_PARENT_NETWORK"]
    devices = Path("/proc/net/dev").read_text().splitlines()[2:]
    assert [line.split(":", 1)[0].strip() for line in devices] == ["lo"]
    assert len(Path("/proc/net/route").read_text().splitlines()) == 1
    mounts = {
        row[1]: (row[2], row[3].split(","))
        for row in (
            line.split() for line in Path("/proc/self/mounts").read_text().splitlines()
        )
    }
    writable = [str(WORK), str(CONFIG), "/etc/opt", "/tmp", "/dev/shm", "/run"]
    if guest_home:
        writable.append("/home/guest")
    for path in writable:
        fs, flags = mounts[path]
        assert fs == "tmpfs" and "rw" in flags, f"Expected writable tmpfs at {path}"
    if controls:
        assert "ro" in mounts["/controls"][1]
    for path in ("/trial", "/opt/google/chrome"):
        assert "ro" in mounts[path][1]


@dataclass(frozen=True)
class Extension:
    id: str
    version: str
    crx: Path

    @property
    def origin(self):
        return f"chrome-extension://{self.id}/"


class Browser:
    """One headless Chrome, with the debugging pipe confined to this test."""

    def __init__(self, path):
        child_in, self.writer = os.pipe()
        self.reader, child_out = os.pipe()
        args = [
            CHROME,
            "--headless",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-component-update",
            "--user-data-dir=" + str(path),
            "--remote-debugging-pipe",
            "about:blank",
        ]
        try:
            self.pid = os.posix_spawn(
                CHROME,
                args,
                os.environ,
                file_actions=[
                    (os.POSIX_SPAWN_DUP2, child_in, 3),
                    (os.POSIX_SPAWN_DUP2, child_out, 4),
                    (os.POSIX_SPAWN_OPEN, 1, os.devnull, os.O_WRONLY, 0),
                    (os.POSIX_SPAWN_OPEN, 2, os.devnull, os.O_WRONLY, 0),
                ],
            )
        finally:
            os.close(child_in)
            os.close(child_out)
        self.buffer = b""
        self.seq = 0
        self.on_event = None

    def call(self, method, session=None, **params):
        self.seq += 1
        obj = {"method": method, "params": params, "id": self.seq}
        if session:
            obj["sessionId"] = session
        request = json.dumps(obj).encode() + b"\0"
        sent = os.write(self.writer, request)
        assert sent == len(request)
        quick = method == "Runtime.evaluate" and not params.get("awaitPromise")
        while True:
            while b"\0" not in self.buffer:
                if not select.select([self.reader], [], [], 0.6 if quick else 6)[0]:
                    raise TimeoutError(method)
                packet = os.read(self.reader, 65536)
                if not packet:
                    raise RuntimeError("end of pipe")
                self.buffer += packet
            msg, self.buffer = self.buffer.split(b"\0", 1)
            response = json.loads(msg)
            if self.on_event is not None and "method" in response:
                self.on_event(response)
            if response.get("id") == self.seq:
                if "error" in response:
                    raise RuntimeError(method)
                return response["result"]

    def page(self, url):
        target = self.call("Target.createTarget", url=url)["targetId"]
        session = self.call("Target.attachToTarget", targetId=target, flatten=True)[
            "sessionId"
        ]
        return target, session

    @contextmanager
    def tab(self, url):
        target, session = self.page(url)
        try:
            yield session
        finally:
            with suppress(RuntimeError):
                self.call("Target.closeTarget", targetId=target)

    def read(self, session, expression):
        res = self.call(
            "Runtime.evaluate",
            session,
            expression=expression,
            returnByValue=True,
            awaitPromise=False,
        )
        return res["result"].get("value")

    def close(self):
        with suppress(RuntimeError, BrokenPipeError):
            self.call("Browser.close")
        os.close(self.writer)
        os.close(self.reader)
        _, status = os.waitpid(self.pid, 0)
        assert os.waitstatus_to_exitcode(status) == 0


class Trial:
    def __init__(self, *, controls=False):
        require_isolated(controls=controls)
        assert Path.cwd() == WORK and Path.home() == WORK
        assert not any(CONFIG.iterdir())
        self.entries = []
        self.version = subprocess.check_output(
            [CHROME, "--version"], stderr=subprocess.DEVNULL, text=True
        ).strip()
        assert self.version == "Google Chrome 159.0.8154.112"

    @staticmethod
    def pack(source, version, *, reuse_key=False):
        """Retain the first key only for the matching same-key update control."""
        key = source.with_suffix(".pem")
        args = [
            CHROME,
            "--headless",
            "--no-first-run",
            "--user-data-dir=/work/pack",
            "--pack-extension=" + str(source),
        ]
        if key.exists():
            args += ["--pack-extension-key=" + str(key)]
        try:
            subprocess.run(
                args,
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=12,
            )
            pub = subprocess.check_output(
                ["openssl", "pkey", "-in", str(key), "-pubout", "-outform", "DER"],
                stderr=subprocess.DEVNULL,
            )
        finally:
            if not reuse_key:
                key.unlink(missing_ok=True)
        eid = "".join(
            chr(ord("a") + int(d, 16)) for d in hashlib.sha256(pub).hexdigest()[:32]
        )
        crx = source.with_suffix(".crx").rename(source.parent / (version + ".crx"))
        with crx.open("rb") as stream:
            assert stream.read(8) == b"Cr24\x03\x00\x00\x00"
        return Extension(eid, version, crx)

    def select(self, *extensions):
        for entry in self.entries:
            entry.unlink()
        self.entries.clear()
        for extension in extensions:
            entry = CONFIG / (extension.id + ".json")
            with entry.open("x") as out:
                json.dump(
                    {
                        "external_crx": str(extension.crx),
                        "external_version": extension.version,
                    },
                    out,
                )
            self.entries.append(entry)

    @staticmethod
    @contextmanager
    def browser(profile):
        assert not any(WORK.rglob("extension.pem"))
        browser = Browser(profile)
        try:
            yield browser
        finally:
            browser.close()
        prefs = json.loads((profile / "Default/Preferences").read_text())
        assert prefs["profile"]["exit_type"] == "Normal"

    def report(self, **data):
        print(json.dumps({"chrome": self.version, **data}), flush=True)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Use isolated.sh")
    mode = sys.argv[1]
    controls = mode not in ("passive", "reload", "rotate", "probe", "pair")
    trial = Trial(controls=controls)
    if controls:
        sys.path.insert(0, "/controls")
        import_module("controls").run(trial, mode)
    elif mode in ("passive", "reload"):
        import_module("upgrade").run(trial, mode)
    else:
        import_module(mode).run(trial)
