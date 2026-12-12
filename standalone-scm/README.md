# Sweetiebot standalone SCM (experimental)

This development extension provides an independent activity-bar container using public VS Code webview APIs. It does not patch the workbench. Its ordinary Git actions do not call native SCM commands or the built-in Git extension API. During the parallel migration, managed worktree actions delegate to the existing Sweetiebot companion extension, which still uses the native Git API internally.

From the repository root:

    code --new-window --extensionDevelopmentPath="$PWD/standalone-scm" .

Open Sweetiebot SCM in the activity bar. The native SCM view remains installed and unchanged. Keep the existing Sweetiebot and native Git extensions enabled for managed worktree actions. Both sidebars remain available. Basic standalone operations can still be tested with the companion disabled.

The first phase discovers Git roots from local workspace folders, lists staged and unstaged files, supports individual stage/unstage, and offers explicit commit, push, and commit-and-push actions. Commit drafts are retained per repository in the webview state. External edits appear on refresh or the visible-only poll.

Mutations require the existing Sweetiebot Git wrapper (default ~/.local/bin/scm-toolkit-git, or SCM_TOOLKIT_AI_WRAPPER_PATH). There is deliberately no fallback to unprotected Git writes. Push requires an existing upstream and uses the wrapper's normal push behavior; it never supplies force or upstream-changing flags. If push fails after a commit, the commit remains and the draft is cleared. Restricted Mode and virtual workspaces are not supported.

Phase two adds local branch listing, clean-checkout switching and creation from HEAD, fast-forward-only sync, and explicit protected branch publication. Phase three adds a compact filterable branch picker, worktree list, Return Home, and New Pony Branch controls, modeled on the existing branch strip. With the companion enabled, branch selection routes through the existing managed worktree service, including shared main, pending-edit handoff, and window ownership. New Pony Branch uses the existing catalog and branch creation policy. Without the companion, only clean in-place local branch operations remain available; no unprotected worktree creation or removal is attempted.

Generate AI message calls the installed Sweetiebot commit engine through Python, using its configured models, instructions, and fallback policy. It produces a reviewable draft, not a commit; changes to the index or HEAD invalidate the result. Requires Python 3 and the complete installed wrapper.

Find PR and Create PR reuse the existing GitHub/Kefania services in the sibling extension source tree, including fork and stack targeting. They require the existing Sweetiebot authentication and Kefania setup. Creation requires a published local HEAD and explicit confirmation; existing PRs are opened instead of duplicated. There are no merge or PR editing controls.

This is not a full replacement yet: graph, diffs, fully independent worktree lifecycle and cleanup, staging groups, automated background commits, and PR review/merge remain outside the prototype. It does not change the standard installer or automatically disable native SCM. Use an isolated test checkout and avoid concurrent writes from other SCM clients.

Run unit tests from the repository root:

    cd standalone-scm && npm test

Live macOS/VS Code testing is still required.
