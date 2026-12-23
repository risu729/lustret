# Chrome's own per-site deletion

Seed synthetic sites, press Chrome's delete button on
`chrome://settings/content/all` and list what is left. Everything runs on
loopback in a disposable profile. No account is involved.

Use Linux with Chrome 159 and Playwright 1.63.0. The probe starts
Chrome itself, because Playwright's default flags turn storage partitioning
off. It turns the browser sandbox off only when run as root. Run it from the
repository root with the directory that contains Playwright and the browser.

```sh
mise exec -- node docs/research/fixtures/site-reset/probe.mjs \
  /path/to/node_modules /path/to/chrome
```

The [probe](probe.mjs) opens three hosts of `example.test` and one of
`other.test`. It also embeds a frame of each site in a page of the other. It
prints the tables before and after the deletion and after a reload. It
fails if a listed class of data does not match the
[recorded result](../../browser-controls.md#what-chromes-own-delete-button-reaches).
