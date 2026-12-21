"""Measure anonymous GitHub release GETs. Do not save, unpack or execute payloads."""

import hashlib
import json
import statistics
import subprocess
import urllib.request

URL = "https://github.com/starship/starship/releases/download/v1.28.1/starship-aarch64-pc-windows-msvc.zip"
DIGEST = "8036aa2d863278520252406757e55966e870b3ee5daf5bfd4b521c78b7d280d1"
SIZE = 5021447
out = []
for i in range(7):
    r = subprocess.run(
        [
            "curl",
            "--disable",
            "--silent",
            "--location",
            "--proto",
            "=https",
            "--proto-redir",
            "=https",
            "--max-filesize",
            str(SIZE),
            "--max-redirs",
            "3",
            "--max-time",
            "12",
            "--fail",
            "--write-out",
            "%{stderr}%{response_code} %{num_redirects} %{size_download} %{time_redirect} %{time_starttransfer} %{time_total}",
            URL,
        ],
        capture_output=True,
        check=False,
        timeout=15,
    )
    if (
        r.returncode
        or len(r.stdout) != SIZE
        or hashlib.sha256(r.stdout).hexdigest() != DIGEST
    ):
        print(
            json.dumps(
                {"attempt": i + 1, "error_code": r.returncode, "len": len(r.stdout)}
            )
        )
        continue
    code, n, size, redir, first, tot = r.stderr.decode().strip().split()
    data = {
        "n": i + 1,
        "status": int(code),
        "redirects": int(n),
        "size": int(size),
        "redirect_ms": round(1000 * float(redir), 2),
        "first_ms": round(1000 * float(first), 2),
        "body_ms": round(1000 * (float(tot) - float(first)), 2),
        "total_ms": round(1000 * float(tot), 2),
    }
    print(json.dumps(data))
    out.append(data)
if out:
    print(
        json.dumps(
            {
                "valid": len(out),
                "proxy": bool(urllib.request.getproxies()),
                "medians": {
                    k: statistics.median(x[k] for x in out)
                    for k in ["redirect_ms", "first_ms", "body_ms", "total_ms"]
                },
            }
        )
    )

if len(out) != 7:
    raise SystemExit(1)
