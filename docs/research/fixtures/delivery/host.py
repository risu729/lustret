#!/usr/bin/python3 -B
"""Echo a synthetic message and Chrome's caller origin in the isolated probe."""

import json
import re
import struct
import sys


def reply():
    if not sys.dont_write_bytecode:
        raise SystemExit("Only launch this host inside the isolated trial")

    from trial import require_isolated

    require_isolated()
    origin = sys.argv[1]
    assert re.fullmatch(r"chrome-extension://[a-p]{32}/", origin)
    length = struct.unpack("=I", sys.stdin.buffer.read(4))[0]
    assert 0 < length <= 100
    assert json.loads(sys.stdin.buffer.read(length)) == {"test": True}
    out = json.dumps({"origin": origin, "ok": True}).encode()
    sys.stdout.buffer.write(struct.pack("=I", len(out)) + out)


if __name__ == "__main__":
    reply()
