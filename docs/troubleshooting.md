# Troubleshooting and recovery

Use non-destructive inspection first; do not force-push, reset history, delete worktrees or leak credentials to diagnose a UI issue.

| Symptom | Inspect | Safe next step |
| --- | --- | --- |
| Patch missing after VS Code update | **Output → Sweetiebot app repair**, `python3 scripts/install.py --check`, permissions | Repair/reload only supported anchors |
| Settings tab missing | Source Control gear, authenticated local configurator | Retry `python3 scripts/settings/configure.py`; inspect extension startup |
| Ollama commit title fails | Local model, memory, staging and `%LOCALAPPDATA%\Sweetiebot\Logs\sweetiebot.log` (Windows) or `~/Library/Logs/Sweetiebot/sweetiebot.log` (macOS) | Keep staged changes; use manual title if necessary |
| Background commit/push pending | Job finalization state, remote head and Git credentials | **Do not amend/reset/force-push** pending placeholder history |
| Branch already checked out | `git worktree list --porcelain`, other VS Code windows | Focus owning worktree, never force checkout |
| Cleanup skipped | **Output → Sweetiebot Workspace Cleanup**, dirty/active/unmerged evidence | Keep data until merge and cleanliness are verified |
| Sync skipped | Upstream, divergence, clean state, opt-in setting | Preserve work; only fast-forward when eligible |
| PR not published | Kefania runner, exact head/base, `gh`/App auth | Check actual PR on GitHub before retrying |
| Merge blocked | Live head/base, checks, rules, stack relationship | Repair on PR head without bypassing checks |
| EFS incomplete | Scope, mode, exclusions, model, file-size/file-count limits | Try Exact, correct model/scope, then reindex if needed |
| Codex toggle ineffective | Installed Codex/VS Code version, patch anchors | Treat unsupported patch as skipped |
| Local inference manager unavailable | Same VS Code launch tree, manager process, socket ownership, and redacted diagnostics | Retry a supported feature request so request_manager can start the manager on demand; use Restart manager only if it is responsive. Do not delete socket or lease files |
| Inference queued or queue full | Local Inference Diagnostics, queue wait, active reservations, and terminal event | Let admitted work finish, then retry explicitly; do not bypass admission |
| Ollama cloud status rejected | Local endpoint and affirmative cloud-disabled status | Follow the local Ollama configuration procedure; unknown status fails closed |
| Interrupted or uncertain inference result | Request ID and queued/admitted/finished diagnostics | Treat generation as uncertain; do not automatically replay it |
| Legacy Ollama worker retirement deferred | Shared model inventory, endpoint override, and LaunchAgent ownership | Follow installation migration recovery; preserve the agent and model directory |

For shared-inference consumer migration and manager-specific recovery, see [Shared inference migration and recovery](inference/migration.md). Dedicated-worker retirement and rollback remain in [Installation, compatibility, and repair](installation-and-repair.md#retiring-the-dedicated-ollama-worker).

Safe initial commands:

```sh
git status --short
git branch -vv
git worktree list --porcelain
python3 scripts/install.py --check
python3 scripts/ci/test-runner.py verify
```

For bug reports, include VS Code/Codex version, affected control, recent update, effective settings and **redacted** diagnostics. Never paste tokens, private keys, sensitive diffs or entire private logs. See [App identity boundaries](github/distinct-apps.md), [installation](installation-and-repair.md) and [the manual audit plan](development/functionality-audit.md).
