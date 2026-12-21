"""Compare passive upgrade with an explicit reload on an available update."""

import json
import shutil
import time
from pathlib import Path


def pack(trial, tag, mode, *, reuse_key=False):
    source = Path("/work/extension")
    source.mkdir(exist_ok=True)
    files = {
        "manifest_version": 3,
        "name": "Synthetic update probe",
        "version": tag,
        "permissions": ["storage"],
        "background": {"service_worker": "bg.js"},
    }
    (source / "manifest.json").write_text(json.dumps(files))
    (source / "probe.html").write_text(
        "<!doctype html><title>"
        + tag
        + '</title><body>probe<script src="probe.js"></script></body>'
    )
    (source / "probe.js").write_text("""
    async function report(){
      const data = await chrome.storage.local.get(null);
      window.probeState=[chrome.runtime.id,chrome.runtime.getManifest().version,document.title,Object.keys(data).sort()];
    }
    chrome.storage.onChanged.addListener(report); report();
    """)
    (source / "bg.js").write_text(
        """
const mark = async (why) => {
  const key = why + '_' + chrome.runtime.getManifest().version;
  await chrome.storage.local.set({[key]: 1});
};
chrome.runtime.onInstalled.addListener(e => mark(e.reason));
chrome.runtime.onStartup.addListener(() => mark('startup'));
"""
        + (
            "chrome.runtime.onUpdateAvailable.addListener(() => chrome.runtime.reload());"
            if mode == "reload"
            else ""
        )
    )

    return trial.pack(source, tag, reuse_key=reuse_key)


def observe(browser, expected):
    deadline = time.monotonic() + 5
    seen = []
    while time.monotonic() < deadline:
        with browser.tab(expected.origin + "probe.html") as session:
            for _ in range(15):
                try:
                    info = browser.read(session, "window.probeState||null")
                except (RuntimeError, TimeoutError):
                    break
                if info:
                    assert info[0] == expected.id
                    if info[1] not in seen:
                        seen.append(info[1])
                    if (
                        info[1] == info[2] == expected.version
                        and "install_1.0.0" in info[3]
                        and (expected.version == "1.0.0" or "update_2.0.0" in info[3])
                    ):
                        return info[1:], seen
                time.sleep(0.035)
        time.sleep(0.12)
    return None, seen


def run(trial, mode):
    old = pack(trial, "1.0.0", mode, reuse_key=True)
    new = pack(trial, "2.0.0", mode)
    assert old.id == new.id
    trial.select(old)
    profile = Path("/work/profile")
    for step, expected in (("install", old), ("upgrade", new), ("restart", new)):
        start = time.monotonic()
        with trial.browser(profile) as browser:
            actual, observed = observe(browser, expected)
            trial.report(
                mode=mode,
                step=step,
                version=actual[0] if actual else None,
                evidence=actual[2] if actual else [],
                observed=observed,
                ms=int(1000 * (time.monotonic() - start)),
            )
            if step == "install":
                assert actual and actual[0] == expected.version
        if step == "install":
            trial.select(new)
            restored = Path("/work/restored")
            shutil.copytree(profile, restored)
            profile = restored


if __name__ == "__main__":
    raise SystemExit("Use isolated.sh")
