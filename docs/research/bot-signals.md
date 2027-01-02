# What tells a site that Lustret is a bot

On 2027-01-02 UTC, for
[issue 292](https://github.com/risu729/lustret/issues/292), we measured what a
page can read in the deployed browser, which setting causes it, and what public
checks make of it. The release had Google Chrome Stable 159.0.8154.112 and
browse 0.5.4. Nothing was changed for the measurement. An
[emoji font](#the-emoji-font) and
[other languages, window and devices](#language-window-and-devices) came later.
The [files](fixtures/bot-signals/) have the probe and the trials of the flags,
the input and a form.

The strongest signal was `navigator.webdriver`, which was `true`. It is `false`
[since a later change](#navigatorwebdriver). Apart from that, one check also
flagged how the browser behaves in a form.
[Moving the pointer like a person](#what-the-pacing-changes) clears that, but
the check still called Lustret a bot because of `navigator.webdriver`.

## What a page sees

The probe ran in new tasks on `https://example.com`, in the page's own world.

| Area | In Lustret | Noticeable |
| --- | --- | --- |
| Automation | `navigator.webdriver` is `true`. No global variable of a driver | Yes, [changed since](#navigatorwebdriver) |
| DevTools protocol | No trace, except while a script [captures the console](#the-devtools-protocol) | No |
| Input | One pointer event, exactly in the center, pressed for 3 ms. `fill` sends no key events | [Yes](#input) |
| Graphics | No WebGL, no WebGL 2 and no WebGPU adapter | Yes |
| Fonts | Liberation for Arial, Times New Roman and Courier New, and Noto CJK. No color emoji, no Verdana, no Georgia | Yes |
| Devices | No camera, microphone or speaker in the list. 19 voices | Yes, [changed since](#language-window-and-devices) |
| Window | 1919 × 1079 on a screen of 1920 × 1080 whose free area is the whole screen, so there is no taskbar | A little, [changed since](#language-window-and-devices) |
| System | Linux x86_64, 2 cores, 4 GB. User agent and client hints agree | Linux is rare, but consistent |
| Language | `en-US, en, ja-JP, ja`, format `en-US`, time zone Asia/Tokyo | Consistent with a traveler or an expatriate. The list [changed since](#language-window-and-devices) |
| Extensions | `navigator.credentials.get` and `create` and two functions of `PublicKeyCredential` are not native code, because Pateat answers passkey requests there | Yes, as with other password managers that offer passkeys |

The same probe in the owner's everyday Chrome on Windows differs in these
points. `navigator.webdriver` is `false`, there are WebGL, a camera, a
microphone and a speaker, Verdana, Georgia and color emoji, and the taskbar
takes a part of the screen. Its WebGL is drawn in software too.
`navigator.credentials` is not native there either, because of its password
managers.

## The emoji font

Since then the image also has Debian's `fonts-noto-color-emoji`. Before, 😀, 🎉,
flags, ✔ and ❤ were empty boxes. The package is version 2.051, 10.1 MB to
download and 11 MB unpacked.

A local Chrome for Testing 159.0.8154.112 compared the image's fonts from Debian
trixie with and without it, through Debian's own fontconfig files:

- `queryLocalFonts()` lists 19 families instead of 18. The new one is
  `Noto Color Emoji`.
- The widths of digits, Latin and Japanese text, ©, ® and ™ stay the same in
  the usual generic families and in Arial, Times New Roman and Courier New.
  Only text with emoji changes, and text in the CSS family `emoji`.
- The list fits an ordinary Linux desktop. Debian's packages of KDE Plasma and
  Budgie, and of GNOME Characters, recommend the same font. A desktop
  usually has more families, such as DejaVu, so the list is still short.

## Language, window and devices

The owner asked on 2027-01-02 to change what is easy to change in the table. A
local Chrome for Testing 159 on an Xvfb without a window manager tried these:

| Area | Before | Now | How |
| --- | --- | --- | --- |
| Language | `en-US, en, ja-JP, ja` | `en-US, en, ja`. The header is `en-US,en;q=0.9,ja;q=0.8` | `--accept-lang` |
| Window | 1919 × 1079, free area 1920 × 1080 | 1920 × 1040 at the top left, free area 1920 × 1040, as a maximized window above a taskbar | Two properties of the X server's root window, and the size that the supervisor gives the window |
| Devices | None | One camera, one microphone and one speaker, without names, as on any desktop before a permission | `--use-fake-device-for-media-stream` |

- Chrome made the window one pixel smaller than asked when it would have filled
  the whole screen. It does not with the new size.
- Without a window manager, `--start-maximized` did nothing. Chrome reads the
  free area from `_NET_WORKAREA` and `_NET_CURRENT_DESKTOP` when it starts, so
  the supervisor sets both before. The owner sees the free strip at the bottom
  of the screen in black.
- A page that asks for the camera or the microphone gets `NotAllowedError`, as
  when a person refuses. Before, it got `NotFoundError`. The fake picture and
  the names of the fake devices stay hidden, because the guest denies the
  permission. An `AudioContext` still runs.
- Chrome saves that refusal in the profile. In later tasks with it, the state of
  the permission for that site already reads `denied`, as after a person blocked
  it. Without the flag it stayed `prompt`.
- The test of the built image reads the languages and the window. A list of
  devices needs a page over HTTPS, which that test does not have. The scripts of
  the local trials are not kept here.

The other rows are not as easy, or wait for a decision:

- **Graphics.** WebGL in software waits for the owner's decision. On two cores,
  scrolling a long page ran at 60 frames per second without it, at 14 with
  `--use-angle=swiftshader` and at 60 with `--use-angle=swiftshader-webgl`, each
  with `--enable-unsafe-swiftshader` and the second also with `--use-gl=angle`.
  A full window of 10,000 triangles ran at 14 to 18. WebGPU and the name of a
  real graphics card need such a card.
- **Fonts.** More of them are easy to install. Which ones are worth their size
  waits for the owner's decision.
- **System.** Chrome can claim to be on Windows, but the fonts, the graphics and
  the voices would still be those of this Linux, and a contradiction is easier
  to notice than a rare system. More cores and memory need a larger Container.
- **Extensions.** Pateat must answer passkey requests in the page. Other
  password managers change the same functions, also in the owner's own Chrome.

## Which setting causes it

A local Chrome for Testing of the same version started once per flag and
reported to a page without any debugging client. "Nothing" means that no value
of the probe changed.

| Flag or variable | What a page notices |
| --- | --- |
| `--remote-debugging-pipe` | `navigator.webdriver` becomes `true` |
| `--accept-lang` | The languages, as intended |
| `--use-fake-device-for-media-stream`, [added later](#language-window-and-devices) | One camera, one microphone and one speaker |
| `--deny-permission-prompts` | A request for notifications is denied at once instead of waiting for a person. Before a request, every state reads `prompt` as in any Chrome |
| `--disable-back-forward-cache` | A page that the tab returns to loads again |
| `--disable-blink-features=AutomationControlled`, [added later](#navigatorwebdriver) | Alone only a bar that takes 57 pixels of height. Beside the pipe `navigator.webdriver` stays `false` |
| `--silent-debugger-extension-api` | Nothing alone. Without it Chrome shows a bar while an extension debugs a tab. In a separate trial the page then lost 57 pixels of height and got a `resize` |
| `--disable-optimization-guide-model-downloads-for-benchmarking` | Nothing |
| `LANG=C.UTF-8` instead of `en_US.UTF-8` | Nothing |

So these flags can stay. Removing one would gain little or nothing, and without
`--silent-debugger-extension-api` Lustret would be easier to notice. The
supervisor needs the pipe.

### `navigator.webdriver`

An earlier version of this page said that the owner had decided on 2026-12-25 to
keep the value `true`, and that a Container could not change it. Neither was
right: no such decision was found, and one flag is enough. The owner decided on
2027-01-02 that it becomes `false` in every task.

A local Chrome for Testing 159 started with the flags of the guest and the pipe,
once per row:

| Added | `navigator.webdriver` | Height of the page |
| --- | --- | ---: |
| Nothing | `true` | 917 px |
| `--disable-features=AutomationControlled` | `true` | 917 px |
| `--disable-blink-features=AutomationControlled` | `false` | 860 px, because Chrome shows a bar that warns of the flag |
| The same and the policy `CommandLineFlagSecurityWarningsEnabled: false` | `false` | 973 px, as without the flag under this policy |

The policy also removes a bar that only Chrome for Testing has, so the last row
is higher. The property and its getter stay those of Chrome, and no other value
of the probe changed. So the guest has that flag and that policy, and the test
of the built image reads the value.
The scripts of the second and the last row are not kept here.

Of the 22 tests of the [public check](#what-public-checks-say) only the two for
this value were true. What real sites make of the change is not measured yet.
Other traces of automation stay, such as the [input](#input).

## The DevTools protocol

Known checks log an object and notice when V8 describes it to a client that has
sent `Runtime.enable`. Three published variants
([1](https://castle.io/blog/why-a-classic-cdp-bot-detection-signal-suddenly-stopped-working-and-nobody-noticed),
[2](https://dev.to/shuicici/v8s-official-devtools-fingerprint-patch-has-two-live-bypasses-heres-why-the-spec-is-to-blame-5gdn)),
with a getter for `stack` on the error, the same on its prototype, and a proxy
with an `ownKeys` trap, no longer react in this version, not even to a client
that did enable it. A fourth one does: an error whose prototype is a proxy
counts how often `name` is read.

| Browser | Reads of `name` per logged error |
| --- | ---: |
| Chrome without a client, also with the pipe | 1 |
| Playwright, which enables the domain | 3 |
| Lustret, after clicks, typing and `evaluate` | 1 |
| Lustret, while `browse.console` captures | 3 |
| Lustret, after the capture stopped | 1 |

browse sends `Runtime.enable` only in its
[console capture](https://github.com/anomalyco/browse/blob/v0.5.4/rust/crates/browse-cdp/src/console.rs)
and runs its own code in an isolated world. Another driver would bring nothing
here. A later tool that captures the console must do so only on request.

## Input

`OPENCODE_BROWSER_HUMAN_INPUT=off` is in the guest because about half of the
clicks never ended with browse 0.5.1. That had
[another cause](runtime.md#clicks-that-never-ended), which 0.5.2 fixed. A local
trial with 0.5.4 clicked a button, filled a field with five letters and typed
six more, 20 times per setting. All 40 runs completed, and each click arrived
once. Medians:

| | Off, as today | On |
| --- | ---: | ---: |
| Pointer events before the press | 1 | 21 |
| Distance from the center of the button | 0 px | 12.5 px |
| Time that the button is down | 2.6 ms | 111 ms |
| Letters that arrive as keys | 6 of 11 | 11 of 11 |
| Time that a key is down | 1.2 ms | 64 ms |
| From one key to the next | 2 ms | 100 ms |
| Whole run, with the start of the client and the page | 0.6 s | 2.8 s |

Sign-in by Pateat does not use browse, so this setting does not reach it.

### What the pacing changes

The deployed guest has the pacing off, so
[a script](fixtures/bot-signals/form.js) imitated it on the
[form of the public check](https://deviceandbrowserinfo.com/are_you_a_bot_interactions),
which invites repeated tests. It filled in a synthetic address of 26 letters
and a password of 12, and pressed the button.

| How the form was filled in | Flagged for its behavior | Time |
| --- | ---: | ---: |
| `fill` and `click`, as today | 3 of 3 | 0.4 s |
| Keys 95 ms apart, clicks as today | 3 of 3 | 4.6 s |
| Pointer on a curve to a point off the center, `fill` as today | 0 of 3 | 1.5 s |
| Both | 0 of 3 | 5.3, 6.4 and 6.6 s |

So `suspiciousClientSideBehavior` followed the pointer, by its path, by the
point of the click or by both, and not the pace of the keys. Waiting 1.5 s
between the steps did not clear it either, in one run. One run that typed with
keys at full speed also set `superHumanSpeed`, which `fill` does not. In all
runs the verdict stayed "You are a bot", and the two tests for
`navigator.webdriver` stayed true.

The script has no pauses between the fields. Two of the three runs with both had
some, which explains the 6.4 and 6.6 s.

The imitation held the button and each key for a few milliseconds only, so
browse's own pacing is closer to a person. A local trial timed that on a page
with the same fields, with medians of 12 runs without and 6 with it:

| | Off | On |
| --- | ---: | ---: |
| The form | 0.7 s | 7.7 s |
| One more click | 0.5 s | 1.1 s |
| `fill` with 132 letters. browse types up to 64 and inserts longer texts | 0.2 s | 1.1 s |

One of 5 earlier runs with the pacing failed, and the cause was not recorded.
They had more clicks, and a limit of 20 s where the others took about 17 s. All
6 runs of the shorter script, with a limit of 40 s, completed. The script of
this timing is not kept here.

## What public checks say

| Check | Exit | Result |
| --- | --- | --- |
| [Are you a bot?](https://deviceandbrowserinfo.com/are_you_a_bot) | `default` | A bot. Of 22 tests only the two for `navigator.webdriver` are true. Those for the DevTools protocol, WebGL, client hints and headless Chrome are false |
| [The same with a form](https://deviceandbrowserinfo.com/are_you_a_bot_interactions) | `default` | A bot. `suspiciousClientSideBehavior` is true as well |
| [Turnstile, not interactive](https://peet.ws/turnstile-test/non-interactive.html) | Each of the three, twice | A token by itself in 6 of 6 |
| [Turnstile, managed](https://peet.ws/turnstile-test/managed.html) | Each of the three, twice | The box asks for a tick in 6 of 6, no token |

- **Turnstile treated Lustret like an ordinary Chrome here.** The owner's
  everyday Chrome 161 on Windows got the same two results, once each: a token
  by itself on the first page, and the box that asks for a tick on the managed
  one. So that box alone is no sign of a bot. Other sites can set Turnstile up
  differently.
- The three exits gave the same results too. The address of `default` belongs to
  Cloudflare's network, and the two others leave elsewhere.
- A token is not yet an accepted sign-in. Only the site's server learns what
  Turnstile thinks of it, and the site may refuse it.
- Nobody ticked the box. Only a person may.
- The first check called the owner's Chrome human, with all 22 tests false, also
  while an extension drove the tab.
- The score of Google's
  [reCAPTCHA demo](https://recaptcha-demo.appspot.com/recaptcha-v3-request-scores.php)
  was useless, because its project was over its free quota.

## What follows

Proposals:

1. Leave the pacing off. An imitation of it cleared one signal of one check,
   whose verdict stayed the same, and every form in every task would take
   seconds longer. browse has one switch for the pointer and the keys, though
   with `fill` the pointer alone was enough. If a site that the owner needs
   turns out to judge the pointer, a script can move it with `page.mouse.move`
   and click that same point with `page.mouse.click`, as the trial did.
2. Fonts for Verdana or Georgia change a fingerprint, but no check named them.
   The owner decides on them later. The [emoji font](#the-emoji-font) is there
   because pages showed empty boxes.
3. Leave `LANG`, the driver and the flags that are not named above as changed
   later.

These cannot be solved in a Container:

- WebGL from a real graphics card. Today there is none at all, so a site that
  needs it does not work, bot or not.
  [In software](#language-window-and-devices) a local Chrome offered it, which
  is untested in the guest. The name of the renderer shows it.
- Linux and the address of the exit.

Consider a browser on a real machine for a site only if all of these hold:

1. The owner needs the site, and it refuses Lustret twice on different days.
2. It also refuses on another
   [network](network.md#how-sites-receive-lustrets-exit) of `open_session`, so
   this one address is less likely the reason.
3. It also refuses after a person acted on the [takeover page](takeover.md), or
   it needs WebGL from a graphics card.
4. The same account works there in an ordinary Chrome.

Do not open a site again and again to find out. Each refusal can make the next
one more likely.

[Browser research](./)
