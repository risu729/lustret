"""Switch native host permissions between two installed synthetic extensions."""

import json
import time
from pathlib import Path


def pack(trial, slot, v):
    src = Path("/work") / slot / "extension"
    src.mkdir(parents=True)
    manifest = {
        "manifest_version": 3,
        "name": "Native messaging local probe " + slot,
        "version": v,
        "permissions": ["nativeMessaging"],
        "background": {"service_worker": "bg.js"},
    }
    (src / "manifest.json").write_text(json.dumps(manifest))
    (src / "bg.js").write_text("""
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
 if (sender.id!==chrome.runtime.id||msg!=='probe') return false;
 chrome.runtime.sendNativeMessage('org.example.lustret_test',{test:true},r=>{
  const err=chrome.runtime.lastError;
  reply(err?{ok:false,error:err.message}:r);
 });
 return true;
});
""")
    (src / "probe.html").write_text(
        '<!doctype html><title>Probe</title><script src="probe.js"></script>'
    )
    (src / "probe.js").write_text("""
chrome.runtime.sendMessage('probe').then(r=>{window.report={id:chrome.runtime.id,resp:r};});
""")

    return trial.pack(src, v)


def probe(browser, extension):
    end = time.monotonic() + 7
    while time.monotonic() < end:
        with browser.tab(extension.origin + "probe.html") as session:
            for _ in range(14):
                try:
                    result = browser.read(session, "window.report||null")
                except (TimeoutError, RuntimeError):
                    break
                if result and result.get("id") == extension.id:
                    return result["resp"]
                time.sleep(0.06)
        time.sleep(0.15)
    raise TimeoutError("No extension reply")


def run(trial):
    hosts = Path("/etc/opt/chrome/native-messaging-hosts")
    hosts.mkdir(parents=True)
    manifest = hosts / "org.example.lustret_test.json"
    first = pack(trial, "A", "1.0.0")
    second = pack(trial, "B", "2.0.0")
    assert first.id != second.id
    trial.select(first, second)
    for launch, allowed in enumerate((first, second), 1):
        manifest.write_text(
            json.dumps(
                {
                    "name": "org.example.lustret_test",
                    "description": "Local synthetic echo",
                    "path": "/trial/host.py",
                    "type": "stdio",
                    "allowed_origins": [allowed.origin],
                }
            )
        )
        with trial.browser(Path("/work/profile")) as browser:
            for label, extension in (("A", first), ("B", second)):
                response = probe(browser, extension)
                ok = (
                    response.get("ok") is True
                    and response.get("origin") == allowed.origin
                )
                denied = "forbidden" in str(response.get("error", "")).lower()
                trial.report(
                    launch=launch,
                    caller=label,
                    listed=allowed == extension,
                    originMatched=ok,
                    denied=denied,
                    error=response.get("error"),
                )
                assert ok and not denied if allowed == extension else denied and not ok


if __name__ == "__main__":
    raise SystemExit("Use isolated.sh")
