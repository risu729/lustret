"""Use the same two-session relay trial on the image's installed extension."""

import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

from pair import exercise
from trial import CHROME, CONFIG, WORK, Extension, Trial, require_isolated


class Installed(Trial):
    """Use the current pins without repacking the historical ZIP."""

    def __init__(self):
        require_isolated()
        assert Path.cwd() == Path.home() == WORK
        self.version = subprocess.check_output(
            [CHROME, "--version"], stderr=subprocess.DEVNULL, text=True
        ).strip()
        chrome = Path("/trial/chrome.lock").read_text().split()[1].split("-")[0]
        assert self.version == f"Google Chrome {chrome}"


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
