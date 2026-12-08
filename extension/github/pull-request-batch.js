'use strict';

const { githubRepository } = require('./pull-request');
const { launchMergeSession, launchBulkSyncSession } = require('./pr-session');
const { chatgptMergeUrl, resolveChatgptActionProject } = require('../codex/chatgpt-project');
const { exactSquashTitle } = require('../merge/squash-attribution');
const { reviewPublicationInstructions } = require('../merge/review-policy');

function repositoryName(repositoryUrl) {
  const normalized = githubRepository(repositoryUrl);
  return normalized ? normalized.slice('https://github.com/'.length) : undefined;
}

function repositoryUrlForGitRepository(repository) {
  const remotes = Array.isArray(repository?.state?.remotes) ? repository.state.remotes : [];
  const ordered = [
    ...remotes.filter(remote => remote?.name === 'origin'),
    ...remotes.filter(remote => remote?.name !== 'origin')
  ];
  for (const remote of ordered) {
    const url = githubRepository(remote?.pushUrl || remote?.fetchUrl);
    if (url) return url;
  }
  return undefined;
}

async function workspaceGitHubRepositories(vscode) {
  const extension = vscode.extensions.getExtension('vscode.git');
  if (!extension) throw new Error('The VS Code Git extension is unavailable.');
  const git = await extension.activate();
  const repositories = [];
  for (const repository of git.getAPI(1).repositories) {
    const repositoryUrl = repositoryUrlForGitRepository(repository);
    if (!repositoryUrl) continue;
    repositories.push({
      repository,
      repositoryUrl,
      name: repositoryName(repositoryUrl)
    });
  }
  return repositories;
}

async function chooseRepository(vscode, repositories) {
  if (!repositories.length) throw new Error('Open a local GitHub repository first.');
  if (repositories.length === 1) return repositories[0];
  const selected = await vscode.window.showQuickPick(
    repositories.map(entry => ({
      label: entry.name,
      description: entry.repository.rootUri?.fsPath || '',
      entry
    })),
    {
      title: 'Choose a repository',
      placeHolder: 'Select the repository whose open pull requests you want to merge.'
    }
  );
  return selected?.entry;
}

async function fetchOpenPullRequests(repositoryUrl, accessToken, fetchImpl = globalThis.fetch) {
  const fullName = repositoryName(repositoryUrl);
  if (!fullName) throw new Error('The selected repository does not have a GitHub remote.');
  const [owner, repo] = fullName.split('/');
  const pulls = [];
  for (let page = 1; page <= 20; page += 1) {
    const response = await fetchImpl(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&per_page=100&page=${page}`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${accessToken}`,
          'X-GitHub-Api-Version': '2022-11-28'
        }
      }
    );
    if (!response.ok) throw await require('./rate-limit').githubResponseError(response, `GitHub pull-request lookup failed (${response.status}).`);
    const pageItems = await response.json();
    if (!Array.isArray(pageItems)) throw new Error('GitHub returned an invalid pull-request list.');
    for (const pr of pageItems) {
      if (pr?.draft || !pr?.base?.ref) continue;
      const number = Number(pr.number);
      const url = String(pr.html_url || '');
      if (!Number.isInteger(number) || number < 1 || !/^https:\/\/github\.com\//.test(url)) continue;
      pulls.push({
        number,
        title: String(pr.title || `Pull request #${number}`),
        url,
        head: String(pr.head?.ref || ''),
        headSha: String(pr.head?.sha || ''),
        headRepo: String(pr.head?.repo?.full_name || ''),
        base: String(pr.base.ref),
        baseRepo: fullName,
        stack: pr.stack && typeof pr.stack === 'object' ? pr.stack : null
      });
    }
    if (pageItems.length < 100) break;
  }
  return pulls.sort((a, b) => a.number - b.number);
}

/** Find complete selected linear chains rooted at main. A branch-name link is
 * only a preview: verify GitHub-native stack membership before merging. */
