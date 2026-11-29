#!/usr/bin/env python3
"""Package the complete COMMANDS DOS build for BUDOSTACK."""
import argparse
import json
import re
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

SITE = Path(__file__).resolve().parents[1]
DOS_NAME = re.compile(r"[A-Z0-9_-]{1,8}(?:\.[A-Z0-9_-]{1,3})?")
BUNDLE_SIZE = re.compile(r'(data-release="commands">ZIP &middot; )\d+( KiB)')


def git(checkout, *args):
    return subprocess.run(
        ["git", "-C", str(checkout), *args], capture_output=True, check=True
    ).stdout


def bundle_entries(checkout, commit):
    # Read the committed build so local changes cannot leak into a release.
    listing = git(checkout, "ls-tree", "-rz", "--full-tree", commit, "--", "BUILD")
    entries = {}
    for record in listing.decode("ascii").strip("\0").split("\0"):
        if not record:
            continue
        metadata, path = record.split("\t", 1)
        name = path.removeprefix("BUILD/")
        if name not in ("INSTALL.BAT", "START.BAT") and not name.startswith("BIN/"):
            continue
        mode, kind, sha = metadata.split()
        if mode not in ("100644", "100755") or kind != "blob":
            raise ValueError(f"Expected a regular DOS file: {path}")
        if not all(DOS_NAME.fullmatch(component) for component in name.split("/")):
            raise ValueError(f"Expected an uppercase DOS 8.3 path: {path}")
        entries[name] = git(checkout, "cat-file", "blob", sha)

    required = {
        "INSTALL.BAT", "START.BAT", "BIN/PROMPT.EXE", "BIN/GETPATH.EXE",
        "BIN/TEXT.EXE", "BIN/SESSIONS.EXE", "BIN/VERSIONS.TXT", "BIN/WATCOM.TXT",
    }
    missing = required - entries.keys()
    if missing:
        raise ValueError(f"Missing required build files: {', '.join(sorted(missing))}")
    return entries


def release(checkout, ref):
    index = SITE / "applications.html"
    archive = SITE / "releases" / "commands.zip"
    page = index.read_text(encoding="utf-8")
    if len(BUNDLE_SIZE.findall(page)) != 1:
        raise ValueError("The Applications page must have one bundle size label.")

    commit = git(checkout, "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}").decode().strip()
    timestamp = int(git(checkout, "show", "-s", "--format=%ct", commit))
    date_time = datetime.fromtimestamp(timestamp, timezone.utc).timetuple()[:6]
    entries = bundle_entries(checkout, commit)

    previous_zip = archive.read_bytes() if archive.exists() else None
    with tempfile.TemporaryDirectory(dir=SITE, prefix=".release-") as temporary:
        staged_zip = Path(temporary) / archive.name
        staged_index = Path(temporary) / index.name
        with ZipFile(staged_zip, "w") as output:
            for name, data in sorted(entries.items()):
                entry = ZipInfo(name, date_time)
                entry.create_system = 0
                output.writestr(entry, data, compress_type=ZIP_DEFLATED, compresslevel=9)
            output.comment = json.dumps({"commands_commit": commit}).encode("ascii")
        with ZipFile(staged_zip) as output:
            if {name: output.read(name) for name in output.namelist()} != entries:
                raise ValueError("The staged bundle failed verification.")

        zip_bytes = staged_zip.read_bytes()
        size = (len(zip_bytes) + 1023) // 1024
        updated = BUNDLE_SIZE.sub(lambda match: f"{match[1]}{size}{match[2]}", page)
        if previous_zip == zip_bytes and page == updated:
            print(f"Commands {commit[:12]} is already packaged.")
            return

        staged_index.write_text(updated, encoding="utf-8")
        staged_zip.replace(archive)
        try:
            staged_index.replace(index)
        except OSError:
            if previous_zip is None:
                archive.unlink()
            else:
                staged_zip.write_bytes(previous_zip)
                staged_zip.replace(archive)
            raise

    print(f"Commands {commit[:12]} → releases/{archive.name} ({size} KiB)")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("commands", type=Path, help="Path to a local COMMANDS Git checkout")
    parser.add_argument("--ref", default="main", help="Source branch, tag, or commit (default: main)")
    args = parser.parse_args()
    try:
        release(args.commands, args.ref)
    except subprocess.CalledProcessError as error:
        parser.exit(1, error.stderr.decode(errors="replace").strip() + "\n")
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
