"""Bounded private artwork for the native Codex new-chat panel."""
from __future__ import annotations

import sys as _sb_sys
from pathlib import Path as _sb_path
for _sb_parent in _sb_path(__file__).resolve().parents:
    _sb_scripts = (_sb_parent if (_sb_parent / "importaliases.py").is_file()
                   else _sb_parent / "scripts")
    if (_sb_scripts / "importaliases.py").is_file():
        if str(_sb_scripts) not in _sb_sys.path:
            _sb_sys.path.insert(0, str(_sb_scripts))
        import importaliases
        importaliases.install()
        break

import base64
import re
from pathlib import Path

import codex_sticker


MAX_ARTWORK_BYTES = codex_sticker.MAX_STICKER_BYTES


def artwork_path() -> Path:
    return codex_sticker.sticker_path().with_name("codex-panel-artwork")


def save_artwork(data: bytes, destination: Path | None = None) -> Path:
    return codex_sticker.save_sticker(data, destination or artwork_path())


def clear_artwork(destination: Path | None = None) -> None:
    codex_sticker.clear_sticker(destination or artwork_path())


def artwork_data_url(destination: Path | None = None) -> str | None:
    custom = codex_sticker.load_sticker(destination or artwork_path())
    if custom is None:
        return None
    mime, data = custom
    return "data:" + mime + ";base64," + base64.b64encode(data).decode("ascii")


START = "\n<!-- sweetiebot-codex-panel-artwork:start -->\n"
END = "\n<!-- sweetiebot-codex-panel-artwork:end -->\n"
# Verified in Codex VSIX 26.51212.42035 NewThreadPanelPage. The class is
# on a dedicated blank landmark, not on the conversation or composer.
HOME_MARKER = "[container-name:home-main-content]"
EMPTY_COMPOSER_MARKERS = ("data-composer-input", "placeholder before:composer-placeholder")


def transform(source: str, data_url: str | None) -> str:
    """Replace only our opt-in decoration; resetting restores native markup."""
    if source.count(START) != source.count(END) or source.count(START) > 1:
        raise ValueError("Incomplete Codex panel artwork patch.")
    if START in source:
        before, rest = source.split(START, 1)
        _, after = rest.split(END, 1)
        source = before + after
    if data_url is None:
        return source
    if not re.fullmatch(r"data:image/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*", data_url):
        raise ValueError("Codex panel artwork must be a local raster data URL.")
    if source.count("</head>") != 1:
        raise ValueError("Unsupported Codex panel document.")
    css = """<style id="sweetiebot-codex-panel-artwork">
:root:not([data-codex-window-type="electron"]):has(
  [data-composer-input]:not([hidden]) [role="textbox"] .placeholder[data-placeholder]
) [role="main"][class~="[container-name:home-main-content]"]::before {
  content: "";
  pointer-events: none;
  position: absolute;
  inset: 10% 20%;
  background: center / contain no-repeat url("__ARTWORK__");
}
</style>""".replace("__ARTWORK__", data_url)
    return source.replace("</head>", START + css + END + "</head>", 1)


def plan(extension_path: Path | None, remove: bool = False):
    """Plan the ordinary local extension HTML edit without touching the app."""
    if extension_path is None:
        return None
    root = Path(extension_path)
    index = root / "webview/index.html"
    if not index.is_file() or index.is_symlink() or index.parent.is_symlink():
        return None
    old = index.read_text(encoding="utf-8")
    try:
        artwork = None if remove else artwork_data_url()
    except (OSError, ValueError):
        print("Warning: Invalid private Codex panel artwork; keeping native panel.")
        artwork = None
    if artwork:
        assets = root / "webview/assets"
        # Translation alone cannot vouch for a usable layout: require the
        # exact dedicated landmark and its native page identifier.
        has_home = has_empty_composer = False
        if not assets.is_symlink():
            for path in assets.rglob("*.js"):
                if path.is_symlink() or not path.is_file() or not path.resolve().is_relative_to(assets.resolve()):
                    continue
                source = path.read_text(encoding="utf-8")
                if HOME_MARKER in source and "NewThreadPanelPage" in source:
                    has_home = True
                if all(marker in source for marker in EMPTY_COMPOSER_MARKERS):
                    has_empty_composer = True
                if has_home and has_empty_composer:
                    break
        if not (has_home and has_empty_composer):
            print("Warning: Unsupported Codex new-chat panel; keeping native panel artwork.")
            artwork = None
    new = transform(old, artwork)
    return (index, old, new) if new != old else None
