# Commit and spellcheck workflows

## Normal and AI-assisted commit

Sweetiebot Settings → Source control → **Skip Git hooks** skips repository hooks, including pre-commit and pre-push checks, for Git operations through Sweetiebot. It defaults to off and does not change the repository's hook configuration. With hooks enabled, both direct and background pushes add conventional Homebrew, pnpm, Volta, asdf, mise, and nvm tool locations to the inherited PATH. A background push with missing hook dependencies pauses with instructions to install them or enable this toggle before retrying.

Stage and review the exact diff. Sweetiebot retains VS Code's Git commit behavior. **Commit (Same as Source Control Button)** and **Commit with Codex Co-author** have independent initially unbound shortcuts. Existing commit text is not overwritten by the commit action; local Ollama can produce a title when the message is **blank** and AI commits are enabled. Local commit instructions come from `~/.config/sweetiebot/commit-instructions.md`, seeded by [this template](../../assets/commit-instructions.md). Git hooks, GPG signing, conflicts, remote limits and primary authorship remain relevant.

| Mode | Behavior | Default |
| --- | --- | --- |
| Commit and Commit & Push | Save the staged tree locally, finalize any temporary title in order, then consult that repository’s current Push checkbox | Standard |
| Auto-commit with Codex | Every 30 seconds when opted in: stage changed files and commit locally with co-author; no automatic push | Opt-in, **off** |

Saved values for the retired `sweetiebot.durableBackgroundCommits` VS Code setting and the older `sweetiebot.ai-commit-async` Git setting have no effect on new commits. Unfinished legacy jobs retain their recovery and push barriers.

Background recovery is in [worker](../../scripts/commits/background.py), [extension bridge](../../extension/commits/background.js) and [push recovery](../../extension/commits/recovery/push.js). macOS session/login agent and an awake machine matter while VS Code is closed. **Never amend, reset, squash, or force-push a branch with an unresolved placeholder job**; inspect recorded status first. A "pending push" indicator is not proof of a successful remote write. New placeholder titles use the configurable `sweetiebot.placeholder-prefix` setting (default `hoof_`) followed by an 11-character Base58 job ID, separate from the Git commit SHA. Change it in Sweetiebot Settings / Magic Settings under Source control. The prefix must start with a letter, use only ASCII letters, digits, hyphens, or underscores, and end with an underscore. Each pending job records the prefix it started with, so changing the setting cannot strand an in-flight commit. Recovery continues to recognize older `placeholder_` titles and legacy hexadecimal placeholders.

The Push checkbox is remembered by Git checkout path. A new checkout starts unchecked, regardless of the old native global Git post-commit setting. A workspace window inherits the remembered checkout choice until it makes its own choice for that checkout. An interactive queued commit reads its originating window's checkout-specific choice again before dispatch, even after VS Code closes. Other repositories and their queued commits are unaffected. Turn Push off during title generation to keep the commit local, or turn it on before dispatch to publish. A manual Push request remains explicit, and unattended Codex auto-commits remain local-only. Turning off the checkbox cannot recall a push already dispatched; retries of that authorized push still use the existing recovery controls.

Ordinary automatic-title commits capture the normalized staged tree once under the queue lock and create a local placeholder before rendering the diff or starting spellcheck. Changed-object sizes are checked without rendering; unusually large payloads retain the interactive size/splitting preflight. GitHub diff-display warnings pause the background job until explicitly approved, without discarding the local commit. The SCM repaint is asynchronous. A queued job retains the staged tree captured at submission. Changes staged afterward belong to a later operation. The worker resumes interrupted title generation and optional publication using the completed commit rather than staging current workspace files again. An offline remote can delay the push without requiring a new commit. Branch movement, authentication failures, and rejected pushes require guarded recovery; the worker does not force-push or merge remote history automatically. The login agent can retry only while the Mac is awake and the user session permits it.