function planStackMerges(pullRequests, repositoryFullName, defaultBranch = 'main') {
  const heads = new Map();
  for (const pr of pullRequests) {
    if (!pr.head || pr.headRepo !== repositoryFullName) continue;
    heads.set(pr.head, heads.has(pr.head) ? null : pr);
  }
  const children = new Map();
  for (const pr of pullRequests) {
    if (pr.base !== defaultBranch) children.set(pr.base, (children.get(pr.base) || 0) + 1);
  }
  const ancestry = (pr, seen = new Set()) => {
    if (seen.has(pr.number)) return null;
    if (pr.base === defaultBranch) return { stackDepth: 0, stackRoot: pr.number, stackParent: null };
    // Forks, duplicate heads, cycles and branched chains cannot be inferred
    // safely as a single contiguous stack.
    if (children.get(pr.base) !== 1) return null;
    const parent = heads.get(pr.base);
    if (!parent || parent.number === pr.number) return null;
    const chain = ancestry(parent, new Set([...seen, pr.number]));
    return chain && { stackDepth: chain.stackDepth + 1, stackRoot: chain.stackRoot, stackParent: parent.number };
  };
  const ordered = pullRequests.map(pr => ({
    ...pr, ...(ancestry(pr) || { stackDepth: null, stackRoot: null, stackParent: null })
  })).sort((a, b) => {
    if (a.stackDepth === null) return b.stackDepth === null ? a.number - b.number : 1;
    if (b.stackDepth === null) return -1;
    return a.stackRoot - b.stackRoot || a.stackDepth - b.stackDepth || a.number - b.number;
  });
  return {
    ordered,
    stacked: ordered.filter(pr => pr.stackDepth > 0),
    nonMain: ordered.filter(pr => pr.base !== defaultBranch && pr.stackDepth === null)
  };
}

function squashCommitTitle(pr) {
  const number = Number(pr?.number);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Error('A squash commit requires a valid pull-request number.');
  }
  const title = String(pr?.title || '').trim();
  if (!title) throw new Error('A squash commit requires a pull-request title.');
  return exactSquashTitle(title, number);
}

async function pickPullRequests(vscode, pullRequests, engine = 'ChatGPT', { syncAll = false } = {}) {
  const picker = vscode.window.createQuickPick();
  const plan = planStackMerges(pullRequests, pullRequests[0]?.baseRepo);
  picker.items = plan.ordered.map(item => ({
    label: `${'↳ '.repeat(item.stackDepth || 0)}#${item.number} ${item.title}`,
    description: `${item.head ? item.head + ' → ' : ''}${item.base}${item.stackDepth > 0 ? ' (stacked toward main)' : item.stack ? ' (GitHub stack)' : ''}`,
    detail: item.url,
    pullRequest: pullRequests.find(pr => pr.number === item.number)
  }));
  picker.canSelectMany = true;
  picker.title = syncAll ? 'Sync all open PRs with Lindsey' : 'Squash and merge with ' + engine;
  picker.placeholder = syncAll ? 'Review selected PR branches; no PR will be merged or closed.' : 'Select pull requests and press OK.';
  if (syncAll) picker.selectedItems = [...picker.items];

  return new Promise(resolve => {
    let finished = false;
    const listeners = [];
    const finish = selection => {
      if (finished) return;
      finished = true;
      picker.hide();
      for (const listener of listeners) listener.dispose();
      picker.dispose();
      resolve(selection);
    };
    listeners.push(
      picker.onDidAccept(() => {
        finish(picker.selectedItems.flatMap(item => item.pullRequest ? [item.pullRequest] : []));
      }),
      picker.onDidHide(() => finish(undefined))
    );
    picker.show();
  });
}

