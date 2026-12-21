"""Measure cookie scope and other storage across a clean browser restart."""

import json
import time
from contextlib import ExitStack, suppress
from pathlib import Path

from local_site import Handler, serve

SITE = "example.test"
CHILD = f"shop.{SITE}"
OTHER = "elsewhere.test"
WIDGET = "widgets.placeholder.test"


def markers():
    entries = [
        ("target", CHILD, None),
        ("targetPath", CHILD, None),
        ("targetHttpOnly", CHILD, None),
        ("targetDomain", "." + CHILD, None),
        ("subtarget", "x." + CHILD, None),
        ("parent", SITE, None),
        ("shared", "." + SITE, None),
        ("sibling", "mail." + SITE, None),
        ("unrelated", OTHER, None),
        ("targetSame", CHILD, SITE),
        ("targetEmbedded", CHILD, OTHER),
        ("sharedSame", "." + SITE, SITE),
        ("siblingSame", "mail." + SITE, SITE),
        ("foreignOnSite", WIDGET, SITE),
        ("foreignElsewhere", WIDGET, OTHER),
    ]
    result = {}
    for name, host, top in entries:
        attrs = {
            "name": name,
            "value": "fixture",
            "domain": host,
            "path": "/nested/" if name == "targetPath" else "/",
            "secure": True,
            "httpOnly": name == "targetHttpOnly",
            "sameSite": "None",
            "expires": int(time.time()) + 2400,
        }
        if top:
            attrs["partitionKey"] = {
                "topLevelSite": f"https://{top}",
                "hasCrossSiteAncestor": not host.endswith("." + top),
            }
        result[name] = attrs
    return result


def cookie_names(browser, seeded):
    names = []
    for item in browser.call("Storage.getCookies")["cookies"]:
        assert item["name"] in seeded and not item["session"]
        expected = seeded[item["name"]]
        for field in (
            "value",
            "domain",
            "path",
            "secure",
            "httpOnly",
            "sameSite",
            "partitionKey",
        ):
            assert item.get(field) == expected.get(field)
        names.append(item["name"])
    assert len(set(names)) == len(names)
    return sorted(names)


def install(trial):
    source = Path("/work/extension")
    source.mkdir()
    (source / "manifest.json").write_text(
        json.dumps(
            {
                "manifest_version": 3,
                "name": "Synthetic storage experiment",
                "version": "1.0",
                "permissions": ["browsingData"],
            }
        )
    )
    (source / "probe.html").write_text("<!doctype html><title>Storage probe</title>")
    extension = trial.pack(source, "1.0")
    trial.select(extension)
    return extension


def evaluate(browser, session, code):
    response = browser.call(
        "Runtime.evaluate",
        session,
        expression=code,
        awaitPromise=True,
        returnByValue=True,
    )
    assert "exceptionDetails" not in response
    return response["result"]["value"]


def clear(browser, tab, origin, kind, extension):
    if extension is None:
        types = (
            "local_storage,indexeddb,cache_storage,service_workers"
            if kind == "site"
            else kind
        )
        browser.call(
            "Storage.clearDataForOrigin", tab, origin=origin, storageTypes=types
        )
        return

    # Wait for the disposable extension to load before running the single removal.
    options = (
        {"cookies": True}
        if kind == "cookies"
        else {
            "localStorage": True,
            "indexedDB": True,
            "cacheStorage": True,
            "serviceWorkers": True,
        }
    )
    remove = (
        "chrome.browsingData.remove("
        + json.dumps({"origins": [origin]})
        + ","
        + json.dumps(options)
        + ").then(() => true)"
    )
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        with browser.tab(extension.origin + "probe.html") as session:
            for _ in range(12):
                with suppress(KeyError, RuntimeError, TimeoutError):
                    if (
                        browser.read(session, "globalThis.chrome?.runtime?.id")
                        == extension.id
                    ):
                        break
                time.sleep(0.05)
            else:
                continue
            assert evaluate(browser, session, remove) is True
            return
    raise TimeoutError("No test extension")


