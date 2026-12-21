# Settings reference

Open **Source Control → gear at the right of the commit message** for **Sweetiebot Settings / Magic Settings**. Changes auto-save. `python3 scripts/settings/configure.py` can open the configurator from a checkout. Git-backed preferences are under `sweetiebot.*` in `~/.gitconfig`; installation, repair, and saving settings migrate legacy `scm-toolkit.*` keys automatically (existing canonical values win). Sweetiebot's controls live in Magic Settings rather than the native VS Code Settings editor. The underlying `sweetiebot.*` settings remain registered for runtime defaults, existing saved values, and resource-level JSON overrides. Generated session flags remain internal. The [manifest](../extension/package.json), [configurator](../scripts/settings/ui.py), and [settings store](../scripts/settings/store.py) define current options.

Open **AI & Spellcheck → Local Inference** to find the shared service and memory controls alongside independent feature model pickers. Feature-specific behavior and account authorization remain on their original pages. The shared Ollama endpoint is fixed at `http://127.0.0.1:11434` and is shown as information, not an editable server setting. The separate model-picker installer toggle is no longer offered in Magic Settings; the existing optional CLI helper and its saved Git preference remain compatible. Saving Magic Settings does not overwrite either retired preference. See [worker retirement](installation-and-repair.md#retiring-the-dedicated-ollama-worker) for safe migration of older installations.

Model selections remain feature-specific when the inference service changes. Migration retains the normal and low-memory commit models, Core ML backend preferences, spellcheck and review models, search embedding and chat models, and sensitive-content model selections. Explicit canonical settings take precedence over legacy settings. An explicitly blank optional model remains blank; sharing a service does not require sharing a model.

### Startup prewarming

In the running app, open Local Inference → Startup prewarming to select up to
three exact installed local Ollama generation model tags (one per line, in
order). An empty list disables startup prewarming. Magic Settings saves the
application-level `sweetiebot.prewarmModels` array; repository or workspace
settings cannot opt in. Changes apply on subsequent trusted-window startup,
not immediately on save. See [model residency](inference/model-residency.md#optional-startup-prewarming)
for the scheduler's memory and activity safeguards. Use the running app's
Magic Settings or the application-level VS Code user setting to activate this
preference; a standalone Git settings mirror does not enable prewarming.

### Shared inference concurrency

The account-wide inference scheduler defaults to four active requests. To configure a different global ceiling (1–64), write the integer to the private `max-active` file in `~/Library/Application Support/Sweetiebot/ollama-scheduler/`. For example, in a shell:

```sh
umask 077
scheduler="$HOME/Library/Application Support/Sweetiebot/ollama-scheduler"
mkdir -p "$scheduler"
limit_file=$(mktemp "$scheduler/.max-active.XXXXXX")
printf '%s\n' 2 > "$limit_file"
mv "$limit_file" "$scheduler/max-active"
```

Remove `max-active` to restore the default. An invalid or unreadable setting conservatively limits admission to one request. Every scheduler process reads the same account-owned file at admission time; changes apply to queued and future requests without interrupting active work. When the ceiling exceeds one, one slot remains reserved for interactive work. Memory admission and exclusive requests still impose independent restrictions. Update all installed helpers to enforce the same ceiling.

Optional per-model ceilings use a private `model-limits.json` file in the same scheduler directory. For example, `{"qwen3:latest": 1, "nomic-embed-text": 2}` limits those models to one and two simultaneous requests respectively, across priorities, processes, and inference endpoints. Use integers from 1–64. Model names are case-insensitive and a missing tag means `:latest`; other explicit tags remain separate. Unlisted models retain the global ceiling. Missing configuration restores the default; malformed or unreadable configuration conservatively serializes requests per model. Write the file atomically with mode 0600, as with `max-active`. Lowering a limit does not cancel active work. Saturated models do not prevent eligible queued models from using remaining capacity. Global, reserved interactive, memory, and exclusive constraints remain independent. Update all installed scheduler helpers together.


Optional model residency preferences use a private `model-residency-preferences.json` in the same scheduler directory. Set an optional default idle lifetime and per-model overrides in seconds (0–86400, or -1 for indefinite retention). For the format, precedence, and limitations, see [account-wide residency preferences](inference/model-residency.md#account-wide-residency-preferences).

| Section | What it changes |
| --- | --- |
| Message bar, Source control | Commit buttons/hotkeys, Codex co-author icon upload/reset, push toggle, branch strip, sync counts/arrows, labels, whitespace |
| Commits | Provisional commit prefix and opt-in [sensitive content scanning](scm/commits-and-spellcheck.md#sensitive-content-scanning) |
| Local Inference | Shared Ollama service, system memory reserve, startup prewarming, commit-title backends and models, spellcheck, search, review, and fallback sensitive-scan models |
| AI | Commit-title behavior, instructions, generation budgets, and fallback preferences |
| Spellchecker | Draft-title suggestions, filename proposals, post-commit Markdown, manual Spellcheck Only and its saved date-format preference |
| Branch names, Workspaces | Name packs, worktree windows, cleanup, stack selection, trust |
| Search | EFS index scope, mode, limits, exclusions and Ask Ollama |
| Pull requests, Kefania, Lindsey, GitHub | Drafts, publication, dashboard, auto-refresh, checks, rate-limit handling, App identities |
| Codex, Browser, Window, Initialization | UI injection and labels, composer options, wake behavior, repair/reload |

Magic Settings → Message bar → **Codex co-author button icon** uses `assets/imgs/sweetiebot.png` by default. You can upload a local PNG, JPEG, GIF or WebP (up to 2 MB), or reset to Sweetiebot. Uploaded artwork remains in private local app data and is never written to the repository or Git settings. Click **Rebuild app** after changes to update the SCM button. The co-author commit behavior and trailer remain unchanged.

## Inference priority preferences

In Magic Settings → AI & Spellcheck → Local Inference → Inference priority preferences, choose Default, Interactive, Normal, or Background independently for commit generation (including Core ML), Workspace Search, PR review replies, sensitive content scanning, Inkwell, and Settings/model picker requests. Default keeps the feature's existing caller priority, including its distinction between foreground and background jobs. Explicit priorities change the shared scheduler's queue ordering and eligibility for reserved interactive capacity, not its memory limits, concurrency limits, aging rules, or non-preemptive leases.

The account-wide preferences use global Git keys `sweetiebot.inference-priority-commit`, `-search`, `-review`, `-privacy`, `-inkwell`, and `-settings` (each with the same `sweetiebot.inference-priority` prefix). Missing, invalid, or unreadable values preserve the caller's priority; repository-local values do not override them. Requests snapshot the effective priority before creating their ticket; changes affect new requests, not queued or running ones. Diagnostics records the effective priority. Unclassified callers retain their existing behavior.

## Cancel inference requests

Open Magic Settings → System & Diagnostics → Diagnostics → Cancellable inference requests. Each live cancellation-aware extension request has its own Cancel request button, including queued and admitted Ollama generation, chat, and embedding work. Requests from other windows share the same account-wide controls. A queued cancellation prevents admission; an admitted cancellation aborts only that client's transport and retains the reservation until cleanup settles. Cancellation requested is not a guarantee that the provider has stopped; a request may finish before the cancellation arrives. No service shutdown or model unload occurs. Blocking Python and Core ML clients are not yet cancellable through this panel. Historical log events cannot be used to cancel requests.

## Generation performance diagnostics

Open Magic Settings → System & Diagnostics → Diagnostics to see retained successful managed Ollama generation throughput (output tokens per generation second) and estimated time to first token. The non-streaming manager estimates first-token latency using provider-reported model load, prompt evaluation, and mean output-token duration; it excludes scheduler queue wait and transport, and is not an observed streaming latency. Missing timing metadata, failed requests, and unsupported backends do not contribute to these averages. Only bounded numeric timing metadata is retained; prompts and generated responses are not logged.

## System memory reserve

In Magic Settings → AI & Spellcheck → Local Inference, set **System memory reserve (MiB)** to the system headroom required before admitting overlapping inference requests (default 4096 MiB, or 4 GiB). The same global preference applies to all shared scheduler clients, including Core ML; repository-local Git settings do not override it. Set it manually with `git config --global sweetiebot.ai-system-memory-reserve-mib 8192` to reserve 8 GiB. Values must be positive whole MiB (up to 2147483647); missing, invalid, or unreadable settings use the 4096 MiB default.

Queued adaptive requests refresh the reserve together with the memory estimate. This is conservative admission accounting, not a physical memory allocation or a guarantee of free RAM. Existing requests are not interrupted when the reserve increases. The first request can still run so Ollama can evict idle models, and unknown memory readings still prevent overlapping requests.

Magic Settings → System & Diagnostics → Diagnostics shows the live available memory, configured system reserve, active weighted reservations, and remaining overlap headroom (available minus reservations and reserve, floored at zero). The admission pressure state is capacity shortfall when available memory is below active reservations, reserve pressure when reservations fit but the reserve does not, and within budget when both fit. Unknown memory or a busy/unreadable scheduler yields unknown headroom and pressure, not zero. This is a snapshot of scheduler accounting rather than OS pressure severity, actual allocations, or a prediction for a particular queued request. Exclusive operations and concurrency limits remain independent. Refresh manually or use the existing ten-second auto-refresh; JSON diagnostics exports include the same snapshot.

## Three staging groups (experimental)

Enable **Magic Settings → Source control → Three staging groups (experimental)**, or set `sweetiebot.stagingGroups` to `true` for a repository. Stage files through native Git as usual. On supported Sweetiebot-patched VS Code builds, staged files appear once under the commit button: Staged 3, Staged 2, and Staged 1 above Changes. Files start in Staged 1; empty groups are hidden. On unsupported builds, Sweetiebot retains the separate staging-groups provider. Use VS Code's native **View as Tree** or **View as List** mode to control the presentation of staging groups and the native Git provider. Sweetiebot does not change this setting. The staging stack always follows folder-first, numeric filename order, including when folders are collapsed or the view is switched back to a list. In a numbered staging group, hover a file in stage 1 or 2 to see **+ Increase Stage**. Use it on the first file in that tree order to keep it as the stack anchor and advance everything below it by one stage, or on any lower file to advance that file alone. Multi-selection advances only the selected files. **Decrease Stage** moves selected files back one stage. A move exceeding stage 3 is rejected in full. Empty stages disappear and the remaining stages renumber consecutively after moves, commits, or unstaging. Use the checkmark on a group to commit only that group's staged content. Renames stay together. The other staged groups and unstaged edits remain intact. Group commits use the shared durable commit queue, scoped whitespace and size checks, Git hooks and signing, background title generation, and the current Commit & Push checkbox. Enter a message in the normal SCM input, or leave it blank for automatic title generation when enabled. The group context menu also provides the existing Codex co-author workflow. If a group exceeds a hard file limit or needs automatic multi-commit splitting, split or restage it manually before retrying.

In tree mode, use **+** or **−** on a Sweetiebot staging folder to move its staged files, even when collapsed. The action applies only to the selected staged descendants; it never stages working-tree files or shifts unrelated files as a stack anchor. If any selected staged file would cross a stage boundary, none move.

The native Git provider and terminal still see the entire real index: their ordinary commit actions can commit every group. Use the group-specific checkmarks for selective commits, or the regular Sweetiebot Commit hotkey to commit the first nonempty group (1, then 2, then 3). The hotkey uses the same group commit flow. If the Git index is empty and Git Smart Commit is enabled, it first stages the eligible working-tree files, honoring the tracked-only option, then queues them as one group. Without Smart Commit, an empty index does not commit anything. If a later commit check stops the queue, the files already staged by Smart Commit remain staged for review. Automatic Codex commits retain their normal behavior when enabled for the branch, including committing changes across groups. Disabling the setting removes the extra provider without unstaging files. The experimental provider requires an existing branch commit, and refuses group commits during a merge, rebase, other ongoing Git operation, or index conflict.

## Kefania account connection and advanced setup

In **Sweetiebot Settings → GitHub & Pull Requests → Apps**, click **Open Kefania setup**. This starts Kefania's existing local setup server when necessary and opens its page without typing a terminal command or localhost address. If the setup service is already running, the button reuses it. GitHub user and App credentials stored in macOS Keychain remain in place; simply opening the page does not reauthorize or reset them.

The separate Kefania page handles GitHub user authorization and reconnection, repository selection, local PR integration checks/repair, drafting preferences, and optional Ollama fallback. Sweetiebot Settings retains its ordinary PR and App identity preferences. If Kefania is not installed or its dependencies are missing, Settings displays a useful error instead of opening an unrelated localhost service.

## Sidebar navigation

Magic Settings organizes its existing pages under **Source Control & Commits**, **Branches & Workspaces**, **AI & Spellcheck**, **GitHub & Pull Requests**, **Interface & Customization**, and **System & Diagnostics**. Group headings are centered, softly accented pills; page links use centered pill buttons with a distinct selected state. Longer labels wrap naturally rather than being cut off. These visual changes do not alter settings or saved preferences, and individual pages remain keyboard navigable with scrolling and a responsive layout for smaller windows.

## Key manifest defaults (not current saved user values)

| Setting | Default | Meaning |
| --- | --- | --- |
| `sweetiebot.autoCommitWithCodex` | `false` | Optional 30-second local co-authored commits, **never auto-push** |
| `sweetiebot.placeholder-prefix` | `hoof_` | Custom prefix for temporary background commit titles; configure in the Source control settings panel. |
| `sweetiebot.graph-prefer-open-commit` | `false` | Switch the built-in Source Control Graph's inline action from Open Changes to Open Commit, displaying native commit metadata; right-click Open Changes remains available |
| `sweetiebot.cloudRepositorySync` | `false` | 15-minute clean-main sync |
| `sweetiebot.remote` | `origin` | Publish/push remote, independent of auto-pull |
| `sweetiebot.pull-remote` | `auto` | On the default branch, prefer an existing `upstream` remote for auto-pull; fall back to the publish remote |
| `sweetiebot.gitGraphRelativeDates` | `false` | Enforce `git-graph.date.format = Relative` for the separate Git Graph extension; disabling stops enforcement without reverting the format |
| `sweetiebot.automaticBranchCleanup` | `true` | Eligible merged branch cleanup |
| `sweetiebot.automaticWorkspaceCleanup` | `true` | Guarded managed workspace/worktree pruning |
| `sweetiebot.autoPublishNewBranches` | `false` | Publish newly selected branches |
| `sweetiebot.autoPublishPullRequests` | `true` | Publish *completed eligible* Kefania drafts |
| `sweetiebot.kefaniaAutoShareCodexChat` | `false` | Opt in to making a public snapshot of the active Codex chat when clicking Kefania |
| `sweetiebot.postCommitSpellcheck` | `true` | Permit a globally enabled post-commit spellcheck in this repo |
| `sweetiebot.spellcheckDateFormat` | `preserve` | Date style used in manual local Spellcheck Only reviews; configurable in Magic Settings → Spellchecker |
| `sweetiebot.aiReviewModel` | `qwen2.5-coder:7b` | Dedicated Ollama model for inline PR review replies; choose in Local Inference |
| `sweetiebot.workspaceSearch.mode` | `hybrid` | Blend text and semantic ranking |
| `sweetiebot.workspaceSearch.embeddingModel` | `qwen3-embedding:0.6b` | Local embedding model name |
| `sweetiebot.workspaceSearch.autoReindex` | `true` | Reindex approximately every 2 minutes |
| `sweetiebot.workspaceSearch.maxFiles` | `5000` | Index candidate-file limit |
| `sweetiebot.workspaceSearch.maxFileSizeMB` | `10` | Maximum direct file indexing size |
| `sweetiebot.workspaceSearch.resultLimit` | `100` | Result passage limit |
| `sweetiebot.workspaceSearch.askOllama` | `false` | Optional chat action; pin a chat model or leave it blank for compatible resident-model reuse |
| `sweetiebot.pullRequestQuickMerge` | `true` | Show guarded squash action |
| `sweetiebot.automaticAppRepair` | `true` | Restore compatible patches |
| `sweetiebot.codexKeepAwake` | `true` | Hold macOS awake while Codex works |
| `sweetiebot.codex-continue-at-reset` | `false` | Drag **Resume at reset** from SCM Settings → Message bar → Available buttons into either message-bar row. The live checkbox is compact, with its explanatory wording in a tooltip |

**Kefania chat privacy:** In Magic Settings → Kefania, **Publicly share Codex chat when launching Kefania** is off by default. When enabled, clicking Kefania uses native Share on whichever Codex conversation is active, publicly exposing a snapshot of prompts and AI replies to anyone with the link; the link is also included in the PR's final expandable Source details block. Sweetiebot cannot unpublish or revoke a shared chat, so treat the action as permanent. This preference governs public links, not the separate transmission of captured conversation text to the AI preparing the PR draft.

For fork checkouts where local `main` tracks `origin/main`, automatic pull fetches `upstream/main` when an `upstream` remote exists, then performs a safe fast-forward only. It leaves `origin` as the push and publishing destination and never force-pushes, rewrites divergent history, or changes branch tracking. Use Magic Settings → Initialization → **Default-branch auto-pull remote** to choose `origin` instead, or another named remote. Non-default branches continue using their configured tracking branches. The manual Sync action still syncs and publishes against the tracked branch.

Commit and Commit & Push both use background finalization. The former background mode settings are retired. Pending legacy commits retain recovery protection.

The repo-level `sweetiebot.postCommitSpellcheck` **does not turn the global spellcheck feature on**. To exclude one project from post-commit Markdown changes only, add to that project's `.vscode/settings.json`:

```json
{ "sweetiebot.postCommitSpellcheck": false }
```

Use the live settings page for remaining settings and effective values; a manual edit may require app repair/reload before a patched control updates.

### AI GitHub account

Open **Magic Settings → AI GitHub Account**, enter the username, and click **Set up account** to start GitHub CLI sign-in. **Test connection** verifies a saved CLI login. The account is used for automatic AI review replies, the explicit Codex review command, and upstream PR publication when Kefania lacks App access. See [AI review replies](github/ai-review-reply.md) for authentication and usage.

### Experimental Source Control

In Magic Settings → Source control, enable **Standalone Source Control (experimental)** to display the independent SCM sidebar, or **Standalone History Graph (experimental)** to enable its separate read-only editor. Both are application-level opt-ins and default to off. The graph is available from the native Source Control title bar and the Sweetiebot: Open History Graph command even with the standalone sidebar disabled. Native Source Control and its graph remain available. The regular installer includes the runtime; no development launch is necessary. Use trusted local workspaces. See [the prototype guide](../components/scm/README.md) for limitations.
