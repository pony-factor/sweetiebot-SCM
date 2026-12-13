'use strict';
const { pullRequestRepository } = require('./pr-session');
const { pendingPRCommits } = require('./pr-commit-wait');
const { runKefania } = require('../codex/kefania/runner');
const { githubRepository, normalizeConversationSource, sourceWithSharedConversationUrl,
  readOptionalCodexConversation, stackedPullRequestBase } = require('./pull-request');
const { resolveForkPullRequestTarget, chooseForkPullRequestTarget } = require('./fork-pr-target');

function registerLocalPullRequestCommand(vscode, context, dependencies = {}) {
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.createLocalPullRequest', async (uri, options) => {
    const { root, remoteUrl } = await pullRequestRepository(vscode, context, uri, options?.remote);
    // The picker selected the target before this command began. A background
    // PR must use that captured branch even if the user checks out another one.
    if (typeof options?.branch !== 'string' || !options.branch || options.branch === options.base) {
      throw new Error('Select a branch other than the pull-request base.');
    }
    const url = githubRepository(remoteUrl);
    if (!url) throw new Error('The selected remote must identify a GitHub repository.');
    const waitForCommits = await (dependencies.pendingPRCommits || pendingPRCommits)(vscode, context, root, options.branch);
    if (waitForCommits) await waitForCommits();
    const resolveTarget = dependencies.resolveForkPullRequestTarget || resolveForkPullRequestTarget;
    const chooseTarget = dependencies.chooseForkPullRequestTarget || chooseForkPullRequestTarget;
    const resolveStackBase = dependencies.stackedPullRequestBase || stackedPullRequestBase;
    const stackBase = await resolveStackBase(root.fsPath, options.branch, options.base);
    const target = stackBase === options.base
      ? await resolveTarget(vscode, url, options.base)
      : { repository: url.slice('https://github.com/'.length), repositoryUrl: url, base: stackBase };
    const selected = await chooseTarget(vscode, root.fsPath, target, options.branch, {
      run: dependencies.runKefania || runKefania, priorDecision: options.forkTargetDecision
    });
    if (!selected) return { cancelled: true };
    const suppliedSource = normalizeConversationSource(options.source) || (await readOptionalCodexConversation(vscode))?.source;
    const source = sourceWithSharedConversationUrl(context, suppliedSource);
    const run = dependencies.runKefania || runKefania;
    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
      title: 'Creating new pull request with Kefania instructions', cancellable: false }, () =>
      run(root.fsPath, { repository: selected.repository,
        ...(selected.headRepository ? { headRepository: selected.headRepository } : {}),
        head: options.branch, base: selected.base, source }));
    if (result?.url) {
      // Opening the result supplies confirmation without a redundant toast
      // in the independent PR workspace.
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.parse(result.url));
    }
    if (result?.source?.reason && result.source.reason !== 'No originating conversation supplied.') {
      await vscode.window.showWarningMessage(result.source.reason);
    }
    return result;
  }));
}
module.exports = { registerLocalPullRequestCommand };
