# Sweetiebot companion extension

The `extension/` directory contains Sweetiebot's VS Code companion extension. It powers Source Control actions, Git worktrees, commit flows, GitHub integration, merge dashboards, Codex handoffs, and workspace search.

## Repository privacy audit

Click the shield button in the Source Control Graph header, or run **Sweetiebot: Audit Repository Privacy** from the Command Palette in a trusted workspace and select the repository if more than one is open. The cancellable audit walks locally available historical Git objects, including files removed from the current checkout. It does not fetch, modify the worktree or index, change refs, rewrite history, publish reports, or perform remediation.

The audit uses the same Python and native macOS sensitive-content engine as commit scanning and push protection. It differs in traversal scope: the audit visits captured local ref tips and HEAD rather than outgoing objects. It reuses the private redacted evidence cache and classifies historical blobs, paths, ref names, and commit metadata. Findings include commit IDs, blob IDs, affected refs, and remediation guidance. Raw matched values, filenames, nonstandard ref names, commit messages, and document contents are excluded. GitHub-generated noreply attribution addresses, configured public addresses, and the canonical all-zero Stellar seed are excluded by the shared rules.

An installed local Ollama text model is required for the audit. Select a text model and, when available, a separate local vision model. The scanner verifies that cloud features are disabled before sending historical content to the loopback server. Set OLLAMA_NO_CLOUD=1 and restart Ollama if necessary. AI output is restricted to fixed rule identifiers; failed or incomplete classification is reported explicitly, and deterministic findings remain visible.

Supported images, PDFs, and Office documents are inspected using the shared native extraction, OCR, barcode, metadata, and classification pipeline. Unsupported formats, resource limits, encrypted files, missing history, and incomplete extraction are explicit coverage gaps. Absence of findings is not a guarantee of safety. Review historical access, rotate exposed credentials, and separately authorize and coordinate any history cleanup.

### Test Data Detection

Choose whether to enable Test Data Detection when starting the audit. This adds an independent report section for recognizable test and fixture paths, synthetic-data markers, and reserved example email domains. Neither path names nor markers exempt material from the shared privacy and credential rules.

## Credits

### EFS Activity Bar icon

`media/efs.svg` is an Activity Bar adaptation of the Eyes Forward Sparkle / PipBuck imagery in a Fallout: Equestria Game Wave 3 (Public Pre-Alpha) screenshot credited to The Overmare Studios.

Original source:
http://theovermare.com/blog/2016/02/wave-3-demo-better-late-than-never-edition

Reference mirror:
https://manebooru.art/images/1095883

The original imagery is credited to The Overmare Studios. This attribution does not place the underlying third-party imagery under this repository's AGPL-3.0 license.

### Codex rate-limit Twilight sticker

The optional small Codex notice links to the original Twilight Sparkle STOP illustration by **CaptainPudgeMuffin**, uploaded to Know Your Meme by **Twist** on November 5, 2016.

Attribution and original image page: https://knowyourmeme.com/photos/1188081-jack-blacks-octagon

The image is included in this repository as `assets/imgs/twi-stop.png` and embedded by the installer as a PNG data URI, rather than downloaded from an external image host at runtime. The artwork is not licensed under this repository's AGPL-3.0 license; inclusion does not imply a copyright license from the artist. If Codex blocks the embedded image, the native rate-limit notice remains visible.

## Feature modules

| Directory | Responsibility |
| --- | --- |
| `search/` | Workspace Search indexing, extraction, search UI, and Ollama helpers |
| `branches/` | Branches, worktrees, workspace state, cleanup, and sync |
| `commits/` | Commit flows, publishing, limits, and spellchecking |
| `github/` | GitHub API, pull request discovery, drafting, and sessions |
| `merge/` | Merge dashboards, Lindsey integration, review, and conflict resolution |
| `codex/` | Native Codex integrations, Kefania, ChatGPT handoffs, and pony metadata |
| `ui/` | Shared UI helpers, draft confirmation, notifications, and runtime utilities |

`package.json` remains at the root. Its entry point, `trust-activation.js`, gates startup on VS Code workspace trust and then activates `extension.js`. The `media/` paths also remain rooted here; third-party image credits are documented above. The SVG files in `media/` are development mirrors of `assets/imgs/` artwork; installed icons are synchronized from those shared assets to preserve VS Code's stable `media/` icon paths.

The independent SCM and Codex interfaces live in [`components/`](../components/README.md) at the repository root. The installer uses `scripts/search/workspace.py` to **recursively package** these directories and the component sources into the companion. Runtime Python helpers are installed at the extension root, whereas development-time fallback helpers live in `scripts/` at the repository root. Modules using `__dirname` must account for both layouts, and cross-directory imports must be relative to their own module directory.

Run the tests described in the repository README after changing module paths or packaging logic. Avoid introducing additional root-level feature modules without a compatibility reason.
