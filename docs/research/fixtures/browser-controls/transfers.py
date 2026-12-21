"""Exercise a paired local browse release while CDP observes browser events."""

import http.client
import json
import os
import re
import select
import time
import uuid
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path

from local_site import Handler, serve
from pair import status, wait_for

SIZES = (0, 129, 8 * 1024 * 1024 + 37)
INBOX = Path("/work/inbox")
PAGE_EVENTS = (
    "frameRequestedNavigation",
    "frameStartedNavigating",
    "frameStoppedLoading",
    "frameNavigated",
)
ORDERS = (
    ("button", "navigation", "attribute", "attachment", "empty"),
    ("empty", "attachment", "attribute", "navigation", "button"),
    ("attachment", "button", "empty", "navigation", "attribute"),
)
TINY = b"x" * 129

CLICK_PAGE = b"""<!doctype html><title>Test</title>
<button id="button">Button</button>
<a id="navigation" href="/next">Next page</a>
<a id="attribute" href="/file" download="tiny.bin">File A</a>
<a id="attachment" href="/file">File B</a>
<a id="empty" href="/empty">No content</a>
<script>
document.addEventListener("click", event => {
  if (event.isTrusted) navigator.sendBeacon("/click", "ok");
}, true);
</script>"""


def save_page(slot, mode):
    url = f"'/a{slot}'"
    if mode == "blob":
        url = "URL.createObjectURL(new Blob([buf], {type:'application/octet-stream'}))"
    attribute = "" if mode == "attachment" else "a.download='same.bin';"
    return f"""<!doctype html><title>Local fixture</title>
<input type=file id=single>
<button id=choose>Choose file</button>
<input type=file id=picker hidden>
<button id=save>Save</button>
<script>
document.querySelector('#choose').onclick = () => document.querySelector('#picker').click();
for (const [selector, endpoint] of [['#single','/direct'], ['#picker','/button']])
  document.querySelector(selector).onchange = e => fetch(endpoint, {{method:'POST',body:e.target.files[0]}});
document.querySelector('#save').onclick = () => {{
  const a = document.createElement('a');
  const buf = new Uint8Array({SIZES[slot]}).fill({17 + slot});
  a.href = {url};
  {attribute}
  document.body.appendChild(a);
  a.click();
}};
</script>""".encode()


class Site(Handler):
    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0"))
        if (
            self.path not in ("/click", "/direct", "/button")
            or not 0 <= n <= 48 * 1024**2
        ):
            self.reply(status=400)
            return
        body = self.rfile.read(n)
        if self.path == "/click":
            self.server.hits["click"].append(time.monotonic())
        else:
            self.server.hits[self.path].append((len(body), sha256(body).hexdigest()))
        self.reply(status=204)

    def do_GET(self):
        hits = self.server.hits
        if self.path in ("/0", "/1", "/2"):
            self.reply(save_page(int(self.path[1]), self.server.mode))
        elif self.path in ("/a0", "/a1", "/a2"):
            slot = int(self.path[-1])
            hits["saves"].append(slot)
            self.reply(
                bytes([17 + slot]) * SIZES[slot],
                content_type="application/octet-stream",
                attachment="same.bin",
            )
        elif self.path.startswith("/initial/"):
            self.reply(CLICK_PAGE)
        elif self.path == "/file":
            hits["file"].append(time.monotonic())
            self.reply(
                TINY, content_type="application/octet-stream", attachment="tiny.bin"
            )
        elif self.path == "/next":
            hits["next"].append(time.monotonic())
            self.reply(b"<!doctype html><title>Next page</title>")
        else:
            if self.path == "/empty":
                hits["empty"].append(time.monotonic())
            self.reply(status=204)


def rpc(name, **args):
    # Only the private disposable relay started in this namespace.
    assert name in ("navigate", "upload", "click")
    connection = http.client.HTTPConnection("127.0.0.1", 19988, timeout=45)
    try:
        auth = Path("/work/relay/relay-token").read_text().strip()
        connection.request(
            "POST",
            "/tools/call",
            json.dumps({"name": name, "arguments": args}),
            headers={
                "Authorization": "Bearer " + auth,
                "Content-Type": "application/json",
                "OpenCode-Browser-Call": uuid.uuid4().hex,
            },
        )
        response = connection.getresponse()
        assert response.status == 200
        result = json.load(response)
        assert not result.get("isError")
        if "structuredContent" in result:
            return result["structuredContent"]
        text = next((x["text"] for x in result["content"] if x["type"] == "text"), "")
        try:
            return json.loads(text)
        except ValueError:
            return None
    finally:
        connection.close()


