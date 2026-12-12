'use strict';

// Prefer leaving the original PR branch unchanged for a squash.
// GitHub's native squash attributes bot-opened PRs to the bot. The only
// no-rewrite, single-commit exception is a pre-existing, already human-authored
// PR commit with the exact intended title and verified credits. Rebase-merging
// that commit preserves its original Git author while leaving the PR head alone.
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { existsSync } = require('node:fs');
const { splitSquashTrailers, squashMessage, readCommits } = require('./squash-attribution');

const exec = promisify(execFile);
const SHA = /^[a-f\d]{40}$/i;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const gh = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find(existsSync) || 'gh';

function verifiedHumanAuthor(commits) {
  if (!Array.isArray(commits) || !commits.length) throw Error('Original PR commits are unavailable.');
  const candidates = commits.filter(item => {
    const git = item?.commit?.author;
    const account = item?.author;
    return account?.type === 'User' && typeof account.login === 'string' &&
      !/\[bot\]$/i.test(account.login) &&
      typeof git?.name === 'string' && git.name.trim() &&
      !/\[bot\]|^codex(?: web)?$|^copilot$|^ollama/i.test(git.name.trim()) &&
      typeof git?.email === 'string' && /^[^\s<>]+@[^\s<>]+$/.test(git.email);
  });
  if (!candidates.length) {
    throw Error('No verified original human Git author with a linked GitHub account; refusing bot-authored merge.');
  }
  const chosen = candidates[0];
  const author = { name: chosen.commit.author.name.trim(), email: chosen.commit.author.email.trim() };
  if (/[<>\r\n]/.test(author.name)) throw Error('Invalid human Git author identity.');
  return { ...author, login: chosen.author.login };
}

function humanAuthor(commits) {
  const { name, email } = verifiedHumanAuthor(commits);
  return { name, email };
}

function verifyCommit(commit, expected, author, { authorLogin, allowBot = false, committer } = {}) {
  const message = commit?.commit?.message?.replace(/\r\n/g, '\n').trimEnd();
  const gitAuthor = commit?.commit?.author;
  if (message !== expected.trimEnd() ||
      !gitAuthor?.name || !gitAuthor.email ||
      (author && (gitAuthor.name !== author.name || gitAuthor.email !== author.email)) ||
      (authorLogin && commit?.author?.login?.toLowerCase() !== authorLogin.toLowerCase()) ||
      (!allowBot && /\[bot\]|codex-pony/i.test(gitAuthor.name)) ||
      (committer && (commit?.commit?.committer?.name !== committer.name || commit?.commit?.committer?.email !== committer.email))) {
    throw Error('Merged commit author or exact squash message differs; do not claim a verified merge.');
  }
}


