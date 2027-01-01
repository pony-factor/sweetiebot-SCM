# SCM component (experimental)

This component provides an independent activity-bar container using public VS Code webview APIs. It does not patch the workbench. Its ordinary Git actions do not call native SCM commands or the built-in Git extension API. During the parallel migration, managed worktree actions delegate to the existing Sweetiebot companion extension, which still uses the native Git API internally.

In a normal Sweetiebot installation, open Magic Settings → Source control and enable Standalone Source Control and/or Standalone History Graph (both experimental). Each is off by default and leaves native VS Code views unchanged. The graph can be opened from the Command Palette or Source Control title bar independently of the sidebar. Settings are application-wide; only trusted local workspaces are supported.

For development, install or launch the Sweetiebot companion and enable the experimental features. The native views remain available. The component uses the companion's existing services when required.

The first phase discovers Git roots from local workspace folders, lists staged and unstaged files, supports individual stage/unstage, and offers explicit commit, push, and commit-and-push actions. Commit drafts are retained per repository and branch in persistent webview state; switching to another branch restores only that branch’s own draft. External edits appear on refresh or the visible-only poll.

Mutations require the existing Sweetiebot Git wrapper (default ~/.local/bin/scm-toolkit-git, or SCM_TOOLKIT_AI_WRAPPER_PATH). There is deliberately no fallback to unprotected Git writes. Push requires an existing upstream and uses the wrapper's normal push behavior; it never supplies force or upstream-changing flags. If push fails after a commit, the commit remains and the draft is cleared. Restricted Mode and virtual workspaces are not supported.

Phase two adds local branch listing, clean-checkout switching and creation from HEAD, fast-forward-only sync, and explicit protected branch publication. Phase three adds a compact filterable branch picker, worktree list, Return Home, and New Pony Branch controls, modeled on the existing branch strip. With the companion enabled, branch selection routes through the existing managed worktree service, including shared main, pending-edit handoff, and window ownership. New Pony Branch uses the existing catalog and branch creation policy. Without the companion, only clean in-place local branch operations remain available; no unprotected worktree creation or removal is attempted.

Generate AI message calls the installed Sweetiebot commit engine through Python, using its configured models, instructions, and fallback policy. It produces a reviewable draft, not a commit; changes to the index or HEAD invalidate the result. Requires Python 3 and the complete installed wrapper.

Find PR and Create PR reuse the existing GitHub/Kefania services in the companion extension, including fork and stack targeting. They require the existing Sweetiebot authentication and Kefania setup. Creation requires a published local HEAD and explicit confirmation; existing PRs are opened instead of duplicated. There are no merge or PR editing controls.

Phase four adds a separate History editor tab, opened from the standalone SCM branch bar, view title, or Sweetiebot: Open History Graph command. The graph reads local Git history directly; it is independent of both SCM sidebars and does not fetch or mutate refs. Select all local refs or current-branch history, load up to 5,000 commits in 100-commit increments, search loaded rows without breaking topology, inspect commit metadata and a read-only first-parent patch, select any merge parent for changed-file comparison, open individual UTF-8 file diffs in the native read-only diff editor, and copy the full SHA or subject. Selection is restored after refresh when still visible. The existing privacy audit is available through the companion when installed; binary and files exceeding 1 MiB are rejected for text diffs. Reopening focuses the existing tab for that checkout. The Open in New Window button uses VS Code's editor-window action when available; the tab can also be moved using the native editor controls. Refresh reloads the local snapshot. History does not require the companion extension or Git wrapper.

### Three staging groups

Enable **Three staging groups (experimental)** for a repository in addition to the standalone sidebar. Its staged area now shows stages 1–3, using a single branch-scoped model. When standalone SCM is enabled, its controls replace the extra Sweetiebot staging provider; the built-in Git provider stays available. Turn standalone SCM off to use the native Sweetiebot staging groups again. Increase Stage and Decrease Stage move the selected files individually, even if an earlier group becomes empty. Moving rows changes the grouping, not the Git index. Unstage moves staged paths (including both sides of a rename) out of the index without altering the working files. Revert discards only unstaged edits after confirmation and keeps the staged version.

Enter a commit message, choose **Stage 1**, **2**, or **3** in **Stage to commit**, and press **Commit**. The companion queues only that stage’s staged bytes through its normal commit pipeline, without pushing. Other staged files and unstaged edits stay in place. The all-index Commit and Commit & Push buttons are unavailable while this mode is enabled. Explicit Push remains separate. Refresh and retry if Git changes after rendering. A named branch with an existing commit is required.

This is not a full replacement yet: full native graph action parity, fully independent worktree lifecycle and cleanup, automatic group message generation, automated background commits, and PR review/merge remain outside the prototype. The standard installer includes these files but does not enable the experimental features or automatically disable native SCM. Use an isolated test checkout and avoid concurrent writes from other SCM clients.

Run unit tests from the repository root:

    node --test tests/components/scm/*.js

Live macOS/VS Code testing is still required.