def attach(browser, url):
    (target,) = [
        t["targetId"]
        for t in browser.call("Target.getTargets")["targetInfos"]
        if t["type"] == "page" and t["url"] == url
    ]
    return browser.call("Target.attachToTarget", targetId=target, flatten=True)[
        "sessionId"
    ]


def frame(browser, session):
    return browser.call("Page.getFrameTree", session)["frameTree"]["frame"]


class Events:
    def __init__(self):
        self.begins = {}
        self.ends = {}
        self.timeline = []
        self.start = time.monotonic()

    def elapsed(self, when):
        return round(1000 * (when - self.start))

    def observe(self, message):
        family, _, name = message["method"].partition(".")
        if family == "Page" and name in PAGE_EVENTS:
            self.timeline.append((name, self.elapsed(time.monotonic())))
        if family != "Browser" or name not in ("downloadWillBegin", "downloadProgress"):
            return
        data = message["params"]
        guid = data["guid"]
        assert re.fullmatch("[0-9a-f-]{36}", guid)
        now = self.elapsed(time.monotonic())
        if name == "downloadWillBegin":
            assert guid not in self.begins
            self.begins[guid] = (data["frameId"], data["suggestedFilename"])
            self.timeline.append((name, now))
        else:
            assert data["state"] != "canceled"
            if data["state"] == "completed":
                assert guid in self.begins and guid not in self.ends
                self.ends[guid] = (data["receivedBytes"], now)
                self.timeline.append(("completed", now))

    def verify(self, guid, expected):
        size, completed = self.ends[guid]
        file = INBOX / guid
        assert size == file.stat().st_size == len(expected)
        with file.open("rb") as stream:
            content = stream.read()
            os.fsync(stream.fileno())
        assert content == expected
        return completed


def dispatch(browser, site, tabs, selector, count, timeout=None):
    """Keep reading the pipe even if the relay has yet to finish a click."""
    browser.call("Browser.getVersion")
    single = len(tabs) == 1
    if single:
        site.hits.clear()
    events = Events()
    browser.on_event = events.observe

    def click(tab):
        extra = {"timeout": timeout} if timeout else {}
        result = rpc("click", tab=tab, selector=selector, **extra)
        end = time.monotonic()
        if single:
            assert isinstance(result, dict)
        return events.elapsed(end)

    try:
        with ThreadPoolExecutor(max_workers=len(tabs)) as pool:
            jobs = [pool.submit(click, tab) for tab in tabs]
            while True:
                if time.monotonic() - events.start > (23 if single else 30):
                    raise TimeoutError("Missing click or download signal")
                if (
                    browser.buffer
                    or select.select(
                        [browser.reader], [], [], 0.015 if single else 0.1
                    )[0]
                ):
                    browser.call("Browser.getVersion")
                for job in jobs:
                    if job.done():
                        job.result()
                observed = not single or (jobs[0].done() and site.hits["click"])
                if observed and len(events.ends) >= count:
                    break
            replies = [job.result() for job in jobs]
        wall = events.elapsed(time.monotonic())
        browser.call("Browser.getVersion")
    finally:
        browser.on_event = None
    assert len(events.begins) == len(events.ends) == count
    assert set(events.begins) == {file.name for file in INBOX.iterdir()}
    return events, replies, wall


def upload(site, folder, tabs, *, trace):
    results = []
    for slot, (name, selector, size) in enumerate(
        [("direct", "#single", 32 * 1024**2), ("button", "#choose", 65539)]
    ):
        path = folder / (name + ".bin")
        with path.open("xb") as stream:
            stream.write(bytes([5 + slot]) * size)
        path.chmod(0o400)
        digest = sha256(path.read_bytes()).hexdigest()
        receipt = rpc("upload", tab=tabs[slot], selector=selector, files=[str(path)])
        key = "/" + name
        wait_for(lambda key=key: site.hits[key], 15)
        assert site.hits[key] == [(size, digest)]
        summary = {"kind": name, "size": size, "sha256": digest, "matched": True}
        if trace:
            assert receipt["via"] == "copy"
            summary["via"] = "copy"
        results.append(summary)
    return results


