"""Exercise the image probe without Docker, a package database or the network."""

import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("check-updates.sh")
ID = "sha256:" + "a" * 64
INDEXES = "trixie yes\ntrixie-updates yes\ntrixie-security yes"
CURRENT = "0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded."
UPDATES = "1 upgraded, 1 newly installed, 0 to remove and 0 not upgraded."
STUBS = r"""
dpkg() { echo "$ARCH"; }
dpkg-query() {
    [[ $* == *' apt dbus-daemon fonts-noto-cjk fonts-noto-color-emoji google-chrome-stable openssl xvfb' ]] || return 1
    printf '%s\n' "$INSTALLED"
}
apt-get() {
    [[ $* == *"Dir::Etc::sourceparts=-"* ]] || return 1
    [[ $* == *"Dir::State::lists=$debian_work/lists"* ]] || return 1
    for required in "Acquire::https::CAInfo=$CA" 'Acquire::https::Verify-Peer=true' \
        'Acquire::https::Verify-Host=true' 'Acquire::Check-Date=true' 'Acquire::Check-Valid-Until=true'; do
        [[ " $* " == *" -o $required "* ]] || return 1
    done
    case "$*" in
        *' update --error-on=any')
            grep -Fxq 'URIs: https://deb.debian.org/debian' "$debian_work/debian.sources"
            grep -Fxq 'URIs: https://deb.debian.org/debian-security' "$debian_work/debian.sources"
            [[ $(grep -Fxc 'Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg' "$debian_work/debian.sources") == 2 ]]
            grep -qx 'Suites: trixie trixie-updates' "$debian_work/debian.sources"
            grep -qx 'Suites: trixie-security' "$debian_work/debian.sources"
            echo "Fetched synthetic indexes"
            return "$UPDATE_EXIT"
            ;;
        *' indextargets --format $(CODENAME) $(TRUSTED) '*)
            printf '%s\n' "$INDEXES"
            ;;
        *' --simulate --no-remove --no-install-recommends --with-new-pkgs upgrade')
            printf '%s\n' "$PLAN"
            return "$PLAN_EXIT"
            ;;
        *) return 1 ;;
    esac
}
docker() {
    if [[ $* == 'image inspect '*' -- example:test' ]]; then
        echo "$IMAGE"
        return
    fi
    [[ $1 == run && $* != *example:test* ]] || return 1
    for required in '--pull=never' '--rm' '--no-healthcheck' '--read-only' '--user 10001' '--cap-drop=ALL' \
        '--security-opt=no-new-privileges' '--tmpfs /tmp:rw,nosuid,nodev,noexec,mode=1777,size=256m' \
        "--entrypoint /usr/bin/env --interactive $ID -i" '/bin/bash -seuo pipefail'; do
        [[ " $* " == *" $required "* ]] || return 1
    done
    export -f dpkg dpkg-query apt-get
    /bin/bash -seuo pipefail
}
source "$0"
"""


def probe(*, ca=None, **overrides):
    with tempfile.TemporaryDirectory() as tmp:
        # The container command reads the real shell program from stdin.
        # Only these local utilities and the stubs above are on its PATH.
        for command in [
            "cat",
            "chmod",
            "dirname",
            "grep",
            "mkdir",
            "mktemp",
            "realpath",
            "rm",
            "sort",
        ]:
            (Path(tmp) / command).symlink_to(Path("/usr/bin") / command)
        script = SCRIPT
        commands = STUBS
        if ca is not None:
            script = SCRIPT.with_name("debian.sh")
            commands += '\nrefresh_debian "$CA"\ndebian_status\n'
        env = {
            "CA": str(ca) if ca is not None else "/etc/ssl/certs/ca-certificates.crt",
            "PATH": tmp,
            "TMPDIR": tmp,
            "ID": ID,
            "IMAGE": f"{ID} linux amd64 10001",
            "ARCH": "amd64",
            "INDEXES": INDEXES,
            "INSTALLED": "installed\n" * 7,
            "PLAN": CURRENT,
            "UPDATE_EXIT": "0",
            "PLAN_EXIT": "0",
        }
        return subprocess.run(
            [
                "/bin/bash",
                "-euo",
                "pipefail",
                "-c",
                commands,
                str(script),
                "example:test",
            ],
            capture_output=True,
            text=True,
            check=False,
            env=env | overrides,
        )


