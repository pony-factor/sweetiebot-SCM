#!/usr/bin/env python3
"""Install or remove the Sweetiebot SCM companion extension."""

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


import argparse
import json
import os
import re
import shutil
import subprocess
from platform_paths import background_process_options
from pathlib import Path

import file_lock
from toolkit_settings import load_settings, VSCODE_SETTINGS
from extension_assets import runtime_files, script_runtime_files

HERE = importaliases.script_directory(__file__)
SOURCE = HERE.parent / "extension"
# Shared artwork stays in assets while VS Code receives stable installed icon paths.
IMAGE_SOURCES = {
    "efs.svg": Path("efs.svg"),
    "merge-prs-light.svg": Path("kefania/merge/prs-light.svg"),
    "merge-prs-dark.svg": Path("kefania/merge/prs-dark.svg"),
}
STANDALONE_CONTAINER_ID = "sweetiebot-workspaceSearchContainer"
LEGACY_EXTENSION_PATTERNS = ("jfwooten4.scm-toolkit-workspace-search-*",)


def extension_version() -> str:
    return json.loads((SOURCE / "package.json").read_text(encoding="utf-8"))["version"]


def extension_identity() -> str:
    package = json.loads((SOURCE / "package.json").read_text(encoding="utf-8"))
    return f'{package["publisher"]}.{package["name"]}'


def default_extensions_dir() -> Path:
    configured = os.environ.get("SWEETIEBOT_VSCODE_EXTENSIONS_DIR")
    return Path(configured).expanduser() if configured else Path.home() / ".vscode/extensions"


def extension_destination(extensions_dir: Path | None = None) -> Path:
    root = Path(extensions_dir) if extensions_dir is not None else default_extensions_dir()
    return root / f"{extension_identity()}-{extension_version()}"


def render_package(settings: dict[str, object] | None = None) -> dict[str, object]:
    settings = load_settings() if settings is None else settings
    package = json.loads((SOURCE / "package.json").read_text(encoding="utf-8"))
    contributes = package["contributes"]
    workspace_view = contributes["views"]["scm"][0]
    companion_views = contributes["views"]["scm"][1:]
    workspace_view["name"] = str(settings["workspaceSearchLabel"])
    workspace_view["icon"] = "media/efs.svg"
    workspace_view["contextualTitle"] = str(settings["workspaceSearchLabel"])
    properties = contributes["configuration"]["properties"]
    properties["sweetiebot.workspaceSearch.askOllama"]["default"] = bool(
        settings["workspaceSearchAskOllama"]
    )
    properties["sweetiebot.workspaceSearch.chatModel"]["default"] = str(
        settings["workspaceSearchChatModel"]
    )

    properties["sweetiebot.workspaceSearch.embeddingModel"]["default"] = str(
        settings["workspaceSearchEmbeddingModel"]
    )

    for group, root in (("workspaceSearch", "sweetiebot.workspaceSearch"), ("vscodeSettings", "sweetiebot")):
        for key, name in VSCODE_SETTINGS[group].items():
            if name not in settings or name in {"prewarmModels", "experimentalCodexSidebar", "experimentalCodexSharedServer", "experimentalStandaloneScm", "experimentalStandaloneHistory"}:
                # These features require explicit application preferences;
                # never turn a Git-backed settings mirror into an installed default.
                continue
            prop = properties[f"{root}.{key}"]
            value = settings[name]
            if prop["type"] == "integer":
                value = int(value)
            elif prop["type"] == "number":
                value = float(value)
            prop["default"] = value

    other_views = {key: value for key, value in contributes["views"].items() if key != "scm"}
    other_containers = contributes.get("viewsContainers", {})
    if settings["workspaceSearchActivityBar"]:
        contributes["viewsContainers"] = {**other_containers,
            "activitybar": [
                {
                    "id": STANDALONE_CONTAINER_ID,
                    "title": str(settings["workspaceSearchLabel"]),
                    "icon": "media/efs.svg",
                },
                *other_containers.get("activitybar", []),
            ]
        }
        contributes["views"] = {STANDALONE_CONTAINER_ID: [workspace_view], "scm": companion_views, **other_views}
    else:
        contributes["views"] = {"scm": [workspace_view, *companion_views], **other_views}

    return package


