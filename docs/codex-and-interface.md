# Codex, Integrated Browser and workbench UI

Sweetiebot patches selected **VS Code workbench** components and supported **Codex** webview/composer elements. A setting can exist even when a particular VS Code/Codex release lacks a compatible patch anchor; the installer must reject unsupported changes safely.

## Independent CelestAI pane

The opt-in `sweetiebot.experimentalCodexSidebar` view is separate from the native Codex frontend. The [host](../extension/codex/experimental-sidebar.js) launches a local App Server per session, and the [renderer](../extension/codex/experimental-sidebar-view.js) owns layout, session filtering and naming, theme styling, keyboard submission, in-memory drafts, and scrolling. Existing Sweetiebot commands provide the Changes, Commit, and Settings controls; committing requires explicit user confirmation and uses the existing commit/push preferences. The agent defaults to read-only. A native confirmation enables workspace writes and one-time approvals per chat only when the effective Codex configuration and managed requirements affirmatively permit the mode; the policy is checked again before each write-enabled turn. Unrecognized policies fail closed. The choice is never persisted and is revoked on disconnect. Network and additional permission requests are declined.

The App Server owns authentication. The pane checks account availability with `account/read` and no requested token refresh, never reads credential files, and does not expose account payloads to the webview. An account-change notification invalidates experimental connections and clears their in-memory transcript, attachments, and write opt-ins. Use the **Official Codex** button for sign-in or permission-management instructions and the opt-out setting. The native Activity Bar pane and existing official Codex customizations remain unchanged; no automatic conversation transfer or sign-out is performed.

### Direct conversation tabs

Use **+ New chat** to create an independent Codex conversation, **History** to browse recent workspace conversations, or **Open ID…** to paste an existing persistent Codex thread ID. The selected tab displays its thread ID for copying. Opening an already-present ID selects that tab instead of creating a duplicate; closing and reopening the ID resumes the same conversation. These actions use only the Sweetiebot pane and local App Server, never the official sidebar.

Before resuming, the host requests metadata without turns and requires a matching thread ID, exact local workspace, and idle or unloaded status. Failed imports are not saved or hydrated. A concurrent open of the same ID reuses the in-flight tab; callers receive a connecting status until the first open finishes. This guards against duplicate opens in one extension host, but does not establish an exclusive lock across separate Codex processes or windows. Do not resume a thread that is running elsewhere.

### Per-conversation queues and recovery

Each tab retains its own persistent thread ID, exact local workspace/worktree path, activity, completion receipt, and FIFO queue. **Queue** explicitly saves unsent read-only text in local VS Code workspace state (up to ten messages and 200,000 characters per conversation). Queued messages remain local until submitted to Codex. Attachments, write-mode permissions, route handles, and completed prompt bodies are not saved by this queue. Queuing does not change the selected tab or consume another tab's draft. A pending queue prevents a direct send from overtaking it. Pause or remove individual entries using the queue controls. Stopping a turn pauses that conversation's queue, not other tabs.

Before issuing a turn request, the host saves a recovery marker and, for queued work, removes the admitted entry from the durable queue in the same snapshot. If the save fails, the request is not issued. Successful terminal notifications clear the marker and permit the next queued message; failure, cancellation, or connection loss pauses the queue. Reconnect through the original thread ID and inspect the restored history. A matching terminal turn in that history can reconcile the receipt; otherwise **Review / resume** requires explicit confirmation to continue without replaying the previous attempt. An uncertain prompt is never automatically retried. Restored unsent queues always start paused.

Workspace state is keyed by the exact local workspace/worktree path, with migration from the previous saved-tab format. Switching folders disconnects the old sessions and restores only the destination's saved IDs and queues; returning restores the prior state. Closing an idle tab with no pending queue or unresolved receipt removes its open-tab record but not its Codex conversation. Reopening the same ID resumes it rather than creating another conversation. Queue text is cleared on an observed account change. Do not use queues for secrets; they are stored as ordinary local workspace state, not a credential store. The prototype does not track in-place Git branch changes within the same worktree path or enforce exclusive cross-process ownership.

### Incremental backend integration

The [conversation adapter](../extension/codex/experimental-sidebar-adapter.js) is an extension-host command boundary, not another dispatcher or Git implementation. Target-side operations require the standalone pane to be enabled in a trusted local single-folder workspace and the exact local workspace/worktree path as `cwd`. Calls target the owning extension host; selecting or focusing a sidebar is not required.

