# Installation, compatibility, and repair

Sweetiebot augments **VS Code on macOS and Windows** by installing a companion extension plus guarded workbench/Codex patches. It is not solely a Marketplace extension.

## Windows storage migration

Windows uses `%LOCALAPPDATA%\Sweetiebot` for account-local application data, including workspaces, commit jobs, shared inference state, artwork, commit instructions, branch-name history, squash publication receipts, and automatic repair state. Logs are under `Logs` and caches under `Cache`. Git and VS Code configuration, and installed executable helpers, keep their respective existing locations.

For an upgrade from an earlier Windows release, fully exit all VS Code windows, finish active commits and merges, and run `scripts/install.cmd` from outside VS Code. If automatic repair finds legacy storage, it defers the upgrade until this manual installation so old extension hosts cannot continue writing a second history or receipt directory. The installer waits for managed background commit workers and migrates only recognized app-owned files. `--check` and uninstall do not migrate storage.

Existing commit instructions, history, pending squash receipts, the repair pause flag, artwork, caches, and the old `~/Library/Logs/Sweetiebot` log files (including rotated backups) are moved without replacing different existing files. Conflicting durable state stops the migration; reconcile both files before retrying. If current logs already exist, former logs are preserved under `Logs\legacy`, rather than merged into a live rotation. Explicit commit-instruction and log path overrides remain untouched. Unknown files, old lock files, worktrees, ownership databases, and browser credentials are not moved. The migration is retryable and does not delete a source until its destination is verified.

## Retiring the dedicated Ollama worker

All Sweetiebot Ollama inference, discovery, and model downloads use the standard local HTTP endpoint `http://127.0.0.1:11434`. Valid legacy loopback URL overrides are normalized at the transport boundary rather than opening another port. Non-Ollama backends such as Core ML are unchanged. The former dedicated worker on port 11435 is contacted only for retirement safety checks. Full installation and repair automatically attempt to retire the former Sweetiebot LaunchAgent. The migration preserves model files, stored custom settings, and unrelated services. It checks that the shared service is responding and, if the dedicated worker is running, that its models are visible on the shared service and no models are still loaded.

If retirement is deferred, start Ollama normally, let pending legacy jobs and model keep-alive finish, and rerun repair. For a customized LaunchAgent or explicit port-11435 override, review the configuration manually first. You can also retry just the migration with `python3 scripts/ollama/concurrency.py`; the old `--uninstall` option performs the same safe retirement. Validation with `--check` never performs migration.

### Migration recovery and rollback

Prefer completing the migration rather than restoring the dedicated worker. The
current release routes Ollama clients to port 11434; restoring a port-11435
setting or LaunchAgent alone will not restore the previous architecture.

**Before upgrading:** finish inference, downloads, and pending background commit
jobs, and fully quit every VS Code window. Keep the exact previously working
Sweetiebot revision and its installer available. If the legacy LaunchAgent
exists, retain a private copy of its original plist
(`~/Library/LaunchAgents/dev.ponyfactor.sweetiebot-ollama.plist`) outside
LaunchAgents, preserving permissions. Record whether it was registered and
whether the global Git key `sweetiebot.ai-ollama-url` contained the exact
generated value `http://127.0.0.1:11435` (including repeated occurrences).
Record any deliberate custom endpoint settings separately in private local
notes. Do not copy the entire Git configuration, publish settings or logs,
or copy model weights as part of this migration.

**Recover an interrupted migration:** first inspect the shared service and
legacy registration without changing either:

```sh
curl --noproxy '*' --fail --silent --show-error --max-time 3 http://127.0.0.1:11434/api/version
launchctl print "gui/$(id -u)/dev.ponyfactor.sweetiebot-ollama"
```

Inspect the registration locally; do not paste its full output into an issue.
A missing registration can be expected after retirement, but a permission or
other launchctl error requires investigation. Compare installed model names
and digests from the two local `/api/tags` endpoints while both are running;
inspect `/api/ps` on the legacy endpoint for loaded models. If the shared
service is unavailable, start it using its normal owner (the Ollama app or
your existing service manager), not another parallel `ollama serve` process.

