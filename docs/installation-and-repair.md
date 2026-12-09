# Installation, compatibility, and repair

Sweetiebot augments **VS Code on macOS** by installing a companion extension plus guarded workbench/Codex patches. It is not solely a Marketplace extension.

## Retiring the dedicated Ollama worker

All Sweetiebot Ollama inference, discovery, and model downloads use the standard local HTTP endpoint `http://127.0.0.1:11434`. Valid legacy loopback URL overrides are normalized at the transport boundary rather than opening another port. Non-Ollama backends such as Core ML are unchanged. The former dedicated worker on port 11435 is contacted only for retirement safety checks. Full installation and repair automatically attempt to retire the former Sweetiebot LaunchAgent. The migration preserves model files, stored custom settings, and unrelated services. It checks that the shared service is responding and, if the dedicated worker is running, that its models are visible on the shared service and no models are still loaded.

If retirement is deferred, start Ollama normally, let pending legacy jobs and model keep-alive finish, and rerun repair. For a customized LaunchAgent or explicit port-11435 override, review the configuration manually first. You can also retry just the migration with `python3 scripts/ollama-concurrency.py`; the old `--uninstall` option performs the same safe retirement. Validation with `--check` never performs migration.

### Shared Ollama request admission

All Sweetiebot VS Code windows, worktrees, Git wrappers, and background processes use one account-wide scheduler in `~/Library/Application Support/Sweetiebot/ollama-scheduler`. The queue is independent of the configured commit-job directory and stores only priority, arrival, and numeric memory reservation metadata; prompts and responses remain in their originating process. Interactive requests (direct commit generation, manual spellcheck, PR review, live search-query embeddings, and Ask Ollama) go ahead of queued background commits, index-maintenance embedding batches, and model downloads. Work is classified by its caller, not its model or endpoint. Within a priority class the oldest request goes first; background tickets age into foreground eligibility after 30 seconds to avoid starvation. Index maintenance releases its lease between batches. Admission adapts to measured memory headroom; active requests are never preempted, and process exit releases their kernel leases. Network timeouts begin after admission. Service readiness and legacy retirement probes remain outside the inference queue; server startup uses a separate lock in the same shared directory. Core ML commit inference also uses the shared memory admission budget, while retaining its worker-protocol lock and backend-specific model settings. There are no separate title or privacy-scan inference slots. Git mutation locks, job-dispatch limits, indexing deduplication, and worker protocol locks remain independent because they protect different resources. Reload all existing VS Code windows after upgrading to replace old extension hosts.

All inference transports use the same default thirty-minute Ollama idle retention period, irrespective of the originating feature. Ollama reuses compatible resident runners; Sweetiebot does not change pinned model tags, embedding identities, security-scanner model requirements, or per-request output options to force a match. When Ask Ollama is enabled and its chat model is blank, it prefers a verified local completion model already resident on the shared server, falling back to the configured commit model if compatible. Each real inference request renews its model's idle lifetime; there are no synthetic keep-warm requests or eager preloads. Explicit per-request lifetimes (including an intentional unload) are honored, and Ollama may still evict or reload incompatible runners under memory pressure or when their runtime options change.

### Adaptive context and concurrency

Inference clients reserve a conservative workload weight of 8 GiB plus 1 MiB per requested context token (or aggregate input byte, if larger). These weights are heuristics, not measured model or KV cache sizes. The scheduler admits up to four overlapping requests when the sum of their weights and a 4 GiB system reserve fits within reported macOS memory headroom. One memory-pressure probe supplies both admission and the commit model's low-memory fallback decision. Memory pressure is sampled while requests wait; falling or unknown headroom prevents additional overlap without cancelling existing work. One request may still proceed so Ollama can evict idle runners and determine whether that model fits. Downloads, metadata calls, and older clients without reservation metadata use an exclusive lease.

For chat and generation requests without an explicit context size, Sweetiebot estimates the required context from UTF-8 input bytes and requested output capacity, with a 4,096-token minimum and upward rounding to stable power-of-two tiers (4,096, 8,192, 16,384, and so on). This is a conservative sizing proxy, not exact tokenization. Internally generated commit and spellcheck contexts use the same tiers unless an explicit context environment override or Core ML is selected. Stable tiers avoid reconfiguring a runner for every minor prompt-length change. Explicit context and output settings, model identity, and embedding configuration are unchanged. Ollama remains responsible for model-specific context limits, actual model allocation, and runtime parallelism. No prompts or model names are stored in the scheduler.

