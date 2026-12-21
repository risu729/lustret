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
    members = files.items() if isinstance(files, dict) else files
    with tarfile.open(fileobj=result, mode=mode) as output:
        for name, data in members:
            entry = tarfile.TarInfo(name)
            if isinstance(data, tarfile.TarInfo):
                output.addfile(data)
            else:
                entry.size = len(data)
                output.addfile(entry, io.BytesIO(data))
    return result.getvalue()


def image(*, order=None, **layers):
    names = list(layers) if order is None else order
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

    def test_managed_directories_start_empty(self):
        for directory in (
            "usr/share/google-chrome/extensions",
            "var/lib/lustret/pateat",
        ):
            folder = tarfile.TarInfo(directory)
            folder.type = tarfile.DIRTYPE
            audit(image(guest=archive({directory: folder})), self.stage)
            for name in ("id.json", "release.crx", ".pending-1"):
                file = f"{directory}/{name}"
                with (
                    self.subTest(path=file),
                    self.assertRaisesRegex(ValueError, "managed"),
                ):
                    audit(
                        image(
                            original=archive({file: b"retained"}),
                            deleted=archive({f"{directory}/.wh.{name}": b""}),
                        ),
                        self.stage,
                    )
            with self.assertRaisesRegex(ValueError, "managed"):
                audit(image(guest=archive({directory: b"wrong type"})), self.stage)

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

    def test_opaque_directory_keeps_siblings_and_same_or_newer_entries(self):
        root = "opt/google/chrome"
        folder = f"{root}/extensions"
        directory = tarfile.TarInfo(folder)
        directory.type = tarfile.DIRTYPE
        marker = f"{folder}/.wh..wh..opq"
        source = image(
            order=["base", "opaque", "newer"],
            newer=archive({f"{folder}/new.json": b"new"}),
            opaque=archive({f"{folder}/same.json": b"same", marker: b""}),
            base=archive({folder: directory, f"{root}/extensions-old/id.json": b"old"}),
        )
        audit(source, self.stage)
        self.assertEqual((self.stage / folder / "new.json").read_bytes(), b"new")
        self.assertEqual((self.stage / folder / "same.json").read_bytes(), b"same")
        self.assertEqual(
            (self.stage / root / "extensions-old/id.json").read_bytes(), b"old"
        )
        self.assertFalse((self.stage / marker).exists())

    def test_opaque_directory_conflicts_with_a_regular_file_in_either_order(self):
        for path in (
            "opt/lustret/browse.crx",
            "opt/google/chrome/chrome",
            "usr/local/bin/browse",
        ):
            file = (path, b"file")
            marker = (f"{path}/.wh..wh..opq", b"")
            base = archive([file])
            opaque = archive([marker])
            cases = {
                "base first": image(base=base, opaque=opaque),
                "opaque first": image(
                    order=["base", "opaque"], opaque=opaque, base=base
                ),
                "file first": image(layer=archive([file, marker])),
                "marker first": image(layer=archive([marker, file])),
            }
            for case, source in cases.items():
                with (
                    self.subTest(path=path, case=case),
                    self.assertRaises((FileExistsError, ValueError)),
                ):
                    audit(source, self.stage / path / case)

    def test_opaque_parent_hides_older_entries_even_if_saved_first(self):
        path = "opt/lustret/sub/entry"
        directory = tarfile.TarInfo(path)
        directory.type = tarfile.DIRTYPE
        for i, entry in enumerate((b"old", directory)):
            with self.subTest(i=i), self.assertRaisesRegex(ValueError, "whiteout"):
                audit(
                    image(
                        order=["base", "opaque"],
                        opaque=archive({"opt/.wh..wh..opq": b""}),
                        base=archive({path: entry}),
                    ),
                    self.stage / str(i),
                )

    def test_explicit_whiteouts_fail_even_with_no_older_entries(self):
        for marker in ("opt/lustret/.wh.browse.crx", "opt/.wh.google", ".wh.usr"):
            with (
                self.subTest(marker=marker),
                self.assertRaisesRegex(ValueError, "whiteout"),
            ):
                audit(image(layer=archive({marker: b""})), self.stage)

    def test_opaque_marker_must_be_an_empty_regular_file(self):
        path = "opt/lustret/.wh..wh..opq"
        link = tarfile.TarInfo(path)
        link.type = tarfile.SYMTYPE
        link.linkname = "other"
        for entry in (b"unexpected", link):
            with (
                self.subTest(entry=entry),
                self.assertRaisesRegex(ValueError, "whiteout"),
            ):
                audit(image(layer=archive({path: entry})), self.stage)

    def test_ambiguous_layer_order_is_rejected(self):
        layer = ("base", archive({"tmp/unrelated": b"data"}))
        manifest = ("manifest.json", b'[{"Layers":["base"]}]')
        invalid = ("base", b"invalid")
        cases = {
            "repeated layer": [layer, layer, manifest],
            "invalid first": [invalid, layer, manifest],
            "invalid last": [layer, invalid, manifest],
            "repeated manifest": [manifest, layer, manifest],
        }
        for case, members in cases.items():
            with self.subTest(case=case), self.assertRaises(ValueError):
                audit(io.BytesIO(archive(members)), self.stage)
        with self.assertRaises(ValueError):
            audit(image(order=["base", "base"], base=layer[1]), self.stage)

    def test_rejects_a_link_replacing_a_trial_ancestor(self):
        path = "opt/google"
        link = tarfile.TarInfo(path)
        link.linkname = "other"
        for i, kind in enumerate((tarfile.SYMTYPE, tarfile.LNKTYPE)):
            link.type = kind
            with self.subTest(kind=kind), self.assertRaisesRegex(ValueError, "entry"):
                audit(
                    image(
                        original=archive({"opt/google/chrome/chrome": b"before"}),
                        later=archive({path: link}),
                    ),
                    self.stage / str(i),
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