| Observed state | Safe next action |
| --- | --- |
| Shared service unavailable, legacy models missing from shared inventory, or legacy models still loaded | Leave the agent and models untouched; restore shared availability, correct its model-directory configuration, or wait for legacy work and retention to finish. |
| Customized or symlinked plist, mismatched registration, or explicit legacy-port override | Stop and review the local customization; do not force retirement or replace the plist. |
| Generated endpoint setting gone, but owned legacy agent still registered | The configuration step may have succeeded before bootout failed. Once idle and the shared inventory matches, rerun migration; no need to restore the old setting. |
| Owned plist remains but legacy registration is gone | Bootout may have completed before plist removal. Verify the shared service and rerun migration; do not bootstrap the old agent just to finish retirement. |
| No legacy plist, registration, or generated endpoint setting remains | Retirement is complete; a retry is a no-op. |

From the same supported checkout, run `python3 scripts/ollama/concurrency.py`
after correcting the reported condition. Do not run multiple migration commands
concurrently. If the command still fails, keep the backup and stop; do not
delete a plist manually, kill a process by port, clear scheduler lock files,
or remove `~/.ollama/models`. Validate with `python3 scripts/install.py --check`,
fully reopen VS Code, and verify local commit generation, spellcheck, search,
and any enabled inference features with their existing model selections.

**Rollback only if the new release cannot be used:** this is a deliberate
return to the previous Sweetiebot revision, not a second inference service for
the current release.

1. Drain inference and background jobs and quit all Sweetiebot/VS Code
   processes. Disable automatic Sweetiebot updates through the supported
   settings before returning to the previous release.
2. Use the previous revision's supported installer/repair procedure. Check its
   compatibility with the installed VS Code version first. Do not reset a
   working repository or overwrite a newer workbench with old patched files.
3. If that release needs the legacy worker, use its documented setup procedure
   with the recorded original agent and endpoint settings. If restoring the
   saved plist manually, first verify that no service with that label or on
   port 11435 is running and no destination plist exists. Never overwrite a
   customized agent or bootstrap a duplicate. Restore only the recorded
   Sweetiebot endpoint value(s), preserving unrelated Git configuration; if
   the endpoint key now contains custom values, resolve the change manually
   instead of replacing all values.
4. Verify the expected legacy service registration, endpoint health, model
   inventory, and previous-version inference behavior before resuming jobs.
   Preserve the existing shared model directory, current settings, and any
   independently managed shared Ollama service. Do not stop an unrelated
   service to make rollback work. If compatibility or ownership cannot be
   established, stop and keep the backups rather than starting another worker.

The migration does not create an automatic rollback snapshot, restore a
retired agent, or downgrade the installed extension. Keep backups until the
chosen release is verified. These steps are for the macOS legacy LaunchAgent
migration; other backends, including Core ML, require no agent rollback.

### Shared Ollama request admission

All Sweetiebot VS Code windows, worktrees, Git wrappers, and background processes use one account-wide scheduler in `~/Library/Application Support/Sweetiebot/ollama-scheduler`. The queue is independent of the configured commit-job directory and stores priority, arrival, numeric memory reservation metadata, hashed compatibility affinity, and short-lived numeric residency hints; model names, prompts, and responses remain out of queue tickets. Interactive requests (direct commit generation, manual spellcheck, PR review, live search-query embeddings, and Ask Ollama) go ahead of normal requests, which in turn go ahead of queued background commits, index-maintenance embedding batches, model downloads,
and post-commit Markdown spellchecking. Normal priority is available for ordinary work that is neither latency-sensitive nor unattended maintenance; existing caller classifications are unchanged. Work is classified by its caller, not its model or endpoint. Within a priority class, fresh compatible resident-runner hints take precedence over bounded grouping affinity and FIFO, while unknown legacy tickets retain their FIFO protection. Hints expire after two seconds; failed probes or unknown runner options cannot establish residency preference. Normal and background tickets age into foreground FIFO eligibility after 30 seconds to avoid starvation, without gaining access to the reserved interactive slot. Index maintenance releases its lease between batches. Admission adapts to measured memory headroom; active requests are never preempted, and process exit releases their kernel leases. Network timeouts begin after admission. Service readiness and legacy retirement probes remain outside the inference queue; server startup uses a separate lock in the same shared directory. Core ML commit inference also uses the shared memory admission budget, while retaining its worker-protocol lock and backend-specific model settings. There are no separate title or privacy-scan inference slots. Git mutation locks, job-dispatch limits, indexing deduplication, and worker protocol locks remain independent because they protect different resources. Reload all existing VS Code windows after upgrading to replace old extension hosts.

