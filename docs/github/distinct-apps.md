# Separate Kefania and Lindsey GitHub App identities

Sweetiebot can route **local** PR publication through a dedicated Kefania installation
and the optional **headless** Lindsey bulk-merge runner through a different installation.
GitHub displays the actual installation's `kefania-pony[bot]` or
`lindsey-pony[bot]` account; a display-name change or a Co-authored-by trailer
cannot accomplish this.

## Provision the apps

Register two independent GitHub Apps in GitHub Developer Settings and install
them on the intended repositories. Choose the actual app slugs yourself.

| App | Contents | Pull requests | Issues |
| --- | --- | --- | --- |
| Kefania | Read | Read and write | Read and write |
| Lindsey | Read and write | Read and write | Read and write |

For Lindsey's read-only status, diff and check transport, also grant
**Checks: Read** and **Commit statuses: Read** to the Lindsey App and approve
the upgraded installation permissions.

Grant only the repositories and privileges needed. Each app needs its **App ID**
(not OAuth client ID), its own generated PEM private key and an installation
covering the repository. Keep keys out of source control, logs, issue bodies
and public review comments.

## Configure in Magic Settings

Open **Magic Settings → GitHub Apps**. Each App has an **Install App** link;
select your organization and include the intended repositories. Use **Manage
organization installations** to review access later.

Enter each App's numeric **App ID** and actual **App slug**, choose its downloaded
PEM, and click **Save App**. On macOS the private key goes directly into Keychain;
only public configuration is saved in global Git config. The page never reads a
saved key back. Choose another PEM and save to replace a key. Keychain may ask
permission when a local runner first accesses it.

Enter an `owner/repository` and click **Check connection** for each App. This
verifies the App identity, installation and requested repository permissions
without creating PRs, comments or merges. It temporarily obtains an installation
token without returning it to the page. After both checks succeed, choose
**Separate Kefania and Lindsey Apps** and click **Apply mode**. New local actions
read this configuration immediately. Choose **Legacy** to roll back.

Lindsey's connection check validates both write and read tokens. New PR also
uses Lindsey to look for an existing PR, so its installation needs **Checks:
Read** and **Commit statuses: Read** even before a merge. If permissions are
missing, the check names them; update the App and approve the changed permissions
on the organization installation before checking again.

Credential imports use a separate save action and never enter normal settings
autosave. Environment variables take precedence over saved configuration.
The Keychain import UI currently requires macOS; other platforms can use the
environment configuration below. Hosted services still require their own setup.

### Lindsey comment connection

In **Magic Settings → Lindsey**, click **Configure Lindsey comments** to jump
to the Lindsey App card under **Apps**. Select the repository to check, provide
the Lindsey App ID, slug, and a PEM key only if they have not already been saved,
and use **Check comment permissions** to verify the saved installation. This
check covers Issues and Pull requests write access alongside the existing
read-only checks, and does not post a comment, submit a review, or merge code.

For branch-sync conflicts and an already-active Git merge, **Gemma** is the
first choice in the conflict action menu. Choose **Lindsey (GPT Web)** only
when you want the web alternative. It uses Sweetiebot's shared local inference
backend with installed `gemma4:26b` in local-only Ollama. It reviews conflict
groups in bounded batches and checks each proposal against the original Git
snapshots. Gemma can request exact patches for additional changed paths from
the pinned revisions. The preview identifies those paths. Git incorporates
changes outside the reviewed files through its normal merge. If a related
group or required dependency cannot fit, resolve it manually before syncing.
Review the file diffs and approve or cancel in the editor.
For an active merge, Apply writes only the reviewed working-tree files. In a
branch sync, Apply and sync can commit and push only through the existing
publication and outgoing-object checks. If the local model, evidence, or audit is
unavailable, nothing is applied. In Lindsey’s conflict picker, Ollama comes
first and shows the chosen Gemma tag. ChatGPT and Codex stay available.
The dashboard’s local runner verifies both PR refs and previews changes in an
isolated checkout. It never commits or pushes. The CI repair runner is separate.

