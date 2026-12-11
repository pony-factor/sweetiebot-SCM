# Reply to an AI code review after commit and push

Use the **Respond to AI Review** button in Source Control. Select the open pull request and the exact unresolved inline review thread (author, file, line, and comment are shown). Threads from any GitHub account, including bots, are eligible when the configured reviewer can reply. The picker indicates when resolution will use the checkout's GitHub account as a fallback. Make your code changes and use Sweetiebot's **normal Commit & Push** flow. The selection is saved across editor restarts.

For a fork checkout, the button searches both the configured remote repository and its GitHub-verified parent for PRs whose head matches that fork and branch. Replies go to the selected PR's repository; publishing is still checked against the checkout's configured remote.

Selecting a thread appends a fix prompt to the active Codex composer for you to review and send. If the composer is unavailable, open a Codex chat and choose **Draft fix prompt in Codex** from the pending review menu, or copy the prompt from the notification.

Once the final one-commit change is visible on the remote branch, Sweetiebot verifies the PR head and that the commit actually modifies the reviewed file. It then sends the assessment through the shared local inference request path, which applies the common payload preparation and scheduler, and asks the configured Ollama review model (`qwen2.5-coder:7b` by default) to compare **the selected review text with the published diff**. A positive, bounded explanation becomes a reply *in the original inline review thread*, with a link to the exact commit. After GitHub confirms the reply, Sweetiebot resolves the thread as the dedicated reviewer if permitted. Otherwise it verifies the checkout's GitHub account through its Git credential helper and uses that account only to resolve the thread. If neither account has permission, the reply stays posted and the thread stays open.

**Safeguards:** It does not post while a commit title is pending finalization, before the push lands, if the PR/branch changes, if multiple commits intervened, if the reviewed file was untouched, if the diff is too large, or when Ollama cannot substantiate the resolution. It does not rewrite existing GitHub comments. Failed reply/resolution operations can be retried through the same button, without intentionally duplicating the inline reply. One selection may be pending per checkout/branch. The configured dedicated AI reviewer always authors the inline reply.

If the configured Ollama model times out or is unavailable on the local server, Sweetiebot tries `qwen2.5-coder:7b` on that server. If the assessment still fails, the linked review can be retried from **Respond to AI Review**.

## AI review reply model

In **Magic Settings → GitHub & Pull Requests → AI GitHub Account**, choose **AI review reply model** from the Ollama model picker, or enter a model tag and download it before use. The preference is `sweetiebot.aiReviewModel` (Git configuration: `sweetiebot.ai-review-model`). It does not read or change the workspace-search chat model. Existing search-model selections are not migrated; select the desired review model explicitly if you previously relied on the shared setting. The default remains `qwen2.5-coder:7b`.

## AI GitHub account

In **Magic Settings → AI GitHub Account**, enter the machine user's GitHub username and click **Set up account**. Sweetiebot starts GitHub CLI sign-in, opens GitHub's device authorization page, and verifies the username after you approve access. Save the settings to use that account. **Test connection** verifies an existing login. With GitHub CLI already authenticated, you can also set the same preference in Git:

```sh
git config --global sweetiebot.ai-review-account YOUR_REVIEWER_USERNAME
```

The value is a GitHub login, not a token. Give the machine user access to the relevant repositories and verify its permission to reply. Sweetiebot selects that user's stored GitHub CLI credential and independently verifies the authenticated login. Missing credentials, a changed reviewer, or lack of reply permission stop publication. Cancel and re-select any pending review created before this setting existed.

For cross-repository upstream PRs, Kefania's App remains the first choice. If the App has no access to the upstream repository, Sweetiebot uses this verified dedicated account for the same upstream head/base comparison and publication, never the active human CLI account. Missing credentials or verification failures stop that fallback; no automatic retargeting or human-account retry occurs.

For Codex-generated standalone reviews or conversation comments, run from the Sweetiebot checkout:

```sh
node scripts/codex-review-gh.js review 123 --repo OWNER/REPO --body-file review.md
node scripts/codex-review-gh.js comment 123 --repo OWNER/REPO --body-file reply.md
```

Tell Codex to use this command for AI-authored PR reviews and comments, not the ordinary `gh pr review` or `gh pr comment`. The command permits only new comments and comment-only reviews, not approvals, changes-requested reviews, edits, merges, or Git pushes. Ordinary human GitHub commands remain unchanged. This is an explicit tool, not a global interception of all Codex terminal or connector requests.

If a review requires changes in files other than its commented file, respond manually on GitHub instead of falsely treating unrelated changes as proof. VS Code must be running to post the reply after a detached background push; the selected task resumes on restart. Ollama runs locally; no GitHub AI service receives the patch.

See also [commit workflows](commits-and-spellcheck.md) and [PR review and merge](pull-requests-and-merges.md). This guarded feature does not promise that every review issue can be substantiated or resolved by an AI assessment.
