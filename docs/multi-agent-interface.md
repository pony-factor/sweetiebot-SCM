# Multi-agent coding interface proposal

Status: partial implementation; Claude and Antigravity have offline-testable text-only adapters. Neither external provider is enabled. This proposal follows the independent component organization in [PR #1059](https://github.com/pony-factor/sweetiebot-SCM/pull/1059), which must land or be reconciled before the implementation moves files. It does not change the existing [Codex pane](codex-and-interface.md), [local inference architecture](shared-inference-architecture.md), or native interface overrides.

## Initial implementation

The existing Codex sidebar now opens new conversations through a host-owned provider picker. Codex remains the only runnable provider; Claude and Antigravity are listed as unavailable and cannot launch or fall back to Codex. The initial provider registry lives under `extension/agents/` so the current installer includes it before the component relocation is reconciled. Regression coverage exercises selection, cancellation, workspace changes, and unavailable providers. A shared contract now defines provider-scoped session identities, capability projection, and normalized text/terminal events. Its offline-tested request lifecycle reserves unique IDs, holds early events until admission, correlates cancellation and completion, and pauses on uncertain delivery or missing events. The Codex host now reserves each journaled turn through a connection-scoped lifecycle bridge, correlates admission, agent text, completion, and cancellation, and disconnects on unverified terminal events. The original App Server, early wire-event buffer, approval handling, and durable queue/recovery journal remain authoritative for Codex-specific operations. A fresh opaque scope is used per verified connection, not as a stable cross-restart account ID. The shared tab renderer, message renderer, safe Markdown implementation, and per-tab composer draft/recall state now live under `extension/agents/`. The current Codex view consumes these modules through the existing nonce-protected webview; file actions are supplied only by the Codex-specific view wrapper. Existing Codex imports remain compatible. Generic rendering supports assistant messages labeled by provider, but the Codex host still owns the queue, settings, integration panels, and SCM handoff. A Claude SDK transport and adapter now support a single explicitly authorized text-only query through an injected reviewed runtime. They use the official SDK query interface, disable tools and filesystem settings, require API-key authentication, validate initialization and session events, and isolate cancellation. The adapter is not registered for live use: a pinned SDK/CLI, isolated runtime and effective managed-policy preflight must be verified first. Multi-turn resume, model discovery, workspace tools, and account persistence remain outstanding. The Antigravity bridge implements the [official CLI ACP integration](https://antigravity.google/docs/cli/acp/) using the [ACP v1 lifecycle](https://github.com/agentclientprotocol/agent-client-protocol/blob/main/docs/protocol/v1/overview.mdx) through an injected runtime. It verifies protocol and agent version, scopes session updates, denies permission and filesystem/terminal requests, and waits for the prompt response and worker disposal before marking completion. ACP v2 is intentionally unsupported until its different completion semantics are implemented. CLI settings and cached credentials require independent isolation and account verification; no live loader or provider registration is included. Both external adapters now require a host-supplied receipt store that reserves the exact provider/account/worktree/session/request identity before sending a prompt and records a terminal outcome before emitting completion. Reserved receipts recover as uncertain and cannot be replayed or overwritten, including after a new adapter instance. The store persists metadata only, rejects malformed records, and rechecks ownership around writes. Cross-process ownership and durable storage guarantees are host prerequisites. Codex retains its legacy journal because its account scope is connection-local; migration requires verified stable account identity. Draft/queue restoration, receipt retention and native recovery UI are not implemented for external providers. The picker now checks only the extension-owned optional runtime staging layout on explicit new-chat selection. The signed installer and repair inventories include all adapter modules but exclude local `agent-runtimes` directories. Missing and present-but-unverified runtime candidates receive distinct messages; no provider is loaded, executed, downloaded, authenticated, or enabled by detection. No external transport is enabled. This is an incremental foundation, not the three-provider acceptance milestone.

### Model selection and authentication status

The offline adapters accept an optional model identifier on a text-only submission. Claude checks the account-scoped `supportedModels()` list supplied by the reviewed SDK host and verifies the selected model in initialization; Antigravity uses the advertised ACP v1 model configuration selector and checks the returned current value before any prompt is sent. Unknown, unsupported, or unconfirmed selections are rejected. The ACP adapter distinguishes an authentication-required response from ordinary admission failure; it does not start sign-in or automatically retry. The shared sidebar now offers a native model picker when the reviewed lease supplies account-scoped model discovery. It accepts only the native selection and forwards it for independent adapter validation; unknown models, stale ownership, and pending configuration cannot start a prompt. The production host, stable account verification, and provider-level resumption remain outstanding. Both external providers remain unavailable in the picker. See the [SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript) and [ACP configuration specification](https://agentclientprotocol.com/protocol/v1/session-config-options).

### Shared sidebar routing

The native picker and common composer can now route to both external adapters through an explicitly injected reviewed host. External tabs have separate identities and in-memory transcripts, send and stop controls, and provider-labeled output. They do not enter the Codex queue, file actions, persistent history, approval, or attribution paths. Native confirmation precedes creation, and workspace changes invalidate and close the external sessions. The adapters remain single-turn and no production host is supplied; both providers remain disabled in normal installations until runtime, account, isolation, and durable ownership requirements are satisfied. The regression fixture exercises both adapters through the picker and shared session controller without contacting providers.

### Replay-safe continuation journal

The shared receipt store now supports explicit continuation after a successfully completed predecessor, preserving every admitted request ID in a bounded version-2 journal under the existing storage key. A version-1 completed receipt can be extended only when the exact predecessor is supplied; older readers fail closed on version 2. Reserved, failed, interrupted, malformed, and duplicate requests cannot be continued automatically. The original single-turn reservation API remains unchanged. A reviewed host must independently verify provider session ownership and durable storage before invoking continuation; this journal does not enable SDK or ACP resume, and the external adapters still use single-turn reservations. Tests cover competing reservations, stale predecessors, retained request IDs, malformed history, and recovery in a fresh Node process.

## Optional runtime packaging

The companion extension ships the adapter source only. The optional reviewed runtime staging root is the extension's local global-storage directory, under `agent-runtimes/`. The Claude candidate is `claude/node_modules/@anthropic-ai/claude-agent-sdk/package.json`; the Antigravity candidate is `antigravity/agy` (or `agy.exe` on Windows). These paths are discovery conventions for a future reviewed installation workflow, not instructions to install or copy credentials. Nothing is searched on PATH or in a workspace, and no executable or SDK manifest is loaded. A present file does not establish a usable or safe runtime. Exact dependency pins, artifact integrity, supported CLI versions, platform isolation, and a live approval flow must be established before enabling either provider. Keep staged files out of installer, repair, and update source payloads.

A maintenance-only inventory verifier is available in `extension/agents/runtime-verification.js`. A reviewed host policy must specify the exact provider, platform, architecture, version, and complete relative-file inventory with sizes and SHA-256 digests. It rejects unknown files, malformed paths, symlinks, multiply linked files, missing files, and mismatched digests. It never reads a staged manifest as its trust root. No reviewed production inventory is shipped yet; the verifier is not invoked by the picker and has no installation or execution authority. Verification is a point-in-time check, not a guarantee against subsequent modification. An isolated, immutable runtime and independently established provenance and effective policy remain prerequisites.

### Runtime setup review

Selecting an unavailable provider offers a native **Review runtime setup** action. It reports the fixed staging location, local presence, and inventory status only after confirmation in the same trusted local worktree. Release candidates for compatibility review are [Claude Agent SDK 0.3.346](https://github.com/anthropics/claude-agent-sdk-typescript/releases) and [Antigravity CLI 1.5.30](https://antigravity.google/docs/changelog/). These published versions are not approved runtime pins: the production inventory list is deliberately empty until exact artifacts, platform-specific dependencies, and provenance are independently reviewed. Setup does not download, install, execute, or sign in to either provider. An inventory match never changes availability.

## Goals

Build one Sweetiebot-owned agent sidebar supporting Codex, Claude, and Google Antigravity as first-class providers. All three must support the minimum interactive lifecycle before the feature can be called complete. No provider is a fallback for another. New providers must not require another copy of the composer, transcript, or worktree interface.

## Source organization

```text
components/
  scm/
  agents/
    sidebar.js
    composer.js
    view.js
    markdown.js
    sessions.js
    queue.js
    approvals.js
    ownership.js
    registry.js
    contract.js
  codex/
    adapter.js
    transport.js
    usage.js
  claude/
    adapter.js
    transport.js
    usage.js
  antigravity/
    adapter.js
    transport.js
    usage.js
tests/
  components/
    agents/
    codex/
    claude/
    antigravity/
```

These are intended responsibilities, not a requirement to create empty files. Extract only behavior that is actually shared. Retain provider-specific protocol, authentication, model discovery, policy evaluation, usage, and recovery in each provider directory. Keep `assets/` for injected native overrides and `extension/` for shared companion commands. Keep installer and repair inventories canonical, and ensure update archives include all new runtime dependencies without credentials or development fixtures.

## Frontend and workflow

- Use a common activity-bar pane and a single composer, with provider/model/effort selectors on each conversation. Show each tab's provider, workspace, activity, queue, permission status, and available usage information. Unsupported controls are absent or explicitly unavailable, not simulated.
- A new conversation chooses Codex, Claude, or Antigravity explicitly. Changing the provider creates a new session; it never silently migrates a thread, forwards a transcript, or changes the account.
- Preserve independent drafts, attachments, history, naming, plans, tool activity, approval prompts, cancellation, and streaming Markdown. Restore only provider-authorized conversations in their exact worktree. Do not import conversations from another application's private storage.
- Keep Changes, Commit, Settings, branch/worktree handoff, and keep-awake behavior in the shared interface. Use existing guarded SCM commands; agent tools must not bypass the commit/push wrapper or human confirmation requirements.
- Keep native Codex, native SCM, and other installed clients usable during migration. The unified pane is opt-in until parity and live validation are complete.

## Provider backends

| Provider | Integration | Provider-specific requirements |
| --- | --- | --- |
| Codex | Existing local App Server over JSON-RPC | Preserve reviewed protocol negotiation, thread ownership, effective managed requirements, and current session/turn reconciliation. Keep shared-process mode optional and isolated. |
| Claude | Official TypeScript Agent SDK | Use streaming input and typed events, SDK session metadata and resume, and verified permission hooks/rules. Use supported API-key or provider authentication rather than assuming a Claude subscription grants third-party SDK access. |
| Antigravity | Official Antigravity CLI Agent Client Protocol (ACP) server | Launch a verified local `agy acp` process; negotiate supported ACP version, authentication, session and client capabilities. Prefer per-session process isolation. Use protocol-defined prompt, updates, permission, cancellation, and session methods where advertised. |

### Codex

Wrap the existing adapter and App Server implementation without changing behavior first. The existing sidebar documents the supported Codex protocol revision, account invalidation, tracked request IDs, and uncertain-turn recovery. The first migration should preserve those tests before moving shared presentation logic. Do not replace the App Server with a generic chat-completions endpoint.

### Claude

The [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview) describes the supported integration and authentication policy. The [TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript) defines streaming query, session, model, and interruption interfaces. Use an explicitly installed, pinned dependency or isolated reviewed worker; do not install or launch it during ordinary VS Code startup.

Discover models and capabilities from the reviewed SDK/CLI, bind sessions to the workspace and account, and normalize events without merging provider-specific IDs. Only send one admitted prompt at a time. An interrupt receipt is not proof that every pending SDK message was canceled; keep Sweetiebot's queue outside the SDK and reconcile completion before advancing.

The [permission documentation](https://code.claude.com/docs/en/agent-sdk/permissions) describes why the approval callback alone is insufficient: some actions are approved earlier by mode, rules, or hooks. Use reviewed deny rules, tool restrictions, and effective pre-execution controls to enforce Sweetiebot policy, including on automatically approved actions. Do not enable permission bypass. Reject write-enabled sessions when effective configuration cannot be verified. Use the label Claude or Claude Agent in the Sweetiebot interface and retain Sweetiebot branding.

### Antigravity

Use the documented [Antigravity ACP integration](https://antigravity.google/docs/ide/extensions/acp/) rather than scripting the IDE, scraping its browser, or treating Antigravity as a generic Gemini API. Check the installed CLI version and ACP support without starting an authenticated session. The official integration supports provider authentication and session operations, subject to negotiation and the installed version.

Use the [ACP v1 specification](https://agentclientprotocol.com/protocol/v1/overview) as the reviewed baseline; do not assume preview protocol support. Restrict the local process to its approved workspace and implement only client callbacks that can be safely enforced. Deny unrecognized permission requests and filesystem/terminal capabilities by default. Provider-side rules and hooks can affect execution before an approval prompt; verify the effective restrictions and sandbox behavior before offering writes. Never enable automatic permission bypass.

Keep sign-in in the provider's supported flow, and scope session lists and resume to the correct account and worktree. Antigravity CLI/ACP sessions are not interchangeable with Antigravity App or IDE sessions. Show a clear unsupported-session message rather than copying provider storage or fabricating history. Expose model, mode, and configuration selectors only when advertised. Usage and account limits are optional, provider-reported fields; do not invent equivalent quota percentages.

The [Antigravity SDK](https://antigravity.google/docs/sdk/overview/) may be evaluated later for a separate supported runtime, but ACP is the interactive integration target. The [CLI headless mode](https://antigravity.google/docs/cli/headless/) is not the primary interactive transport.

## Shared adapter contract

Each adapter implements the same logical operations, with explicit capabilities, bounded asynchronous results, and normalized lifecycle events. The wire formats remain private to the respective adapter.

| Operation | Required semantics |
| --- | --- |
| discover / connect | Verify local executable or dependency, protocol compatibility, account availability, and workspace policy. Connection is explicit and cancellable. |
| list / open / resume | Scope provider session references to the owning account and exact canonical worktree; verify metadata before restoring or mutating. |
| submit | Accept a stable request ID, bounded content, and verified session/worktree identity; distinguish admitted, rejected, and uncertain outcomes. |
| events | Deliver ordered session-scoped text, tool, plan, approval, usage, lifecycle, and terminal events; unknown events cannot grant capabilities. |
| cancel | Target the exact active request, preserve queued drafts, and distinguish acknowledgment from confirmed termination. |
| approve | Match a native user decision to the exact provider, account, session, turn, and request; reject stale or duplicated decisions. |
| configure | Expose only enumerated provider models, effort levels, modes, and capabilities. Never accept arbitrary protocol commands from the webview. |
| close | Revoke approvals, release process and ownership resources, and safely preserve permitted recovery state. |

A provider session key includes the provider ID, an opaque account scope, canonical workspace identity, and provider session ID. Maintain a separate stable request ID for each user submission. The shared host owns the UI-visible lifecycle: connecting, idle, submitting, running, awaiting approval, canceling, paused, uncertain, and disconnected. A terminal event is authoritative only after ownership and correlation checks. Account scopes are opaque identifiers, not credentials.

Persist only the existing bounded local drafts, session metadata, queue entries, and recovery receipts. Never store authentication tokens, tool secrets, or approval grants in workspace state. Scope records and locks by provider and account in addition to workspace and session. Adapt existing Codex receipts without replaying them.

## Safety, privacy, and attribution

- Native inference remains local-only, with its existing Ollama controls. External coding providers are separately named, disabled by default, and require explicit opt-in identifying the selected provider and data destination before sending prompts or workspace content. Never route native spellchecking, search, scanning, or commit-title inference through a cloud coding agent.
- Workspace Trust, local-only host boundaries, and per-worktree ownership remain mandatory. Read-only is the default; no shell, writes, browser/network tools, or arbitrary MCP execution may be enabled merely because an adapter connects. If a provider cannot enforce the requested restrictions, do not enable that mode. Apply restrictions to provider-side tools and inherited hooks/plugins, not just client-side callbacks.
- Keep native confirmations tied to exact requests. Unknown policy, disconnected client, account changes, invalid workspace, and unsupported tool capabilities fail closed. Never grant permission through rendered conversation content or a background dispatcher.
- A local child process is not evidence that inference is local. Do not silently use remote agents, hosted sandboxes, or other providers. Credentials stay within documented provider authentication boundaries; avoid raw transcript/tool logging and redact diagnostic metadata.
- Record provider and verified model identity at admission; attribute only verified completed turns to actual worktree changes, using the existing human authorship and protected publication workflow. No fabricated co-authors or blanket attribution to every change. Preserve manual confirmation for ambiguous mixed-provider edits.
- Preserve existing queue bounds and recovery journal semantics. On uncertain submission or cancellation, pause and require reconciliation; never automatically replay or transfer prompts to another provider.

## Offline integration acceptance

The cross-provider fixture exercises the existing Codex lifecycle bridge and both text-only adapters together with synthetic messages and an in-memory receipt store. It checks concurrent activity, reused identifiers, isolated cancellation, ownership revocation, receipt ordering, and replay prevention. It is not a live App Server or provider compatibility test.

A separate filesystem fixture (`tests/agents/receipt-restart.js`) writes scoped receipts and reads them in a fresh Node process. It verifies that reserved deliveries remain uncertain, terminal receipts survive, replays are refused, changed accounts/worktrees are rejected, and credentials are not recorded. This sequential process restart fixture is not production storage, a power-loss durability test, a cross-process locking test, or provider conversation resumption.

Live acceptance remains blocked on verified SDK/CLI versions, runtime isolation and permissions, stable account identity, exclusive cross-host ownership, durable storage, native consent, and host integration. Use disposable worktrees and synthetic prompts for the initial live acceptance, only with explicit owner consent. Record actual versions and outcomes without credentials or transcripts. No acceptance checkbox is completed solely on offline fixture results.

## Implementation sequence and acceptance

- [ ] Land or reconcile the component relocation in #1059; preserve all existing Codex and SCM tests and installed paths.
- [ ] Extract shared adapter contract, provider registry, capability negotiation, normalized events, and fake-provider regression fixtures.
- [ ] Migrate Codex without losing current controls, ownership, approvals, queue recovery, or optional pooled connections.
- [ ] Extract shared tabs, composer, rendering, queue, history, and SCM handoff. Keep provider-specific controls capability-gated.
- [ ] Implement Claude discovery, explicit authentication, model selection, new/resume sessions, streaming, cancellation, policy enforcement, and attribution.
- [ ] Implement Antigravity ACP discovery, protocol/authentication negotiation, model and mode selection, new/resume sessions, streaming, cancellation, policy enforcement, and attribution.
- [ ] Add provider-scoped persisted identity, recovery, account invalidation, and concurrent-session tests across all three adapters. Test reused IDs across providers, stale events, crashes, duplicate approvals, queue interruption, and changed worktree identity.
- [ ] Verify no external provider launches, signs in, or transmits anything during ordinary activation or native inference. Test missing dependencies, unsupported versions, provider-side preapproval, unsafe inherited configuration, account changes, permission denial, and disabled providers.
- [ ] Verify installation, updates, repair, and dependency resolution from fresh and existing installations. Missing optional providers must not break Sweetiebot.
- [ ] Add offline fixture-driven tests to CI, with explicitly authorized live smoke tests for supported provider versions on macOS and VS Code. Exercise simultaneous Codex, Claude, and Antigravity conversations in separate worktrees, restore each session, stop one without affecting the others, and verify guarded commit attribution.
- [ ] Document provider-specific limitations, supported version ranges, sign-in/billing requirements, and recovery procedures. Do not mark the unified interface complete until the three-provider interactive lifecycle passes acceptance.

Live accounts, supported version ranges, and effective read-only/write enforcement for the new providers remain to be validated. This proposal does not authorize background automation, cross-provider transcript transfer, unattended publication, or a relaxation of the native local-inference policy.
