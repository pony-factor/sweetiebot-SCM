# Sweetiebot scripts

Run commands from the repository root unless a command explicitly says otherwise.
On Windows, double-click [install.cmd](install.cmd) or run `python scripts/install.py` from the checkout. The launcher accepts the same options as the Python installer.

The macOS installer launcher is [`install.command`](install.command), which can be
double-clicked on macOS or run with `bash scripts/install.command`. It builds
`Sweetiebot Installer.app` in the **repository root**, using the canonical source.

## Installation, updates, and configuration

- `install.command`: signed installer app launcher.
- `installation/build-app.py`: build and sign the local macOS installer app.
- `install.py`: direct VS Code/Codex installer and patch validator.
- `repair.py`, `update.py`: automatic repair and source updates.
- `settings/configure.py`, `settings/ui.py`, `settings/store.py`: settings UI and persistence.
- `installation/local-setup.py`: local workspace/setup helpers.

## Commits, branches, and Git

- `commits/ai.py`, `commits/background.py`, `commits/async.py`: commit wrappers and durable finalization.
- `inference/manager.py`, `inference/ipc.py`: shared local inference routing and the private account-wide manager socket.
- `diagnostics/unified-memory.py`: sample peak system-wide unified-memory use during a local workload on Apple Silicon.
- `commits/local-codex.py`, `commits/post-spellcheck.py`, `commits/hotkey.py`: co-author commits, spellchecking, and shortcuts.
- `diagnostics/commit-dashboard.py`, `diagnostics/runtime.py`: operational diagnostics.
- `branches/names.py`, `branches/name-packs.json`: branch-name selection and character packs.
- `branches/cloud-repo-sync.py`, `branches/merged.py`, `branches/prune-merged.py`: synchronization and branch maintenance.

## Codex and UI integrations

- `codex/colors.py`, `codex/composer.py`, `codex/context.py`, `codex/drafts.py`: Codex appearance, composer, context, and drafts.
- `codex/image-drop.py`, `codex/keep-awake.py`, `codex/label.py`: Codex attachments, wake behavior, and labels.
- `codex/recent-chats.py`, `codex/startup.py`, `codex/usage.py`: recent conversations, startup, and usage indicators.
- `models/picker.py`, `message-bar/runtime.py`, `message-bar/configurator.py`: picker and message-bar controls.
- `search/workspace.py`, `ollama/concurrency.py`: local search and Ollama integration.

## Local inference and models

- `inference/`: manager, IPC, request schema, runner identities, and Core ML adapter.
- `models/`: aliases, picker, residency, and keep-alive defaults.
- `ollama/`: scheduler and concurrency controls.
- `diagnostics/`: cold-start and unified-memory benchmarks.

## Sensitive content protection

- `sensitive/audit.py`, `sensitive/scan.py`, `sensitive/commit-scan.py`, `sensitive/push-protection.py`: audit, scanning, and publication checks.
- `sensitive/cache.py`, `sensitive/context.py`, `sensitive/media.py`, `sensitive/media.swift`, `sensitive/local.py`: detection support.
- `sensitive/policy.py`, `sensitive/policy-settings.py`, `sensitive/bip39-english.json`: policies and resources.

## Pull requests and CI

- `github/apps.py`, `github/apps-ui.py`, `github/bot-avatars.py`: GitHub App integration and avatar rendering.
- `github/pr.py`, `github/pr-reactions.py`, `github/browser-pr.py`: GitHub PR integration.
- `ci/test-runner.py`: CI inventory validation and suite execution.
- `ci/test-groups.json`: exclusive test-suite assignments and syntax checks.

All implementation families use responsibility-based subdirectories without redundant filename prefixes. The import alias resolver and packaging mappings preserve established flat Python module names and installed extension paths. The repair bundle retains the grouped source layout. The stable installer/update/repair entry points and Python import bootstrap remain at the root. The three small compatibility entry points for browser PR, extension assets, and workspace search keep older installed updaters able to verify and load the grouped release; implementations are in the subdirectories. CI-specific files are grouped under `ci/`.

Run inventory verification with:

```sh
python3 scripts/ci/test-runner.py verify
```
