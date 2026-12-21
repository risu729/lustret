"""Serve one synthetic page and accept fixed operations from the HTTP trial."""

import base64
import json
import sys
from threading import Event

from local_site import Handler, serve
from mcp_trial import PAGE, client, plain_edit, screenshot
from pair import connected, prepare


class Site(Handler):
    def do_GET(self):
        if self.path == "/":
            self.server.pages += 1
            self.reply(
                PAGE
                + b"""<script>
el("check").addEventListener("click", event => {
  if (event.isTrusted && el("result").textContent === "Moss 42 verified")
    fetch("/ack");
});
</script>"""
            )
        elif self.path == "/ack":
            self.server.receipts += 1
            self.server.received.set()
            self.reply(status=204)
        else:
            self.reply(status=404)


def run_guest(trial):
    extension = prepare(trial)
    assert extension.version == "0.5.1"
    with (
        serve(Site) as site,
        connected(trial, extension, restart=False),
        client(extension, plain=True) as plain,
    ):
        site.pages = site.receipts = 0
        site.received = Event()
        tab = None
        edits = iter(("fill", "click"))
        try:
            for line in sys.stdin:
                operation = line.strip()
                if operation == "navigate" and tab is None:
                    tab = plain.open(site.origin + "/")
                    assert "Check project" in plain.observe(tab)
                    value = "opened"
                elif tab is None:
                    raise RuntimeError("Missing synthetic tab")
                elif operation == "snapshot":
                    page = plain.observe(tab)
                    assert "Check project" in page
                    value = "verified" if "Moss 42 verified" in page else "pending"
                elif operation in ("fill", "click"):
                    assert operation == next(edits)
                    plain_edit(plain, tab, operation)
                    if operation == "click":
                        assert site.received.wait(3)
                    value = "filled" if operation == "fill" else "clicked"
                elif operation == "screenshot":
                    value = base64.b64encode(screenshot(plain, tab)).decode("ascii")
                else:
                    raise RuntimeError("Unexpected operation")
                print(
                    json.dumps(
                        {"value": value, "pages": site.pages, "receipts": site.receipts}
                    ),
                    flush=True,
                )
        finally:
            if tab is not None:
                assert plain.close(tab) == "tabs"
    assert site.pages == site.receipts == 1