function batchMergePrompt({ repositoryUrl, pullRequests, filterSyncCommitSummaries = true, omitBulletsForEmojiTitles = false, localHandoff = false, postMergeSummaries = false, postStatusUpdates = false }) {
  if (!Array.isArray(pullRequests) || !pullRequests.length) {
    throw new Error('Select at least one pull request.');
  }
  if (pullRequests.some(pr => !pr.base)) throw new Error('A selected pull request has no target branch.');
  const plan = planStackMerges(pullRequests, repositoryName(repositoryUrl));
  const hasStack = plan.stacked.length > 0 || plan.ordered.some(pr => pr.stack);
  const list = plan.ordered.map(pr =>
    `- #${pr.number}: ${pr.title} — ${pr.url} (squash title: ${JSON.stringify(squashCommitTitle(pr))}; head: ${pr.head || 'unknown'}; base: ${JSON.stringify(pr.base)}${pr.stackDepth > 0 ? `; selected parent: #${pr.stackParent}; intended destination: main` : ''}${pr.stack ? '; GitHub stack metadata present' : ''})`
  ).join('\n');
  const summary = hasStack
    ? `Squash and merge the following selected pull requests in repository ${repositoryUrl}. Complete selected stacks must land on main in ancestor-first order, with ONE separate squash commit per PR. Unrelated PRs retain their explicitly listed bases:`
    : `Squash and merge the following selected pull request${pullRequests.length === 1 ? '' : 's'} into each PR's explicitly listed base branch in repository ${repositoryUrl}:`;
  const syncFilterInstruction = filterSyncCommitSummaries
    ? 'SYNC COMMIT FILTER ENABLED (default): Omit entries whose subjects are exactly "🔄 Sync brach to main" or "🔄 Sync branch to main" (also without 🔄 or with a PR-number suffix) from final squash summaries, including their explanatory bodies. Still inspect ALL commits and preserve every verified Git author, committer and Co-authored-by trailer from filtered commits. Never remove the actual sync commits from branch history or the PR.'
    : 'SYNC COMMIT FILTER DISABLED: Include routine "Sync brach to main" and "Sync branch to main" subjects and their explanatory bodies in the squash summary as before. Still consolidate co-author trailers.';
  const emojiListInstruction = omitBulletsForEmojiTitles
    ? 'EMOJI-ONLY SUBJECT LINES ENABLED: After the sync filter has been applied, if EVERY remaining commit subject begins with an emoji, omit the leading "- " list markers from every subject and separate the unbulleted entries by one blank line so GitHub Markdown keeps each subject visually distinct. Preserve any indented descriptions beneath their associated subjects and keep the single attribution trailer block. If any retained subject lacks an emoji, keep the normal hyphen bullets throughout. With no retained entries, emit only the co-author trailers.'
    : 'EMOJI-ONLY SUBJECT LINES DISABLED (default): Keep the standard leading "- " on each squash-summary entry even if every retained commit subject begins with an emoji.';
  return [
    summary,
    list,
    syncFilterInstruction,
    emojiListInstruction,
    'Use the GitHub connection or tools available in this chat. Inspect main, every selected base and PR, and every diff before changes. Re-check each selected PR and its head/base/title just before acting. An unrelated head, title or base-branch snapshot mismatch requires fresh confirmation. Advancement of the same base branch is expected during a batch: refresh it and integrate the next selected PR without asking the user to approve the same scope again. Never merge, close, edit, or implicitly include an unselected PR.',
    'SUCCESSIVE MERGE INTEGRATION: After each verified selected merge, refresh the remaining PRs against the new base. Preserve the intentional changes that just landed and add the remaining features. Mechanical overlaps introduced by this batch should be resolved automatically through the local Git route; they are not a new human decision. Only ambiguous product/behavior choices need user input. Checks on an old, unintegrated head do not prove the current-base integration will fail; prepare the integration and require passing checks on the resulting head before merging.',
    localHandoff ? 'CONFLICT RESOLUTION: Inspect both sides and surrounding code without changing the selected head. For a straightforward mechanical conflict whose intended result is clear, return a complete resolution patch against the exact current base through the LOCAL LINDSEY CLI HANDOFF. Preserve both intentions. If human judgment is needed, return a deferred human_review entry with the actual paths and structured choices for the local Lindsey App publisher; leave that PR open and continue unrelated selected PRs. Never post it through the personal GitHub connector. Do not commit or push from the web session; delegated heads must remain at the selected SHA.' : 'CONFLICT RESOLUTION: For each selected PR with merge conflicts, inspect the conflicting files, both sides, and the surrounding code. Resolve straightforward mechanical conflicts on the selected PR branch when the intended result is clear, preserving the intended behavior of both changes. This merge request authorizes an ordinary conflict-resolution commit and fast-forward-only push on that selected branch; never rewrite its history. Re-read the updated head SHA and verify the resolution and mergeability before merging; do not keep using the pre-resolution SHA. Do not discard either side merely to make the merge succeed. If the conflict requires human judgment, leave a focused inline GitHub PR review comment on the actual conflicting code, explaining the competing intentions and available options, and asking the specific question a maintainer must answer. Check existing review threads and update the matching comment to avoid duplicate feedback. Leave that PR open and continue with unrelated safe selected PRs. If the available tools cannot inspect or safely apply a resolution or post the comment, report the exact limitation instead of claiming it was resolved or feedback was posted.',
    hasStack
      ? 'COMPLETE SELECTED STACKS: The list is ordered from closest to main upward. For GitHub-native linked stacks, first verify live GitHub stack membership, the base branch, all approvals/checks, and that the exact contiguous prefix through the highest selected PR contains ONLY selected PRs. Prefer the GitHub-native atomic stack squash operation: gh stack merge <highest-selected-PR-number> --yes --squash, or the equivalent asynchronous stack-merge REST API. Do NOT use gh pr merge or the legacy synchronous merge endpoint for a native stack. GitHub creates one squash commit per PR. If a merge queue overrides the squash method, report that limitation; do not promise squash commits. Poll/verify each actual merge result rather than assuming a queued request completed. Do not add unselected PRs just to complete a stack.'
      : 'MERGE ORDER: Process the oldest selected PRs first (lowest PR number first). Selected stack ancestors must precede their descendants. Skip a genuinely blocked PR and continue with the oldest eligible remaining PR; do not start with the newest merely because GitHub listed it first. Reassess dependencies and overlapping changes against the current base after each merge.',
    hasStack
      ? 'BRANCH-LINKED BUT NOT GITHUB-NATIVE: Do not mistake a head/base branch-name chain for verified native stack membership. If native stack merge is unavailable, only use manual ancestor-first squash and child-only replay when you can prove each child diff excludes all ancestor changes, safely retarget ONLY selected descendants to main, respect branch protections, and preserve one squash commit per PR. Do not force-push or rewrite any branch, including selected PR heads, parents, and bases. If that cannot be verified and performed safely with available tools, STOP that stack; never fall back to merging children into parent branches and calling the result delivered to main.'
      : '',
    reviewPublicationInstructions(),
    'LIVE LINDSEY DASHBOARD: This dedicated merge workspace keeps the GitHub status/diff report in the center, with four corner chat panes and additional review or repair chats as corner tabs. The dashboard independently reads GitHub PR state, commits, changed-file patches, and tagged review comments; it does not need a public comment to track integration or merge outcomes. Work systematically through every selected PR and resolve routine/mechanical conflicts independently. PUBLIC REVIEW POLICY: Publish actionable findings and substantive repair explanations only, grouped as specified below. If there is no concrete finding or substantive repair to explain, post no comment. Keep attribution checks, routine verification, integration preparation and merge bookkeeping in the background. Do not post affected-path inventories, repeat the PR summary already provided by Kefania, announce clean reviews or successful merges, or narrate executor instructions and handoffs. Group code-specific comments in one comprehensive PR review with a short summary of the changes, following the shared review publication policy. For a substantive defect or unresolved decision, use one focused, deduplicated inline comment beginning with <!-- sweetiebot-merge-review -->. Anchor the review to the exact current head commit_id, file path, line and side, and supply those verified details to the Lindsey App publisher during local handoffs. Do not substitute a top-level PR Conversation comment for an actionable inline finding. Explain the specific problem, its consequence, the relevant evidence and the fix or exact decision needed; anchor the inline comment to the exact changed code in the current diff. Leave unresolved blocking findings open and continue unrelated safe selected PRs. In automatic local handoffs, all public review instructions mean returning structured findings to the local Lindsey App publisher, never writing through a personal GitHub connection. Preserve existing reviews; return changed findings locally for the Lindsey App publisher. Do not post comments on unselected PRs. Determine merge success from the actual GitHub PR state and destination commit, never from a report.',
    'For GitHub-native stacked PRs missing selected lower ancestors, STOP and request a complete prefix: never merge one into an intermediate base or implicitly include its unselected ancestors. PRs outside complete selected stacks and without native stack membership must merge ONLY into their originally listed base branch. Do not silently merge them into main or pull in an unselected dependency. Report blockers or unexpected base changes and continue only with unrelated safe PRs.',
    localHandoff ? 'LOCAL GIT MUTATION SCOPE: Never force-push main or any protected/PR base branch. The web session must not push or rewrite any branch. Prefer incremental conflict-fix and synchronization commits with ordinary fast-forward pushes. Do not rewrite a PR merely to prepare a squash or fix its title/attribution. History rewriting is a last resort requiring explicit local approval and a verified necessity after non-rewriting routes are exhausted; the web handoff cannot grant itself that approval. Protected heads, shared heads and dependent PRs block replacement. Preserve unrelated work.' : 'Before creating or updating commits, verify the resulting tree differs from its parent and intended changes are present. Never force-push main or any protected/PR base branch. Never force-push or rewrite any branch, including selected PR heads. A fast-forward-only push is permitted for ordinary conflict fixes; if a rewrite is required, STOP the affected PR and ask the human. Preserve unrelated work.',
    localHandoff ? 'HUMAN AUTHOR PRE-MERGE GATE (NON-OPTIONAL): Verify at least one original GitHub-linked human Git author from original PR commits, never from the opener alone or a trailer. Never invent a human identity. Bot-opened PRs and PRs whose opener differs from the verified original human author MUST use the LOCAL LINDSEY CLI HANDOFF; never use native GitHub squash or push directly to main. Delegate multi-commit or unprepared PRs locally rather than declaring the local executor unavailable. The CLI independently verifies the original human, complete attribution, exact selected head/base/title and final destination commit. If GitHub assigns the squash author to a different PR opener, the CLI retains the original human in the co-author trailers.' : 'HUMAN AUTHOR PRE-MERGE GATE (NON-OPTIONAL): A selected PR MUST contain at least one original commit with a GitHub-linked User account and a genuine human Git author name/email. A human PR opener alone, a PR description, a Co-authored-by trailer, or an invented identity NEVER counts. If no original linked human can be verified, STOP before invoking ANY merge action. For bot-opened PRs, or human-opened PRs where the opener differs from the original human author, NEVER invoke the GitHub connector native squash operation: it assigns the wrong Git author. Run ONLY the read-only-preflight human-author helper for an already prepared single human-authored PR commit, and STOP if any rewrite, added title/trailer, or unsafe operation would be needed. Never switch back to GitHub native squash or directly push a replacement to main. Verify the actual destination commit Git author before reporting success.',
    'ATTRIBUTION FOR EVERY SELECTED PR: Before merging, read ALL original PR commits (paginate the commits endpoint) and inspect their Git author and committer names/emails, linked GitHub author/committer accounts, and existing Co-authored-by trailers. Preserve original human Git authors, other human committers/co-authors, and evidenced bot/AI collaborators, including contributors behind bot-opened PRs. Distinguish the original Git authors from contributors named only in trailers. Use existing commit-associated or explicitly confirmed GitHub-linked email addresses and names; never guess a private email, invent a contributor, or give credit merely because an account opened the PR. Deduplicate repeated credits for the same person/agent, but keep regular Codex and Codex Web as separate entries when both participated even though both use noreply@openai.com. If attribution cannot be established reliably for an actual original human contributor, STOP the affected PR before merging and report the limitation.',
    'SQUASH TITLE AND MESSAGE FOR EVERY SELECTED PR: Use the exact selected PR title VERBATIM as the title source (never an individual commit title), appending its (#number) suffix exactly once at the end. If that identical suffix is already present, do not duplicate it. Preserve all other original PR-title text, including other parenthesized numbers. Start commit_message with a compact chronological \'- \' bullet list of the original commit subjects, immediately below the squash title; use hyphen bullets, not \'*\', EXCEPT when the optional emoji-only format instruction explicitly applies. Preserve meaningful non-trailer commit body text as four-space-indented continuation lines wrapped at 88 columns directly under its corresponding bullet, without extra blank lines between commit entries. Strip embedded Co-authored-by lines and surrounding excess whitespace from each original commit body; deduplicate and relocate all such credits into ONE final trailer block. After the last bullet or its description, add exactly one blank line, the separator of EXACTLY TEN underscores __________ (never hyphens), another blank line, then correctly ordered Co-authored-by: Name <email> trailers. Do not duplicate the actual squash Git author as a co-author. Include the required Co-authored-by: Codex Web <noreply@openai.com> entry at its ordered position, NOT automatically at the bottom. ' + (localHandoff ? 'Delegate the proposed message for every PR to Lindsey. Preserve the verified original human as a co-author when GitHub credits a different opener.' : 'For a normal human-opened PR where the native squash Git author is verified human, the GitHub squash merge API with explicit commit_title and commit_message remains permitted. NEVER use that route when the PR opener is codex-pony[bot] or another bot: GitHub makes the opener the squash Git author even if humans appear in trailers.') + ' Supplying a custom commit message bypasses GitHub\'s default automatic co-author text: do not rely on it to preserve credit.',
    localHandoff ? 'HUMAN GIT AUTHOR, INCLUDING BOT-OPENED PRs: Use the LOCAL LINDSEY CLI HANDOFF. Success requires the GitHub merge API and a fresh merged:true PR response with the verified destination commit. Never substitute a direct squash push to main followed by closing the PR. Never replace or force-push any branch for attribution, signing, rollback or formatting. Finalization must use the configured Lindsey GitHub App, with no personal-token fallback. A different or bot PR opener is eligible for Lindsey to merge. GitHub credits that opener as the squash author, and Lindsey verifies the original human is credited in the final commit message. If those constraints cannot all be met, stop before any publication and report the exact limitation. Branch-only conflict and CI repairs may append ordinary commits; eligible PRs then squash through GitHub after checks pass. A closed PR alone is never a successful merge.' : 'HUMAN GIT AUTHOR, INCLUDING BOT-OPENED PRs: The PR opener stays unchanged and NO FORCE PUSHES OR HISTORY REWRITES ARE AUTHORIZED. The human-author helper (`node extension/merge/human-squash-merge.js owner/repo NUMBER`) only permits GitHub native REBASE of ONE pre-existing, GitHub-linked human-authored commit when that commit already has exactly the requested (#number) PR title and required Codex Web credit. This uses no git push and does not rewrite the PR branch; verify the merged destination author. For multiple original commits, a missing title/trailer, or a bot/original-author mismatch that cannot be resolved without rewriting history, STOP and leave the PR open for human review. NEVER push a squash commit directly to main, force-with-lease any PR branch, or use GitHub native squash for bot-opened PRs. Continue with unrelated safe PRs.',
    'CO-AUTHOR ORDER (HIGH TO LOW): 1. Main/original human Git authors first (most substantial/primary first when clear, otherwise original-commit order); 2. Other human contributors such as human committers and existing human co-authors; 3. regular Codex; 4. Codex Web; 5. codex-pony[bot]; 6. GitHub Copilot; 7. Ollama; 8. other bots; 9. other AI collaborators. Within tiers, preserve sensible stable order; the later bot/AI tiers are approximate. Include a tier only when that contributor actually participated, EXCEPT for the always-required Codex Web trailer. Ensure every verified original human author appears before bots and AI, even when the PR itself was opened by codex-pony[bot].',
    'KNOWN OPTIONAL IDENTITIES: When regular Codex participated, use Co-authored-by: Codex <noreply@openai.com>; separately include Co-authored-by: Codex Web <noreply@openai.com> even when regular Codex is present (do not collapse the two variants). For verified codex-pony[bot] contribution, use its observed GitHub noreply identity Co-authored-by: codex-pony[bot] <326443430+codex-pony[bot]@users.noreply.github.com>. For GitHub Copilot, prefer the GitHub noreply identity actually present in the commits; one known form is Co-authored-by: Copilot <175728472+Copilot@users.noreply.github.com>, but other Copilot agent identities exist. For evidenced Ollama contributions, preserve only the exact verified co-author name and email from the original commits, including the model-specific name when present. Never invent a generic Ollama email, and omit unverified legacy Ollama trailers rather than substituting an address. Do not add these optional entries just because their examples appear here; other bots and AIs keep their actually recorded name and verified email.',
    'NATIVE STACK METADATA SAFETY: GitHub-native atomic stack merges may not support custom per-layer squash titles, human Git authors, or commit messages. Check support BEFORE submitting the stack. If the chosen operation cannot preserve each layer\'s exact (#number) title and complete ordered human/bot/AI co-author trailers, STOP the affected stack; report this limitation rather than silently losing attribution or rewriting main after the merge.',
    'AFTER EACH COMPLETED MERGE: Fetch the resulting squash commit from its actual destination branch. Verify its first line exactly matches that PR\'s precomputed squash title, ' + (localHandoff ? 'its Git author and credits match the attribution verified by Lindsey for the selected merge route,' : 'its Git author is the verified original HUMAN (never codex-pony[bot] or another bot),') + ' and its author plus Co-authored-by trailers cover the verified original human authors and other evidenced contributors in the requested priority order, and that its message includes the required Codex Web trailer in the Codex Web position. Also verify a \'- \' subject list, no \'*\' list markers, no embedded Co-authored-by lines among entries, and only one final trailer block after exactly ten underscores __________. Report any mismatch and its commit URL rather than claiming successful attribution. Queued merges are not complete until their commits can be inspected; never amend or force-push a protected base to repair a merged commit.',
    postMergeSummaries ? 'OPTIONAL GITHUB SUMMARY ENABLED: Write each handoff explanation as a concise standalone summary beginning with "This PR" and explain the actual feature or fix, why it matters, and any verified validation or unresolved limitation. This is especially useful when the original PR description is sparse. Before drafting, inspect the PR description, existing discussion and reviews, repair/sync commit messages, and prior handoff records. Include any substantive design choices made while resolving CI failures, fixing merge conflicts, or syncing with main that have not already been explained there: describe the original problem or competing intentions, the behavior chosen, and why it preserves the intended result. Cover choices from earlier repair rounds as well as the final merge round. Do not repeat explanations already present, invent rationale, or narrate purely mechanical synchronization. Use plain prose without a heading or AI label. Omit commit references, merge confirmations, executor instructions and routine attribution bookkeeping. Include each link at most once. The local runner will publish this explanation as the Lindsey GitHub App in one deduplicated summary only after it independently verifies the merge. Do not post a summary yourself or claim checks you did not run. The actionable-findings-only policy still applies to other comments.' : '',
    require('../merge/review-policy').statusUpdateInstructions(postStatusUpdates),
    require('../merge/blocker-actions').reportOptionsInstructions(),
    'Report which PRs actually landed on main versus another branch, which were only queued, and which were blocked. Never collapse multiple selected PRs into a single squash commit or claim an intermediate-branch merge reached main.'
  ].filter(Boolean).join('\n\n');
}