**Resolve and sync with Lindsey** offers the full PR repair in ChatGPT when an
open pull request matches the branch and incoming revision. The review
can include related source or tests needed for the fix. Lindsey publishes to the
PR branch after you approve the proposed edits.

For other branches, Sweetiebot discovers the resolver from the App's HTTPS
`/webhook` URL and authenticates with the saved GitHub App key. The resolver
verifies the signed request and the publishing repository's installation. This
requires a compatible local `lindsey-sync` checkout and server deployment. If
the server and Sweetiebot use different keys for the App, the server must also
trust the public key corresponding to the saved Sweetiebot key.

For a matching open PR, **Resolve and sync with Lindsey** opens a full-context
ChatGPT repair. Other branches can use the contextual conflict-hunk fallback.
Lindsey retains per-file explanations but commits related source, test, rename
and supporting changes together by repair category, skipping unchanged groups.
Remaining upstream changes are committed separately only when substantive. If the
last repair category completes the tree, it records incoming ancestry itself.
An entirely unchanged integrated tree leaves the branch untouched.
The connection is still the **Lindsey GitHub App**: its installation token is the
author of automated review and merge comments, not the GitHub user signed in to
Sweetiebot. The shortcut does not introduce a second credential store or a
separate local website. New actions use the configured App after the
**Separate Kefania and Lindsey Apps** identity mode is enabled. Already stored
macOS Keychain credentials stay in place.