Sweetiebot Settings → Diagnostics shows the complete queued job ID and its Git commit SHA so you can match an unfinished commit to the Source Control Graph. New diagnostic events include the repository name and durable job ID when available, without saving absolute checkout paths or commit bodies. The event table can display relative timestamps (default) or absolute local times; hovering a relative time shows the exact timestamp. Finalized job events retain their Git SHA so the graph association remains available even after a job leaves the pending queue. Previously saved events cannot retroactively acquire job IDs, and the built-in VS Code Git graph does not itself display Sweetiebot's diagnostic fields.

A co-author action adds `Co-authored-by` after a **blank line**, without replacing the Git author. Optional Codex draft/context features may read a local conversation snapshot for text generation but do not authorize unstaged changes.

## Sensitive content scanning

Enable **Sweetiebot Settings → Sensitive Content Protection → Advisory scans after local commits**, or run `git config --local sweetiebot.sensitive-scan true` in a repository that inherits this preference. Advisory scans are off by default. The detached worker scans the immutable snapshot after Sweetiebot creates the commit or placeholder. It scans complete added or changed Git blobs, including captured environment and configuration files, and leaves unstaged files alone.

When Sweetiebot finds possible secrets or personal or financial information, **View scan report** shows rule names, confidence, and locations. Reports use numbered changed files in Git diff order and omit filenames, matched values, and snippets. Decoded findings point to the source of the encoded content. The worker uses a generic title for a placeholder with findings and skips post-commit spellcheck for that commit. The background report is advisory. When the Push checkbox is selected, the publication check also runs.

To map a file number locally, run `git diff-tree --root --no-commit-id --no-renames --diff-filter=AMT -r <snapshot-sha>` with the SHA in the report. Count regular-file and symlink entries in order.

The built-in scanner reads text, common serialized credentials, UTF-16, and up to two layers of Base64, hex, URL, or escaped text. It checks Stellar seed and Bitcoin key checksums and English BIP-39 recovery phrases. It recognizes common placeholders, reserved example data, and explicitly labeled public contact information. PII formats vary by country, and contextual rules can produce false positives. Reports flag unsupported binary or LFS content and scans limited by size, file count, decoding budget, or time.

### Publication protection and review

Sweetiebot checks outgoing Git objects before manual pushes, Commit & Push, background recovery, branch publication, and local Lindsey publication. This check applies even when advisory background scanning is off or repository hooks are skipped. It inspects newly reachable commits, tags, filenames, and blobs, including files introduced and subsequently deleted in unpublished history. Publishing a new branch that introduces no Git objects to the verified destination does not require detector or policy evaluation; an incomplete outgoing-object inventory still blocks publication. Configured local models and rules also run. A shallow clone, unsupported content, exhausted scan budget, or unavailable required detector blocks publication. GitHub operations that generate commits on the server are blocked because their resulting objects cannot be scanned locally before publication.

**Sensitive content review** opens when Sweetiebot blocks publication. It groups findings by commit, numbered file, category, and detection method. Open the affected revision in the editor or open the corresponding working file to make changes. The review stores only redacted findings and Git identifiers. It contains no matched values, filenames, excerpts, or image previews.

**Rescan snapshot** rechecks the recorded objects. After remediation, retry the push to check the updated history. Clearing a finding introduced in an unpublished commit may require removing it from that commit as well as the current file. For a paused push with a completed review that policy permits you to authorize, **Authorize this push once** asks for confirmation and retries the original operation. The authorization expires after 15 minutes and applies only to the same destination, ref updates, outgoing objects, and findings. Lindsey also rechecks the PR and destination before retrying. If the original push is no longer pending, start it again from the original action. Incomplete scans remain blocked.

### Scoped policies

In **Sensitive Content Protection**, set global defaults and add policies for a host-qualified organization such as `github.com/your-org` or a repository such as `github.com/your-org/your-repo`. Repository settings override organization settings, which override global settings. Policies apply to the actual Git push destination. Credential scanning, personal and financial information, standalone images, documents including embedded images, and local text and vision models can be set independently. Custom patterns run alongside built-in detectors and follow the same JSON rule format.

Use the **Public and unknown visibility** policy to enable additional detectors or raise enforcement. Visibility is declared locally for each repository. Destinations with unknown visibility use the public policy when it is configured. This policy requires explicit allowlist entries for public addresses and contributor identities instead of accepting labels or Git attribution as public on their own.

