# Comprehensive functionality audit

**Audited baseline:** [`main` at 4515636](https://github.com/pony-factor/sweetiebot-SCM/commit/45156363d259a007a6d20258c4f08f53a109004a) (2026-10-26). Examined the [README](../../README.md), [extension manifest](../../extension/package.json), [activation code](../../extension/extension.js), major source modules, the [CI test inventory](../../scripts/ci/test-groups.json), and the [workflow](../../.github/workflows/check.yml). This is a **source-and-documentation audit**, not an executed macOS end-to-end certification.

## Feature and regression inventory

| Surface / behavior | Source evidence | Test evidence | Constraints / guide |
| --- | --- | --- | --- |
| macOS app patching, installer and automatic repair | [install](../../scripts/install.py), [repair](../../scripts/repair.py), [update](../../scripts/update.py) | [install test](../../tests/installation/install.py), [repair test](../../tests/installation/repair.py) | Supported app anchors and macOS permissions; [guide](../installation-and-repair.md) |
| Magic Settings, Git/VS Code persistence, Source Control message bar | [configurator](../../scripts/settings/ui.py), [manifest](../../extension/package.json), [message bar](../../scripts/message-bar/runtime.py) | [settings tests](../../tests/ui/settings-browser.js), [message bar tests](../../tests/ui/message-bar.py) | Live UI is source of effective values; [guide](../settings-reference.md) |
| AI/local commits, limits, attribution, signing/hook boundaries | [AI wrapper](../../scripts/commits/ai.py), [commit limits](../../extension/commits/limits.js), [attribution](../../extension/codex/attribution.js) | [AI tests](../../tests/commits/ai-commit.py), [attribution tests](../../tests/commits/codex-attribution) | Ollama optional, Git safeguards remain; [guide](../scm/commits-and-spellcheck.md) |
| Durable background commit/finalization, push recovery, timed Codex auto-commit | [worker](../../scripts/commits/background.py), [bridge](../../extension/commits/background.js), [auto-commit](../../extension/commits/codex/auto.js), [recovery](../../extension/commits/recovery/push.js) | [background test](../../tests/commits/background-commit.py), [auto-commit test](../../tests/commits/auto-codex-commit.js), [recovery test](../../tests/commits/push-recovery.js) | Background finalization is standard. Timed auto-commit is opt-in. [Guide](../scm/commits-and-spellcheck.md) |
| Draft, filename, post-commit Markdown and manual spellcheck | [preview](../../extension/commits/spellcheck/preview.js), [filenames](../../extension/commits/spellcheck/filename.js), [post-commit](../../scripts/commits/post-spellcheck.py), [native bridge](../../extension/commits/spellcheck/native-bridge.js) | [preview tests](../../tests/commits/spellcheck-preview.js), [Markdown test](../../tests/commits/post_commit_spellcheck/core.py) | Independent modes and per-repo gate; [guide](../scm/commits-and-spellcheck.md) |
| Branch names, branch picker, shared main, linked worktrees, stacks | [branch actions](../../extension/branches/actions.js), [names](../../scripts/branches/names.py), [shared main](../../extension/branches/shared-main.js), [stack](../../extension/branches/stacked-branch.js) | [branch test](../../tests/branches/actions.js), [main test](../../tests/branches/shared-main.js), [stack test](../../tests/branches/stacked-branch.js) | Worktree exclusivity and optional `gh-stack`; [guide](../scm/branches-and-worktrees.md) |
| Auto-pull, eligible main sync and workspace/branch cleanup | [branch actions](../../extension/branches/actions.js), [sync](../../scripts/branches/cloud-repo-sync.py), [workspace cleanup](../../extension/branches/workspace/prune.js) | [main sync test](../../tests/branches/main-sync.js), [prune test](../../tests/search/workspace-prune.js) | Clean/verified work only, no blind deletion; [guide](../scm/branches-and-worktrees.md) |
| Kefania PR drafting, publication handoff, pony profile side flow | [PR flow](../../extension/github/pull-request.js), [Kefania runner](../../extension/codex/kefania/runner.js), [pony profile](../../extension/codex/pony-profile.js) | [PR test](../../tests/pr/pull-request.js), [profile test](../../tests/branches/pony-profile.js) | Authenticated separate local runner; [guide](../github/pull-requests-and-merges.md) |
| Lindsey dashboard, grouped merge, conflict/check repair, attribution | [dashboard](../../extension/merge/dashboard.js), [batch](../../extension/merge/batch.js), [resolution](../../extension/merge/resolution.js), [attribution](../../extension/merge/squash-attribution.js) | [dashboard test](../../tests/merge/dashboard.js), [batch test](../../tests/merge/batch.js), [resolution test](../../tests/merge/resolution.js) | Reverify head/base and passing checks; [guide](../github/pull-requests-and-merges.md) |
| GitHub App separation, read-only Lindsey API and guarded AI review replies | [identity](../../extension/github/app-identity.js), [read API](../../extension/github/read-api.js), [review reply](../../extension/codex/ai-review-reply.js) | [identity test](../../tests/kefania/github-app-identity.js), [read API test](../../tests/github/read-api.js), [review test](../../tests/pr/ai-review-reply.js) | Legacy default, credentials external; [App guide](../github/distinct-apps.md), [review guide](../github/ai-review-reply.md) |
| Local search, text extraction, indexing and user interface | [index](../../extension/search/index.js), [extraction](../../extension/search/extract.js), [view](../../extension/search/view.js), [Python search](../../scripts/search/workspace.py) | [index test](../../tests/search/workspace_search/index.js), [view test](../../tests/search/workspace_search/view.js) | Semantic search needs local embeddings; [guide](../workspace-search.md) |
| Codex composer, usage, attachments, workbench picker and browser patches | [Codex assets](../../assets/codex), [workbench assets](../../assets/workbench), [installer](../../scripts/install.py) | [queue test](../../tests/codex/queued-edit.js), [browser test](../../tests/browser/codex_webview/browser.py) | Version-specific DOM/patch support; [guide](../codex/interface.md) |

**Interpretation:** source and relevant test files exist; **no test results are asserted**. There are additional unit tests beyond those linked above. The CI workflow's group inventory is the authoritative complete mapping.

## Gaps and corrections addressed

1. The former docs directory held only two uppercase-named guides. Both were preserved under lowercase names; a new documentation index and topic guides cover the other major feature families.
2. README references now target lowercase paths. Guides cross-link to source and tests.
3. **30-second auto Codex commits**, **15-minute background clean-main sync**, and **automatic PR publication of completed drafts** have independent settings. Ordinary commits save locally before title generation and any requested push.
4. Repository `sweetiebot.postCommitSpellcheck=true` is a **repository-level allowance**, not global activation of the post-commit Markdown feature.
5. PR draft, publication, bulk request, merge verification, user identity, and bot identity are separate states and trust boundaries.
6. The previous GitHub App guide incorrectly implied `scripts/bulk-merge.js` was in this repo. Sweetiebot uses `extension/lindsey-bulk-merge.js` to find that script **in an external Lindsey checkout**.
7. Documented that compatibility guards may skip unsupported VS Code/Codex patches and that a visual success notification is not proof of a Git/PR write.

## Manual end-to-end audit checklist

Run on a supported macOS machine in disposable branches/repos where changes will be published:

- [ ] Installer: `python3 scripts/install.py --check`, install, reload, update, and review **Output → Sweetiebot app repair**.
- [ ] Settings: change, persist, and reset a harmless toggle; verify repository-level Markdown opt-out independently of global Spellcheck Changes.
- [ ] Commits: stage a known diff; check blank AI vs explicit title, commit authorship, co-author trailer, hooks and size check. On a disposable branch test durable finalization and avoid editing pending placeholder history.
- [ ] Branches: create a managed worktree, inspect `git worktree list --porcelain`, test an already-active branch, dirty worktree protection, and stack parent selection.
- [ ] Sync: test eligible clean fast-forward and divergent/dirty skip; inspect logs. Never override local edits to make a test pass.
- [ ] PR: draft without publishing, publish with real authorization, verify opener/head/base and parent stack; test non-`main` base and required checks.
- [ ] AI review: apply a single change to the reviewed file, push, confirm the exact inline thread receives one substantiated reply; verify unrelated changes cannot trigger resolution.
- [ ] Search: try exact/hybrid/semantic with and without Ollama; test an excluded file, index clear and reindex.
- [ ] UI: test workbench/Codex controls after an app update and confirm incompatible anchors are safely rejected.
- [ ] CI: run inventory verification and relevant suites, then inspect the live PR-head checks.

## Limitations and residual review items

The inspected source cannot establish a particular user's credentials, Ollama health, supported macOS app build, running GUI behavior, external Kefania/Lindsey deployment, CI status on a future branch, or protected-branch acceptance. These require the manual checks above. This PR changes **documentation only**; it does not repair bugs or certify tests. Revisit this matrix whenever source, settings, or CI assignments change.
