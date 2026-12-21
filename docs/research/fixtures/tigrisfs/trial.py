import hashlib
import json
import os
import pathlib
import subprocess as sp
import sys
import threading
import time
import urllib.parse as up
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

P = pathlib.Path
root = P.cwd()
mount = root / "mnt"
mount.mkdir(mode=0o700)
if not sys.argv[1:]:
    raise SystemExit("Pass original:4, default:4 or patched:4")
data = {}
parts = {}
logs = []
if not __debug__:
    raise SystemExit("Assertions required")


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def handle_expect_100(self):
        return True

    def reply(self, code=200, body=b"", etag=None):
        self.send_response(code)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Type", "application/xml")
        self.send_header("x-amz-bucket-region", "us-east-1")
        if etag:
            self.send_header("ETag", '"' + etag + '"')
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_HEAD(self):
        self.reply(200 if self.path.rstrip("/") in ("", "/bucket") else 404)

    def do_GET(self):
        self.reply(
            200,
            b"<ListBucketResult><Name>bucket</Name><IsTruncated>false</IsTruncated></ListBucketResult>",
        ) if up.urlsplit(self.path).path.rstrip("/") == "/bucket" else self.reply(404)

    def do_PUT(self):
        t = time.monotonic()
        size = int(self.headers["Content-length"])
        b = self.rfile.read(size)
        url = up.urlsplit(self.path)
        q = up.parse_qs(url.query)
        num = q.get("partNumber", [None])[0]
        if num:
            parts[int(num)] = b
        else:
            data[url.path] = b
        logs.append(
            {
                "part": num,
                "size": size,
                "expect": self.headers.get("Expect"),
                "read_ms": round((time.monotonic() - t) * 1000, 2),
            }
        )
        self.reply(200, etag=hashlib.md5(b).hexdigest())

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        url = up.urlsplit(self.path)
        if "uploads" in url.query:
            parts.clear()
            self.reply(
                200,
                b"<InitiateMultipartUploadResult><Bucket>bucket</Bucket><Key>file</Key><UploadId>demo</UploadId></InitiateMultipartUploadResult>",
            )
        else:
            data[url.path] = b"".join(parts[i] for i in sorted(parts))
            self.reply(
                200,
                b'<CompleteMultipartUploadResult><Bucket>bucket</Bucket><Key>file</Key><ETag>"demo"</ETag></CompleteMultipartUploadResult>',
            )


server = ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=server.serve_forever, daemon=True).start()
for spec in sys.argv[1:]:
    name, mb = spec.split(":")
    if name not in ("original", "default", "patched") or int(mb) not in (1, 4, 12):
        raise ValueError(spec)
    args = [
        "./original" if name == "original" else "./tigrisfs",
        "-f",
        "--endpoint",
        "http://127.0.0.1:" + str(server.server_port),
        "--region",
        "us-east-1",
        "--no-detect",
        "--no-expire-multipart",
        "--fsync-on-close",
        "--retry-interval",
        "1s",
    ]
    if name == "patched":
        args += ["--no-100-continue"]
    args += ["bucket", str(mount)]
    logs.clear()
    data.clear()
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(root),
        "AWS_ACCESS_KEY_ID": "demo",
        "AWS_SECRET_ACCESS_KEY": "demo",
        "AWS_EC2_METADATA_DISABLED": "true",
        "AWS_CONFIG_FILE": "/dev/null",
        "AWS_SHARED_CREDENTIALS_FILE": "/dev/null",
        "NO_PROXY": "127.0.0.1",
    }
    with open("test.log", "wb") as fp:
        proc = sp.Popen(args, stdout=fp, stderr=fp, env=env)
    try:
        for _i in range(120):
            if os.path.ismount(mount):
                break
            if proc.poll() is not None:
                raise RuntimeError("mount exited")
            time.sleep(0.05)
        assert os.path.ismount(mount)
        b = b"Z" * (int(mb) * 1024**2)
        t = time.monotonic()
        sp.run(
            [
                "python3",
                "-c",
                "import os,sys; f=open(sys.argv[1],'wb'); f.write(sys.stdin.buffer.read()); f.flush(); os.fsync(f.fileno()); f.close()",
                str(mount / "file"),
            ],
            input=b,
            check=True,
            timeout=28,
        )
        result = {
            "mode": name,
            "MiB": int(mb),
            "elapsed_ms": round((time.monotonic() - t) * 1000, 2),
            "requests": list(logs),
            "hashOK": hashlib.sha256(b).digest()
            == hashlib.sha256(data.get("/bucket/file", b"")).digest(),
        }
        print(json.dumps(result), flush=True)
        assert result["hashOK"]
        with open("trials.jsonl", "a") as f:
            print(json.dumps(result), file=f)
    finally:
        if os.path.ismount(mount):
            sp.run(["fusermount3", "-u", str(mount)], timeout=5)
        try:
            proc.wait(3)
        except sp.TimeoutExpired:
            proc.terminate()
            proc.wait(3)
server.shutdown()
mount.rmdir()
