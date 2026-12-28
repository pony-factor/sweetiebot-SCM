"""Fetch published toolkit sources in an isolated cache for automatic repair."""

from __future__ import annotations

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


import io
import json
import os
import shutil
import subprocess
from platform_paths import background_process_options
import sys
import tarfile
import tempfile
from pathlib import Path
from workspace_search import default_extensions_dir, source_files
from extension_assets import include_runtime_relative, include_script_relative
from wrapper_dependencies import wrapper_files

REMOTE = "https://github.com/pony-factor/sweetiebot-SCM.git"
THINKING_ASSET = Path('assets/browser/maximize-thinking.js')
SHARED_PROFILE_SOURCE = Path('scripts/github/browser-pr.py')
SHARED_PROFILE_MARKER = 'SHARED_BROWSER_PROFILE = 7'
FORMATS = {
    "scripts": None,  # Tracked resources may have any format.
    "extension": None,  # Archive the complete extension subtree; filter with the shared predicate.
    "components": None,  # Canonical independent component sources.
    "assets/workbench": {".js", ".css"},
    "assets/codex": {".js", ".css"},
    "assets/imgs": {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif", ".ico"},
    "assets/browser": {".js"},
    "assets/github": {".js"},
}


class ReleaseRejected(Exception):
    """The published sources cannot be installed by this updater."""


def git(repository, *arguments):
    return subprocess.run(
        ["git", "-c", "core.hooksPath=/dev/null", "-C", str(repository), *arguments],
        check=True, capture_output=True, timeout=30,
        **background_process_options(),
    ).stdout


def extract_sources(archive, destination):
    with tarfile.open(fileobj=io.BytesIO(archive)) as files:
        for member in files:
            relative = Path(member.name)
            if relative.is_absolute() or ".." in relative.parts or not member.isfile():
                continue
            if not any(relative.is_relative_to(folder) and (
                    include_script_relative(relative.relative_to(folder))
                    if folder == "scripts" else
                    include_runtime_relative(relative.relative_to(folder))
                    if folder in {"extension", "components"} else relative.suffix.lower() in suffixes)
                    for folder, suffixes in FORMATS.items()):
                continue
            target = destination / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            with files.extractfile(member) as source:
                target.write_bytes(source.read())


def installed_sources_match(candidate, extensions_dir):
    """Verify bundled sources and the files actually executed by VS Code/Git."""
    package = json.loads((candidate / "extension/package.json").read_text(encoding="utf-8"))
    destination = extensions_dir / f'{package["publisher"]}.{package["name"]}-{package["version"]}'
    for relative, source in source_files(candidate).items():
        if not source.is_file():
            continue
        target = destination / relative
        # The installer renders this manifest with user-selected view labels
        # and configuration defaults; source bytes are intentionally different.
        if relative == Path("package.json"):
            if target.is_symlink() or not target.is_file():
                return False
            try:
                installed = json.loads(target.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return False
            if any(installed.get(key) != package.get(key) for key in ("publisher", "name", "version", "main")):
                return False
            continue
        if target.is_symlink() or not target.is_file() or target.read_bytes() != source.read_bytes():
            return False
    wrapper = Path(os.environ.get("SCM_TOOLKIT_AI_WRAPPER_PATH", "~/.local/bin/scm-toolkit-git")).expanduser()
    try:
        expected = wrapper_files(candidate / "scripts", wrapper)
    except (OSError, RuntimeError, SyntaxError):
        return False
    for target, source in expected.items():
        if (target.is_symlink() or not target.is_file() or
                not os.access(target, os.X_OK) or target.read_bytes() != source.read_bytes()):
            return False
    legacy = Path.home() / ".local/bin/git-auto-title"
    pony_source = candidate / "extension/commits/pony/publish.js"
    pony_target = wrapper.with_name("pony-git-publish.js")
    if pony_source.is_file() and (pony_target.is_symlink() or not pony_target.is_file()
            or pony_target.read_bytes() != pony_source.read_bytes()):
        return False
    if os.name != "nt" and importaliases.source_path(candidate / "scripts", "ai-commit.py").is_file() and legacy != wrapper and (legacy.exists() or legacy.is_symlink()):
        for alias, target in ((legacy, wrapper), (legacy.with_name(legacy.name + "-spellcheck.py"), wrapper.with_name(wrapper.name + "-spellcheck.py"))):
            if not alias.is_symlink() or alias.resolve() != target.resolve():
                return False
    return True


def installer_imports(candidate):
    """Validate the candidate's own dependency and packaging inventories."""
    code = """
import sys
from pathlib import Path
sys.path.insert(0, str(Path.cwd()))
import install
from wrapper_dependencies import wrapper_files
from workspace_search import source_files
wrapper_files(Path.cwd(), Path("git-wrapper"))
sources = source_files()
for relative, source in sources.items():
    if not source.is_file():
        raise RuntimeError(f"Installer resource is missing: {relative}")
if Path("package.json") not in sources:
    raise RuntimeError("Installer extension manifest is missing")
"""
    result = subprocess.run(
        [sys.executable, "-I", "-B", "-c", code],
        cwd=candidate / "scripts", capture_output=True, timeout=30, text=True,
    )
    if result.returncode:
        lines = result.stderr.strip().splitlines()
        print(f"Published installer preflight failed: {lines[-1] if lines else 'unknown error'}",
              flush=True)
    return result.returncode == 0


def release_retains_extension_html(candidate):
    """Recognize both legacy HTML allowlists and the new complete asset inventory."""
    shared = importaliases.source_path(candidate / "scripts", "extension-assets.py").is_file()
    for name, marker in (("update.py", "include_runtime_relative"),
                         ("workspace-search.py", "runtime_files")):
        script = importaliases.source_path(candidate / "scripts", name)
        if not script.is_file():
            return False
        source = script.read_text(encoding="utf-8")
        if '".html"' not in source and not (
                shared and "from extension_assets import" in source and marker in source):
            return False
    return True


def fetch_release(repository):
    git(repository, "fetch", "--depth=1", "--no-tags", REMOTE, "refs/heads/main")
    metadata = git(repository, "show", "-s", "--format=%H%n%ct", "FETCH_HEAD").decode().strip()
    revision = metadata.partition("\n")[0]
    return metadata, git(repository, "archive", revision, *FORMATS)


def prepare_update(cache, extensions_dir=None, *, force=False, require_release=False):
    repository = cache / "upstream.git"
    if not repository.exists():
        repository.mkdir(parents=True)
        git(repository, "init", "--bare")
    try:
        metadata, sources = fetch_release(repository)
    except subprocess.CalledProcessError as error:
        detail = error.stderr or b""
        if b"Unable to create '" not in detail or b".lock': File exists" not in detail:
            raise
        # An interrupted fetch can leave shallow.lock indefinitely. Never
        # remove it: another Git process could still own it. Retry once in an
        # independent cache, keeping the original repository untouched.
        print('Update cache is locked; retrying in an isolated Git cache.', flush=True)
        with tempfile.TemporaryDirectory(prefix="upstream-recovery-", dir=cache) as directory:
            recovery = Path(directory)
            git(recovery, "init", "--bare")
            metadata, sources = fetch_release(recovery)
    revision, _, committed_at = metadata.partition("\n")

    def reject(reason):
        message = f"Cannot install published Sweetiebot {revision[:8]}: {reason}"
        if require_release:
            raise ReleaseRejected(message)
        print(message, flush=True)

    marker = cache / "installed-revision"
    candidate = cache / "candidate"
    if candidate.exists():
        shutil.rmtree(candidate)
    candidate.mkdir()
    extract_sources(sources, candidate)
    # Git archives have no .git metadata. Record FETCH_HEAD before installation.
    build = {"commit": revision}
    if committed_at.isdigit():
        build["committed_at"] = int(committed_at)
    (candidate / "scripts/build-revision.json").write_text(json.dumps(build) + "\n")
    # Do not downgrade the bootstrap to a release that cannot update itself.
    if not all((candidate / "scripts" / name).is_file()
               for name in ("update.py", "repair.py", "install.py")):
        return reject("the update package is missing installer scripts.")
    if os.name == "nt" and not (candidate / "scripts/platform-paths.py").is_file():
        return reject("the release predates Windows support.")
    # Older releases load this HTML during extension activation but omit it
    # from update archives and bundled repair sources. Do not replace a working
    # bootstrap with one that will remove the asset on its next repair.
    if (candidate / "extension/codex/draft-handoff.js").is_file():
        if (not (candidate / "extension/ui/draft-confirmation.html").is_file()
                or not release_retains_extension_html(candidate)):
            return reject("the update package is missing required pull request HTML.")
    # A locally installed PR preview can be ahead of published main. Retain
    # its pre-Send thinking guard until the release contains that capability;
    # an explicit installer update may still replace the preview.
    preserve_preview = not (force or require_release)
    if os.name == "nt" and preserve_preview:
        # Older installers remove the running extension before renaming the
        # replacement. Windows can lock the directory even after it is empty.
        installer = importaliases.source_path(candidate / "scripts", "workspace-search.py")
        if not installer.is_file() or "in_place=True" not in installer.read_text(encoding="utf-8"):
            print("Published release predates in-place Windows repair; keeping the installed preview.", flush=True)
            return None
    if (preserve_preview and (Path(__file__).resolve().parent.parent / THINKING_ASSET).is_file()
            and not (candidate / THINKING_ASSET).is_file()):
        print('Published release predates maximum thinking; keeping the installed preview.', flush=True)
        return None
    local_profile = importaliases.source_path(Path(__file__).resolve().parent, 'browser-pr.py')
    published_profile = importaliases.source_path(candidate / 'scripts', 'browser-pr.py')
    if (preserve_preview and local_profile.is_file()
            and SHARED_PROFILE_MARKER in local_profile.read_text(encoding="utf-8")
            and (not published_profile.is_file()
                 or SHARED_PROFILE_MARKER not in published_profile.read_text(encoding="utf-8"))):
        print('Published release predates shared browser sign-ins; keeping the installed preview.', flush=True)
        return None
    local_repair = Path(__file__).with_name('repair.py')
    published_repair = candidate / 'scripts/repair.py'
    if (preserve_preview and '--core-only' in local_repair.read_text(encoding="utf-8")
            and '--core-only' not in published_repair.read_text(encoding="utf-8")):
        print('Published release predates local-first app recovery; keeping the installed preview.', flush=True)
        return None
    if not installer_imports(candidate):
        return reject("the update package did not pass installer preflight.")
    if (not force and marker.exists() and marker.read_text(encoding="utf-8").strip() == revision
            and installed_sources_match(candidate, extensions_dir or default_extensions_dir())):
        return None
    return candidate / "scripts/install.py", revision
