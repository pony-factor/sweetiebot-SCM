# Experimental Codex integrations

The optional CelestAI sidebar can inspect the integrations exposed by the same Codex App Server that owns its conversations. The panel is read-only by default and refresh is user initiated; it does not poll MCP status because a status request can trigger an OAuth refresh at the MCP server.

## MCP servers

- Lists configured servers, their runtime/authentication state, and advertised tool names.
- Offers a browser sign-in action only when Codex reports that authentication is required.
- Accepts only HTTP(S) authorization URLs and matches the completion notification to the originating thread and login ID.
- Reloads MCP configuration only after an explicit confirmation.

The panel does not expose endpoint URLs, access tokens, OAuth credentials, local plugin paths, tool arguments, or tool results. MCP tool activity appears in the conversation stream. Unsupported server-initiated elicitation requests continue to fail closed rather than being accepted without a native confirmation UI.

## Skills

Skills are discovered for the active workspace. Disabled skills can be enabled after a native confirmation. Selecting an enabled skill adds the official `skill` input item and its `$skill-name` marker to the next composer submission; the file path is resolved from the App Server snapshot and is never accepted from webview input.

## Connected apps and plugins

The panel shows connector accessibility, effective enabled/callable state, display-only tool summaries, read-only hints, disabled reasons, and plugin display names when Codex provides them. It does not install or enable connectors, and it does not invoke app tools directly. App details are read in the context of the active thread so the displayed permissions match that conversation.

The panel also reads Codex plugin marketplaces and installed-plugin state. It displays marketplace, source type, installation/enabled state, availability, and public plugin metadata, but does not install, enable, or remove plugins. The independent pane does not implement side-effect approval or interactive connector elicitation; use the official Codex pane for those workflows.

## Instructions, plans, and agents

The panel displays instruction-source paths reported by `thread/start` and `thread/resume`, including applicable `AGENTS.md` files. It does not read or rewrite those files. Existing plan updates remain visible, and subagent tool-call events show their status and child thread ID without exposing the private task prompt.

Changing collaboration modes is not enabled because the available mode-list API is experimental. Cloud task delegation and retrieval are not exposed through the stable App Server methods reviewed for this implementation.

## Shared App Server isolation

Shared mode permits integration discovery only for the active workspace and the current conversation where a thread ID is required. Skill configuration writes are sent only for a path present in the host's latest skill snapshot. The webview cannot send arbitrary RPC method names, filesystem paths, URLs, or credentials.
