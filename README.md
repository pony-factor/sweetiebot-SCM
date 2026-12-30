# Sweetiebot SCM

Sweetiebot extends **Visual Studio Code on macOS and Windows** with Source Control controls, managed Git worktrees, local Ollama features, semantic workspace search, and GitHub pull-request workflows. It builds around the installed VS Code Git extension rather than replacing Git.

**Start with the Sweetiebot Settings gear beside the Source Control message field.**

VS Code settings now use the `sweetiebot.*` prefix instead of `scmToolkit.*`. At extension startup, explicitly saved legacy user, workspace, and resource-scoped preferences are copied only where the corresponding new setting is not already configured. Original values are retained for older installations. Legacy `scmToolkit.*` command aliases remain available for existing keybindings. Settings are organized by feature and save automatically. The old list of dozens of `git config --global` commands is no longer the recommended configuration path.

## Artwork

The bulk-merge completion page displays the full cannon illustration by [Cerberus (@fcolumnare)](https://x.com/fcolumnare/status/1952740544443998252) as its window background. The bundled image is `assets/imgs/bulk-merge-cannon.jpeg`; other source credits are documented in [assets/imgs/README.md](assets/imgs/README.md). Third-party artwork is excluded from this repository's AGPL-3.0 license, and inclusion does not imply the artist granted a license.

## Windows installation

Install Git for Windows, Python 3.10 or newer, and desktop VS Code. Make sure `git`, `python`, and `code` are on PATH. Close VS Code before applying the patches. Double-click `scripts/install.cmd` or run these commands from PowerShell in the checkout.

```powershell
python scripts/install.py --check
python scripts/install.py
```

The installer uses the VS Code installation selected by `code.cmd`. For a different installation, pass `--app` with the directory containing `Code.exe`. Restart VS Code and open Source Control. Automatic Codex patching targets the registered stable release. Keep VS Code's Git executable set to Git for Windows. Sweetiebot runs its Python wrapper through Python on Windows.

Windows uses the shared Ollama queue, including model prewarming, cancellation, memory admission, and residency reporting. Enable local-only Ollama with `OLLAMA_NO_CLOUD=1`. The model picker is at `~/.local/bin/scm-toolkit-models.pyw` and requires Python's Tk support. Windows uses Ollama for local inference. Core ML and the Apple Neural Engine require Apple hardware.

Windows Task Scheduler handles background commit recovery and optional repository sync. GitHub App keys use Windows Data Protection for the signed-in account. Workspace Search and sensitive-content scanning use Windows OCR for PDF pages and images. OCR requires a Windows recognition language. The isolated Brave profile uses a separate sign-in and a snapshot of the checkout.

Run `python scripts/install.py --uninstall` with VS Code closed to remove the installation.

Sweetiebot-owned Windows application data lives under `%LOCALAPPDATA%\Sweetiebot`, including commit instructions, branch-name history, squash receipts, private artwork, caches, and `Logs\sweetiebot.log`. For an existing installation with legacy files, fully quit VS Code and run `scripts/install.cmd` from outside VS Code once; the installer migrates recognized files and rotated logs without overwriting existing data. See [Windows storage migration](docs/installation-and-repair.md#windows-storage-migration). Git and VS Code continue to own their native settings.

### Optional Swift development on Windows

Swift runs natively on Windows; WSL is not required. Sweetiebot itself does not require Swift on Windows, but developers working on portable Swift code can install the toolchain. Enable Developer Mode in Windows Settings, then install the required Visual Studio C++ tools and Windows SDK, followed by Swift, from PowerShell:

```powershell
winget install --id Microsoft.VisualStudio.2022.Community --exact --force --custom "--add Microsoft.VisualStudio.Component.Windows11SDK.22621 --add Microsoft.VisualStudio.Component.VC.Tools.x86.x64 --add Microsoft.VisualStudio.Component.VC.Tools.ARM64" --source winget
winget install --id Swift.Toolchain -e --source winget
```

If Visual Studio is already installed, use its installer to add any missing components instead. Restart VS Code, install the official Swift extension, and verify the toolchain in a new terminal with `swift --version`. See the [Swift Windows installation guide](https://www.swift.org/install/windows/) for current requirements. Apple-specific components, including Sweetiebot's Core ML bridge and macOS installer app, still require macOS.

## Docs
> [!IMPORTANT]
> Sweetiebot patches installed VS Code workbench files and certain supported extensions. VS Code updates may replace patches, unsupported versions may be refused, and VS Code can show an installation-integrity warning. Review changes before installing, and only trust repositories and workspace roots you control.

Browse the [documentation index](docs/index.md) for installation, settings, commits, worktrees, PR workflows, Workspace Search, Codex/UI, troubleshooting, and development. The [functionality audit](docs/development/functionality-audit.md) links implemented behavior to source and tests and distinguishes code inspection from live macOS verification.

## Experimental Codex Chats

Enable `sweetiebot.experimentalCodexSidebar` in VS Code's user settings to show the separate CelestAI activity-bar pane. It remains off by default and does not replace the official Codex extension. Use a trusted local window with one workspace folder and an authenticated Codex CLI on the extension host's PATH.

Start or resume workspace conversations, stream a safe Markdown subset, inspect tool activity, choose a model and effort from the server catalog, attach bounded text/image files from the workspace, and cancel turns. Recorded workspace file references open in native editors; file-change controls request native Git diffs, and the aggregated turn patch opens in a native diff-language document. New sessions remain read-only. To enable workspace writes and one-time command/file approvals, the effective Codex configuration and managed requirements must permit workspace-write/on-request, and you must explicitly confirm the per-chat permission control. The policy is rechecked before each write-enabled turn; network and additional permission grants are not accepted by this prototype. Approval may run a command outside the sandbox, so review the native prompt. Changes, Commit…, and Settings use existing Sweetiebot workflows.

Authentication stays with the installed Codex CLI: the pane checks account availability without requesting tokens or altering sign-in. Account-change notifications disconnect experimental sessions, clear their in-memory transcripts and attachments, and revoke write opt-ins. Use the **Official Codex** button for fallback instructions and access to the experimental setting; the native Activity Bar pane remains available, and no conversations are transferred automatically.

The prototype does not provide full parity. Recent history and catalog loading are bounded; approvals, attachment transport, CLI protocol behavior, and native VS Code integration need live verification. No external SDK dependency is introduced. See [Codex and interface](docs/codex/interface.md) for the checklist and limitations.

## Installation

### Local inference and privacy

Sweetiebot's native AI features are local-only: automatic and manual commit-title generation, draft-title and filename spellchecking, manual text spellchecking, post-commit Markdown spellchecking, workspace embeddings and chat, and sensitive-content classification. Prompts, source text, diffs, embeddings, and inference responses are not sent to external model providers by these workflows. The local inference transports reject unverified or remote Ollama models; there is no automatic cloud inference fallback. Sweetiebot-managed Ollama startup always sets `OLLAMA_NO_CLOUD=1`, overriding inherited settings. Before transmitting model inputs, native Ollama inference and post-commit Markdown spellchecking require affirmative evidence that cloud features are disabled in the running daemon. If the daemon reports cloud enabled, its status is unavailable, or the model is unverified, inference fails closed. For an externally managed Ollama service, set `OLLAMA_NO_CLOUD=1` in its service environment and restart it yourself; Sweetiebot does not stop an existing server.

GitHub fetches, pushes, PR creation, comments, and merges are deliberately online. Explicit ChatGPT/Codex workflows are separate external services and are not covered by the native inference guarantee. Locally generated text can be published by an authorized GitHub action. The local-only guarantee assumes trusted installed Ollama, Core ML, and Inkwell components; it is not an operating-system network sandbox.

## Requirements

- macOS with a supported Visual Studio Code application bundle.
- Python 3 and Git.
- macOS permission to modify VS Code's application files.
- Optional: [Ollama](https://ollama.com/) for local commit titles, spellchecking, and semantic workspace search. Exact search can work without embeddings.
- Optional: [CoreML-LLM bridge](native/coreml-llm-bridge/README.md) for Apple Neural Engine commit-title inference. It replaces Ollama for commit titles only when explicitly selected; spellchecking and semantic Workspace Search still use Ollama.
- Optional: authenticated GitHub CLI and local [Kefania](https://github.com/pony-factor/kefania) for bot-published PRs, [gh-stack](https://github.com/github/gh-stack) for native stacked PRs, and GnuPG for signing-key import.

Clone this repository, then double-click **`scripts/install.command`**:

```sh
git clone https://github.com/pony-factor/sweetiebot-SCM.git
cd sweetiebot-SCM
```

The launcher builds and opens a locally signed **Sweetiebot Installer.app** from the checkout. The generated app is ignored by Git. Restart or reload VS Code after initial installation.

The direct Python path is also available:

```sh
# Validate compatibility without applying patches:
python3 scripts/install.py --check

# Install from source:
python3 scripts/install.py

# Inspect settings before installing:
python3 scripts/install.py --configure
```

To target a different app bundle, use `--app "/path/to/Visual Studio Code.app"`. Running directly from a terminal uses that process's macOS permissions instead of the signed installer app's permissions. If the write is blocked, check **System Settings → Privacy & Security → App Management**.

The locally built installer expects the **Sweetiebot Installer Local Signing** Keychain certificate. On another Mac, create the corresponding Code Signing certificate or specify an existing identity with the build script's `--signing-identity` option. Signing keys remain in Keychain, not in the generated app.

### Updates and repair

After the initial bootstrap is installed, the companion extension can restore compatible patches after VS Code or extension updates without rebuilding the installer app. **Initialization → Automatically update Sweetiebot and restore patches** controls automatic repair and update checks. Some live workbench components update without a window reload; other patches and first-time installation still require a reload.

Look in **Output → Sweetiebot app repair** for skipped patches, update failures, and reload details. Unsupported upstream versions are guarded rather than patched indiscriminately. A currently installed version that predates automatic repair may need the installer once.

## Settings

In VS Code, open Source Control and click the **gear at the right end of the commit-message row**. The local Sweetiebot Settings page opens in the Integrated Browser. Repeated clicks focus the same tab. Changes are saved as you make them; the page displays their status.

You can also open that local configurator from a checkout without installing the patch:

```sh
python3 scripts/settings/configure.py
```

The settings server listens on a local authenticated loopback address; it does not transmit your settings to an external configuration service.

To connect your GitHub account to Kefania or access its advanced setup, open **Settings → GitHub & Pull Requests → Apps → Open Kefania setup**. Sweetiebot starts or reuses Kefania's local service and opens the page directly, so you do not need to run `npm run setup:web` or type a localhost address. Saved macOS Keychain credentials are reused; no new authorization is performed unless you select Connect or Reconnect.

| Settings section | What you can configure |
| --- | --- |
| **Message bar** | Branch selector, message-bar layout, commit and co-author hotkeys, labels, publish and push controls |
| **Source control** | Button style, sync counts and arrows, branch cleanup, auto-pull, working-file opening, whitespace normalization |
| **Branch names** | Enable/disable built-in name packs, custom names, imported JSON packs |
| **Commits** | Temporary commit title prefix and local commit workflow controls |
| **Local Inference** | Shared service and memory settings, independent commit, spellcheck, search, PR review, and sensitive-scan models |
| **AI** | Commit-instruction customization, AI commit titles, generation budgets, descriptions and emoji priorities |
| **Spellchecker** | Draft-title corrections, Markdown spellcheck, protected vocabulary, line breaks |
| **Search** | Workspace Search appearance, modes, limits, exclusions |
| **Pull requests**, **Kefania**, **Lindsey**, **GitHub** | PR drafting, merge dashboard, review and refresh preferences |
| **Codex**, **Browser**, **Window**, **Initialization** | Codex adjustments, Integrated Browser, title-bar controls, startup, updates |

Git-backed preferences are stored under `[sweetiebot]` in the user's `~/.gitconfig`; VS Code-specific preferences are saved to VS Code User Settings. The configuration page handles both.

Individual command-line overrides remain supported for scripting:

```sh
git config --global sweetiebot.horizontal-branch-selector true
git config --global sweetiebot.ai-commit-model qwen2.5-coder:7b
```

Use the live Settings page for the complete option list, defaults, and descriptions rather than relying on hardcoded examples in this README. Manual changes affecting the installed workbench may require another `python3 scripts/install.py` and a VS Code reload.

### Folder and Markdown icon color

Folder and Markdown icons inherit the active VS Code file icon theme by default. To apply a tint, open **Magic Settings → Window → Folder and Markdown icon color**, use the picker or enter a hex color, then select **Rebuild app** and reload VS Code. Choose **Use theme** to restore the theme colors on the next rebuild. The selected theme supplies the icon shapes.

## Source Control and committing

Sweetiebot retains VS Code's native commit and Git actions while adding optional controls beside the commit message: a branch selector, branch creation and cleanup, a push checkbox, inline-completion toggle, configurable labels and button appearance, and a Codex co-author action.

**Commit hotkeys are initially unbound.** Under **Message bar**, use **Change** or **Reset** for each independent shortcut:

- **Sweetiebot: Commit (Same as Source Control Button)** runs the regular Source Control commit action, including when a message has already been entered.
- **Sweetiebot: Commit with Codex Co-author** runs the same action as the attributed commit button.

The two hotkeys must be distinct. VS Code and macOS can reserve shortcuts before Sweetiebot receives them.

### AI messages and commit safety

With **AI commit titles** enabled, a blank commit message can be generated by a model hosted by local Ollama from the staged diff. An entered message is not replaced by the commit operation itself. The optional draft-title spellchecker runs separately. You can choose normal and low-memory models and adjust attempts and timeouts in **Commits**.

The Git wrapper is installed as `~/.local/bin/scm-toolkit-git`. If setting `git.path` manually, use its absolute path from the installer output; VS Code does not expand `~` in the setting. Reload VS Code after changing the Git executable.

Commit instructions are read from `%LOCALAPPDATA%\Sweetiebot\commit-instructions.md` on Windows and `~/.config/sweetiebot/commit-instructions.md` elsewhere; the shared starter lives at `assets/commit-instructions.md`. They guide the title style without changing what was actually staged. The model can generate descriptions on the default branch; detailed descriptions on other branches are a separate opt-in setting.

**Commit and Commit & Push save locally before title generation.** Sweetiebot uses a temporary title for blank messages, finalizes titles in order, and pushes only after finalization when requested. A macOS login agent or a Windows scheduled task can recover unfinished work while VS Code is closed if the computer is awake and the user remains logged in. Use the recorded recovery information before modifying a branch with unresolved placeholder jobs. Recovery safeguards also cover unfinished legacy jobs.

Git hooks, GPG signing, staged/unstaged selection, and remote branch rules still apply. A preflight checks GitHub size limits for automatically generated commits. An oversized individual file requires explicit action; GitHub's diff-view limits are warnings rather than evidence that a commit is safe to split. **Normalize staged whitespace** controls eligible added-line trailing whitespace and final newlines independently of title generation.

The optional Codex co-author action adds the configured `Co-authored-by` trailer after a blank line without changing the primary author. **Local commit messages from Codex text** can use a read-only current-conversation snapshot alongside the staged diff to inform a blank attributed message. Codex is not prompted or interrupted by that operation.

### Spellchecking

Spellcheck features have independent controls:

- **Draft commit-title correction** can suggest conservative spelling/grammar changes after an idle delay, with a preview or automatic handling.
- **Sweetiebot: Spellcheck Filenames** previews name corrections from the Command Palette or a file context menu; it does not stage or commit a rename automatically.
- **Case-only filename renames** appear in a separate Source Control group even when Git ignores capitalization changes. Select the entry and confirm **Stage rename** to record the exact new spelling in Git; scanning never changes the index, and ambiguous names are skipped. The `sweetiebot.caseOnlyRenameDetection` setting defaults to `true`; turn it off in Magic Settings globally or set `"sweetiebot.caseOnlyRenameDetection": false` in a repository's `.vscode/settings.json` to opt out there. The group disappears when disabled and returns when enabled.
- **Post-commit Markdown spellcheck** is **off by default**. When enabled, it proposes changed Markdown prose as unstaged edits for review in **Spellchecks Performed**. Keep or discard reviewed changes before a follow-up commit.
- **Spellcheck Only** reviews text using the configured local spellcheck model and previews the result in an editor. It never opens ChatGPT or uses a ChatGPT Project.

**Sweetiebot: Suggest Commit Title Locally** previews a suggested title from a bounded staged diff using the configured local commit model. It fills the Source Control message box only after approval, without committing. ChatGPT Project settings do not affect native inference.

To keep post-commit Markdown spellcheck enabled globally while disabling it in one repository, add to that repository's `.vscode/settings.json`:

```json
{
  "sweetiebot.postCommitSpellcheck": false
}
```

This repository-level override does not turn off the manual Spellcheck Only action, filename spelling suggestions, or draft-title correction. Protected code, URLs, formatting, and model mistakes still warrant human review.

## Branches and managed workspaces

The branch box can open a horizontal popup or the native VS Code branch picker. **Branch names** manages the built-in pony and other name packs, disabled packs, imported packs, and custom names without editing a JSON catalog by hand.

Sweetiebot uses **linked Git worktrees** for topic branches, not a separate clone for every topic. Managed workspace metadata and worktrees are kept under:

```text
~/Library/Application Support/Sweetiebot/Workspaces/
```

Creating a topic branch can open it in a separate managed worktree while keeping the same saved VS Code workspace identity. The original checkout and shared main worktree use one Git history; a terminal command still works on the terminal's current checkout. Staged and unstaged changes are not silently discarded during workspace handoffs.

The title-bar **new workspace window** control opens another saved window for the repository. **Compact window** toggles between a 640 × 640 square layout and a centered window covering 75% of the current display's available width and height. Dedicated PR drafting and repair windows start compact; new Lindsey **Bulk Merge** session windows open directly at the expanded 75% size. The originating repository window is unaffected.

### Workspace Trust

VS Code can initially open managed workspaces in **Restricted Mode**. Sweetiebot offers a native prompt to trust a parent directory; this would also trust repositories subsequently placed below that parent. Approve it only when all children are trusted. Sweetiebot does not override VS Code Workspace Trust. **Configure Independent Workspace Trust** can reopen the guide; `sweetiebot.promptForIndependentWorkspaceTrust` controls the first-run prompt.

### Sync and cleanup

**Automatically pull clean branches** uses guarded fast-forward behavior when possible, without silently merging divergent history. **Sync recent repositories every 15 minutes** is a separate opt-in background job for eligible clean main checkouts; it skips unpublished edits and divergent branches.

Automatic merged-branch and managed-workspace cleanup are independent settings. Cleanup requires an eligible clean worktree and verified merge evidence; dirty workspaces, unknown files, or other active references prevent deletion. It does not scan arbitrary user directories for removal. Inspect **Output → Sweetiebot Workspace Cleanup** for the recorded result. Do not manually delete registered Git worktrees without using Git's worktree commands.

### Native branch stacks

The layers action creates a stacked branch from the current topic branch, whereas the ordinary new-branch action starts from the configured default branch when possible. Native stack operations use GitHub's `gh-stack` extension. Creating a branch does not itself publish a PR; a child PR should retain its actual parent branch as the intended base. Publish the parent first if it does not exist and verify the native stack membership before attempting a stack merge.

## GitHub pull requests

### Draft and publish with Kefania

Sweetiebot's New PR button starts a dedicated **Pull Request workspace** and a ChatGPT research/drafting session. Local **Kefania** supplies the published branch diff, verified head/base information, and the bot publication flow. Review the proposed title and body; the confirmation link hands them back to Kefania for publication as **codex-pony** after rechecking the head. Opening the chat alone does not publish a PR.

The GitHub App, GitHub CLI, local Kefania service, VS Code, and ChatGPT account can have distinct permissions and sessions. A local service can be registered as `codex-drafter`; no public Kefania domain is required for that workflow. See [separate GitHub App identities](docs/github/distinct-apps.md) for setup and keep secrets in an appropriate credential store, never in repository files.

A **ChatGPT project for PR and pony research** is optional. When a branch name identifies a pony, local pony info or independent research can open separately without inserting character notes into the PR description. Keep the dedicated PR workspace open until the session completes.

Newly researched Kafania pony profiles are published as isolated, one-file commits on its tracked `main` branch. The shared detached Sweetiebot worker journals pending publication and retries after failures, including after VS Code restarts while the Mac user session is active. Existing profiles are not rewritten; unrelated staged files and unpushed commits remain untouched. Rejected pushes and divergent histories require manual recovery, never a force-push.

### Review, conflict resolution, and merge with Lindsey

Sweetiebot's **Lindsey** integration provides individual and bulk PR review/merge surfaces, a progress dashboard, and an activity timeline. **Settings → Pull requests → Squash co-author separator** selects the default ten-underscore divider (`__________`), the conventional nine-hyphen divider (`---------`), or **None** (a standard blank line before Git trailers). The GitHub Pull Requests view can show a quick squash-merge control; **Merge All** and selected bulk operations launch a dedicated ChatGPT workspace. Selecting PRs or submitting merge requests is not itself a completed merge.

A safe merge must recheck the **actual PR head SHA, intended base branch, checks, protection rules, attribution, and stack relationships**. Compatible conflicts can be resolved on the PR branch. If a design decision cannot be resolved without the maintainer, leave that PR open and continue only with independent eligible work. Never assume that every PR targets `main` or that a head/base chain is registered as a native stack. Check the dashboard and GitHub for a verified result before cleanup.

Refresh intervals, rate-limit cooldowns, review summary behavior, and timeline display are configurable in **GitHub** and **Lindsey** settings.

## Workspace Search

Sweetiebot also provides **Workspace Search**. It normally appears inside Source Control; **Search → Standalone Activity Bar** moves it to its own container. The search label, placeholder, ranking mode, indexed-file limits, exclusions, and local models are configurable.

**Hybrid**, **Semantic**, and **Exact** are separate ranking modes. Semantic matching uses a locally available Ollama embedding model; exact term/path matching can work without it. Install the documented default embedding model if needed:

```sh
ollama pull qwen3-embedding:0.6b
```

**Ask Ollama** is optional and uses a separate local chat model. Workspace Search indexes eligible local text/code and supported document text, skips common generated and Git metadata paths, and incrementally refreshes changed content. The search scope can include other local repositories under `~/GitHub` as well as the active workspace. Search results can open matching passages and copy repository-relative Markdown links.

Workspace Search is a **local file index**, not a complete historical archive of every ChatGPT conversation, PDF, commit, or external source. It does not upload your workspace to GitHub for search. See [Workspace Search details](docs/workspace-search.md) and [EFS attribution](efs/THIRD_PARTY_NOTICES.md).

## Codex, browser, and window controls

### Flawless-GPT cannon in Codex

**Codex → Time → Show cannon** (off by default) enables Flawless-GPT’s cannon and minute counter beside active **Working for** and completed **Worked for** durations in the Codex sidebar. Precise elapsed times remain available, and the cannon takes priority over the Hide chat timestamps activity-label substitution.

```sh
git config --global sweetiebot.codex-show-cannon true
python3 scripts/install.py --codex-only
```

The installer pins and validates the original Flawless-GPT [duration JavaScript](https://github.com/pony-factor/flawless-GPT/blob/bb98089c648709ea18ceae6b6c6dad843bd93a57/js/chat/worked-duration.js), [stylesheet](https://github.com/pony-factor/flawless-GPT/blob/bb98089c648709ea18ceae6b6c6dad843bd93a57/css/worked-duration.css), and [cannon image](https://github.com/pony-factor/flawless-GPT/blob/bb98089c648709ea18ceae6b6c6dad843bd93a57/artwork/searching-complete.png). Resources are cached under `%LOCALAPPDATA%\Sweetiebot\Cache\flawless-cannon` on Windows or `~/.cache/sweetiebot/flawless-cannon/` elsewhere for offline repair. A pinned local checkout may be set with `SCM_TOOLKIT_FLAWLESS_SOURCE_DIR`. If unavailable, installation skips only the optional cannon.


Sweetiebot also has settings for supported Codex composer controls, usage-limit displays, promotion cards, dictation visibility, sidebar labels, and **Keep awake while Codex works**. **Codex → Customization → Pegasus wing Send icon** replaces the Send arrow with a white-outline SVG wing by default. Its color follows the VS Code theme or the existing **Send button icon** override; Queue and Stop keep their native appearance. Disable it to restore the arrow. Other controls affect Integrated Browser blank-tab URLs, browser tab handling, window labels, notifications, and title-bar buttons. Availability depends on the installed VS Code/Codex build and whether the corresponding patch anchors are supported.

**Magic Settings → Codex → Codex panel artwork** adds a local decorative image to the empty new-chat panel on supported Codex builds. Choose a PNG, JPEG, GIF, or WebP up to 2 MiB, then explicitly **Rebuild app** and reload Codex. The image stays in private local app data; it is not the rate-limit sticker, coauthor button, sidebar icon or label. Artwork disappears when the composer contains a draft and does not appear in existing conversations. Choose **Use native panel**, rebuild, and reload to remove it. If the current Codex build changes the required panel or composer landmarks, the native panel stays unchanged.

Prefer the live settings page for the current option names and defaults rather than old release-specific instructions.

## Troubleshooting

| Symptom | First checks |
| --- | --- |
| Customizations disappeared after an update | **Output → Sweetiebot app repair**; app version, supported patch anchors, permissions; `python3 scripts/install.py --check` |
| Commit title/model failure | Ollama running locally, selected model installed, available memory; `%LOCALAPPDATA%\Sweetiebot\Logs\sweetiebot.log` (Windows) or `~/Library/Logs/Sweetiebot/sweetiebot.log` (macOS) |
| Git command fails with `No module named 'toolkit_settings'` (sometimes through `git-auto-title`) | Update the source checkout and rerun `bash scripts/install.command`. The installer restores the wrapper's sibling Python dependencies and migrates the legacy `git-auto-title` executable to the canonical wrapper. Avoid bypassing the wrapper for commits, pushes, or branch changes while background jobs may be unfinished. |
| Pending background commit or push | Read the queued job's status; avoid amending, resetting, or forcing a push while title finalization is pending |
| New PR button cannot publish | Published branch and unchanged head SHA, local Kefania service, GitHub App/CLI access, active PR workspace |
| Merge action is unavailable | Live head/base, merge conflicts, status checks, rulesets, attribution requirements, and stacked dependencies |
| Workspace Search is incomplete | Selected search scope, indexing exclusions/limits, local embedding model, and Search settings |

The shared local inference scheduler accepts at most 64 pending requests per OS account, independently of active requests. Eight pending slots are reserved for interactive work; normal and background requests share the remaining capacity. When admission is full, callers receive a retryable queue-full error instead of growing the queue or automatically replaying work. Cancelled, timed-out, and abandoned tickets free capacity. Update all installed helpers to enforce this bound across clients.

Most model inference stays on local Ollama. Operational diagnostics are designed to avoid logging raw staged diffs, prompts, and model responses. If you need to remove the toolkit, use the supported installer/uninstall workflow for the version you installed; do not blindly delete linked worktrees or their Git metadata.

## Development

| Path | Purpose |
| --- | --- |
| [`scripts/`](scripts/README.md) | Installer, configurator, branch names, local Git/AI helpers, CI tooling |
| [`extension/`](extension/README.md) | Sweetiebot companion extension, including commits, GitHub, branches, UI, and search |
| [`components/`](components/README.md) | Independent SCM and Codex interfaces |
| `assets/workbench/` | Injected workbench JavaScript and CSS |
| `assets/codex/` | Supported Codex patch components |
| `assets/imgs/` | Bundled images and attribution |
| `tests/` | Python and JavaScript tests |
| `scripts/ci/` | Test runner and test-file ownership inventory |

Useful repository checks:

```sh
python3 scripts/ci/test-runner.py verify
PYTHONPATH=scripts python3 -m unittest discover -s tests -t . -p '*.py'
python3 scripts/install.py --check
```

The installer compatibility check needs a supported desktop VS Code installation; it is not a portable CI test on Linux. Refer to [the scripts guide](scripts/README.md) and current workflows for further test commands.

The settings definitions live in `scripts/settings/ui.py` with persisted Git settings in `scripts/settings/store.py`. Keep this README focused on installation, navigation, and everyday behavior. Git history retains the old, release-by-release implementation details without presenting them as current user instructions.