All inference transports use the same default thirty-minute Ollama idle retention period, irrespective of the originating feature. Ollama reuses compatible resident runners; Sweetiebot does not change pinned model tags, embedding identities, security-scanner model requirements, or per-request output options to force a match. When Ask Ollama is enabled and its chat model is blank, it prefers a verified local completion model already resident on the shared server, falling back to the configured commit model if compatible. Each real inference request renews its model's idle lifetime; there are no synthetic keep-warm requests or eager preloads. Explicit per-request lifetimes (including an intentional unload) are honored, and Ollama may still evict or reload incompatible runners under memory pressure or when their runtime options change.

### Adaptive context and concurrency

Inference clients reserve a conservative workload weight of 8 GiB plus 1 MiB per requested context token (or aggregate input byte, if larger). These weights are heuristics, not measured model or KV cache sizes. The scheduler admits up to four overlapping requests when the sum of their weights and a 4 GiB system reserve fits within reported macOS memory headroom. One memory-pressure probe supplies both admission and the commit model's low-memory fallback decision. Memory pressure is sampled while requests wait; falling or unknown headroom prevents additional overlap without cancelling existing work. One request may still proceed so Ollama can evict idle runners and determine whether that model fits. Downloads, metadata calls, and older clients without reservation metadata use an exclusive lease.

For chat and generation requests without an explicit context size, Sweetiebot estimates the required context from UTF-8 input bytes and requested output capacity, with a 4,096-token minimum and upward rounding to stable power-of-two tiers (4,096, 8,192, 16,384, and so on). This is a conservative sizing proxy, not exact tokenization. Internally generated commit and spellcheck contexts use the same tiers unless an explicit context environment override or Core ML is selected. Stable tiers avoid reconfiguring a runner for every minor prompt-length change. Explicit context and output settings, model identity, and embedding configuration are unchanged. Ollama remains responsible for model-specific context limits, actual model allocation, and runtime parallelism. No prompts or model names are stored in queue tickets.

### Unified inference diagnostics

Open the read-only Diagnostics view in Sweetiebot settings to inspect shared inference queued, admission, and finish events, feature source, endpoint, priority, request ID, queue wait, execution duration, estimated memory reservation, available memory, and concurrency at admission. A queued event means the request has a scheduler ticket; admission means the scheduler granted its lease; the finish event records the terminal transport outcome. The dashboard also shows retained completion, failure, and queue-wait summaries. The logs distinguish scheduler timeouts, cancellations, client failures, and abandoned helper pipes from completed requests. A hard-killed process may leave only a queued or admission record; a completion is a transport lifecycle outcome, not an assessment of model response quality.

The scheduler records only allowlisted operational metadata in private `inference.jsonl` and `inference.jsonl.1` files in its shared directory, at most 1 MiB each. No model names, prompts, responses, repository paths, credentials, or exception text are recorded in these files. Logging is best effort; a busy log writer or filesystem error never prevents admission.

Commit diagnostics also default to operational metadata only. Validated generated titles and optional explanations are recorded only when Explain AI commit title choices is enabled (off by default). Prompts, staged source code and diffs, chat context, commit descriptions/bodies, credentials, and raw model responses are never recorded. Existing log entries are retained; disabling the setting does not rewrite or delete prior records.

