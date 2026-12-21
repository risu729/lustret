"""Inspect all layers from docker image save and copy only regular browser files."""

import json
import re
import sys
import tarfile
from contextlib import nullcontext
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


def selected(path):
    return path == WRAPPER or any(path.is_relative_to(root) for root in BROWSER)


def affects_trial(path):
    return selected(path) or any(
        root.is_relative_to(path) for root in (*BROWSER, WRAPPER)
    )


def check_path(path, entry):
    # Saved layers need not arrive in manifest order. Permit only additive
    # regular files for the trial. Never stage a file hidden in the final image.
    if path.name.startswith(".wh."):
        target = path.parent
        if path.name != ".wh..wh..opq":
            target = path.parent / path.name.removeprefix(".wh.")
        if affects_trial(target):
            raise ValueError("A whiteout changes the browser files")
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
    for entry in layer:
        path = PurePosixPath(entry.name)
        if path.is_absolute() or ".." in path.parts:
            raise ValueError("Unsafe image path")
        check_path(path, entry)
        if path.name in STATE or path.is_relative_to(
            "home/guest/.config/google-chrome"
        ):
            raise ValueError("A layer contains signing, relay or profile state")
        # Keep empty directories as well. A directory and file at one
        # selected path must conflict regardless of the archive order.
        if entry.isdir() and selected(path):
            (stage / path).mkdir(parents=True, exist_ok=True)
        if entry.isfile():
            inspect_file(layer.extractfile(entry), path, entry, stage)


def audit(source, stage):
    inspected = set()
    expected = []
    with tarfile.open(fileobj=source, mode="r|*") as image:
        for item in image:
            if not item.isfile():
                continue
            stream = image.extractfile(item)
            if item.name == "manifest.json":
                (manifest,) = json.load(stream)
                expected = manifest["Layers"]
                continue
            # Docker interleaves JSON and layer archives. The manifest can
            # arrive last, so require every layer to have been read at EOF.
            try:
                with tarfile.open(fileobj=stream, mode="r|*") as layer:
                    inspect_layer(layer, stage)
            except tarfile.ReadError:
                continue
            inspected.add(item.name)
    if not expected or set(expected) != inspected:
        raise ValueError("Incomplete layer audit")
    print(f"Checked {len(inspected)} layers")


if __name__ == "__main__":
    audit(sys.stdin.buffer, Path(sys.argv[1]))
