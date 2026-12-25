"""Scan large Codex installations once per plan, retaining only candidate bundles."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path


_index = ContextVar("bundle_index", default=None)
_markers = (
    b"scm-toolkit-codex", b"sweetiebot-codex", b"acquireVsCodeApi()",
    b"composer.placeholder.localFollowUp.locally", b"data-composer-navigation-target",
    b"chatGptAuthenticatedAccountId$:", b"as appServices", b"this.dictation=new",
    b"composer.queue", b"beginEdit:", b"composer.queuedMessage.preview.trigger.label",
    b"NewThreadPanelPage", b"composer.mode.local", b"composer.mode.rateLimit.heading",
)


@contextmanager
def bundle_index(extension):
    """Limit the index to one planning pass, including on failed validation."""
    if extension is None:
        yield
        return
    assets = Path(extension) / "webview/assets"

    def candidate(path):
        data = path.read_bytes()
        if any(marker in data for marker in _markers):
            return path, data.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")
        return None

    with ThreadPoolExecutor(max_workers=8) as pool:
        matches = dict(result for result in pool.map(candidate, sorted(assets.rglob("*.js"))) if result)
    token = _index.set((assets, matches))
    try:
        yield
    finally:
        _index.reset(token)


def bundles(directory, *, recursive=False):
    directory = Path(directory)
    index = _index.get()
    if index is not None and directory.is_relative_to(index[0]):
        for path, source in index[1].items():
            if path.parent == directory or (recursive and path.is_relative_to(directory)):
                yield path, source
        return
    for path in sorted(directory.rglob("*.js") if recursive else directory.glob("*.js")):
        yield path, path.read_text(encoding="utf-8")