def transfers(browser, site, folder, *, trace):
    tabs = []
    frames = {}
    for slot in range(3):
        url = f"{site.origin}/{slot}"
        tab = rpc("navigate", url=url, keepVisible=True)["tab"]
        assert type(tab) is int
        tabs.append(tab)
        session = attach(browser, url)
        page = frame(browser, session)
        assert page["url"] == url
        frames[page["id"]] = slot
        if trace:
            browser.call("Page.enable", session)
        else:
            browser.call("Target.detachFromTarget", sessionId=session)
    assert len(set(tabs)) == len(frames) == 3
    uploaded = upload(site, folder, tabs, trace=trace)
    events, replies, wall = dispatch(browser, site, tabs, "#save", 3)
    assert {source for source, _ in events.begins.values()} == set(frames)
    downloads = []
    for guid, (source, name) in events.begins.items():
        assert name == "same.bin"
        slot = frames[source]
        content = bytes([17 + slot]) * SIZES[slot]
        completed = events.verify(guid, content)
        downloads.append(
            {
                "index": slot,
                "eventMs": completed,
                "clickMs": replies[slot],
                "size": len(content),
                "sha256": sha256(content).hexdigest(),
                "completed": True,
                "matched": True,
            }
        )
    requests = sorted(site.hits["saves"])
    assert requests == ([] if site.mode == "blob" else [0, 1, 2])
    assert len(site.hits["/direct"]) == len(site.hits["/button"]) == 1
    report = {
        "mode": site.mode,
        "requests": requests,
        "uploads": uploaded,
        "downloads": sorted(downloads, key=lambda d: d["index"]),
        "saveWallMs": wall,
        "connected": status()["connected"],
    }
    if trace:
        names = [name for name, _ in events.timeline]
        report["events"] = {name: names.count(name) for name in PAGE_EVENTS}
    return report


def clicks(browser, site):
    order = ORDERS[int(site.mode[-1]) - 1]
    timeout = 1500 if site.mode.startswith("short") else None
    records = []
    for index, action in enumerate(order):
        url = f"{site.origin}/initial/{index}"
        if index == 0:
            tab = rpc("navigate", url=url, keepVisible=True)["tab"]
            session = attach(browser, url)
            browser.call("Page.enable", session)
        else:
            assert rpc("navigate", url=url, tab=tab)["tab"] == tab
        page = frame(browser, session)
        assert page["url"] == url
        download = action in ("attachment", "attribute")
        events, replies, _ = dispatch(
            browser, site, [tab], "#" + action, int(download), timeout
        )
        assert len(site.hits["click"]) == 1
        record = {
            "mode": action,
            "timeoutMs": timeout,
            "beaconMs": events.elapsed(site.hits["click"][0]),
            "replyMs": replies[0],
            "observations": events.timeline,
        }
        if download:
            (guid,) = events.begins
            assert events.begins[guid][0] == page["id"]
            events.verify(guid, TINY)
            (INBOX / guid).unlink()
            assert len(site.hits["file"]) == 1
            record.update(
                getMs=events.elapsed(site.hits["file"][0]), bytesVerified=True
            )
        assert frame(browser, session)["url"] == (
            site.origin + "/next" if action == "navigation" else url
        )
        if action in ("navigation", "empty"):
            assert len(site.hits["next" if action == "navigation" else "empty"]) == 1
        records.append(record)
    return records


def run_actions(browser, mode, folder):
    INBOX.mkdir(mode=0o700)
    browser.call(
        "Browser.setDownloadBehavior",
        behavior="allowAndName",
        downloadPath=str(INBOX),
        eventsEnabled=True,
    )
    with serve(Site) as site:
        site.mode = mode.removeprefix("trace-")
        site.hits = defaultdict(list)
        if site.mode in ("blob", "attachment", "attribute"):
            return transfers(browser, site, folder, trace=mode.startswith("trace-"))
        return clicks(browser, site)