**Audit findings** records redacted results and permits a completed scan with findings. **Block with one-time authorization** is the default. **Block without bypass** requires remediation before publication. All modes block when an enabled check cannot complete. A policy change invalidates an earlier authorization for that push.

Add exact public email addresses or exact `Name <email>` contributor identities at the narrowest applicable scope. Entries inherit from broader scopes. A contributor entry matches the exact name and address together. These allowlists apply to the built-in email detector. Credential rules, custom patterns, and contextual classifiers can still report the surrounding content.

To exclude built-in push findings for a synthetic fixture, put `# sweetiebot/artificial-stable` at the top of the file. Use `// sweetiebot/artificial-stable` for JavaScript or `<!-- sweetiebot/artificial-stable -->` for Markdown. In the destination’s repository policy, click **Add digest from file**, select the reviewed fixture, and save the policy. The settings page hashes the selected file locally. If Git normalizes line endings or otherwise changes the stored bytes, run `git cat-file blob HEAD:path/to/fixture | shasum -a 256` and add the first column under **Approved synthetic fixture SHA-256 digests**. An edit changes the digest, so review the revised fixture before adding it. Custom rules, configured classifiers, incomplete-scan checks, and file restrictions still apply.

### File restrictions

Every Sweetiebot push checks the paths introduced or changed in outgoing history. This includes merges, renames, copies, and files removed in a later commit. These restrictions block publication even in audit mode. If file size is the only finding and every required check completes, **Publish anyway** asks for explicit confirmation and retries the exact reviewed snapshot once. An outgoing snapshot change invalidates approval. **Block without bypass** requires remediation, as do prohibited paths and mixed findings. The independent GitHub warning above 50 MiB and hard limit above 100 MiB still apply.

| Rule | Built-in restriction |
| --- | --- |
| Prohibited file extensions | `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.kdbx`, `.ppk`, and `.pvk`. The patterns `**/.env` and `**/.env.*` apply at the repository root and at any nesting depth, including example, sample, template, and dist files. |
| Prohibited directories | `.ssh`, `.gnupg`, `.aws`, and `.kube` at any depth. |
| Maximum file size | 12 MiB per Git blob. Individual detectors may impose smaller scan limits. |
| Maximum file path length | 260 bytes for the entire repository-relative path, including directory separators. |

**Sensitive Content Protection** policies can add prohibited extensions or directory names, or lower either maximum. Extension and directory matching is case-insensitive. The review shows the rule and measured size or length when applicable, with raw paths omitted from records and diagnostics.

### Shared scan results

The opt-in background scan populates a private cache after the local commit or placeholder is created. Sweetiebot shares completed evidence across worktrees, VS Code windows, and on-demand repository privacy audits. A push still verifies the full outgoing Git object inventory, including unpublished history. It can reuse evidence for unchanged objects and complete scans whose detector version, rules, policy, and installed model revisions still match. Concurrent workers share completed results. Incomplete scans are retried, and **Rescan snapshot** runs the detectors fresh. Configured Gitleaks rules are evaluated on each scan.

Cache entries expire after 24 hours and contain only opaque fingerprints and redacted findings. Sweetiebot never caches Git contents, excerpts, model responses, OCR text, or image previews. Text and vision inference connects directly to loopback and uses verified local Ollama models. It doesn’t follow redirects or use proxy settings. On macOS the native extractor and optional Gitleaks process run with networking denied.

### Local Ollama contextual scanning

Choose a **Local text model** under **Sensitive Content Protection**. The picker lists models from Sweetiebot's configured Ollama endpoint. Selecting a model adds a local review for private correspondence, customer records, employee information, internal business documents, and unfamiliar credential formats. The text-model setting is independent of the vision, commit-title, spellcheck, and search models. The inherited fallback Git setting is `sweetiebot.sensitive-scan-model`.

The contextual pass reviews up to 12 excerpts, one file at a time, using an installed Ollama model through a direct loopback connection and Ollama's local-only model reference. Its report contains predefined labels and source locations. A public or uncertain classification leaves deterministic evidence intact. If the model is unavailable or reaches a coverage limit, the report retains deterministic findings and flags the incomplete contextual pass.

