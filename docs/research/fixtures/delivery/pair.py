"""Compare the first relay connection with a clean restart of both programs."""

import http.client
import json
import os
import re
import select
import shutil
import subprocess
import time
from contextlib import contextmanager
from pathlib import Path


def status():
    connection = http.client.HTTPConnection("127.0.0.1", 19988, timeout=1)
    try:
        auth = Path("relay/relay-token").read_text().strip()
        connection.request(
            "GET", "/extension/status", headers={"Authorization": "Bearer " + auth}
        )
        response = connection.getresponse()
        if response.status == 200:
            return json.load(response)
    except (OSError, ValueError):
        pass
    finally:
        connection.close()
    return {}


def wait_for(check, limit=11):
    until = time.monotonic() + limit
    while time.monotonic() < until:
        result = check()
        if result:
            return result
        time.sleep(0.1)
    raise TimeoutError("Waiting for browse")


@contextmanager
def browse(*args, pipe=False):
    with subprocess.Popen(
        ["/browse", *args],
        stdout=subprocess.PIPE if pipe else subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ) as proc:
        try:
            yield proc
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(2)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(2)


def pair(browser, extension):
    wait_for(
        lambda: any(
            t["url"].startswith(extension.origin)
            for t in browser.call("Target.getTargets")["targetInfos"]
        )
    )
    with browse("pair", "--wait-seconds", "15", pipe=True) as child:
        assert select.select([child.stdout], [], [], 6)[0]
        match = re.match(rb"^Pairing code: ([a-zA-Z0-9-]+)", child.stdout.readline())
        assert match
        browser.page(
            extension.origin + "welcome.html#code=" + match[1].decode().replace("-", "")
        )
        wait_for(lambda: status().get("connected"), 12)
        assert child.wait(5) == 0


def prepare(trial):
    src = Path("/work/extension")
    shutil.copytree("/extension", src)
    manifest = json.loads((src / "manifest.json").read_text())
    assert (
        manifest["version"] == "0.5.1"
        and not manifest.get("key")
        and not manifest.get("update_url")
    )
    extension = trial.pack(src, "0.5.1")
    os.environ["OPENCODE_BROWSER_STORE_ID"] = extension.id
    trial.select(extension)
    return extension


@contextmanager
def connected(trial, extension, *, restart):
    os.environ["OPENCODE_BROWSER_HOME"] = "/work/relay"
    os.environ["OPENCODE_BROWSER_AUTO_UPDATE"] = "off"
    with browse("serve") as relay:
        wait_for(status, 5)
        assert relay.poll() is None
        with trial.browser(Path("/work/profile")) as browser:
            if restart:
                wait_for(lambda: status().get("connected"), 12)
            else:
                pair(browser, extension)
            result = status()
            assert result["connected"] and result["protocolCompatible"]
            assert result["protocolVersion"] == 3
            assert result["version"] == extension.version
            assert result["origin"] == extension.origin.removesuffix("/")
            yield browser


@contextmanager
def session(trial):
    """Install, pair and verify the synthetic browser before a file or click trial."""
    extension = prepare(trial)
    with connected(trial, extension, restart=False) as browser:
        yield browser, extension


def exercise(trial, extension):
    """Use a prepared CRX in two separate sessions with the same profile."""
    for step in ("install", "restart"):
        with connected(trial, extension, restart=step == "restart"):
            trial.report(
                phase=step,
                version=extension.version,
                id=extension.id,
                originMatches=True,
                protocol=3,
                connected=True,
                signingKeyRemoved=not Path("/work/extension.pem").exists(),
                pairedThisRun=step == "install",
            )


def run(trial):
    exercise(trial, prepare(trial))


if __name__ == "__main__":
    raise SystemExit("Use isolated.sh")
