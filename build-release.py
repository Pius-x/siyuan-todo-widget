"""Build dist/package.zip for a SiYuan bazaar release.

bazaar's PR check rejects zip entries whose paths use backslashes, so the zip
is written with Python's zipfile (always "/" separators). CI runs this same
script on release tags.
"""
import argparse
import json
import re
import shutil
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DIST = ROOT / "dist"
STAGE = DIST / "stage"

FILES = [
    "plugin.json",
    "index.js",
    "widget.html",
    "filter-icons.js",
    "icon.png",
    "preview.webp",
    "topbar-icon.svg",
    "siyuan-todo-helper.exe",
    "build-helper.bat",
    "win-style.ps1",
    "README.md",
    "LICENSE",
]


def read_version() -> str:
    return json.loads((ROOT / "plugin.json").read_text(encoding="utf-8"))["version"]


def extract_notes(version: str) -> str:
    """Return the CHANGELOG section for the given version."""
    text = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
    match = re.search(rf"^## v{re.escape(version)}\s*$", text, re.MULTILINE)
    if not match:
        raise SystemExit(f"CHANGELOG.md has no section for v{version}")
    rest = text[match.end():]
    next_match = re.search(r"^## ", rest, re.MULTILINE)
    body = rest[: next_match.start()] if next_match else rest
    return body.strip() + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--notes", metavar="PATH", help="also write release notes for the current version to PATH")
    args = parser.parse_args()

    version = read_version()
    notes = extract_notes(version) if args.notes else None

    if DIST.exists():
        shutil.rmtree(DIST)
    STAGE.mkdir(parents=True)

    for name in FILES:
        src = ROOT / name
        if not src.is_file():
            raise SystemExit(f"missing file: {name}")
        shutil.copy2(src, STAGE / name)

    # helper source is shipped so build-helper.bat works from the installed plugin dir
    helper_stage = STAGE / "helper"
    helper_stage.mkdir()
    shutil.copy2(ROOT / "helper" / "Program.cs", helper_stage / "Program.cs")

    # images referenced by README (marketplace detail page loads relative images from package.zip)
    shutil.copytree(ROOT / "assets", STAGE / "assets")

    zip_path = DIST / "package.zip"
    entries = []
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as archive:
        for full in sorted(STAGE.rglob("*")):
            if not full.is_file():
                continue
            rel = full.relative_to(STAGE).as_posix()
            archive.write(full, rel)
            entries.append(rel)

    shutil.rmtree(STAGE)

    bad = [entry for entry in entries if "\\" in entry]
    if bad:
        print("ERROR: backslash entries: " + repr(bad), file=sys.stderr)
        return 1

    if args.notes:
        notes_path = Path(args.notes)
        notes_path.parent.mkdir(parents=True, exist_ok=True)
        notes_path.write_text(notes, encoding="utf-8", newline="\n")

    print("plugin version:", version)
    print("zip entries:", len(entries))
    print("package.zip:", zip_path)
    if args.notes:
        print("release notes:", notes_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
