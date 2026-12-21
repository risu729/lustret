"""Exercise separate system extension directories using synthetic local workers."""

import http.server
import json
import secrets
import time

from trial import WORK, Trial

VERSIONS = {"A": "1.0.0", "B1": "2.0.0", "B2": "3.0.0"}


class Local(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path in self.server.allowed:
            self.server.events.append(self.path[1:])
        self.send_response(204)
        self.end_headers()


def pack(label, port):
    source = WORK / label / "extension"
    source.mkdir(parents=True)
    version = VERSIONS[label]
    files = {
        "manifest_version": 3,
        "name": "Synthetic dual directory " + label,
        "version": version,
        "background": {"service_worker": "bg.js"},
        "host_permissions": ["http://127.0.0.1/*"],
    }
    (source / "manifest.json").write_text(json.dumps(files))
    (source / "bg.js").write_text(
        """
const record = label => fetch("http://127.0.0.1:PORT/LABEL/" + label, {cache: "no-store"});
chrome.runtime.onInstalled.addListener(event => { void record(event.reason); });
chrome.runtime.onStartup.addListener(() => { void record("startup"); });
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || msg.op !== "ping") return;
  reply([chrome.runtime.id, chrome.runtime.getManifest().version, msg.nonce]);
});
""".replace("PORT", str(port)).replace("LABEL", label)
    )
    (source / "probe.html").write_text(
        '<!doctype html><script src="probe.js"></script>'
    )
    (source / "probe.js").write_text("""
chrome.runtime.sendMessage({op:"ping", nonce:location.hash.slice(1)})
  .then(answer => { window.answer = answer; });
""")
    return Trial.pack(source, version)


def observe(browser, ext, limit):
    # A fresh nonce for every probe. A persisted marker cannot satisfy a probe.
    nonce = secrets.token_hex(12)
    end = time.monotonic() + limit
    while time.monotonic() < end:
        try:
            with browser.tab(ext.origin + "probe.html#" + nonce) as page:
                for _ in range(8):
                    reply = browser.read(page, "window.answer || null")
                    if reply:
                        assert reply == [ext.id, ext.version, nonce]
                        return True
                    time.sleep(0.05)
        except (TimeoutError, RuntimeError):
            pass
        time.sleep(0.08)
    return False
