"""Drive a paired, disposable Chrome through the released browse stdio server."""

import base64
import hashlib
import http.client
import json
import subprocess
from contextlib import contextmanager
from pathlib import Path

from local_site import Handler, serve
from pair import connected, prepare

VERSION = "2026-07-28"
META = {
    "io.modelcontextprotocol/protocolVersion": VERSION,
    "io.modelcontextprotocol/clientInfo": {"name": "local-fixture", "version": "1"},
}
PAGE = b"""<!doctype html><title>Local project</title>
<label for="project">Project name</label><input id="project">
<button id="check">Check project</button>
<p id="result">Pending</p>
<a id="next" href="/done" hidden>View receipt</a>
<script>
const el = id => document.getElementById(id);
el("check").addEventListener("click", event => {
  if (event.isTrusted && el("project").value === "Moss 42") {
    localStorage.setItem("marker", "Moss 42");
    el("result").textContent = "Moss 42 verified";
    el("next").hidden = false;
  }
});
</script>"""
RECEIPT = b"""<!doctype html><title>Local receipt</title>
<h1 id="marker">Missing marker</h1>
<script>
if (localStorage.getItem("marker") === "Moss 42")
  document.getElementById("marker").textContent = "Receipt for Moss 42";
</script>"""


class Site(Handler):
    def do_GET(self):
        if self.path == "/":
            self.reply(PAGE)
        elif self.path == "/done":
            self.server.receipts += 1
            self.reply(RECEIPT)
        else:
            self.reply(status=204)


def relay_http_status():
    """Check only this isolated relay for the proposed HTTP transport."""
    connection = http.client.HTTPConnection("127.0.0.1", 19988, timeout=3)
    try:
        token = Path("/work/relay/relay-token").read_text().strip()
        connection.request(
            "POST",
            "/mcp",
            json.dumps(packet(1, "server/discover")),
            headers={
                "Authorization": "Bearer " + token,
                "Content-Type": "application/json",
                "Accept": "application/json, text/event-stream",
                "MCP-Protocol-Version": VERSION,
                "Mcp-Method": "server/discover",
            },
        )
        return connection.getresponse().status
    finally:
        connection.close()


def packet(seq, method, **params):
    return {
        "jsonrpc": "2.0",
        "id": seq,
        "method": method,
        "params": {"_meta": META, **params},
    }


class ClickTimeout(Exception):
    """The tool returned a click deadline error. Do not replay the action."""


class Client:
    def __init__(self, process, plain):
        self.process = process
        self.plain = plain
        self.seq = 0

    def request(self, method, **params):
        self.seq += 1
        data = json.dumps(packet(self.seq, method, **params)).encode()
        self.process.stdin.write(data + b"\n")
        self.process.stdin.flush()
        line = self.process.stdout.readline(2 * 1024 * 1024)
        assert line.endswith(b"\n")
        reply = json.loads(line)
        assert reply["jsonrpc"] == "2.0" and reply["id"] == self.seq
        assert "error" not in reply and reply["result"]["resultType"] == "complete"
        return reply["result"]

    def tool(self, name, **args):
        result = self.request("tools/call", name=name, arguments=args)
        if result.get("isError"):
            if "click did not finish within 20 s" in str(result):
                raise ClickTimeout
            raise RuntimeError(f"browse {name} failed")
        return result["content"]

    def observe(self, tab):
        if self.plain:
            content = self.tool("snapshot", tab=tab)
        else:
            content = self.tool("execute", tab=tab, code="return await snapshot()")
        return "\n".join(item["text"] for item in content if item["type"] == "text")

    def open(self, url):
        content = self.tool("tabs", action="new", keepVisible=True)
        tab = json.loads(content[0]["text"])["tab"]
        assert type(tab) is int
        if self.plain:
            self.tool("navigate", tab=tab, url=url)
        else:
            self.tool("execute", tab=tab, code=f"await page.goto({json.dumps(url)})")
        return tab

    def close(self, tab):
        def listed():
            content = self.tool("tabs", action="list")
            return any(t["tab"] == tab for t in json.loads(content[0]["text"])["tabs"])

        assert listed()
        if not self.plain:
            result = self.request(
                "tools/call",
                name="execute",
                arguments={"tab": tab, "code": "await page.close()"},
            )
            if not result.get("isError"):
                assert not listed()
                return "page.close"
            assert "This tool runs only inside the browse relay" in str(result)
            assert listed()
        self.tool("tabs", action="close", tab=tab)
        assert not listed()
        return "tabs" if self.plain else "page.close failed, tabs succeeded"