| Command | Arguments in addition to `cwd` | Result |
| --- | --- | --- |
| `sweetiebot.celestai.sessions` | None | Session/thread IDs, worktree path, activity, active turn ID, last completion receipt, queued count, pause and recovery status; no queue text or transcript. |
| `sweetiebot.celestai.open` | Optional `threadId` | Create a new session or resume an existing workspace thread directly by persistent ID. Returns connecting for an in-flight open or unavailable when verification fails. |
| `sweetiebot.celestai.send` | `threadId`, `text` | Admitted with confirmed turn ID, not admitted, or uncertain. Read-only sessions with no pending attachments only. |
| `sweetiebot.celestai.cancel` | `threadId`, `turnId` | Request interruption of that exact active turn, or return not admitted/uncertain. |

The adapter shares the composer host's turn admission, cancellation, authentication, and permission checks. Adapter-created background tabs do not replace the selected conversation. Responses remain in the owning tab, and terminal events update its session indicator and last completion receipt even when the pane is hidden. It neither selects a conversation nor acknowledges or clears an unrelated composer draft. Callers must not automatically replay uncertain requests or silently fall back to a native Codex send: reconnect and inspect the thread first. A cancellation acknowledgment is not a completed turn.

For another local VS Code window or dispatcher process, use the opt-in [local route transport](../extension/codex/experimental-sidebar-routing.js). In the target extension host call `sweetiebot.celestai.createRoute` with `{ cwd, threadId }` and confirm the native dialog identifying that exact thread. The result contains a temporary secret route handle. In another trusted local extension host call `sweetiebot.celestai.sendRoute` with `{ route, text }`, or `sweetiebot.celestai.routeStatus` with `{ route }` to read the latest completion receipt. The client never opens or focuses the target window. A returned `admitted` receipt means the turn was accepted, not completed; `uncertain` must not be automatically replayed.

The route is a same-user Unix-domain socket in a private temporary directory, protected by a random capability and a one-hour lifetime. It permits only bounded read-only prompts and status for the authorized workspace/thread, not raw RPCs, transcript export, permission overrides, or direct shell execution. Treat the handle as a secret and never log or persist it. `sweetiebot.celestai.revokeRoute` with `{ cwd, threadId }` closes it; disconnect, account change, write-mode escalation, workspace changes, and extension disposal also revoke it. Revocation stops new requests, not an already admitted turn. Windows/remote hosts are not supported by this route. No TCP listener is opened.

Existing dispatcher clients can opt into these commands incrementally. Existing worktree/branch commands and native Codex handoff, commit/push queues, Kefania, Lindsey, and attribution workflows are unchanged. The Changes, Commit, and Settings controls continue to delegate to existing commands. There is no automatic dispatcher migration, cross-window discovery, worktree handoff for standalone threads, or standalone automatic commit attribution yet. Those integrations require follow-up changes and live validation; never infer that a thread should move to another checkout or grant write access based on a dispatcher request.

### Issue #915 implementation audit

This is a source-level inventory, not a claim that all features are released or that live integration has passed.

| Requirement | Status and remaining work |
| --- | --- |
| Independent App Server webview prototype | Implemented; standalone opt-in view, local stdio, and mocked transport coverage. Live CLI and VS Code smoke test needed. |
| Evaluate Agent UI SDK and Codex SDK | Source review performed; both Apache-2.0. Vue renderer and Node ESM transport require packaging, dependency/security review, and live version/concurrency tests before adoption. No SDK dependency added. |
| Own layout, composer, session list, styling, and SCM controls | Implemented for the current prototype; renderer and host regressions exercise selection, filtering, names, draft isolation, keyboard controls, and guarded SCM commands. Live layout and accessibility testing remain. |
| New/resumed chats, rich streaming, tools, approvals, attachments, models, native navigation/diffs | Implemented at prototype scope: recent workspace history, streamed safe Markdown (headings, lists, emphasis, quotes, and code), projected tool activity, bounded text/image attachments, live model/effort catalog selection, one-time command/file approval dialogs, cancellation/error notifications, native workspace file/line navigation, Git diffs, and a native unified patch preview. Full live verification and broader Markdown, tool requests, catalog/history pagination, and attachment formats remain. |
| Authentication, permissions, and native fallback | Implemented at prototype scope: Codex-managed authentication checks, account-change invalidation, trusted local workspace, read-only default, effective/managed policy checks before write opt-in and submission, one-time native approval dialogs, and an explicit official-pane fallback. Live authentication and permission lifecycle not verified. |
| Preserve and migrate dispatcher, worktree, branch, commit/push, Lindsey | Partial: existing workflows remain intact; manual SCM buttons delegate to existing commands. A small thread-targeted extension-host adapter is implemented and mock-tested. Dispatcher client migration, standalone worktree handoffs, and attribution integration remain. |
| Direct new/resumed chat tabs | Implemented at prototype scope: new tabs, persistent-ID opening and selection, reconnecting saved IDs, and a recent workspace history picker. Metadata checks reject unknown, foreign, or reported active threads before resumption; duplicate opens are fenced within the extension host. Full pagination and live cross-process coordination remain. |
| Focus-independent targeted delivery | Implemented at prototype scope: exact-thread prompt admission, background tab streaming and completion receipts, and explicitly authorized local cross-window routing. Mocked host/renderer and separate-process Unix socket tests pass. Live two-window VS Code/App Server verification and external dispatcher adoption remain. |
| Independent activity, queues, worktree association, recovery | Implemented at prototype scope: per-thread activity and FIFO queues, targeted cancellation, exact worktree-scoped durable state, pre-submission recovery markers, paused restore, and persistent-ID reopening. Live crash recovery, in-place branch tracking, and cross-window exclusive ownership remain unverified or unsupported. |
| Conflicting turns, cross-thread delivery, approvals | Partial: turn-start fencing, duplicate interrupt protection, and thread/turn filtering; command/file approval requests are scoped to the originating thread and turn, with explicit one-time native confirmation in opted-in sessions. Unsupported requests, network grants, and additional permission grants remain unavailable. |