def change(failures):
    """Return the exit code, the APT calls and the waits when the first calls fail."""
    commands = r"""
source "$0"
debian_apt() {
    echo "apt $*"
    ((failures-- <= 0))
}
sleep() { echo "sleep $1"; }
change_debian_packages install example
"""
    result = subprocess.run(
        [
            "/bin/bash",
            "-euo",
            "pipefail",
            "-c",
            commands,
            str(SCRIPT.with_name("debian.sh")),
        ],
        capture_output=True,
        text=True,
        check=False,
        env={"failures": str(failures)},
    )
    return result.returncode, result.stdout.splitlines()


class DebianPackages(unittest.TestCase):
    def test_lost_download_is_repeated_before_the_installation(self):
        options = "apt -y --no-remove --no-install-recommends"
        install = f"{options} install example"
        fetch = f"{options} --download-only install example"
        for failures, code, calls in [
            (0, 0, [fetch, install]),
            (1, 0, [fetch, "sleep 5", fetch, install]),
            (2, 0, [fetch, "sleep 5", fetch, "sleep 15", install]),
            (3, 1, [fetch, "sleep 5", fetch, "sleep 15", install]),
        ]:
            with self.subTest(failures=failures):
                self.assertEqual(change(failures), (code, calls))


class DebianProbe(unittest.TestCase):
    def test_skip_rebuild_for_current_packages(self):
        result = probe()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "current\n")
        self.assertIn("Fetched synthetic indexes", result.stderr)

    def test_transitive_security_update_and_new_dependency(self):
        plan = f"{UPDATES}\nInst helper (1 Debian)\nInst libdbus-1-3 [1] (2 Debian-Security)"
        result = probe(PLAN=plan)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "updates\n")

    def test_explicit_build_bundle_required_before_refresh(self):
        with tempfile.TemporaryDirectory() as tmp:
            bundle = Path(tmp) / "debian-ca.crt"
            empty = Path(tmp) / "empty"
            empty.touch()
            for invalid in [bundle, empty, Path(tmp)]:
                with self.subTest(path=invalid):
                    result = probe(ca=invalid)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("nonempty CA bundle", result.stderr)
                    self.assertNotIn("Fetched synthetic indexes", result.stderr)
            bundle.write_text("synthetic bundle")
            result = probe(ca=bundle)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, "current\n")

    def test_incomplete_input_cannot_claim_current(self):
        for case in [
            {"IMAGE": "example:test linux amd64 10001"},
            {"IMAGE": f"{ID} linux amd64 guest"},
            {"IMAGE": f"{ID} linux amd64 0"},
            {"IMAGE": f"{ID} linux amd64 root"},
            {"ARCH": "arm64"},
            {"INSTALLED": "installed\n" * 6 + "unpacked"},
            {"UPDATE_EXIT": "100"},
            {"INDEXES": ""},
            {"INDEXES": INDEXES.split("\ntrixie-security")[0]},
            {"INDEXES": INDEXES.replace("security yes", "security no")},
            {"PLAN_EXIT": "100"},
        ]:
            with self.subTest(case=case):
                result = probe(**case)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")

    def test_unsupported_or_partial_plans_stop(self):
        for plan in [
            "",
            f"{CURRENT}\n{CURRENT}",
            CURRENT.replace("0 not upgraded", "1 not upgraded"),
            CURRENT.replace("0 to remove", "1 to remove"),
            f"{CURRENT}\n1 not fully installed or removed.",
            f"{CURRENT}\nRemv library",
            f"{CURRENT}\nInst library",
            f"{UPDATES}\nInst only-one",
        ]:
            with self.subTest(plan=plan):
                result = probe(PLAN=plan)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
