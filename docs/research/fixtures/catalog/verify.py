"""Validate six alternating synthetic runs, independently of absolute timing."""

import json
import sys
from pathlib import Path
from statistics import median

if not __debug__:
    raise ValueError("Run without -O")
rows = [json.loads(row) for row in Path(sys.argv[1]).read_text().splitlines()]
assert [row["order"] for row in rows] == [1, 0] * 3
for row in rows:
    assert row["metadataMatches"] and row["metaBytes"] == 680961
    assert row["paged"]["opens"] == 16 and row["whole"]["opens"] == 1
    assert row["n"] == row["paged"]["processed"] == row["whole"]["processed"] == 1024
    assert all(row[case]["ms"] >= 0 for case in ["paged", "whole"])
for case in ["paged", "whole"]:
    print(case, median(row[case]["ms"] for row in rows), "ms")
