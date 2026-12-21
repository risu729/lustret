"""Review the signed ZIP in memory, without writing or running extension files."""

import io
import json
import re
import resource
import stat
import sys
import zipfile

MIB = 1024 * 1024
HOSTS = ["https://*/*", "http://*/*"]
APIS = ["storage", "offscreen", "alarms", "idle", "nativeMessaging"]
EXTENSION_POLICY = (
    "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'; "
    "connect-src 'self' https: http://localhost:* http://127.0.0.1:*"
)
FIELDS = {
    "manifest_version",
    "name",
    "version",
    "permissions",
    "host_permissions",
    "description",
    "icons",
    "default_locale",
    "minimum_chrome_version",
    "action",
    "commands",
    "content_security_policy",
    "background",
    "options_ui",
    "content_scripts",
}
SCRIPT_FIELDS = {
    "matches",
    "js",
    "all_frames",
    "run_at",
    "world",
    "match_about_blank",
    "match_origin_as_fallback",
}


def require(valid):
    if not valid:
        raise ValueError("Invalid managed Pateat manifest or archive")


def unique_object(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs))
    return obj


def invalid_number(_):
    raise ValueError("Unexpected JSON number")


def review_manifest(raw, version, files):
    manifest = json.loads(
        raw.decode("utf-8"),
        object_pairs_hook=unique_object,
        parse_constant=invalid_number,
        parse_float=invalid_number,
    )
    require(isinstance(manifest, dict) and manifest.keys() <= FIELDS)
    require(manifest["manifest_version"] == 3 and manifest["name"] == "Pateat")
    require(manifest["version"] == version)
    require(manifest["host_permissions"] == HOSTS and manifest["permissions"] == APIS)
    if "content_security_policy" in manifest:
        require(
            manifest["content_security_policy"] == {"extension_pages": EXTENSION_POLICY}
        )

    if "background" in manifest:
        worker = manifest["background"]
        require(
            isinstance(worker, dict) and worker.keys() <= {"service_worker", "type"}
        )
        require(worker["service_worker"] in files)
        require("type" not in worker or worker["type"] == "module")

    # Static injection is independent of host_permissions.
    scripts = manifest.get("content_scripts", [])
    require(isinstance(scripts, list))
    for script in scripts:
        require(isinstance(script, dict) and script.keys() <= SCRIPT_FIELDS)
        for key in ("match_about_blank", "match_origin_as_fallback"):
            require(script.get(key, False) is False)
        require(isinstance(script.get("all_frames", False), bool))
        require(script.get("world", "ISOLATED") in {"ISOLATED", "MAIN"})
        require(
            script.get("run_at", "document_idle")
            in {
                "document_start",
                "document_end",
                "document_idle",
            }
        )
        matches, js = script["matches"], script["js"]
        require(isinstance(matches, list) and matches)
        require(all(pattern in [*HOSTS, "http://localhost/*"] for pattern in matches))
        require(isinstance(js, list) and js and all(path in files for path in js))


def inspect(payload, version):
    # The local packer emits a plain, comment-free archive.
    require(payload.startswith(b"PK\x03\x04") and payload[-22:-18] == b"PK\x05\x06")
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        entries = archive.infolist()
        require(0 < len(entries) <= 1024 and not archive.comment)
        require(min(item.header_offset for item in entries) == 0)
        require(sum(item.file_size for item in entries) <= 128 * MIB)
        paths, files, parents = set(), set(), set()
        for item in entries:
            name = item.filename
            require(item.orig_filename == name and not item.extra and not item.comment)
            require(len(name) <= 512)
            require(item.flag_bits in {0, 0x800})
            require(item.compress_type in {zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED})
            kind = stat.S_IFDIR if item.is_dir() else stat.S_IFREG
            require(stat.S_IFMT(item.external_attr >> 16) in {0, kind})
            require(re.fullmatch(r"[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*/?", name))
            path = name.removesuffix("/").lower()
            require(not any(part.endswith(".") for part in path.split("/")))
            require(path not in paths and not path.endswith(".pem"))
            paths.add(path)
            parent = path.rpartition("/")[0]
            while parent:
                parents.add(parent)
                parent = parent.rpartition("/")[0]
            if item.is_dir():
                require(item.file_size == 0)
            else:
                files.add(name)
        require(parents.isdisjoint(name.lower() for name in files))
        require("manifest.json" in files)
        require(archive.getinfo("manifest.json").file_size <= 64 * 1024)
        require(archive.testzip() is None)
        review_manifest(archive.read("manifest.json"), version, files)


if __name__ == "__main__":
    resource.setrlimit(resource.RLIMIT_AS, (256 * MIB, 256 * MIB))
    inspect(sys.stdin.buffer.read(25 * MIB + 1), sys.argv[1])
