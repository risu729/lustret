"""Entry point for the offline browser controls inside the delivery runner."""

import os
from pathlib import Path

from mcp_trial import run_mcp
from pair import session, status
from state import cookies, storage
from transfers import run_actions


def run(trial, mode):
    if mode == "cookies":
        cookies(trial)
    elif mode == "storage":
        storage(trial)
    elif mode in ("mcp", "mcp-plain"):
        run_mcp(trial, plain=mode == "mcp-plain")
    elif mode == "http-guest":
        from http_guest import run_guest

        run_guest(trial)
    else:
        path = Path("/work/fixtures")
        path.mkdir(mode=0o700)
        os.environ["OPENCODE_BROWSER_FILE_ROOTS"] = str(path)
        if mode.startswith("unpaced"):
            os.environ["OPENCODE_BROWSER_HUMAN_INPUT"] = "off"
        with session(trial) as (browser, extension):
            result = run_actions(browser, mode, path)
            assert status()["connected"]
            trial.report(
                phase="install",
                version=extension.version,
                originMatches=True,
                protocol=3,
                connected=True,
                signingKeyRemoved=not Path("/work/extension.pem").exists(),
                pairedThisRun=True,
                report=result,
            )


if __name__ == "__main__":
    raise SystemExit("Use the isolated delivery runner")