function registerPullRequestBatchCommand(vscode, context, fetchImpl = globalThis.fetch, dependencies = {}) {
  const mergePullRequests = async (all) => {
    try {
      const cooldown = require('./rate-limit').activeRateLimit(vscode);
      if (cooldown) throw cooldown;
      const repositories = await workspaceGitHubRepositories(vscode);
      const selectedRepository = await chooseRepository(vscode, repositories);
      if (!selectedRepository) return;
      const session = await require('./session').githubSession(vscode);
      const pullRequests = await fetchOpenPullRequests(
        selectedRepository.repositoryUrl, session.accessToken, fetchImpl
      );
      if (!pullRequests.length) {
        vscode.window.showInformationMessage('No open, ready-for-review pull requests were found.');
        return;
      }
      const selected = all ? pullRequests
        : await pickPullRequests(vscode, pullRequests);
      if (selected === undefined) return;
      if (!selected.length) {
        vscode.window.showInformationMessage('Select at least one pull request.');
        return;
      }
      const plan = planStackMerges(selected, repositoryName(selectedRepository.repositoryUrl));
      // A native stacked PR cannot merge above unselected lower layers.
      const incompleteNative = plan.nonMain.filter(pr => pr.stack);
      if (incompleteNative.length) {
        vscode.window.showWarningMessage(
          `Select the missing lower PRs for GitHub stack member(s) ${incompleteNative.map(pr => '#' + pr.number).join(', ')}. A partial stack cannot be merged into main safely.`,
          { modal: true, detail: 'Select a contiguous prefix from main up to each desired layer; no merge request was launched.' }
        );
        return;
      }
      // A complete selected stack targets main even when intermediate PRs
      // have another selected PR's branch as their direct base.
      if (plan.nonMain.length) {
        const targets = [...new Set(plan.nonMain.map(pr => pr.base))].map(name => '"' + name + '"').join(', ');
        const selectedNumbers = new Set(selected.map(pr => pr.number));
        const missing = [...new Set(plan.nonMain.flatMap(pr => pullRequests
          .filter(candidate => candidate.head === pr.base
            && candidate.headRepo === repositoryName(selectedRepository.repositoryUrl)
            && !selectedNumbers.has(candidate.number))
          .map(candidate => '#' + candidate.number)))];
        const action = 'Continue with non-main targets';
        const choice = await vscode.window.showWarningMessage(
          `Selected PRs target ${targets}, not main, and are not part of a complete selected stack. Continue with those base branches?`,
          { modal: true, detail: missing.length
            ? `Missing selected parent PR(s): ${missing.join(', ')}. Select a complete stack to land separate squash commits on main; otherwise merge only into the stated base.`
            : 'These PRs merge into their stated bases, not automatically main. Complete selected stacks do not trigger this warning.' },
          action
        );
        if (choice !== action) return;
      }
      if (!(await vscode.commands.getCommands(true)).includes('workbench.action.browser.open')) {
        throw new Error('Update VS Code to open ChatGPT in the Integrated Browser.');
      }
      const prompt = batchMergePrompt({
        localHandoff: true,
        postStatusUpdates: vscode.workspace?.getConfiguration?.('sweetiebot')?.get('mergePostStatusUpdates', false) === true,
        postMergeSummaries: vscode.workspace?.getConfiguration?.('sweetiebot')?.get('mergePostSummaries', false) === true,
        repositoryUrl: selectedRepository.repositoryUrl,
        pullRequests: selected,
        filterSyncCommitSummaries: vscode.workspace?.getConfiguration?.('sweetiebot')?.get('filterSyncCommitSummaries', true) !== false,
        omitBulletsForEmojiTitles: vscode.workspace?.getConfiguration?.('sweetiebot')?.get('squashOmitBulletsForEmojiTitles', false) === true
      });
      const projectUrl = await resolveChatgptActionProject(vscode, context);
      if (projectUrl === undefined) return;
      const url = chatgptMergeUrl(prompt, projectUrl);
      // The browser preload polls for a ready Send button instead of waiting
      // three seconds and sending Return through macOS accessibility APIs.
      const handoff = {
        repository: repositoryName(selectedRepository.repositoryUrl),
        pullRequests: plan.ordered.map(pr => ({
          number: pr.number, title: pr.title, url: pr.url,
          head: pr.head, headSha: pr.headSha, base: pr.base
        }))
      };
      await (dependencies.launchMergeSession || launchMergeSession)(
        vscode, context, selectedRepository.repository.rootUri, url, handoff);
    } catch (error) {
      if (await require('./rate-limit').promptRateLimit(vscode, error, { context, retryPriority: 1, retry: () => mergePullRequests(all) })) return;
      vscode.window.showErrorMessage(`Unable to prepare pull-request bulk merge: ${error.message}`);
    }
  };
  const syncAllPullRequests = async uri => {
    try {
      const cooldown = require('./rate-limit').activeRateLimit(vscode);
      if (cooldown) throw cooldown;
      const repositories = await workspaceGitHubRepositories(vscode);
      const selectedRepository = uri
        ? repositories.find(entry => entry.repository.rootUri?.fsPath === uri.fsPath)
        : await chooseRepository(vscode, repositories);
      if (!selectedRepository) {
        if (uri) throw Error('The selected GitHub checkout is no longer available.');
        return;
      }
      const session = await require('./session').githubSession(vscode);
      const open = await fetchOpenPullRequests(selectedRepository.repositoryUrl, session.accessToken, fetchImpl);
      // The Lindsey executor supports writable same-repository heads, not native
      // GitHub stacks or fork heads. Shared heads must not be updated implicitly.
      const counts = new Map();
      for (const pr of open) if (pr.headRepo === selectedRepository.name) {
        counts.set(pr.head, (counts.get(pr.head) || 0) + 1);
      }
      const eligible = open.filter(pr => pr.headRepo === selectedRepository.name && !pr.stack &&
        pr.head && pr.head !== pr.base && !['main', 'master'].includes(pr.head) &&
        /^[a-f0-9]{40}$/i.test(pr.headSha) && counts.get(pr.head) === 1);
      if (eligible.length !== open.length) {
        vscode.window.showInformationMessage('Lindsey bulk sync excluded ' + (open.length - eligible.length) +
          ' open PR(s) with fork, native-stack, shared, or unsupported heads.');
      }
      if (!eligible.length) {
        vscode.window.showInformationMessage('No eligible open, ready-for-review PR branches were found.');
        return;
      }
      const selected = await pickPullRequests(vscode, eligible, 'Lindsey', { syncAll: true });
      if (!selected?.length) return;
      if (!(await vscode.commands.getCommands(true)).includes('workbench.action.browser.open')) {
        throw Error('Update VS Code to open ChatGPT in the Integrated Browser.');
      }
      const projectUrl = await resolveChatgptActionProject(vscode, context);
      if (projectUrl === undefined) return;
      const handoff = {
        repository: selectedRepository.name,
        pullRequests: planStackMerges(selected, selectedRepository.name).ordered.map(pr => ({
          number: pr.number, title: pr.title, url: pr.url, head: pr.head, headSha: pr.headSha, base: pr.base
        }))
      };
      const prompt = 'Explicit bulk synchronization of the selected open PR heads with their own current bases. ' +
        'Use Lindsey’s local branch-only runner; no merges, closures, retargets, force pushes, or unrelated CI repairs.';
      await (dependencies.launchBulkSyncSession || launchBulkSyncSession)(
        vscode, context, selectedRepository.repository.rootUri, chatgptMergeUrl(prompt, projectUrl), handoff);
    } catch (error) {
      if (await require('./rate-limit').promptRateLimit(vscode, error, { context, retryPriority: 1, retry: () => syncAllPullRequests(uri) })) return;
      vscode.window.showErrorMessage('Unable to prepare Lindsey bulk sync: ' + error.message);
    }
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('sweetiebot.openPullRequestBatchChat', () => mergePullRequests(false)),
    vscode.commands.registerCommand('sweetiebot.mergeAllPullRequests', () => mergePullRequests(true)),
    vscode.commands.registerCommand('sweetiebot.syncAllPullRequests', syncAllPullRequests)
  );
}

module.exports = {
  repositoryName,
  repositoryUrlForGitRepository,
  workspaceGitHubRepositories,
  fetchOpenPullRequests,
  pickPullRequests,
  planStackMerges,
  squashCommitTitle,
  batchMergePrompt,
  registerPullRequestBatchCommand
};