async function humanSquashMerge(repository, number, { api, nativeAPI, gitToken, allowHistoryRewrite = false, localGitMerge = false, expected: selected, localMerge, trailerSeparatorStyle,
  directLocal = false, repositoryPath, requireSignedCommit = false, onProgress, confirmLocalPublication,
  getAppActor = require('../github/app-commit-identity').configuredMergeActor } = {}) {
  if (!REPO.test(repository) || !Number.isSafeInteger(number) || number <= 0) {
    throw Error('Invalid repository or PR number.');
  }
  const appActor = directLocal ? null : await getAppActor(repository);
  if (appActor) { api = appActor.api; gitToken = appActor.gitToken; }
  api ||= require('../github/user-api').legacyAPI(require('./pull-request').githubApi);

  const root = 'repos/' + repository;
  const prPath = root + '/pulls/' + number;
  const original = await api(prPath);
  const base = original?.base?.ref;
  const head = original?.head?.ref;
  const headSha = original?.head?.sha;
  if (directLocal && (original?.mergeable === false || original?.mergeable_state === 'dirty')) {
    throw Object.assign(Error('Resolve overlapping edits on this pull request before squashing.'),
      { code: 'SWEETIEBOT_MERGE_CONFLICT' });
  }
  if (original?.state !== 'open' || original.draft || original.merged_at ||
      original?.stack || original.mergeable !== true ||
      original?.head?.repo?.full_name?.toLowerCase() !== repository.toLowerCase() ||
      original?.base?.repo?.full_name?.toLowerCase() !== repository.toLowerCase() ||
      !SHA.test(headSha || '') ||
      !head || !base || head === base || head === 'main' || head === 'master') {
    throw Error('PR must be open, mergeable, unstacked, and have a distinct head and base.');
  }

  if (selected && (selected.headSha !== headSha || selected.head !== head || selected.base !== base || selected.title !== original.title)) {
    throw Error('Selected PR head, base or title changed before the local Git handoff.');
  }

  // PR base.sha can lag behind the branch even on a fresh PR response.
  // Snapshot the branch itself and recheck it before the merge write.
  const readBaseTip = async () => {
    const branch = await api(root + '/branches/' + encodeURIComponent(base));
    if (!SHA.test(branch?.commit?.sha || '')) throw Error('Cannot verify the current PR base branch tip.');
    return branch.commit.sha;
  };
  const baseSha = await readBaseTip();

  const commits = await readCommits(async ([endpoint]) => api(endpoint), repository, number);
  const author = humanAuthor(commits);
  if (directLocal || localGitMerge || appActor) {
    localMerge ||= require('./local-human-squash').humanSquashMerge;
    return localMerge(repository, number, {
      api, nativeAPI, gitToken, localGitMerge: true, allowHistoryRewrite: false, getAppActor: async () => appActor,
      directLocal, repositoryPath, requireSignedCommit, onProgress, confirmLocalPublication,
      expected: { headSha, baseSha, head, base, title: original.title }
    });
  }
  const publishLocalSquash = () => {
    localMerge ||= require('./local-human-squash').humanSquashMerge;
    return localMerge(repository, number, {
      api, nativeAPI, gitToken, localGitMerge: true, allowHistoryRewrite: false,
      getAppActor: async () => appActor,
      expected: { headSha, baseSha, head, base, title: original.title }
    });
  };
  if (commits.length !== 1) {
    if (allowHistoryRewrite) return publishLocalSquash();
    throw Error('No-force-push policy: cannot squash multiple original PR commits under a verified human author without rewriting the PR branch. No push was attempted. Use Merge preserving commits to retain the original history.');
  }
  const originalCommit = commits[0];
  if (originalCommit.sha && originalCommit.sha !== headSha) {
    throw Error('PR head does not match its only original commit; refusing the merge.');
  }
  const existing = String(originalCommit.commit?.message || '').replace(/\r\n?/g, '\n').trimEnd();
  const expectedTitle = squashMessage(original.title, number, commits, { primaryAuthor: author }).title;
  const sections = splitSquashTrailers(existing, trailerSeparatorStyle);
  const validTrailers = sections.length === 2
    ? sections[1].split('\n').every(line => /^Co-authored-by: .+ <[^<>\s]+@[^<>\s]+>$/.test(line))
    : sections.length === 1 && !existing.split('\n').some(line => /^Co-authored-by:/i.test(line));
  if (existing.split('\n', 1)[0] !== expectedTitle || !validTrailers) {
    if (allowHistoryRewrite) return publishLocalSquash();
    throw Error('No-force-push policy: the single original human-authored commit is not already prepared with the exact PR title and valid configured co-author separator/trailers. No push was attempted. Use Merge preserving commits rather than rewriting this PR branch.');
  }
  const repositoryInfo = await api(root);
  if (repositoryInfo?.allow_rebase_merge !== true) {
    throw Error('GitHub rebase merging is disabled; no non-rewriting human-authored squash is available.');
  }

  // Re-read both tips immediately before the only write: the GitHub PR rebase
  // merge. This operation never pushes to (or changes the history of) the head.
  const fresh = await api(prPath);
  if (fresh?.state !== 'open' || fresh.draft || fresh.merged_at ||
      fresh.title !== original.title || fresh.head?.ref !== head || fresh.head?.sha !== headSha ||
      fresh.base?.ref !== base || fresh.stack || await readBaseTip() !== baseSha) {
    throw Error('PR head or base changed before merge; the PR remains untouched.');
  }
  const outcome = await api(prPath + '/merge', 'PUT',
    ['-f', 'sha=' + headSha, '-f', 'merge_method=rebase']);
  if (outcome?.merged !== true || !SHA.test(outcome.sha || '')) {
    throw Error('GitHub did not confirm the human-authored rebase merge.');
  }
  const destination = await api(root + '/commits/' + outcome.sha);
  verifyCommit(destination, existing, author);
  const merged = await api(prPath);
  if (!merged?.merged || merged.base?.ref !== base || merged.merge_commit_sha !== outcome.sha) {
    throw Error('Merged PR destination or bookkeeping could not be verified.');
  }
  return { merged: true, sha: outcome.sha, author, base, number,
    url: 'https://github.com/' + repository + '/commit/' + outcome.sha };
}

if (require.main === module) {
  const [repository, rawNumber] = process.argv.slice(2);
  humanSquashMerge(repository, Number(rawNumber)).then(result => {
    process.stdout.write(JSON.stringify(result) + '\n');
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
module.exports = { humanAuthor, verifiedHumanAuthor, verifyCommit, humanSquashMerge };
