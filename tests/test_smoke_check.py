"""Unit tests for tests/smoke_check.py."""

from __future__ import annotations

import contextlib
import io
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TESTS_DIR.parent
SMOKE_SCRIPT = TESTS_DIR / "smoke_check.py"

if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

from smoke_check import (  # noqa: E402
    REQUIRED_VIEWS,
    check_smoke,
    check_views,
    extract_ids,
    main,
)


def _make_build_script() -> str:
    """Return a minimal build.py matching the real build contract."""
    return (
        "from pathlib import Path\n"
        "src = Path('source.html').read_text(encoding='utf-8')\n"
        "Path('docs').mkdir(exist_ok=True)\n"
        "Path('docs/index.html').write_text('<!doctype html><html><body>' + src + '</body></html>', encoding='utf-8')\n"
    )


def _make_views_html(views: tuple[str, ...] | list[str]) -> str:
    """Return an HTML fragment containing section elements for *views*."""
    return "".join(f'<section id="{view}"></section>' for view in views)


def _setup_temp_site(
    root: Path,
    views: tuple[str, ...] | list[str] = REQUIRED_VIEWS,
    docs_override: str | None = None,
) -> None:
    """Create build.py, source.html, and docs/index.html inside *root*."""
    fragment = _make_views_html(views)
    (root / "build.py").write_text(_make_build_script(), encoding="utf-8")
    (root / "source.html").write_text(fragment, encoding="utf-8")
    (root / "docs").mkdir(parents=True, exist_ok=True)
    rendered = docs_override if docs_override is not None else (
        f"<!doctype html><html><body>{fragment}</body></html>"
    )
    (root / "docs" / "index.html").write_text(rendered, encoding="utf-8")


class TestExtractAndCheckViews(unittest.TestCase):
    """Tests for HTML ID extraction and required view verification."""

    def test_extract_ids_collects_only_id_attributes(self) -> None:
        html_text = '<div id="v-home" class="card"><span id="v-ai"></span><p>text</p></div>'
        self.assertEqual(extract_ids(html_text), {"v-home", "v-ai"})

    def test_check_views_all_present(self) -> None:
        html_text = f"<html><body>{_make_views_html(REQUIRED_VIEWS)}</body></html>"
        self.assertEqual(check_views(html_text), [])

    def test_check_views_missing_v_ai(self) -> None:
        views_without_ai = [v for v in REQUIRED_VIEWS if v != "v-ai"]
        html_text = f"<html><body>{_make_views_html(views_without_ai)}</body></html>"
        self.assertEqual(check_views(html_text), ["v-ai"])


class TestCheckSmoke(unittest.TestCase):
    """Tests for check_smoke across passing, missing-view, drift, and missing-file cases."""

    def test_temp_site_missing_v_ai_fails(self) -> None:
        views_without_ai = [v for v in REQUIRED_VIEWS if v != "v-ai"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _setup_temp_site(root, views=views_without_ai)
            ok, messages = check_smoke(root)
            self.assertFalse(ok)
            self.assertTrue(any("v-ai" in msg for msg in messages), messages)

    def test_temp_site_drift_detected_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            drifted_html = (
                f"<!doctype html><html><body>{_make_views_html(REQUIRED_VIEWS)}<!-- drifted --></body></html>"
            )
            _setup_temp_site(root, views=REQUIRED_VIEWS, docs_override=drifted_html)
            ok, messages = check_smoke(root)
            self.assertFalse(ok)
            self.assertTrue(any("drift" in msg.lower() for msg in messages), messages)

    def test_temp_site_crlf_byte_drift_detected_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _setup_temp_site(root, views=REQUIRED_VIEWS)
            raw = (root / "docs" / "index.html").read_bytes()
            (root / "docs" / "index.html").write_bytes(raw + b"\r\n")
            ok, messages = check_smoke(root)
            self.assertFalse(ok)
            self.assertTrue(any("drift" in msg.lower() for msg in messages), messages)

    def test_temp_site_missing_required_files_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            ok, messages = check_smoke(root)
            self.assertFalse(ok)
            joined = "\n".join(messages)
            self.assertIn("build.py", joined)
            self.assertIn("source.html", joined)
            self.assertIn("docs/index.html", joined)

    def test_temp_site_valid_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _setup_temp_site(root, views=REQUIRED_VIEWS)
            ok, messages = check_smoke(root)
            self.assertTrue(ok, messages)


class TestSmokeCheckCLI(unittest.TestCase):
    """Tests for CLI entry point and real repository verification."""

    def test_cli_fails_with_exit_code_1_when_v_ai_missing(self) -> None:
        views_without_ai = [v for v in REQUIRED_VIEWS if v != "v-ai"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _setup_temp_site(root, views=views_without_ai)
            proc = subprocess.run(
                [sys.executable, str(SMOKE_SCRIPT), "--root", str(root)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 1)
            self.assertIn("v-ai", proc.stderr + proc.stdout)

    def test_cli_passes_on_real_repo_root(self) -> None:
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = main(["--root", str(REPO_ROOT)])
        self.assertEqual(code, 0, buf.getvalue())
        proc = subprocess.run(
            [sys.executable, str(SMOKE_SCRIPT)],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)


if __name__ == "__main__":
    unittest.main()
