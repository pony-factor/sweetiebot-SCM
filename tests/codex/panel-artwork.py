import sys as _sb_sys
from pathlib import Path as _sb_path
for _sb_parent in _sb_path(__file__).resolve().parents:
    _sb_scripts = (_sb_parent if (_sb_parent / 'importaliases.py').is_file()
                   else _sb_parent / 'scripts')
    if (_sb_scripts / 'importaliases.py').is_file():
        if str(_sb_scripts) not in _sb_sys.path:
            _sb_sys.path.insert(0, str(_sb_scripts))
        import importaliases
        importaliases.install()
        break

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import codex_panel_artwork as artwork

PNG = b"\x89PNG\r\n\x1a\n" + b"fixture"
HTML = "<!doctype html><html><head></head><body>Native panel</body></html>"
SUPPORTED = """NewThreadPanelPage;[container-name:home-main-content];
data-composer-input;placeholder before:composer-placeholder"""


class PanelArtworkTests(unittest.TestCase):
    def test_uses_separate_private_file_rejects_invalid_and_resets(self):
        with tempfile.TemporaryDirectory() as temporary, patch.object(
            artwork, "artwork_path", return_value=Path(temporary) / "private" / "codex-panel-artwork"
        ):
            target = artwork.artwork_path()
            self.assertIsNone(artwork.artwork_data_url())
            artwork.save_artwork(PNG)
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            self.assertTrue(artwork.artwork_data_url().startswith("data:image/png;base64,"))
            for invalid in (b"", b"<svg></svg>", b"x" * (artwork.MAX_ARTWORK_BYTES + 1)):
                with self.assertRaises(ValueError):
                    artwork.save_artwork(invalid)
                self.assertEqual(target.read_bytes(), PNG)
            artwork.clear_artwork()
            self.assertIsNone(artwork.artwork_data_url())
            self.assertFalse(target.exists())

    def test_local_rebuild_and_reset_leave_native_text_unchanged(self):
        data = "data:image/png;base64,aWFtYWZpeHR1cmU="
        first = artwork.transform(HTML, data)
        self.assertIn("[container-name:home-main-content]", first)
        self.assertIn('[role="textbox"] .placeholder[data-placeholder]', first)
        self.assertIn("pointer-events: none", first)
        self.assertIn(data, first)
        self.assertEqual(artwork.transform(first, data), first)
        self.assertEqual(artwork.transform(first, None), HTML)
        with self.assertRaises(ValueError):
            artwork.transform(HTML, "https://example.invalid/image.png")

    def test_feature_detection_keeps_unsupported_or_missing_panel_native(self):
        with tempfile.TemporaryDirectory() as temp:
            extension = Path(temp)
            assets = extension / "webview/assets/async"
            assets.mkdir(parents=True)
            index = extension / "webview/index.html"
            index.write_text(HTML)
            bundle = assets / "fixture.js"
            bundle.write_text("NewThreadPanelPage")
            self.assertIsNone(artwork.plan(None))
            with patch.object(artwork, "artwork_data_url", return_value="data:image/png;base64,YQ=="):
                self.assertIsNone(artwork.plan(extension))
                bundle.write_text(SUPPORTED)
                path, old, new = artwork.plan(extension)
                self.assertEqual(path, index)
                self.assertEqual(old, HTML)
                self.assertEqual(index.read_text(), HTML)
                index.write_text(new)
                self.assertEqual(artwork.plan(extension, remove=True)[2], HTML)
            with patch.object(artwork, "artwork_data_url", return_value=None):
                self.assertEqual(artwork.plan(extension)[2], HTML)


if __name__ == "__main__":
    unittest.main()