### Unified inference diagnostics

Open the read-only Diagnostics view in Sweetiebot settings to inspect shared inference admission and finish events, feature source, endpoint, priority, request ID, queue wait, execution duration, estimated memory reservation, available memory, and concurrency at admission. The dashboard also shows retained completion, failure, and queue-wait summaries. The logs distinguish scheduler timeouts, cancellations, client failures, and abandoned helper pipes from completed requests. A hard-killed process may leave only an admission record; a completion is a transport lifecycle outcome, not an assessment of model response quality.

The scheduler records only allowlisted operational metadata in private `inference.jsonl` and `inference.jsonl.1` files in its shared directory, at most 1 MiB each. No model names, prompts, responses, repository paths, credentials, or exception text are recorded in these files. Logging is best effort; a busy log writer or filesystem error never prevents admission. Existing commit diagnostics remain separate and retain their established content rules.

### Multiple resident models

Sweetiebot's recovery-started Ollama server permits up to three resident models by default (`OLLAMA_MAX_LOADED_MODELS=3`). This is a ceiling, not a reservation: Ollama determines how many models and their runtime caches fit in available memory and can unload idle runners to make room. The shared thirty-minute idle retention still applies independently to each requested model; there is no feature-specific unloading or eager loading. Explicit server limits, including a deliberately chosen single-model limit, are preserved. The request concurrency limit is independent of how many idle models may remain resident.

