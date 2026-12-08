# Commit and spellcheck workflows

## Normal and AI-assisted commit

Sweetiebot Settings → Source control → **Skip Git hooks** skips repository hooks, including pre-commit and pre-push checks, for Git operations through Sweetiebot. It defaults to off and does not change the repository's hook configuration. With hooks enabled, both direct and background pushes add conventional Homebrew, pnpm, Volta, asdf, mise, and nvm tool locations to the inherited PATH. A background push with missing hook dependencies pauses with instructions to install them or enable this toggle before retrying.

Stage and review the exact diff. Sweetiebot retains VS Code's Git commit behavior. **Commit (Same as Source Control Button)** and **Commit with Codex Co-author** have independent initially unbound shortcuts. Existing commit text is not overwritten by the commit action; local Ollama can produce a title when the message is **blank** and AI commits are enabled. Local commit instructions come from `~/.config/sweetiebot/commit-instructions.md`, seeded by [this template](../assets/commit-instructions.md). Git hooks, GPG signing, conflicts, remote limits and primary authorship remain relevant.

| Mode | Behavior | Default |
| --- | --- | --- |
| Commit and Commit & Push | Save the staged tree locally, finalize any temporary title in order, then consult the current Push checkbox | Standard |
| Auto-commit with Codex | Every 30 seconds when opted in: stage changed files and commit locally with co-author; no automatic push | Opt-in, **off** |

Saved values for the retired `sweetiebot.durableBackgroundCommits` VS Code setting and the older `sweetiebot.ai-commit-async` Git setting have no effect on new commits. Unfinished legacy jobs retain their recovery and push barriers.

Background recovery is in [worker](../scripts/background-commit.py), [extension bridge](../extension/commits/background.js) and [push recovery](../extension/commits/recovery/push.js). macOS session/login agent and an awake machine matter while VS Code is closed. **Never amend, reset, squash, or force-push a branch with an unresolved placeholder job**; inspect recorded status first. A "pending push" indicator is not proof of a successful remote write. New placeholder titles use the configurable `sweetiebot.placeholder-prefix` setting (default `hoof_`) followed by an 11-character Base58 job ID, separate from the Git commit SHA. Change it in Sweetiebot Settings / Magic Settings under Source control. The prefix must start with a letter, use only ASCII letters, digits, hyphens, or underscores, and end with an underscore. Each pending job records the prefix it started with, so changing the setting cannot strand an in-flight commit. Recovery continues to recognize older `placeholder_` titles and legacy hexadecimal placeholders.

For ordinary interactive queued commits, the Push checkbox is read again when the finalized commit is ready to send. Turn it off during title generation to keep the commit local, or turn it on before dispatch to publish. The last observed resource-scoped setting is saved for the detached worker when VS Code closes. A manual Push request remains explicit, and unattended Codex auto-commits remain local-only. Turning off the checkbox cannot recall a push already dispatched; retries of that authorized push still use the existing recovery controls.

Ordinary automatic-title commits capture the normalized staged tree once under the queue lock and create a local placeholder before rendering the diff or starting spellcheck. Changed-object sizes are checked without rendering; unusually large payloads retain the interactive size/splitting preflight. GitHub diff-display warnings pause the background job until explicitly approved, without discarding the local commit. The SCM repaint is asynchronous. A queued job retains the staged tree captured at submission. Changes staged afterward belong to a later operation. The worker resumes interrupted title generation and optional publication using the completed commit rather than staging current workspace files again. An offline remote can delay the push without requiring a new commit. Branch movement, authentication failures, and rejected pushes require guarded recovery; the worker does not force-push or merge remote history automatically. The login agent can retry only while the Mac is awake and the user session permits it.

Sweetiebot Settings → Diagnostics shows the complete queued job ID and its Git commit SHA so you can match an unfinished commit to the Source Control Graph. New diagnostic events include the repository name and durable job ID when available, without saving absolute checkout paths or commit bodies. The event table can display relative timestamps (default) or absolute local times; hovering a relative time shows the exact timestamp. Finalized job events retain their Git SHA so the graph association remains available even after a job leaves the pending queue. Previously saved events cannot retroactively acquire job IDs, and the built-in VS Code Git graph does not itself display Sweetiebot's diagnostic fields.

A co-author action adds `Co-authored-by` after a **blank line**, without replacing the Git author. Optional Codex draft/context features may read a local conversation snapshot for text generation but do not authorize unstaged changes.

## Four separate spellcheck paths

1. **Draft title** — proposes a conservative correction to the message field; confirm before using.
2. **Spellcheck Filenames** — preview-only rename suggestions; does not silently change/stage/commit files.
3. **Post-commit Markdown Spellcheck Changes** — globally opt-in, proposes **unstaged** prose edits in **Spellchecks Performed**. Repository `sweetiebot.postCommitSpellcheck=true` only permits it; `false` opts the repository out.
4. **Review Text with ChatGPT Spellcheck Only** — separate manual native ChatGPT bridge. In **Sweetiebot Settings → Spellchecker → ChatGPT Spellcheck Only**, choose a saved date style: preserve original (default), `May 6, 2026`, `6 May 2026`, `2026-05-06`, `05/06/2026`, or `06/05/2026`. A review applies the chosen style consistently to unambiguous complete dates in editable prose; ambiguous or incomplete dates, quotations, links, citations and code remain untouched. This preference does not change automatic draft-title or post-commit Markdown spellcheck.

Markdown code, links, author quotes, protected terminology, file paths and model suggestions need manual review. For a PR review thread, use [the dedicated AI-review workflow](ai-review-reply.md), not a generic spellcheck action.

Evidence: [commit wrapper](../scripts/ai-commit.py), [co-author bridge](../extension/commits/codex/manual.js), [filename preview](../extension/commits/spellcheck/filename.js), [post-commit implementation](../scripts/post-commit-spellcheck.py). See [troubleshooting](troubleshooting.md).

If a finalized push pauses because the branch moved, recovery checks the live remote. When local and remote tips match and both exclude the old queued commit, Sweetiebot cancels that superseded push and retains its complete commit under `refs/sweetiebot/recovery/<job-id>/superseded-branch`. The job records the recovery ref and cancellation reason. Recovery preserves the index and working files; offline, unfinished, active, or divergent cases stay paused.
