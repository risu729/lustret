"""Exercise the layer scanner with tiny Docker-style archives."""

import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path

from layers import audit


def archive(files, mode="w"):
    result = io.BytesIO()
    with tarfile.open(fileobj=result, mode=mode) as output:
        for name, data in files.items():
            entry = tarfile.TarInfo(name)
            if isinstance(data, tarfile.TarInfo):
                output.addfile(data)
            else:
                entry.size = len(data)
                output.addfile(entry, io.BytesIO(data))
    return result.getvalue()


def image(**layers):
    names = list(layers)
    manifest = json.dumps([{"Layers": names}]).encode()
    return io.BytesIO(
        archive({"config.json": b"{}", **layers, "manifest.json": manifest})
    )


class Layers(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.stage = Path(tmp.name)

    def test_only_stages_browser_files(self):
        source = image(
            chrome=archive({"opt/google/chrome/chrome": b"chrome"}, "w:gz"),
            browse=archive({"opt/lustret/browse.crx": b"crx", "tmp/other": b"ignored"}),
        )
        audit(source, self.stage)
        self.assertEqual((self.stage / "opt/lustret/browse.crx").read_bytes(), b"crx")
        self.assertEqual(
            (self.stage / "opt/google/chrome/chrome").read_bytes(), b"chrome"
        )
        self.assertFalse((self.stage / "tmp").exists())

    def test_later_deletion_does_not_hide_state(self):
        for path in (
            "work/extension.pem",
            "profile/Default/Cookies",
            "relay/relay-token",
        ):
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, "state"):
                source = image(
                    earlier=archive({path: b"test"}),
                    later=archive(
                        {str(Path(path).with_name(".wh." + Path(path).name)): b""}
                    ),
                )
                audit(source, self.stage)

    def test_deletion_cannot_leave_a_stale_trial_copy(self):
        cases = {
            "opt/lustret/browse.crx": "opt/lustret/.wh.browse.crx",
            "opt/google/chrome/chrome": "opt/.wh.google",
            "opt/google/chrome/extensions/id.json": "opt/google/chrome/extensions/.wh..wh..opq",
            "usr/local/bin/browse": "usr/.wh..wh..opq",
        }
        for i, (file, deletion) in enumerate(cases.items()):
            with (
                self.subTest(deletion=deletion),
                self.assertRaisesRegex(ValueError, "whiteout"),
            ):
                audit(
                    image(
                        original=archive({file: b"before"}),
                        later=archive({deletion: b""}),
                    ),
                    self.stage / str(i),
                )

    def test_rejects_a_link_replacing_a_trial_ancestor(self):
        path = "opt/google"
        link = tarfile.TarInfo(path)
        link.type = tarfile.SYMTYPE
        link.linkname = "other"
        with self.assertRaisesRegex(ValueError, "entry"):
            audit(
                image(
                    original=archive({"opt/google/chrome/chrome": b"before"}),
                    later=archive({path: link}),
                ),
                self.stage,
            )

    def test_empty_directory_and_regular_file_are_ambiguous_in_either_order(self):
        path = "opt/lustret/browse.crx"
        entry = tarfile.TarInfo(path)
        entry.type = tarfile.DIRTYPE
        file = archive({path: b"before"})
        directory = archive({path: entry})
        for i, pair in enumerate(((file, directory), (directory, file))):
            with self.subTest(i=i), self.assertRaises(FileExistsError):
                audit(image(first=pair[0], second=pair[1]), self.stage / str(i))

    def test_unrelated_deletions_are_allowed(self):
        audit(
            image(
                main=archive({"usr/local/bin/browse": b"wrapper"}),
                other=archive(
                    {"opt/.wh.unrelated": b"", "var/cache/.wh..wh..opq": b""}
                ),
            ),
            self.stage,
        )
        self.assertEqual((self.stage / "usr/local/bin/browse").read_bytes(), b"wrapper")

    def test_renamed_key_header_can_cross_a_buffer_boundary(self):
        marker = b"x" * (1024 * 1024 - 12) + b"\n-----BEGIN PRIVATE KEY-----\n"
        with self.assertRaisesRegex(ValueError, "private key"):
            audit(image(layer=archive({"tmp/other": marker})), self.stage)

    def test_rejects_incomplete_or_unsafe_layers(self):
        for data in (b"invalid layer", archive({"opt/lustret/../elsewhere": b""})):
            with self.assertRaises(ValueError):
                audit(image(layer=data), self.stage)