def cookies(trial):
    for method in ("control", "cookies", "all", "extension"):
        profile = Path("/work") / ("profile-" + method)
        extension = install(trial) if method == "extension" else None
        seeded = markers()
        with trial.browser(profile) as browser, browser.tab("about:blank") as tab:
            assert not cookie_names(browser, seeded)
            browser.call("Storage.setCookies", cookies=list(seeded.values()))
            before = cookie_names(browser, seeded)
            assert before == sorted(seeded)
            if method != "control":
                kind = "cookies" if extension else method
                clear(browser, tab, f"https://{CHILD}", kind, extension)
            after = cookie_names(browser, seeded)
        with trial.browser(profile) as browser:
            restart = cookie_names(browser, seeded)
        removed = sorted(set(before) - set(after))
        trial.report(
            method=method, seeded=before, after=after, restored=restart, removed=removed
        )
        assert after == restart
        if method == "control":
            assert before == after


class Origin(Handler):
    def do_GET(self):
        if self.path == "/sw.js":
            self.reply(b"// inert", content_type="application/javascript")
        else:
            self.reply(b"<!doctype html><title>fixture</title><main>local only</main>")


SET_STATE = """(async () => {
 if (!isSecureContext) throw new Error('Expected local secure context');
 document.cookie='storagefixture=ok; Path=/; Max-Age=2400; SameSite=Lax';
 localStorage.marker='ok'; sessionStorage.marker='ok'; window.marker='ok';
 await new Promise((resolve,reject)=>{
   const db=indexedDB.open('fixture',1);
   db.onupgradeneeded=()=>db.result.createObjectStore('data').put('example','flag');
   db.onsuccess=()=>{db.result.close();resolve()};
   db.onerror=()=>reject(new Error('db failed'));
 });
 await (await caches.open('fixture')).put('/marker',new Response('ok'));
 await navigator.serviceWorker.register('/sw.js');
 await navigator.serviceWorker.ready;
 return true;
})()"""
READ_STATE = """(async () => ({
  page: window.marker==='ok',
  cookie: document.cookie.split('; ').includes('storagefixture=ok'),
  session: sessionStorage.marker==='ok',
  local: localStorage.marker==='ok',
  db: (await indexedDB.databases()).some(x=>x.name==='fixture') &&
      await new Promise((resolve,reject)=>{
        const req=indexedDB.open('fixture');
        req.onerror=()=>reject(new Error('read failed'));
        req.onupgradeneeded=()=>req.transaction.abort();
        req.onsuccess=()=>{
          const db=req.result;
          const tx=db.transaction('data','readonly');
          const flag=tx.objectStore('data').get('flag');
          tx.oncomplete=()=>{db.close();resolve(flag.result==='example')};
          tx.onabort=()=>reject(new Error('missing marker'));
        };
      }),
  cache: await (await caches.match('/marker',{cacheName:'fixture'}))?.text()==='ok',
  sw: (await navigator.serviceWorker.getRegistrations()).some(x=>x.scope===location.origin+'/')
}))()"""


def pages(browser, stack, origins):
    sessions = {}
    for name, origin in origins.items():
        tab = stack.enter_context(browser.tab("about:blank"))
        browser.call("Page.navigate", tab, url=origin + "/")
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            with suppress(RuntimeError):
                if (
                    browser.read(tab, "location.origin+' '+document.title")
                    == origin + " fixture"
                ):
                    break
            time.sleep(0.03)
        else:
            raise TimeoutError("No local fixture")
        sessions[name] = tab
    return sessions


def read_state(browser, sessions):
    markers = {}
    for name, tab in sessions.items():
        state = evaluate(browser, tab, READ_STATE)
        markers[name] = sorted(key for key, present in state.items() if present)
    return markers


def compare(trial, origins, method, extension):
    profile = Path("/work") / ("profile-" + method)
    with trial.browser(profile) as browser, ExitStack() as stack:
        sessions = pages(browser, stack, origins)
        for tab in sessions.values():
            assert evaluate(browser, tab, SET_STATE) is True
        before = read_state(browser, sessions)
        assert all(len(state) == 7 for state in before.values())
        if method != "control":
            clear(
                browser,
                sessions["site"],
                origins["site"],
                method.split("-")[1],
                extension,
            )
        after = read_state(browser, sessions)
    with trial.browser(profile) as browser, ExitStack() as stack:
        restart = read_state(browser, pages(browser, stack, origins))
    trial.report(method=method, seeded=before, after=after, restored=restart)


def storage(trial):
    with serve(Origin) as first, serve(Origin) as second:
        origins = {
            "site": first.origin,
            "otherPort": second.origin,
            "otherHost": f"http://localhost:{first.server_port}",
        }
        for method in ("control", "cdp-cookies", "cdp-site"):
            compare(trial, origins, method, None)
        extension = install(trial)
        for method in ("extension-cookies", "extension-site"):
            compare(trial, origins, method, extension)
