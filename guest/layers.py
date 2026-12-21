"""Inspect all layers from docker image save and copy only regular browser files."""

import json
import re
import sys
import tarfile
from contextlib import ExitStack, nullcontext
from pathlib import Path, PurePosixPath

PRIVATE = re.compile(rb"(?m)^-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\n\r]")
STATE = {
    "extension.pem",
    "browse.pem",
    "relay-token",
    "Login Data",
    "History",
    "Cookies",
    "Preferences",
    "Local State",
}


BROWSER = (PurePosixPath("opt/google/chrome"), PurePosixPath("opt/lustret"))
WRAPPER = PurePosixPath("usr/local/bin/browse")
MANAGED = (
    PurePosixPath("usr/share/google-chrome/extensions"),
    PurePosixPath("var/lib/lustret/pateat"),
)


def selected(path):
    return path == WRAPPER or any(path.is_relative_to(root) for root in BROWSER)


def affects_trial(path):
    return selected(path) or any(
        root.is_relative_to(path) for root in (*BROWSER, WRAPPER)
    )


def check_path(path, entry):
    if path.name.startswith(".wh."):
        target = path.parent
        if path.name != ".wh..wh..opq":
            target = path.parent / path.name.removeprefix(".wh.")
        if affects_trial(target):
            raise ValueError(
                "An explicit or invalid whiteout affects the browser files"
            )
    elif affects_trial(path):
        if entry.isdir() and path != WRAPPER:
            return
        if not entry.isfile() or not selected(path) or path in BROWSER:
            raise ValueError("Unexpected browser path entry")


def inspect_file(stream, path, entry, stage):
    extract = selected(path)
    destination = stage / path
    if extract:
        if entry.uid or entry.mode & 0o022:
            raise ValueError("Unexpected browser file owner or write permissions")
        destination.parent.mkdir(parents=True, exist_ok=True)
    with destination.open("xb") if extract else nullcontext() as output:
        tail = b""
        while chunk := stream.read(1024 * 1024):
            if PRIVATE.search(tail + chunk):
                raise ValueError("A layer contains a private key header")
            tail = chunk[-96:]
            if output:
                output.write(chunk)
    if extract and entry.mode & 0o111:
        destination.chmod(0o700)


def inspect_layer(layer, stage):
    opaque = set()
    parents = set()
    for entry in layer:
        path = PurePosixPath(entry.name)
        if path.is_absolute() or ".." in path.parts:
            raise ValueError("Unsafe image path")
        # A release belongs to the launch. Even an earlier layer must
        # contain only the empty installation directories.
        for root in MANAGED:
            if path.is_relative_to(root) and (path != root or not entry.isdir()):
                raise ValueError("A layer contains managed extension state")
        if path.name in STATE or path.is_relative_to(
            "home/guest/.config/google-chrome"
        ):
            raise ValueError("A layer contains signing, relay or profile state")
        # An opaque directory masks children of earlier layers only. Its
        # own contents can precede the marker, and the manifest can arrive last.
        if path.name == ".wh..wh..opq" and entry.isfile() and entry.size == 0:
            folder = path.parent
            if folder.is_relative_to(WRAPPER):
                raise ValueError("A whiteout treats the browser wrapper as a directory")
            if selected(folder):
                # A marker implies a directory, even without a directory
                # member. Make it conflict with a file in either archive order.
                (stage / folder).mkdir(parents=True, exist_ok=True)
                parents.update(folder.parents)
            opaque.add(folder)
            continue
        check_path(path, entry)
        # Keep empty directories as well. A directory and file at one
        # selected path must conflict regardless of the archive order.
        if entry.isdir() and selected(path):
            (stage / path).mkdir(parents=True, exist_ok=True)
        if entry.isfile():
            inspect_file(layer.extractfile(entry), path, entry, stage)
        if selected(path):
            parents.update(path.parents)
    return opaque, parents


def audit(source, stage):
    inspected = {}
    names = set()
    expected = None
    with tarfile.open(fileobj=source, mode="r|*") as image:
        for item in image:
            if not item.isfile():
                continue
            if item.name in names:
                raise ValueError("Duplicate saved file name")
            names.add(item.name)
            stream = image.extractfile(item)
            if item.name == "manifest.json":
                (manifest,) = json.load(stream)
                expected = manifest["Layers"]
                continue
            # Docker interleaves JSON and layer archives. The manifest can
            # arrive last, so require every layer to have been read at EOF.
            with ExitStack() as stack:
                try:
                    layer = stack.enter_context(
                        tarfile.open(fileobj=stream, mode="r|*")
                    )
                except tarfile.ReadError:
                    continue
                inspected[item.name] = inspect_layer(layer, stage)
    if (
        not isinstance(expected, list)
        or not expected
        or set(expected) != inspected.keys()
    ):
        raise ValueError("Incomplete layer audit")
    if len(expected) != len(inspected):
        raise ValueError("Duplicate layer in image manifest")
    # Apply opaque markers in image order, independent of tar member order.
    prior_parents = set()
    for name in expected:
        opaque, parents = inspected[name]
        if opaque & prior_parents:
            raise ValueError("An opaque whiteout hides an earlier browser entry")
        prior_parents.update(parents)
    print(f"Checked {len(inspected)} layers")


if __name__ == "__main__":
    audit(sys.stdin.buffer, Path(sys.argv[1]))