Run `python3 scripts/ci/ci-test-runner.py run codex-app-server` for the categorized standalone regression. Before claiming parity, test two live conversations in the pane, stream while switching sessions, cancel only the intended turn, reload and reconnect without duplication, verify workspace boundaries, try text/image attachments and model selection, exercise decline/approve/cancel for scoped approvals, open native file references and diffs, and check the official pane still works. Do not treat existing native Codex DOM patches as implementations in the independent pane.

## GitHub history avatars

Sweetiebot repairs the built-in GitHub history provider's numeric noreply avatar shortcut. GitHub App bots can use an App avatar URL rather than a user avatar URL. The repair looks up the numeric public account ID via GitHub, caches verified bot avatars, preserves requested image sizes, and leaves ordinary user avatars and unavailable lookups unchanged. It uses the existing silent GitHub session when available, never asks for sign-in, and falls back to public account metadata. No commit contents or email addresses are sent by the additional lookup. The change applies to native Source Control Graph and Timeline avatars and is removed with Sweetiebot's installer. Unsupported native extension builds are skipped; a VS Code reload is required after installation.

## Codex controls

[Codex assets](../assets/codex/) cover optional composer layouts, queued prompts/edits, attachment drop handling, permissions icon, usage/reset displays and countdowns, chat labels/timestamps, dictation/promotions, Send-wing icon, and macOS **Keep awake while Codex works**. The latter is `sweetiebot.codexKeepAwake=true` by default; it releases wake protection when relevant tasks finish. This is not a promise an offline Mac or remote service will keep working.

Some controls are purely visual: a wing replaces Send and a mirrored wing replaces Stop when enabled, without changing Queue/Stop semantics; rate-limit indicators do not change quotas. A queued draft or usage estimate is not a remote API authorization.

## Composer layout

The Codex tab of Sweetiebot setup now has a drag-and-drop composer layout editor, patterned after the SCM message bar. It orders the input, attachment/usage, permissions, location, clipboard Send/Queue, and Send/Stop controls. Send/Stop shares a slot, and the Pegasus wing setting controls only its appearance. The input cannot be hidden. Hidden controls appear in **More composer controls** to reveal and invoke the original native button, preserving Codex ownership. Settings require app repair/reload; absent upstream controls are untouched and legacy toggles remain compatible.

## Workbench and browser

[Workbench assets](../assets/workbench/) implement Source Control message controls, branch picker, title-bar actions, layout tweaks and selective live patch replacement. [Browser assets](../assets/browser/) support PR handoffs and optional integration bridges. Local settings and browser callbacks must not expose App PEMs, GitHub access tokens or untrusted repository data to an arbitrary webpage.

After VS Code/Codex updates, run `python3 scripts/install.py --check`, inspect **Output → Sweetie Bot app repair**, and manually test toggles before treating the UI as compatible. Availability depends on upstream DOM and workspace permissions.

Source/test entry points: [installer](../scripts/install.py), [picker](../assets/workbench/picker.js), [Codex queued edits](../assets/codex/queued-edit.js), [Codex usage](../assets/codex/usage.js), [browser regressions](../tests/codex-webview-browser.py). See [installation](installation-and-repair.md).
