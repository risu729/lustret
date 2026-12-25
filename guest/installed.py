"""Use the same two-session relay trial on the image's installed extension."""

import json
import os
import re
import select
import shutil
import subprocess
import tempfile
import uuid
from pathlib import Path

from pair import exercise
from trial import CHROME, CONFIG, WORK, Extension, Trial, require_isolated


class Installed(Trial):
    """Use the current pins without repacking the historical ZIP."""

    def __init__(self):
        require_isolated(guest_home=True)
        assert Path.cwd() == Path.home() == WORK
        self.version = subprocess.check_output(
            [CHROME, "--version"], stderr=subprocess.DEVNULL, text=True
        ).strip()
        chrome = Path("/trial/chrome.lock").read_text().split()[1].split("-")[0]
        assert self.version == f"Google Chrome {chrome}"


def check_shutdown():
    """Use a separate private profile and the relay that the supervisor starts."""
    profile = Path("/home/guest/profile")
    relay = Path("/tmp/lustret-browse")
    assert not profile.exists()
    command = ["/opt/lustret/supervisor"]
    # Repeat with the same profile. Loss of the controller must prevent a save.
    # Each request has its own ID. The supervisor repeats it once Chrome is gone.
    for request in (str(uuid.uuid4()).encode(), str(uuid.uuid4()).encode(), b""):
        control = b"close %b\n" % request if request else b""
        with subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as child:
            assert select.select([child.stdout], [], [], 32)[0]
            assert child.stdout.readline() == b"screen\n"
            # Without Selkies, which this test does not start.
            child.stdin.write(b"open\n")
            child.stdin.flush()
            assert select.select([child.stdout], [], [], 32)[0]
            assert child.stdout.readline() == b"started\n"
            assert (profile / "SingletonLock").is_symlink()
            assert not (profile / "DevToolsActivePort").exists()
            assert (relay / "relay-token").is_file()
            second = subprocess.run(
                command,
                input=b"close %b\n" % str(uuid.uuid4()).encode(),
                capture_output=True,
                timeout=5,
                check=False,
            )
            assert second.returncode == 1 and not second.stdout and not second.stderr
            output, errors = child.communicate(control, timeout=17)
            assert not errors
            assert (child.returncode, output) == (
                (0, b"closed %b\n" % request) if request else (1, b"")
            )
        assert not any(profile.glob("Singleton*"))
        # The token must be gone before a controller can save the disk.
        assert not relay.exists()
        prefs = json.loads((profile / "Default/Preferences").read_text())
        assert prefs["profile"]["exit_type"] == "Normal"
    print(
        "Verified two clean closes, exclusive startup and controller loss", flush=True
    )


def diagnose_startup():
    """Classify a blank-page failure without printing browser output."""
    with tempfile.TemporaryDirectory(dir="/tmp") as profile:
        try:
            result = subprocess.run(
                [
                    CHROME,
                    "--headless",
                    "--disable-gpu",
                    "--no-first-run",
                    "--disable-background-networking",
                    "--user-data-dir=" + profile,
                    "--dump-dom",
                    "about:blank",
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                check=False,
                timeout=10,
            )
        except subprocess.TimeoutExpired:
            print("Isolated blank page timed out", flush=True)
            return
    category = "unknown" if result.returncode else "started"
    for symptom, reason in (
        (b"Failed to move to new namespace", "namespace"),
        (b"No usable sandbox", "sandbox"),
        (b"SUID sandbox helper binary", "sandbox helper"),
        (b"error while loading shared libraries", "library"),
        (b"chrome_crashpad_handler:", "crash handler"),
    ):
        if result.returncode and symptom in result.stderr:
            category = reason
            break
    print(f"Isolated blank page exit {result.returncode} ({category})", flush=True)


def main():
    trial = Installed()
    version = Path("/trial/browse.lock").read_text().split()[1].removeprefix("v")
    root = Path("/opt/lustret")
    eid = (root / "extension.id").read_text().strip()
    assert re.fullmatch("[a-p]{32}", eid)
    extension = Extension(eid, version, root / "browse.crx")
    with extension.crx.open("rb") as data:
        assert data.read(8) == b"Cr24\x03\x00\x00\x00"
    (descriptor,) = Path("/descriptors").iterdir()
    assert descriptor.name == eid + ".json"
    assert json.loads(descriptor.read_text()) == {
        "external_crx": str(extension.crx),
        "external_version": version,
    }
    shutil.copyfile(descriptor, CONFIG / descriptor.name)
    check_shutdown()

    # A caller-supplied ID must never override the image's ID.
    os.environ["OPENCODE_BROWSER_STORE_ID"] = ("b" if eid.startswith("a") else "a") * 32
    assert (
        subprocess.check_output(["/browse", "--version"], text=True).strip() == version
    )
    try:
        exercise(trial, extension)
    except (RuntimeError, OSError, AssertionError):
        try:
            diagnose_startup()
        except OSError:
            print("Isolated blank page unavailable", flush=True)
        raise


if __name__ == "__main__":
    main()
