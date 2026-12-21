# Lustret

Lustret is a browser service for Model Context Protocol clients. It will
start Chrome on demand, reuse named browser profiles and support sign-in
through [Pateat](https://github.com/risu729/pateat).

The [Linux browser image](guest/) packages Chrome Stable and the matching
browse extension and relay. Tests run against isolated synthetic profiles.
An [offline verifier](managed/) checks a proposed managed Pateat release
before installation. There is no deployed service yet.

The [design review](docs/research/lustret.md) distinguishes initial targets
from proposals. See the [measurements and reproduction code](docs/research/)
for the underlying trials.

Original work is available under the [MIT License](LICENSE). The TigrisFS patch
includes
[third-party code and notices](docs/research/fixtures/tigrisfs/).
Browser binaries and extension packages are not distributed here.