def transform_view_manifest(source, settings):
    """Update only EFS view metadata, preserving unrelated installed commands."""
    package = json.loads(source)
    expected = render_package(settings)
    if (package.get('publisher'), package.get('name')) != (expected['publisher'], expected['name']):
        raise ValueError('Not a Sweetiebot companion manifest.')
    contributes = package.setdefault('contributes', {})
    views = contributes.setdefault('views', {})
    current = None
    for location, entries in list(views.items()):
        for entry in entries:
            if entry.get('id') == 'sweetiebot.workspaceSearch':
                if current is not None:
                    raise ValueError('EFS view could not be identified uniquely.')
                current = dict(entry)
        views[location] = [entry for entry in entries if entry.get('id') != 'sweetiebot.workspaceSearch']
    if current is None:
        raise ValueError('Installed EFS view was not found.')
    current.update(name=str(settings['workspaceSearchLabel']), contextualTitle=str(settings['workspaceSearchLabel']), icon='media/efs.svg')
    containers = contributes.setdefault('viewsContainers', {})
    for location, entries in list(containers.items()):
        containers[location] = [entry for entry in entries if entry.get('id') != STANDALONE_CONTAINER_ID]
        if not containers[location]:
            del containers[location]
    target = STANDALONE_CONTAINER_ID if settings['workspaceSearchActivityBar'] else 'scm'
    views.setdefault(target, []).insert(0, current)
    for location in list(views):
        if not views[location] and location != 'scm':
            del views[location]
    if settings['workspaceSearchActivityBar']:
        containers.setdefault('activitybar', []).append({
            'id': STANDALONE_CONTAINER_ID, 'title': str(settings['workspaceSearchLabel']), 'icon':'media/efs.svg'})
    if not containers:
        contributes.pop('viewsContainers', None)
    return json.dumps(package, indent=2) + '\n'


def build_revision_bytes(source: Path) -> bytes:
    """Use the archived revision, or capture HEAD from the local source checkout."""
    if source.name == "build-revision.json":
        return source.read_bytes()
    root = importaliases.script_directory(source).parent
    revision = ""
    committed_at = ""
    if (root / ".git").exists():
        try:
            metadata = subprocess.run(
                ["git", "-C", str(root), "show", "-s", "--format=%H%n%ct", "HEAD"],
                check=True, capture_output=True, text=True, timeout=5,
                **background_process_options(),
            ).stdout.strip()
            revision, _, committed_at = metadata.partition("\n")
        except (OSError, subprocess.SubprocessError):
            pass
    if not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", revision):
        revision = ""
    payload = {"commit": revision}
    if revision and committed_at.isdigit():
        payload["committed_at"] = int(committed_at)
    return (json.dumps(payload) + "\n").encode("utf-8")


