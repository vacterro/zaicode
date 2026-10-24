#!/usr/bin/env python3
"""Extract one entry from a 7z/NSIS payload, for the installer gate.

electron-builder writes a Windows installer as an NSIS stub with a 7z archive
appended to it. The archive's own file list says nothing about what is inside
`resources/app.asar`, so the only honest check is to pull that asar out and let
the existing asar audit judge it.

Kept as a separate file rather than inlined into the Node gate: `py7zr` is the
only 7z reader present on this machine, and a release gate that invents its own
decompressor is a gate nobody can verify.

Usage:
  python scripts/audio/extract-7z-entry.py --archive <file> --entry <name> --out <dir>

Exit 0 = extracted, 1 = the entry is not in the archive, 2 = the archive is not
readable. The caller treats every non-zero as a failure, never as "no audio".
"""
from __future__ import annotations

import argparse
import io
import os
import sys

SIGNATURE = b"7z\xbc\xaf\x27\x1c"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", required=True)
    parser.add_argument("--entry", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    try:
        import py7zr
    except ImportError:
        print("extract-7z-entry: py7zr is not installed", file=sys.stderr)
        return 2

    try:
        with open(args.archive, "rb") as handle:
            blob = handle.read()
    except OSError as exc:
        print(f"extract-7z-entry: cannot read {args.archive}: {exc}", file=sys.stderr)
        return 2

    at = blob.find(SIGNATURE)
    if at < 0:
        print(f"extract-7z-entry: no 7z payload in {args.archive}", file=sys.stderr)
        return 2

    try:
        with py7zr.SevenZipFile(io.BytesIO(blob[at:]), mode="r") as archive:
            names = archive.getnames()
            if args.entry not in names:
                print(
                    f"extract-7z-entry: {args.entry} not in {args.archive} "
                    f"({len(names)} entries)",
                    file=sys.stderr,
                )
                return 1
            os.makedirs(args.out, exist_ok=True)
            archive.extract(path=args.out, targets=[args.entry])
    except Exception as exc:  # py7zr raises its own hierarchy; all mean unreadable
        print(f"extract-7z-entry: cannot extract from {args.archive}: {exc}", file=sys.stderr)
        return 2

    produced = os.path.join(args.out, *args.entry.split("/"))
    if not os.path.isfile(produced):
        print(f"extract-7z-entry: extraction produced no {produced}", file=sys.stderr)
        return 2
    print(produced)
    return 0


if __name__ == "__main__":
    sys.exit(main())
