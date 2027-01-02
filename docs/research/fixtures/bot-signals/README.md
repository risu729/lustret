# What a page can tell about the browser

These files belong to the [record of bot signals](../../bot-signals.md). Only
[the form](form.js) opens another site. [Chrome](chrome.mjs) starts with a
window, so each
local run needs an X server. Use an unprivileged user on Linux amd64
with Xvfb, `xvfb-run` and Chrome's shared libraries, and the repository's Node
version.

- [The probe](probe.js) reads what a page can read about its browser. Serve this
  directory on localhost and open [the page](page.html) to see the result in an
  ordinary Chrome. In Lustret, use `page.evaluate` to add two `script` elements
  to a page with HTTPS: the text of the probe, and one that calls `probe()` and
  writes the JSON into the page, as [the page](page.html) does. Then read that
  text. A function of `page.evaluate` itself runs beside the page and does not
  see what extensions changed in it.
- [The flags](flags.mjs) start Chrome once per flag of the guest and compare
  what the page reports. The page sends its report itself, so no debugging
  client disturbs it. It prints the differences and `PASS`.
- [The input](input.mjs) clicks and types through browse with its pacing off and
  on, and prints the medians of what the page received. Use the browse release
  of [browse.lock](../../../../guest/browse.lock) and its unpacked extension.
  Google Chrome does not load an unpacked extension from a flag, so take Chrome
  for Testing of the same version.
- [The form](form.js) is the script of one `execute` in Lustret. It fills in the
  form of a public check in four ways and returns what the check found.

```sh
cd docs/research/fixtures/bot-signals
xvfb-run -a -s '-screen 0 1920x1080x24' node flags.mjs "$chrome"
xvfb-run -a -s '-screen 0 1920x1080x24' node input.mjs "$chrome" "$extension" "$browse" 20
```

Both commands take about a minute each. Delete the profiles that a stopped run
leaves in the temporary directory.