@contextmanager
def client(extension, plain):
    args = ["/browse", "mcp"]
    if plain:
        args.extend(["--tools", "plain"])
    with subprocess.Popen(
        args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
    ) as process:
        try:
            mcp = Client(process, plain)
            discovery = mcp.request("server/discover")
            assert VERSION in discovery["supportedVersions"]
            assert discovery["_meta"]["io.modelcontextprotocol/serverInfo"] == {
                "name": "browse",
                "version": extension.version,
            }
            tools = {t["name"] for t in mcp.request("tools/list")["tools"]}
            if plain:
                assert {
                    "navigate",
                    "snapshot",
                    "fill",
                    "click",
                    "screenshot",
                    "tabs",
                    "status",
                } <= tools
                assert "execute" not in tools
            else:
                assert tools == {"execute", "status", "tabs"}
            yield mcp
        finally:
            process.stdin.close()
            try:
                assert process.wait(5) == 0
            except subprocess.TimeoutExpired:
                process.kill()
                raise


def plain_edit(mcp, tab, operation):
    assert mcp.plain
    if operation == "fill":
        mcp.tool("fill", tab=tab, selector="#project", value="Moss 42")
    else:
        assert operation == "click"
        mcp.tool("click", tab=tab, selector="#check")


def fill_and_check(mcp, tab):
    assert "Check project" in mcp.observe(tab)
    if mcp.plain:
        plain_edit(mcp, tab, "fill")
        plain_edit(mcp, tab, "click")
    else:
        mcp.tool(
            "execute",
            tab=tab,
            code="""await page.fill('#project', 'Moss 42');
            await page.click('#check')""",
        )
    assert "Moss 42 verified" in mcp.observe(tab)


def open_receipt(mcp, tab):
    assert "View receipt" in mcp.observe(tab)
    if mcp.plain:
        mcp.tool("click", tab=tab, selector="#next")
    else:
        mcp.tool("execute", tab=tab, code="await page.click('#next')")
    assert "Receipt for Moss 42" in mcp.observe(tab)
    return screenshot(mcp, tab)


def screenshot(mcp, tab):
    if mcp.plain:
        content = mcp.tool("screenshot", tab=tab)
    else:
        content = mcp.tool("execute", tab=tab, code="return await page.screenshot()")
    (image,) = [part for part in content if part["type"] == "image"]
    data = base64.b64decode(image["data"], validate=True)
    assert image["mimeType"] == "image/png"
    assert data.startswith(b"\x89PNG\r\n\x1a\n") and data.endswith(b"IEND\xaeB\x60\x82")
    return data


def run_mcp(trial, *, plain):
    extension = prepare(trial)
    details = {
        "version": extension.version,
        "protocol": VERSION,
        "mode": "plain" if plain else "default",
    }
    with serve(Site) as site:
        site.receipts = 0
        with connected(trial, extension, restart=False):
            details["relayHttpStatus"] = relay_http_status()
            step = "button"
            try:
                with client(extension, plain) as mcp:
                    mcp.tool("status")
                    tab = mcp.open(site.origin + "/")
                    fill_and_check(mcp, tab)

                # Closing the MCP process must leave the paired browser and tab alive.
                with client(extension, plain) as mcp:
                    step = "link"
                    data = open_receipt(mcp, tab)
                    assert site.receipts == 1
                    close = mcp.close(tab)
            except ClickTimeout:
                trial.report(**details, clickTimeout=step, receiptGets=site.receipts)
                raise SystemExit(1) from None

        with connected(trial, extension, restart=True), client(extension, plain) as mcp:
            tab = mcp.open(site.origin + "/done")
            assert "Receipt for Moss 42" in mcp.observe(tab) and site.receipts == 2
            after_restart = mcp.close(tab)
        trial.report(
            **details,
            bytes=len(data),
            sha256=hashlib.sha256(data).hexdigest(),
            close=close,
            closeAfterRestart=after_restart,
            markerAfterRestart=True,
        )


if __name__ == "__main__":
    raise SystemExit("Use the isolated delivery runner")