def source_files(root: Path | None = None) -> dict[Path, Path]:
    here = root / "scripts" if root is not None else HERE
    source_root = root / "extension" if root is not None else SOURCE
    files = runtime_files(source_root, allow_missing=root is not None)
    component_root = here.parent / "components"
    components = runtime_files(component_root, allow_missing=root is not None)
    if root is None and not all(Path(name) in components for name in ("companion.js", "scm/extension.js", "codex/sidebar.js")):
        raise ValueError("Incomplete component sources; rebuild from the full Sweetiebot installer or checkout.")
    for relative, source in components.items():
        files[Path("components") / relative] = source
        files[Path("codex-customizations/components") / relative] = source
    image_root = here.parent / "assets/imgs"
    for icon_name, asset_path in IMAGE_SOURCES.items():
        files[Path("media") / icon_name] = image_root / asset_path
    # runtime_files includes extension/README.md with its third-party credits.
    files[Path("prune-merged-branches.py")] = importaliases.source_path(here, "prune-merged-branches.py")
    files[Path("configurator.py")] = importaliases.source_path(here, "configurator.py")
    # The installed extension has no .git directory; retain its exact build SHA.
    marker = here / "build-revision.json"
    files[Path("build-revision.json")] = marker if marker.is_file() else importaliases.source_path(here, "configurator.py")
    files[Path("welcome-tour.py")] = importaliases.source_path(here, "welcome-tour.py")
    files[Path("importaliases.py")] = here / "importaliases.py"
    files[Path("github-apps.py")] = importaliases.source_path(here, "github-apps.py")
    files[Path("github-apps-ui.py")] = importaliases.source_path(here, "github-apps-ui.py")
    files[Path("codex-sticker.py")] = importaliases.source_path(here, "codex-sticker.py")
    files[Path("codex-panel-artwork.py")] = importaliases.source_path(here, "codex-panel-artwork.py")
    files[Path("codex-button-icon.py")] = importaliases.source_path(here, "codex-button-icon.py")
    files[Path("commit-diagnostics-dashboard.py")] = importaliases.source_path(here, "commit-diagnostics-dashboard.py")
    files[Path("commit-hotkey.py")] = importaliases.source_path(here, "commit-hotkey.py")
    files[Path("toolkit-settings.py")] = importaliases.source_path(here, "toolkit-settings.py")
    files[Path("codex-composer-layout.py")] = importaliases.source_path(here, "codex-composer-layout.py")
    files[Path("message-bar.py")] = importaliases.source_path(here, "message-bar.py")
    files[Path("message-bar-configurator.py")] = importaliases.source_path(here, "message-bar-configurator.py")
    files[Path("window-title-configurator.py")] = importaliases.source_path(here, "window-title-configurator.py")
    files[Path("codex-colors.py")] = importaliases.source_path(here, "codex-colors.py")
    files[Path("ai-commit.py")] = importaliases.source_path(here, "ai-commit.py")
    files[Path("coreml-backend.py")] = importaliases.source_path(here, "coreml-backend.py")
    files[Path("ollama-concurrency.py")] = importaliases.source_path(here, "ollama-concurrency.py")
    files[Path("ollama-scheduler.py")] = importaliases.source_path(here, "ollama-scheduler.py")
    files[Path("model-keep-alive.json")] = importaliases.source_path(here, "model-keep-alive.json")
    files[Path("background-commit.py")] = importaliases.source_path(here, "background-commit.py")
    files[Path("sensitive-commit-scan.py")] = importaliases.source_path(here, "sensitive-commit-scan.py")
    files[Path("sensitive-context.py")] = importaliases.source_path(here, "sensitive-context.py")
    files[Path("sensitive-media.py")] = importaliases.source_path(here, "sensitive-media.py")
    files[Path("sensitive-media.swift")] = importaliases.source_path(here, "sensitive-media.swift")
    if os.name == "nt":
        files[Path("sensitive-media.ps1")] = importaliases.source_path(here, "sensitive-media.ps1")
    files[Path("sensitive-scan.py")] = importaliases.source_path(here, "sensitive-scan.py")
    files[Path("sensitive-cache.py")] = importaliases.source_path(here, "sensitive-cache.py")
    files[Path("sensitive-audit.py")] = importaliases.source_path(here, "sensitive-audit.py")
    files[Path("sensitive-local.py")] = importaliases.source_path(here, "sensitive-local.py")
    files[Path("sensitive-policy.py")] = importaliases.source_path(here, "sensitive-policy.py")
    files[Path("sensitive-policy-settings.py")] = importaliases.source_path(here, "sensitive-policy-settings.py")
    files[Path("bip39-english.json")] = importaliases.source_path(here, "bip39-english.json")
    files[Path("wrapper-dependencies.py")] = importaliases.source_path(here, "wrapper-dependencies.py")
    files[Path("cloud-repo-sync.py")] = importaliases.source_path(here, "cloud-repo-sync.py")
    files[Path("pony-git-publish.js")] = here.parent / "extension/commits/pony/publish.js"
    files[Path("push-protection.js")] = here.parent / "extension/commits/push-protection.js"
    files[Path("sensitive-review.js")] = here.parent / "extension/commits/sensitive-review.js"
    files[Path("push-protection.py")] = importaliases.source_path(here, "push-protection.py")
    files[Path("merged-branch.py")] = importaliases.source_path(here, "merged-branch.py")
    files[Path("post-commit-spellcheck.py")] = importaliases.source_path(here, "post-commit-spellcheck.py")
    files[Path("sweetiebot-async-commit.py")] = importaliases.source_path(here, "sweetiebot-async-commit.py")
    files[Path("sweetiebot-diagnostics.py")] = importaliases.source_path(here, "sweetiebot-diagnostics.py")
    files[Path("local-codex-commit.py")] = importaliases.source_path(here, "local-codex-commit.py")
    files[Path("branch-names.py")] = importaliases.source_path(here, "branch-names.py")
    files[Path("branch-name-packs.json")] = importaliases.source_path(here, "branch-name-packs.json")
    files[Path("local-setup.py")] = importaliases.source_path(here, "local-setup.py")
    # Preserve all managed script resources for update-time repair.
    for relative, source in script_runtime_files(here).items():
        files[Path("codex-customizations/scripts") / relative] = source
    if root is None:
        # The executable extension also needs the complete wrapper closure.
        from wrapper_dependencies import runtime_sources
        for name, source in runtime_sources(here).items():
            files.setdefault(Path(name), source)
    # Preserve the installer's relative asset layout for update-time repair.
    for directory, suffixes in (("assets/codex", {".js", ".css"}), ("assets/imgs", {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif", ".ico", ".md"}), ("assets/browser", {".js"}), ("assets/github", {".js"}), ("assets/workbench", {".js", ".css"})):
        for source in (here.parent / directory).rglob("*"):
            if source.is_file() and source.suffix.lower() in suffixes:
                files[Path("codex-customizations") / source.relative_to(here.parent)] = source
    # Retain every extension runtime file for future repairs, not only known suffixes.
    for relative, source in runtime_files(here.parent / "extension", allow_missing=root is not None).items():
        files[Path("codex-customizations/extension") / relative] = source
    # Local installs generate the marker without adding it to the checkout.
    # Bundle it for offline repairs too, which run without the source .git.
    files[Path("codex-customizations/scripts/build-revision.json")] = files[Path("build-revision.json")]
    return dict(sorted(files.items()))


def expected_bytes(
    relative: Path,
    source: Path,
    settings: dict[str, object],
) -> bytes:
    if relative == Path("package.json"):
        return (json.dumps(render_package(settings), indent=2) + "\n").encode()
    if relative in (Path("build-revision.json"), Path("codex-customizations/scripts/build-revision.json")):
        return build_revision_bytes(source)
    return source.read_bytes()


def destination_matches(
    destination: Path,
    settings: dict[str, object] | None = None,
) -> bool:
    if not destination.is_dir():
        return False
    settings = load_settings() if settings is None else settings
    sources = source_files()
    expected = set(sources)
    # The running Python configurator may have generated bytecode in this
    # extension folder. Those caches are not part of the managed install and
    # must not cause a wholesale reinstall or a chain of VS Code reloads.
    actual = {
        path.relative_to(destination)
        for path in destination.rglob("*")
        if path.is_file()
        and "__pycache__" not in path.relative_to(destination).parts
        and path.suffix not in {".pyc", ".pyo"}
    }
    if expected != actual:
        return False
    return all(
        expected_bytes(relative, source, settings) == (destination / relative).read_bytes()
        for relative, source in sources.items()
    )


def installed_versions(extensions_dir: Path) -> list[Path]:
    if not extensions_dir.is_dir():
        return []
    patterns = (f"{extension_identity()}-*", *LEGACY_EXTENSION_PATTERNS)
    return sorted({path for pattern in patterns for path in extensions_dir.glob(pattern)})


def remove_legacy_extensions(extensions_dir: Path | None = None, *, check=False) -> bool:
    root = Path(extensions_dir) if extensions_dir is not None else default_extensions_dir()
    stale = sorted({path for pattern in LEGACY_EXTENSION_PATTERNS for path in root.glob(pattern)})
    registry = root / "extensions.json"
    entries = json.loads(registry.read_text(encoding="utf-8")) if registry.exists() else []
    kept = [entry for entry in entries if entry.get("identifier", {}).get("id", "").lower()
            != "jfwooten4.scm-toolkit-workspace-search"]
    changed = bool(stale) or kept != entries
    if check:
        return changed
    if kept != entries:
        # Keep the current extension and all unrelated registrations intact.
        registry.write_text(json.dumps(kept) + "\n")
    for old in stale:
        if old.is_symlink():
            old.unlink()
        elif old.exists():
            shutil.rmtree(old)
    return changed


def sync_extension(
    *,
    remove: bool = False,
    check: bool = False,
    extensions_dir: Path | None = None,
    settings: dict[str, object] | None = None,
) -> bool:
    root = Path(extensions_dir) if extensions_dir is not None else default_extensions_dir()
    destination = extension_destination(root)
    stale = [path for path in installed_versions(root) if path != destination]
    legacy_changed = remove_legacy_extensions(root, check=check)

    if remove:
        targets = [path for path in installed_versions(root) if path.exists()]
        if check:
            return legacy_changed or bool(targets)
        for target in targets:
            if target.is_symlink():
                target.unlink()
            else:
                shutil.rmtree(target)
        return legacy_changed or bool(targets)

    settings = load_settings() if settings is None else settings
    changed = legacy_changed or bool(stale) or not destination_matches(destination, settings=settings)
    if check or not changed:
        return changed

    root.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        # An automatic repair can be running from the installed extension.
        # Keep its directory available to every open extension host.
        lock = root / f".{destination.name}.lock"
        with os.fdopen(file_lock.open_file(lock, os.O_RDWR | os.O_CREAT), "r+b") as handle:
            file_lock.flock(handle, file_lock.LOCK_EX)
            if destination_matches(destination, settings=settings) and not stale:
                return legacy_changed
            return install_extension(destination, stale, settings, in_place=True)
    return install_extension(destination, stale, settings, in_place=False)


def install_extension(destination, stale, settings, *, in_place):
    root = destination.parent
    for old in stale:
        if old.is_symlink():
            old.unlink()
        elif old.exists():
            shutil.rmtree(old)
    temp = root / f".{destination.name}.tmp"
    if temp.exists():
        shutil.rmtree(temp)
    # Build from the exact managed inventory. Copying the entire source tree
    # would reintroduce ignored editor caches and temporary files.
    temp.mkdir()
    sources = source_files()
    for relative, source in sources.items():
        if relative.parent != Path("."):
            (temp / relative.parent).mkdir(parents=True, exist_ok=True)
        if relative in (Path("package.json"), Path("build-revision.json"), Path("codex-customizations/scripts/build-revision.json")):
            (temp / relative).write_bytes(expected_bytes(relative, source, settings))
        else:
            shutil.copy2(source, temp / relative)
    if in_place and destination.is_dir() and not destination.is_symlink():
        for relative in sources:
            target = destination / relative
            staged = temp / relative
            if target.is_file() and target.read_bytes() == staged.read_bytes():
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            staged.replace(target)
        for target in destination.rglob("*"):
            relative = target.relative_to(destination)
            if (target.is_file() and relative not in sources
                    and "__pycache__" not in relative.parts and target.suffix not in {".pyc", ".pyo"}):
                target.unlink()
        shutil.rmtree(temp)
        return True
    if destination.exists():
        if destination.is_symlink():
            destination.unlink()
        else:
            shutil.rmtree(destination)
    temp.rename(destination)
    return True


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--uninstall", action="store_true", help="Remove Workspace Search")
    parser.add_argument("--check", action="store_true", help="Check whether installation would change anything")
    parser.add_argument("--extensions-dir", type=Path, help="Override the VS Code extensions directory")
    args = parser.parse_args()

    settings = load_settings()
    changed = sync_extension(
        remove=args.uninstall,
        check=args.check,
        extensions_dir=args.extensions_dir,
        settings=settings,
    )
    if args.check:
        print("Workspace Search needs an update." if changed else "Workspace Search is up to date.")
        return
    if args.uninstall:
        print("Removed Workspace Search." if changed else "Workspace Search was not installed.")
        return
    destination = extension_destination(args.extensions_dir)
    print(f"Installed Workspace Search to {destination}.")
    if settings["workspaceSearchActivityBar"]:
        print(
            "Reload or restart Visual Studio Code, then open "
            f'{settings["workspaceSearchLabel"]} from the Activity Bar.'
        )
    else:
        print("Reload or restart Visual Studio Code, then open Workspace Search in Source Control.")


if __name__ == "__main__":
    main()