When a contextual model is selected, Sweetiebot uses a generic automatic title and skips post-commit spellcheck. That keeps the captured content out of those separate AI workflows. Explicit commit messages are preserved.

### Photo, screenshot, and document scanning

With sensitive content scanning enabled, Sweetiebot uses macOS Vision to read text and decode barcodes in images and PDF pages. It also reads PDF text and author attributes, inspects available image GPS and author metadata, and reads text, author metadata, and embedded images from Word, Excel, PowerPoint, and OpenDocument packages. Visible PDF images are inspected in the rendered page. The scanner also checks metadata retained in supported JPEG and JPEG 2000 images embedded in PDFs.

Under **Sensitive Content Protection**, choose a **Local vision model** to add classification by an installed local Ollama vision model. It can flag licenses, passports, identification cards, financial statements, screenshots of private conversations, medical records, and other confidential material. Enabled image and document analysis still runs OCR, barcode decoding, and metadata inspection with the vision model off. This model is independent of the text scan model.

QR and barcode payloads are scanned as data, including supported authentication, Wi-Fi, location, and identification payloads. Reports show categories, file numbers, and available page, frame, or embedded-image numbers. They omit OCR text, decoded payloads, author names, and GPS coordinates. Commits with media use a generic automatic title and skip post-commit spellcheck, while explicit commit messages are preserved.

