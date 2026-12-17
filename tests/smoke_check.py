#!/usr/bin/env python3
"""Smoke check verifying docs/index.html views and build.py parity."""

from __future__ import annotations

import argparse
import html.parser
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REQUIRED_VIEWS = ("v-home", "v-services", "v-work", "v-store", "v-about", "v-ai")
_INDEX_REL = Path("docs") / "index.html"


class _ViewIdParser(html.parser.HTMLParser):
    """HTMLParser collecting all element id attribute values."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.ids: set[str] = set()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        for name, value in attrs:
            if name == "id" and value is not None:
                self.ids.add(value)


def extract_ids(html_text: str) -> set[str]:
    """Return all id attribute values found in *html_text*."""
    parser = _ViewIdParser()
    parser.feed(html_text)
    parser.close()
    return parser.ids


def check_views(html_text: str) -> list[str]:
    """Return sorted list of required view IDs missing from *html_text*."""
    found = extract_ids(html_text)
    return sorted(view for view in REQUIRED_VIEWS if view not in found)


def build_in_tempdir(root_dir: Path) -> bytes:
    """Execute build.py against source.html inside a temporary directory."""
    build_py = root_dir / "build.py"
    source_html = root_dir / "source.html"
    if not build_py.is_file():
        raise RuntimeError(f"Missing required file: {build_py}")
    if not source_html.is_file():
        raise RuntimeError(f"Missing required file: {source_html}")

    with tempfile.TemporaryDirectory() as tmpdir:
        tmp_path = Path(tmpdir)
        shutil.copy2(build_py, tmp_path / "build.py")
        shutil.copy2(source_html, tmp_path / "source.html")
        (tmp_path / "docs").mkdir()

        try:
            proc = subprocess.run(
                [sys.executable, "build.py"],
                cwd=tmp_path,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError("build.py timed out after 30s") from exc

        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout).strip()
            raise RuntimeError(f"build.py failed (exit {proc.returncode}): {detail}")

        built_index = tmp_path / _INDEX_REL
        if not built_index.is_file():
            raise RuntimeError("build.py did not produce docs/index.html")
        return built_index.read_bytes()


def check_smoke(root_dir: Path) -> tuple[bool, list[str]]:
    """Run view presence and build drift checks under *root_dir*."""
    messages: list[str] = []
    required_paths = (
        ("build.py", root_dir / "build.py"),
        ("source.html", root_dir / "source.html"),
        ("docs/index.html", root_dir / _INDEX_REL),
    )
    for label, path in required_paths:
        if not path.is_file():
            messages.append(f"Missing required file: {label}")
    if messages:
        return False, messages

    try:
        actual_bytes = (root_dir / _INDEX_REL).read_bytes()
        actual_html = actual_bytes.decode("utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        return False, [f"Failed to read docs/index.html: {exc}"]

    missing_views = check_views(actual_html)
    if missing_views:
        messages.append(f"Missing required views: {', '.join(missing_views)}")

    try:
        expected_bytes = build_in_tempdir(root_dir)
    except (OSError, RuntimeError) as exc:
        messages.append(str(exc))
    else:
        if actual_bytes != expected_bytes:
            messages.append(
                "Drift detected: docs/index.html does not match build.py output from source.html"
            )

    if messages:
        return False, messages
    return True, ["All website smoke checks passed successfully."]


def main(argv: list[str] | None = None) -> int:
    """CLI entry point returning 0 on success and 1 on failure."""
    parser = argparse.ArgumentParser(description="Run website smoke checks.")
    parser.add_argument(
        "--root",
        type=Path,
        default=Path(__file__).resolve().parent.parent,
        help="Repository root directory (defaults to parent of tests/).",
    )
    args = parser.parse_args(argv)

    ok, messages = check_smoke(args.root)
    stream = sys.stdout if ok else sys.stderr
    for msg in messages:
        print(msg, file=stream)
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