### Multiple resident models

Sweetiebot's recovery-started Ollama server permits up to three resident models by default (`OLLAMA_MAX_LOADED_MODELS=3`). This is a ceiling, not a reservation: Ollama determines how many models and their runtime caches fit in available memory and can unload idle runners to make room. The shared thirty-minute idle retention still applies independently to each requested model; there is no feature-specific unloading or eager loading. Explicit server limits, including a deliberately chosen single-model limit, are preserved. The request concurrency limit is independent of how many idle models may remain resident.

An already-running Ollama server is never restarted or reconfigured by Sweetiebot. For an externally managed server with a restrictive limit, configure `OLLAMA_MAX_LOADED_MODELS` in the server's own startup environment and restart it only after its work finishes. For the macOS Ollama app, quit it when idle, run `launchctl setenv OLLAMA_MAX_LOADED_MODELS 3`, and reopen the app. Use `ollama ps` after requesting different compatible models to inspect actual residency and memory use. See [Ollama's concurrency documentation](https://docs.ollama.com/faq#how-does-ollama-handle-concurrent-requests) for server memory and eviction behavior.

The shared scheduler records an account-private, timestamped snapshot of actual
local Ollama runners in its state directory. After successful admitted Ollama
inference, it reconciles the snapshot against `GET /api/ps`, replacing evicted or
changed models and discovering externally loaded models. Failed or abandoned
inference invalidates the snapshot without another HTTP request. A failed or
malformed inventory is also recorded as unknown (`models: null`), distinct
from a successful empty inventory. To refresh on demand, run `python3 scripts/ollama/scheduler.py --residency`
from the source checkout. Stored observations are historical, not a guarantee
that models remain loaded: refresh before using residency as evidence. The
historical snapshot does not drive admission or model selection; queued requests use fresh validated inventory probes instead. It does not probe installed
tags, and excludes prompts, responses, and remote models.

## Mandatory local Ollama configuration

Sweetiebot always starts or recovers its own Ollama process with
`OLLAMA_NO_CLOUD=1` and a loopback-only listener. It does not forcibly restart
or reconfigure an already running, externally managed Ollama server.
Set `OLLAMA_NO_CLOUD=1` in that server's service environment and restart it
before using native AI features. For a manually launched server, use
`OLLAMA_NO_CLOUD=1 OLLAMA_HOST=127.0.0.1:11434 ollama serve` after stopping the
previous instance normally. On macOS, if using the Ollama application,
set `launchctl setenv OLLAMA_NO_CLOUD 1` before relaunching the app; ensure the
configuration remains in effect after logging out or restarting.

Sweetiebot requires explicit cloud-disabled status from the running daemon
before sending prompts, embeddings, or sensitive text/images. A daemon that
does not expose a supported status endpoint is not trusted for inference.
Update Ollama if necessary; there is no cloud fallback. Model downloads and
explicit online GitHub operations are separate from local inference.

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

On Windows, updates pause the existing Sweetiebot commit scheduled task and wait for its running managed workers to finish before refreshing the wrapper and detached runtime. The installer does not kill active commits or pushes; a 60-second wait timeout leaves the jobs and original schedule intact and stops the update. The detached runtime is refreshed even when its queue is empty. Fully close VS Code before a manual update so older extension hosts cannot queue new work while the installation is being replaced; an automatic repair should be retried after active background work settles. Reload all existing windows to replace old extension hosts.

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

The settings server listens on local authenticated loopback. GitHub App PEMs belong in Keychain or private credential files, never repo files or debug output ([App guide](github/distinct-apps.md)). **Workspace Trust** remains VS Code's decision: trusting the managed parent trusts **all** its children, including future ones. Never trust an uncontrolled parent.

Before uninstalling or manually repairing, inspect live worktrees and pending background commit jobs. Do not delete registered Git worktree metadata or force a pending placeholder commit through. Use the supported version-specific installer/uninstall path, not blind file removal. See [troubleshooting](troubleshooting.md).