For the *hosted* Lindsey Sync reviewer, local Settings is not a deployment
console: [Lindsey Sync](https://github.com/pony-factor/lindsey-sync) requires its
own configured webhook host and credentials.

## Environment configuration

Alternatively, set the following in the **Sweetiebot extension host's environment**, then
restart VS Code. A private key can be provided as PEM text or the path to a
secret file (one form per app); keep key files private (e.g. mode 0600).
Use the real app slugs; the names below are examples:

```sh
export SWEETIEBOT_KEFANIA_APP_ID='123456'
export SWEETIEBOT_KEFANIA_APP_SLUG='kefania-pony'
export SWEETIEBOT_KEFANIA_APP_PRIVATE_KEY_FILE='/private/path/kefania.pem'

export SWEETIEBOT_LINDSEY_APP_ID='567890'
export SWEETIEBOT_LINDSEY_APP_SLUG='lindsey-pony'
export SWEETIEBOT_LINDSEY_APP_PRIVATE_KEY_FILE='/private/path/lindsey.pem'

export SWEETIEBOT_BOT_IDENTITY_MODE='separate-apps'
```

`SWEETIEBOT_*_APP_PRIVATE_KEY` can be used instead of `*_PRIVATE_KEY_FILE`
for a PEM in a securely provisioned environment. Do not put live keys in
VS Code `settings.json`, `launch.json`, or shell-history commands.

When enabled, Sweetiebot validates `GET /app` against the configured slug
and ID, resolves the selected repository's active installation, and requests
an installation token **limited to that repository**. It does not send the App
private key to either local runner. Missing permissions, missing installation,
slug mismatch or an expired token **fail closed**. There is one narrow
exception for **New PR**: if the App lacks access to the selected repository,
the local PR preflight or publication retries once in `gh` CLI mode using the
user's stored local GitHub CLI login. Inherited `GH_TOKEN` and `GITHUB_TOKEN`
are cleared for that retry, and Sweetiebot neither reads nor logs the personal
token. If the CLI is not authenticated, run `gh auth login` locally. Other App
errors still fail closed. A PR opened
using this fallback belongs to the personal GitHub account rather than the App.

When GitHub confirms Lindsey has no installation access to the selected
repository, ordinary Sync uses the configured local Git identity, signing,
and push transport for its sync commit and adds the Lindsey Pony co-author
trailer. The fallback does not create reviewed per-file commits, which require
a verified Lindsey App author. Configuration and connection failures still
stop sync instead of selecting local identity.

Kefania's local `src/local-pr.js` is invoked in its existing `cli` transport
mode with this short-lived installation token via `GH_TOKEN`. This bypasses
Kefania's **currently codex-pony-only** internal App slug check without
editing its separate repository. The `gh` CLI must be installed and usable.
The old Kefania hosted/MCP flows in `pony-factor/kefania` are **not migrated**
by this Sweetiebot integration; they must be updated separately to accept the new App slug and
credentials before using those entry points with the Kefania identity.

When **Separate Kefania and Lindsey Apps** is enabled, non-handoff
Sweetiebot repository readers (including New PR's existing-PR lookup) use
repository-scoped Lindsey installation tokens. They request only read
permissions (contents, pull requests, issues, checks and statuses), cache
credentials per repository, and fail closed on App authorization errors.
If Lindsey has no installation for the repository, New PR's existing-PR lookup uses the connected VS Code GitHub account.
The native GitHub Pull Requests extension's own reads are not rerouted.

**Local merge and branch-sync handoffs do not require a Lindsey GitHub App.**
Their batch verification, merge dashboard (PR status, diffs, comments and checks),
and Git and GitHub CLI execution use the signed-in user's existing VS Code or
GH CLI credentials. This keeps exact-head, branch protection, check, and
attribution safeguards intact without silently borrowing a user's token for
bot-only reads. Inactive-window polling stays paused; primary and secondary
rate limits still apply.

**Sync to main** prefers the Lindsey installation for publication. When the
repository has no Lindsey installation, sync retains Lindsey Pony commit
attribution and pushes using the configured Git remote's normal credentials.

The optional external Lindsey `bulk-merge.js`, discovered by
Sweetiebot's `extension/lindsey-bulk-merge.js`, receives Lindsey's own
installation token. Its current safety restrictions (including linked/native
stacks and ambiguous attribution) still apply; authentication does not relax
merge policy.

## Git commit attribution

In **Separate Kefania and Lindsey Apps** mode, Git commits created by Lindsey
(e.g., automated branch-sync and conflict-resolution commits) use
`Lindsey Pony <346700433+sync@users.noreply.github.com>` as the selected Git
identity. This does not change the actual authenticated `lindsey-pony[bot]`
App actor, rename its GitHub account, or replace a verified original human
Git author on human-authored merges. Existing commits are not rewritten.

An unsigned reconciliation commit created by the background queue after a
non-fast-forward push also uses this Lindsey Git author when Separate Apps
mode is selected and the configured push remote is GitHub. Its Git committer
and push credentials remain the user's existing ones. Signed reconciliation,
legacy mode, and non-GitHub destinations keep their existing Git identity.
The queued changes themselves keep their original authors.

## What this does not change

- **ChatGPT-based bulk merging** remains a separate user-authenticated workflow:
  GitHub connector comments and merges made from ChatGPT are attributed to the
  connected **user**, not magically to Lindsey. To get bot-authored review
  comments, deploy `pony-factor/lindsey-sync` with Lindsey's App credentials
  and webhook, and request reviews through that App. Its hosted webhook already
  supports an App installation and does not need credentials from Sweetiebot.
- Installing an App does not create a command processor for `@kefania` or
  `@lindsey` issue comments. Implement and deploy an `issue_comment` webhook
  handler with HMAC verification, authorization, loop prevention and queueing
  before advertising mention-triggered tasks.
- A PR opened by Kefania shows **Kefania as PR opener**, not necessarily as its
  Git commit author. Existing human-author and squash guards remain active.
- Post-commit spellchecking defaults to `Inkwell Pony <368646427+spellcheck@users.noreply.github.com>`,
  without a model suffix. The existing `sweetiebot.spellcheck-coauthor-email`
  override remains supported. Historical, independently evidenced contributions
  retain their original credit; opening a PR as Kefania or reviewing it as Lindsey
  alone must not add codex-pony credit.
- Existing Keychain credentials and old `codex-pony` setups remain unchanged
  in `legacy` mode, which is the default. Use
  `SWEETIEBOT_BOT_IDENTITY_MODE=legacy` to roll back.

References:
- [GitHub installation authentication](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)
- https://github.com/pony-factor/kefania/blob/main/src/github.js
- https://github.com/pony-factor/lindsey-sync/blob/main/README.md

See [PR workflows](pull-requests-and-merges.md) and [the audit](../development/functionality-audit.md). These local instructions do not establish that independently hosted services are deployed.
