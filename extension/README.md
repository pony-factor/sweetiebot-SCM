# Sweetiebot companion extension

The `extension/` directory contains Sweetiebot's VS Code companion extension. It powers Source Control actions, Git worktrees, commit flows, GitHub integration, merge dashboards, Codex handoffs, and workspace search.

## Repository privacy audit

Click the shield button in the Source Control Graph header, or run **Sweetiebot: Audit Repository Privacy** from the Command Palette in a trusted workspace and select the repository if more than one is open. The audit is cancellable and runs against locally available historical Git objects, including files removed from the current checkout. It does not fetch, modify the worktree or index, change refs, rewrite history, publish reports, or perform remediation.

The read-only report lists candidate exposures with commit IDs, blob IDs, affected ref identifiers and captured tips, and category-specific remediation. Raw matched values, filenames, nonstandard ref names, commit messages, and document contents are intentionally excluded. Use the Git identifiers to investigate locally and privately. Normal Git author emails may be flagged for review.

The command also requires an installed Ollama chat model, reuses the local server at 127.0.0.1:11434, and refuses to send repository material unless the server confirms its cloud features are disabled. Set OLLAMA_NO_CLOUD=1 and restart Ollama if necessary. Select a capable local text model and, if different, an installed vision model to classify image content, document pages, text, filenames, ref names, and commit metadata. AI output is restricted to fixed category identifiers; the audit does not retain model prompts or free-form responses. AI errors or coverage limits are reported explicitly.

Text and filename checks cover common credentials (including Stellar seeds), contact information, personal identifiers, confidential content, and metadata. Checksum checks distinguish structurally valid Stellar seeds and payment-card candidates from simple patterns. Bounded in-memory ZIP/Office extraction examines document XML, member names, and embedded pictures. Optional locally installed Tesseract, pdftotext, pdfinfo, pdftoppm, and ExifTool inspect supported images, PDF pages, and metadata over stdin; they are not downloaded automatically. Nested or unsupported archives, encrypted members, and PDF pages beyond the rendering limit remain explicit coverage gaps. Other binary formats, encrypted or oversized objects, missing history, and documents needing additional inspection are explicitly identified as coverage gaps. An audit with no findings is not a guarantee that the repository is safe. Review historical access, rotate exposed credentials, and separately authorize and coordinate any history cleanup.

### Test Data Detection

Choose whether to enable Test Data Detection when starting the audit. This adds a separate report section for likely synthetic data, reserved example email domains, and test or fixture paths. AI can independently flag likely generated test data. Neither path names nor AI classifications whitelist files or suppress credential, email, physical address, or other privacy findings. Email addresses (including common obfuscation) and physical addresses have dedicated deterministic and AI categories; physical address patterns cover common street abbreviations, labeled address fields, post office boxes, and several international formats, with local AI supplementing the patterns.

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
| `codex/` | Codex, Kefania, ChatGPT handoffs, and pony metadata |
| `ui/` | Shared UI helpers, draft confirmation, notifications, and runtime utilities |

`package.json` remains at the root. Its entry point, `trust-activation.js`, gates startup on VS Code workspace trust and then activates `extension.js`. The `media/` paths also remain rooted here; third-party image credits are documented above. The SVG files in `media/` are development mirrors of `assets/imgs/` artwork; installed icons are synchronized from those shared assets to preserve VS Code's stable `media/` icon paths.

The installer uses `scripts/workspace-search.py` to **recursively package** these directories. Runtime Python helpers are installed at the extension root, whereas development-time fallback helpers live in `scripts/` at the repository root. Modules using `__dirname` must account for both layouts, and cross-directory imports must be relative to their own module directory.

Run the tests described in the repository README after changing module paths or packaging logic. Avoid introducing additional root-level feature modules without a compatibility reason.