An already-running Ollama server is never restarted or reconfigured by Sweetiebot. For an externally managed server with a restrictive limit, configure `OLLAMA_MAX_LOADED_MODELS` in the server's own startup environment and restart it only after its work finishes. For the macOS Ollama app, quit it when idle, run `launchctl setenv OLLAMA_MAX_LOADED_MODELS 3`, and reopen the app. Use `ollama ps` after requesting different compatible models to inspect actual residency and memory use. See [Ollama's concurrency documentation](https://docs.ollama.com/faq#how-does-ollama-handle-concurrent-requests) for server memory and eviction behavior.

## Requirements and initial check

Install Git and Python 3; optional Ollama supplies local AI commit titles, spellcheck and semantic search. Optional `gh`, Kefania, Lindsey and `gh-stack` are needed only for their workflows. Review App Management permissions before patching VS Code.

```sh
git clone https://github.com/pony-factor/sweetiebot-SCM.git
cd sweetiebot-SCM
python3 scripts/install.py --check
```

Double-click `scripts/install.command` to build/open a locally signed **Sweetiebot Installer.app**. Alternatively use `python3 scripts/install.py`, `--app "/path/to/Visual Studio Code.app"` for a custom app path, or `--configure` for settings. The app build requires a local signing identity in Keychain; see the [root README](../README.md) for setup. Restart/reload VS Code after initial installation. On first activation, Sweetiebot opens a **Welcome tour** in the Integrated Browser. It walks through optional interface buttons, the existing draggable SCM Message bar and Codex composer editors, and theme-aware Codex color overrides. Choices autosave through Magic Settings; use **Rebuild app** to apply patched workbench and Codex appearance changes. Existing installations keep their current settings. Reopen the tour with **Sweetiebot: Show Sweetiebot Welcome Tour** in the Command Palette or **Welcome tour** in Magic Settings.

## Updates

The Git wrapper, detached background-commit runtime, and automatic updater
share an inventory of local Python imports and transitive settings dependencies.
Installation validates the full import set before replacing managed files and
repairs missing files on the next run. The legacy `git-auto-title` path remains
a compatibility symlink.

If Git reports missing wrapper modules, run `python3 scripts/install.py` from
an up-to-date checkout. Index-only `git reset HEAD -- <paths>` works without
optional commit-recovery imports, while ref-changing operations still fail
closed if the required safety dependencies cannot load.

**Initialization → Automatically update Sweetiebot and restore patches** (extension setting `sweetiebot.automaticAppRepair=true` by default) can restore compatible patches after app/extension updates. Some workbench components replace live; others require a reload. An unsupported anchor must be skipped, not patched by guessing.

Inspect **Output → Sweetiebot app repair** when UI customizations disappear. Use `python3 scripts/install.py --check` to validate compatibility and app permissions before reinstalling. VS Code may report an installation-integrity warning because its application files changed.

Automatic repair first restores the installed SCM controls, Explorer layout, and shared browser profile before checking for remote updates or optional integrations. If the shared stop flag pauses repair, startup shows **Resume automatic repair**. Browser profile repairs show a full-restart notice that remains after Reload Window until VS Code is fully quit and reopened. Updates can temporarily open the native VS Code browser profile; the repair returns ordinary browser windows to the existing Sweetiebot profile without reading, copying, or deleting its cookies. Ordinary workspace browser tabs and native global browser sessions share the existing persistent `sweetiebot-browser` partition under VS Code's user data directory. The older path-based profile remains on disk; users switching directly from it may need to sign in again. Sites can still expire their own sign-ins.

For the same local recovery without a remote update or changes to companion extensions and Git tools, run `python3 scripts/install.py --core-only`. Add `--check` to validate without writing. The SCM repair can proceed even when the browser lifecycle is unsupported; the output identifies that skipped repair. Keep the original app files in the printed backup directories until verification is complete.

The full installer and automatic repair plan Codex customizations independently. If Codex compatibility validation fails, its installed files are preserved and compatible SCM and Integrated Browser repairs still proceed. Explicit Codex-only operations and uninstall continue to stop on compatibility failures. If a workbench or native Git compatibility error stops the full installer, it still restores a compatible shared browser profile and reports the error. Browser session-sharing changes require fully quitting and reopening VS Code because Reload Window keeps the browser process running.

To restore only the SCM workbench without checking optional extension patches:

```sh
python3 scripts/install.py --workbench-only --check
python3 scripts/install.py --workbench-only
```

This uses the existing customization settings and guarded workbench transforms, saves the previous workbench files in the printed backup directory, and refreshes the live workbench components. Reload the affected VS Code window afterward. This option excludes browser profile repairs; use the full installer to restore shared browser sessions. Codex assets, companion extensions, Git configuration, and repository files are untouched. An unsupported or externally modified workbench patch still stops the repair before writing.

### Local workbench CSS

In **Magic Settings → Window → Custom workbench CSS file**, enter an absolute path or a path starting with `~/`, then use **Rebuild app**. Sweetiebot reads the current contents on each rebuild or repair and appends the rules after its built-in styles. Reload the VS Code window to see the result. The default path is `~/Library/Application Support/Sweetiebot/workbench.css`. Clear the setting to remove custom rules on the next rebuild or repair. Uninstall removes the applied rules and keeps your source file.

## Codex queue compatibility checks

Every PR and main push runs the queue adapters against fresh stable and pre-release Codex packages installed through the [official VS Code CLI](https://code.visualstudio.com/docs/configure/command-line). A separate daily run detects upstream releases even when Sweetiebot has no new commits; the workflow also supports manual runs. These checks require both native adapters, validate the patched JavaScript with Node, verify repeat installation and exact restoration, and leave the downloaded bundles unchanged. Existing browser tests cover queue editing, pause/resume, order and attachments. An unsupported release fails CI rather than silently skipping the override. Reports retain the exact version, platform, bundle hashes and adapter result for 14 days; no sign-in or credentials are required.

To check a local package without changing it:

```sh
python3 scripts/ci/check-codex-queue-compatibility.py \
  --extension /path/to/openai.chatgpt-version \
  --report /tmp/codex-queue-compatibility.json
```

## Security and removal

The settings server listens on local authenticated loopback. GitHub App PEMs belong in Keychain or private credential files, never repo files or debug output ([App guide](distinct-github-apps.md)). **Workspace Trust** remains VS Code's decision: trusting the managed parent trusts **all** its children, including future ones. Never trust an uncontrolled parent.

Before uninstalling or manually repairing, inspect live worktrees and pending background commit jobs. Do not delete registered Git worktree metadata or force a pending placeholder commit through. Use the supported version-specific installer/uninstall path, not blind file removal. See [troubleshooting](troubleshooting.md).