Native extraction requires the macOS Swift toolchain on first use. OCR walks every supported PDF page and image frame in bounded batches; there is no fixed page, frame, or media-file count. Automatic scans retain their time, file-size, and finding budgets, and automatic visual classification uses up to 12 previews. The on-demand historical audit streams each media batch through the same local text and vision classifiers without that preview-count limit or an overall media deadline. Per-batch timeouts, archive expansion and media-size safeguards remain, and the report explicitly flags locked PDFs, unsupported formats, extraction failures, and incomplete coverage.
To use [Gitleaks](https://github.com/gitleaks/gitleaks) alongside the built-in credential scanner, configure a trusted local Gitleaks executable. Optionally set `sweetiebot.sensitive-scan-gitleaks-config` globally to the path of a Gitleaks TOML configuration. Sweetiebot invokes Gitleaks locally when credential scanning is enabled. It retains only rule and location metadata.

```sh
git config --global sweetiebot.sensitive-scan-gitleaks /absolute/path/to/gitleaks
git config --global sweetiebot.sensitive-scan-gitleaks-config /absolute/path/to/gitleaks.toml
```

For additional deterministic checks, set `sweetiebot.sensitive-scan-rules` globally to a local JSON file containing an array of rules. Each rule takes an `id` and Python `regex`, plus optional `group` (the captured value, default 0), `entropy` (minimum bits per character), and `category` (`secret`, `pii`, or `financial`). Rules run in the timed worker. Use generic patterns and keep sensitive values out of rule identifiers and configuration.

```json
[
  {
    "id": "internal-service-token",
    "regex": "service_token[ \\t]*=[ \\t]*(internal_[A-Za-z0-9]{24})",
    "group": 1,
    "entropy": 3.5,
    "category": "secret"
  }
]
```

## Four separate spellcheck paths

1. **Draft title** — proposes a conservative correction to the message field; confirm before using.
2. **Spellcheck Filenames** — preview-only rename suggestions; does not silently change/stage/commit files.
3. **Post-commit Markdown Spellcheck Changes** — globally opt-in. Sweetiebot hands changed Markdown to a local Inkwell SO checkout and presents its corrections as **unstaged** edits in **Spellchecks Performed**. Each Inkwell CLI invocation is admitted as background work by the shared Ollama scheduler. Sweetiebot constrains the supported CLI’s fetch transport to the shared loopback service on port 11434, rejects redirects and remote model metadata, and requires Ollama cloud features to be disabled before sending Markdown prompts. Unsupported or unavailable local inference fails rather than using a cloud model. Because Inkwell retains model selection and prompt construction, Sweetiebot uses the scheduler's exclusive unknown-model compatibility lane instead of guessing model affinity or persisting request content. Set **Inkwell SO checkout** in Sweetiebot settings if it lives outside `~/GitHub/pony-factor/inkwell-SO`. Configure the model, dialect, terminology, and correction preferences in Inkwell’s user patch at `~/Library/Application Support/inkwell-so/post-commit.patch.json` on macOS. Repository `sweetiebot.postCommitSpellcheck=true` permits the review and `false` opts out.
4. **Spellcheck Current File** — use the Markdown editor toolbar to review the whole active `.md` or `.mdx` file, including unsaved edits, with the same local Inkwell checkout and preferences. Compare the proposal before explicitly applying it; no saving, staging, or committing is performed. The review is invalidated if the original changes.
5. **Review Text with Local Spellcheck Only** — uses the configured local Ollama spellcheck model, with a preview in an editor and no ChatGPT upload. In **Sweetiebot Settings → Spellchecker → Local Spellcheck Only**, choose a saved date style: preserve original (default), month-first, day-first, ISO, US numeric, or day-first numeric. Ambiguous dates, quotations, links, citations, and code should remain untouched; review the proposed text before using it.

Markdown code, links, author quotes, protected terminology, file paths and model suggestions need manual review. For a PR review thread, use [the dedicated AI-review workflow](../github/ai-review-reply.md), not a generic spellcheck action.

Evidence: [commit wrapper](../../scripts/commits/ai.py), [co-author bridge](../../extension/commits/codex/manual.js), [filename preview](../../extension/commits/spellcheck/filename.js), [post-commit implementation](../../scripts/commits/post-spellcheck.py). See [troubleshooting](../troubleshooting.md).

If a finalized push pauses because the branch moved, recovery checks the live remote. When local and remote tips match and both exclude the old queued commit, Sweetiebot cancels that superseded push and retains its complete commit under `refs/sweetiebot/recovery/<job-id>/superseded-branch`. The job records the recovery ref and cancellation reason. Recovery preserves the index and working files; offline, unfinished, active, or divergent cases stay paused.

### Opt-in Codex excerpt for local commit generation

Codex chat text is off by default. To offer it for one repository, set
`git config --local sweetiebot.codex-commit-context true`. This does not affect
Kefania drafting or assistant attribution.

When enabled, the active Codex thread and checkout are verified before
capturing the latest labeled user turn from the native Markdown export.
Review the redacted preview, edit it, or choose **Generate Without Chat**.
The excerpt is capped at 256 UTF-8 bytes after redaction. Automated
redaction is not a guarantee; exclude anything you do not want included.
No transcript or path is written to the diagnostics log. Queued jobs retain
only the approved bounded excerpt, clear it on completion, and discard it
at generation if it is more than two minutes old or the opt-in was revoked.

In the diagnostics dashboard, expand a generation event to distinguish the
verified excerpt decision and age from its request's actual Ollama
`num_ctx` and estimated (not exact provider-reported) prompt token usage.
Codex's own model context capacity is not inferred from those estimates.
### Local Codex and ChatGPT connector attribution

The local **Commit with Codex** action keeps its configured Codex co-author.
An explicitly selected direct ChatGPT GitHub connector repair uses
`Co-authored-by: ChatGPT (Connector) <noreply@openai.com>`. It may include an
explicitly exposed numeric model after `Connector,`; it never guesses one.
The human Git author is not changed by either route.

Squash formatting keeps the two sources separate even though their
co-author email is the same, and consolidates repeated labels within each
source. A GitHub committer, shared address, or mention in commit prose does
not identify the assistant that created the change. Commits made entirely
outside Sweetiebot need an explicit provenance label from their creator;
Sweetiebot does not rewrite old commits or infer an unlabeled source.

New commits from the default local co-author action carry an explicit
`Codex (Local)` qualifier. Configured custom names and historical
unqualified Codex trailers are not relabeled as web or local by inference.
The generation prompt may separately receive verified app-server metadata
for the current checkout. Missing model/effort fields stay unavailable, and
metadata does not turn on transcript sharing.
