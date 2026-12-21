"""Compare same-key updates, replacement and parallel installations."""

import http.server
import json
import shutil
import threading
import time
from contextlib import suppress
from pathlib import Path


class Local(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/probe":
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(b"<!doctype html><title>Test Site</title>")
            return
        if self.path.startswith("/events/"):
            self.server.events.append(self.path[8:])
        self.send_response(204)
        self.end_headers()


def pack(trial, port, slot, v, *, reuse_key=False):
    src = Path("/work") / slot / "extension"
    src.mkdir(parents=True, exist_ok=True)
    manifest = {
        "manifest_version": 3,
        "name": "Synthetic delivery lifecycle",
        "version": v,
        "permissions": ["storage"],
        "host_permissions": ["http://127.0.0.1/*"],
        "background": {"service_worker": "bg.js"},
    }
    (src / "manifest.json").write_text(json.dumps(manifest))
    (src / "bg.js").write_text(
        """
const emit = async (label) => {
    const v=chrome.runtime.getManifest().version;
    const mark = label+'-'+v;
    await chrome.storage.local.set({[mark]: true});
    await fetch('http://127.0.0.1:PORT/events/'+mark);
};
chrome.runtime.onInstalled.addListener(e=>emit(e.reason));
chrome.runtime.onStartup.addListener(()=>emit('startup'));
chrome.runtime.onUpdateAvailable.addListener(()=>chrome.runtime.reload());
""".replace("PORT", str(port))
    )
    (src / "probe.html").write_text(
        "<!doctype html><title>" + v + '</title><script src="probe.js"></script>'
    )
    (src / "probe.js").write_text("""
async function read(){
 const d=await chrome.storage.local.get(null);
 window.probe=[chrome.runtime.id,chrome.runtime.getManifest().version,document.title,Object.keys(d).sort()];
}
chrome.storage.onChanged.addListener(read);
read();
""")

    return trial.pack(src, v, reuse_key=reuse_key)


def read(browser, extension, limit):
    end = time.monotonic() + limit
    while time.monotonic() < end:
        with browser.tab(extension.origin + "probe.html") as session:
            for _ in range(8):
                try:
                    result = browser.read(session, "window.probe||null")
                except (TimeoutError, RuntimeError):
                    break
                if (
                    result
                    and result[0] == extension.id
                    and result[1] == result[2] == extension.version
                    and any(
                        k.endswith(extension.version)
                        and k.startswith(("install", "update"))
                        for k in result[3]
                    )
                ):
                    return result[3]
                time.sleep(0.035)
        time.sleep(0.07)
    return None


def check_site(browser, port, *, write=False):
    with browser.tab(f"http://127.0.0.1:{port}/probe") as session:
        end = time.monotonic() + 3
        while time.monotonic() < end:
            with suppress(TimeoutError, RuntimeError):
                if browser.read(session, "document.title==='Test Site'"):
                    break
            time.sleep(0.05)
        else:
            raise TimeoutError("Test origin readiness")
        if write:
            browser.read(
                session,
                "localStorage.setItem('persist','yes');document.cookie='synthetic=present; Max-Age=1800; Path=/';true",
            )
        return browser.read(
            session,
            "[document.cookie.includes('synthetic=present'), localStorage.getItem('persist')==='yes']",
        )


def compare(trial, server):
    port = server.server_port
    old = pack(trial, port, "A", "1.0.0", reuse_key=True)
    upgrade = pack(trial, port, "A", "2.0.0")
    alternate = pack(trial, port, "B", "2.0.0")
    assert old.id == upgrade.id != alternate.id
    trial.select(old)
    initial = Path("/work/initial")
    with trial.browser(initial) as browser:
        assert "install-1.0.0" in read(browser, old, 6)
        assert check_site(browser, port, write=True) == [True, True]
        time.sleep(0.5)
    for kind, selected in (
        ("same-key", [upgrade]),
        ("replaced", [alternate]),
        ("side-by-side", [old, alternate]),
    ):
        profile = Path("/work") / kind
        shutil.copytree(initial, profile)
        trial.select(*selected)
        server.events.clear()
        with trial.browser(profile) as browser:
            marks = read(browser, selected[-1], 7)
            time.sleep(0.45)
            prior = read(browser, old, 0.95) if kind != "same-key" else None
            cookie, local = check_site(browser, port)
            trial.report(
                siteCookiePresent=cookie,
                siteLocalStoragePresent=local,
                case=kind,
                oldIdSame=old.id == selected[-1].id,
                newMarks=marks,
                previousMarkerPresent="install-1.0.0" in (marks or []),
                oldPageAccessible=prior is not None,
                events=server.events.copy(),
            )
            assert marks


def run(trial):
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Local) as server:
        server.events = []
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            compare(trial, server)
        finally:
            server.shutdown()


if __name__ == "__main__":
    raise SystemExit("Use isolated.sh")
