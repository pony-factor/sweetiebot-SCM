'use strict';
const assert = require('node:assert/strict');
const {
  parseRemote, reviewSelection, findReviewPullRequests, matchesReviewHead,
  checkPublished, parseAssessment, assessWithOllama, replyBody, publishReply, reviewFixPrompt
} = require('../../extension/codex/ai-review-reply');

async function run() {
  assert.equal(parseRemote('git@github.com:pony-factor/sweetiebot-SCM.git'),
    'pony-factor/sweetiebot-SCM');
  assert.equal(parseRemote('https://github.com/pony-factor/sweetiebot-SCM'),
    'pony-factor/sweetiebot-SCM');
  assert.equal(parseRemote('https://evil.example/repo'), null);
  assert.equal(parseRemote('https://github.com/a/b/other'), null);
  const routes = [];
  const head = { ref: 'fix/review', repo: { full_name: 'contributor/project' } };
  const request = async (_token, route) => {
    routes.push(route);
    if (route === '/repos/contributor/project') return {
      full_name: 'contributor/project', fork: true, parent: { full_name: 'upstream/project' }
    };
    if (route.startsWith('/repos/contributor/project/pulls?')) return [];
    assert.match(route, /^\/repos\/upstream\/project\/pulls\?/);
    return [
      { number: 9054, state: 'open', head },
      { number: 2, state: 'open', head: { ...head, repo: { full_name: 'other/project' } } },
      { number: 3, state: 'open', head: { ...head, ref: 'other-branch' } }
    ];
  };
  const found = await findReviewPullRequests('test', 'contributor/project', 'fix/review', request);
  assert.equal(found.length, 1);
  assert.equal(found[0].number, 9054);
  assert.equal(found[0].reviewRepository, 'upstream/project');
  assert.match(routes[2], /head=contributor%3Afix%2Freview/);
  const sameRepo = await findReviewPullRequests('test', 'contributor/project', 'fix/review',
    async (_token, route) => route.includes('/pulls?') ? [{ number: 1, state: 'open', head }] :
      { full_name: 'contributor/project', fork: false });
  assert.equal(sameRepo[0].reviewRepository, 'contributor/project');
  await assert.rejects(() => findReviewPullRequests('test', 'contributor/project', 'fix/review',
    async () => ({ full_name: 'wrong/project' })), /repository identity/);
  await assert.rejects(() => findReviewPullRequests('test', 'contributor/project', 'fix/review',
    async () => ({ full_name: 'contributor/project', fork: true })), /fork parent/);
  const current = { state: 'OPEN', headRefName: 'fix/review',
    headRepository: { nameWithOwner: 'contributor/project' } };
  assert.equal(matchesReviewHead(current, 'fix/review', 'contributor/project'), true);
  assert.equal(matchesReviewHead(current, 'fix/review', 'other/project'), false);
  assert.equal(matchesReviewHead(current, 'other-branch', 'contributor/project'), false);
  assert.equal(matchesReviewHead({ ...current, state: 'CLOSED' }, 'fix/review', 'contributor/project'), false);
  const botThread = {
    id: 'THREAD42', isResolved: false, viewerCanReply: true, viewerCanResolve: false,
    path: 'src/a.js', comments: { nodes: [{ body: 'Handle null', author: { login: 'example-app', __typename: 'Bot' } }] }
  };
  assert.deepEqual(reviewSelection([
    { ...botThread, id: 'a', viewerCanResolve: true },
    { ...botThread, id: 'b', isResolved: true },
    botThread,
    { ...botThread, id: 'd', viewerCanReply: false }
  ]).map(thread => thread.id), ['a', 'THREAD42']);
  assert.deepEqual(parseAssessment('{"resolved":true,"explanation":"Null input now returns early."}'),
    { resolved: true, explanation: 'Null input now returns early.' });
  assert.throws(() => parseAssessment('{"resolved":"yes","explanation":"Maybe"}'));
  const sha = 'b'.repeat(40), before = 'a'.repeat(40);
  const job = {
    root: '/repo', remote: 'origin', branch: 'fix/review', before,
    repo: 'pony-factor/sweetiebot-SCM', number: 42,
    path: 'src/a.js', threadId: 'THREAD42', comment: 'Handle null'
  };
  const calls = [];
  const fake = async (_root, ...args) => {
    calls.push(args);
    if (args[0] === 'symbolic-ref') return job.branch;
    if (args[0] === 'rev-parse') return sha;
    if (args[0] === 'rev-list') return '1';
    if (args[0] === 'ls-remote') return sha + '\trefs/heads/' + job.branch;
    if (args[0] === 'diff' && args.includes('--name-only')) return job.path;
    return 'diff --git a/src/a.js b/src/a.js\n+if (!value) return;';
  };
  const result = await checkPublished(job, fake);
  assert.equal(result.sha, sha);
  assert.match(result.patch, /return/);
  assert.equal(calls.at(-1)[0], 'diff');
  assert.match(replyBody(job, sha, 'Null input now returns early.'), /sweetiebot-ai-review:THREAD42/);
  const draft = reviewFixPrompt({ ...job, line: 12, url: 'https://github.com/example/project/pull/42#discussion',
    comment: 'Handle null\nInspect this branch.' });
  assert.match(draft, /src\/a\.js:12/);
  assert.match(draft, /#discussion/);
  assert.match(draft, /> Handle null\n> Inspect this branch\./);
  const attemptedModels = [];
  const requests = [];
  const reviewConfig = model => ({ workspace: { getConfiguration: section => ({
    get: (key, fallback) => {
      if (section === 'sweetiebot' && key === 'aiReviewModel') return model;
      if (section === 'sweetiebot.workspaceSearch' && key === 'ollamaUrl') return 'http://localhost:11435';
      return fallback;
    }
  }) } });
  const inferenceRequest = async (baseUrl, endpoint, payload, timeout, priority, signal, source) => {
    assert.equal(baseUrl, 'http://localhost:11435');
    assert.equal(endpoint, '/api/generate');
    assert.equal(timeout, 90000);
    assert.equal(priority, 'interactive');
    assert.equal(signal, undefined);
    assert.equal(source, 'review');
    requests.push({ baseUrl, endpoint, payload, timeout, priority, source });
    attemptedModels.push(payload.model);
    if (payload.model === 'slow-model') throw new DOMException('Simulated timeout', 'TimeoutError');
    if (payload.model === 'missing-model') throw new Error('Ollama returned 404: model missing');
    if (payload.model === 'error-model') throw new Error('Ollama returned 503: unavailable');
    return { response: '{"resolved":true,"explanation":"Handled null."}' };
  };
  assert.deepEqual(await assessWithOllama(reviewConfig('slow-model'), job, result.patch, inferenceRequest),
    { resolved: true, explanation: 'Handled null.' });
  assert.deepEqual(attemptedModels, ['slow-model', 'qwen2.5-coder:7b']);
  assert.equal(requests[0].payload.format, 'json');
  assert.equal(requests[0].payload.options.temperature, 0);
  assert.equal(requests[0].payload.options.num_predict, 600);
  assert.match(requests[0].payload.prompt, /Handle null/);
  assert.match(requests[0].payload.prompt, /Published commit patch/);
  attemptedModels.length = 0;
  requests.length = 0;
  for (const model of ['custom:review', '']) {
    assert.equal((await assessWithOllama(reviewConfig(model), job, result.patch, inferenceRequest)).resolved, true);
  }
  assert.deepEqual(attemptedModels, ['custom:review', 'qwen2.5-coder:7b']);
  attemptedModels.length = 0;
  assert.equal((await assessWithOllama(reviewConfig('missing-model'), job, result.patch, inferenceRequest)).resolved, true);
  assert.deepEqual(attemptedModels, ['missing-model', 'qwen2.5-coder:7b']);
  attemptedModels.length = 0;
  await assert.rejects(() => assessWithOllama(reviewConfig('error-model'), job, result.patch, inferenceRequest),
    /failed \(HTTP 503\)/);
  assert.deepEqual(attemptedModels, ['error-model'], 'non-retryable provider failures must not fall back');
  attemptedModels.length = 0;
  const timedOutRequest = async (_base, _endpoint, payload) => {
    attemptedModels.push(payload.model);
    throw new DOMException('Simulated timeout', 'TimeoutError');
  };
  await assert.rejects(() => assessWithOllama(reviewConfig(''), job, result.patch, timedOutRequest),
    /timed out after 90 seconds with qwen2\.5-coder:7b/);
  assert.deepEqual(attemptedModels, ['qwen2.5-coder:7b']);
  const originalFetch = globalThis.fetch;
  const mutations = [];
  const thread = { ...botThread, comments: { nodes: [...botThread.comments.nodes] } };
  const reviewer = { login: 'reviewer', accessToken: 'reviewer-token' };
  const human = { login: 'human', accessToken: 'human-token' };
  let humanCanResolve = false;
  let confirmReply = true;
  let sawPersonalLookup = false;
  globalThis.fetch = async (_url, options) => {
    const { query, variables } = JSON.parse(options.body);
    const authorization = options.headers.Authorization;
    if (query.includes('addPullRequestReviewThreadReply')) {
      assert.equal(authorization, 'Bearer reviewer-token');
      if (!confirmReply) return Response.json({ data: { addPullRequestReviewThreadReply: null } });
      mutations.push('reply');
      thread.comments.nodes.push({ body: variables.body, author: { login: reviewer.login } });
      return Response.json({ data: { addPullRequestReviewThreadReply: { comment: { id: 'reply' } } } });
    }
    if (query.includes('resolveReviewThread')) {
      assert.equal(variables.id, thread.id);
      mutations.push('resolve:' + authorization);
      return Response.json({ data: { resolveReviewThread: { thread: { id: thread.id, isResolved: true } } } });
    }
    assert.match(query, /reviewThreads/);
    const pullRequest = {
      ...current, headRefOid: sha,
      reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{
        ...thread, viewerCanResolve: authorization === 'Bearer human-token' ? humanCanResolve : thread.viewerCanResolve
      }] }
    };
    return Response.json({ data: { repository: { pullRequest } } });
  };
  try {
    const reviewJob = { ...job, headRepository: 'contributor/project' };
    const personal = async (root, repo) => {
      sawPersonalLookup = true;
      assert.equal(root, job.root);
      assert.equal(repo, 'contributor/project');
      assert.deepEqual(mutations, ['reply']);
      return human;
    };
    confirmReply = false;
    await assert.rejects(() => publishReply(reviewer, reviewJob, sha, 'Handled null.', personal), /did not confirm the inline reply/);
    assert.equal(sawPersonalLookup, false);
    confirmReply = true;
    assert.deepEqual(await publishReply(reviewer, reviewJob, sha, 'Handled null.', personal), { resolved: false });
    assert.deepEqual(mutations, ['reply']);
    humanCanResolve = true;
    assert.deepEqual(await publishReply(reviewer, reviewJob, sha, 'Handled null.', personal), { resolved: true, resolvedBy: 'human' });
    assert.deepEqual(mutations, ['reply', 'resolve:Bearer human-token']);
    thread.viewerCanResolve = true;
    sawPersonalLookup = false;
    assert.deepEqual(await publishReply(reviewer, reviewJob, sha, 'Handled null.', personal), { resolved: true, resolvedBy: 'reviewer' });
    assert.equal(sawPersonalLookup, false);
    assert.deepEqual(mutations, ['reply', 'resolve:Bearer human-token', 'resolve:Bearer reviewer-token']);
  } finally {
    globalThis.fetch = originalFetch;
  }
  const notPushed = await checkPublished(job, async (root, ...args) =>
    args[0] === 'ls-remote' ? before + '\trefs/heads/fix/review' : fake(root, ...args));
  assert.equal(notPushed, null, 'do not respond before push');
  await assert.rejects(() => checkPublished(job, async (root, ...args) =>
    args[0] === 'rev-list' ? '2' : fake(root, ...args)), /More than one commit/);
  await assert.rejects(() => checkPublished(job, async (root, ...args) =>
    args[0] === 'diff' && args.includes('--name-only') ? 'src/other.js' : fake(root, ...args)),
  /does not change the file/);
  const { cleanGhEnvironment, reviewerIdentity, reviewArguments } = require('../../extension/github/reviewer-account');
  const inherited = { PATH: '/bin', GH_TOKEN: 'human', GITHUB_TOKEN: 'human2', GH_HOST: 'other', GH_DEBUG: 'api' };
  const cleaned = cleanGhEnvironment(inherited);
  assert.equal(cleaned.GH_TOKEN, undefined);
  assert.equal(cleaned.GITHUB_TOKEN, undefined);
  assert.equal(cleaned.GH_HOST, undefined);
  assert.equal(cleaned.GH_DEBUG, undefined);
  assert.equal(inherited.GH_TOKEN, 'human');
  assert.equal(cleaned.PATH, process.platform === 'darwin' ? '/bin:/opt/homebrew/bin:/usr/local/bin' : '/bin');
  const authCalls = [];
  const auth = async (command, args, options) => {
    authCalls.push({ command, args, env: options.env });
    if (command === 'git') return { stdout: 'example-reviewer\\n' };
    if (args[0] === 'auth') {
      assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com', '--user', 'example-reviewer']);
      assert.equal(options.env.GH_TOKEN, undefined);
      return { stdout: 'bot-token\\n' };
    }
    assert.equal(options.env.GH_TOKEN, 'bot-token');
    return { stdout: 'example-reviewer\\n' };
  };
  // Use actual newline characters in mock CLI output.
  const fakeAuth = async (...args) => {
    const result = await auth(...args);
    return { stdout: result.stdout.replace(/\\n/g, '\n') };
  };
  assert.equal((await reviewerIdentity('example-reviewer', fakeAuth, inherited)).login, 'example-reviewer');
  assert.equal(authCalls.length, 3);
  await assert.rejects(() => reviewerIdentity('other-reviewer', fakeAuth, inherited), /changed/);
  await assert.rejects(() => reviewerIdentity(undefined, async () => { throw Error('missing'); }, inherited), /Configure/);
  await assert.rejects(() => reviewerIdentity(undefined, async (...args) =>
    args[1][0] === 'api' ? { stdout: 'human' } : fakeAuth(...args), inherited), /different account/);
  await assert.rejects(() => reviewerIdentity(undefined, async (...args) => {
    if (args[1][0] === 'auth') throw Error('missing');
    return fakeAuth(...args);
  }, inherited), /not authenticated/);
  await assert.rejects(() => reviewerIdentity(undefined, async (...args) => {
    if (args[1][0] === 'auth') throw Object.assign(new Error('missing executable'), { code: 'ENOENT' });
    return fakeAuth(...args);
  }, inherited), /GitHub CLI \(gh\) could not be found/);
  assert.deepEqual(reviewArguments(['review', '12', '--repo', 'owner/repo', '--body', 'AI review']),
    ['pr', 'review', '12', '--repo', 'owner/repo', '--comment', '--body', 'AI review']);
  assert.throws(() => reviewArguments(['review', '12', '--repo', 'owner/repo', '--approve', 'yes']), /Invalid/);
  assert.throws(() => reviewArguments(['comment', '12', '--repo', 'owner/repo', '--edit-last', 'yes']), /Invalid/);
  console.log('AI review reply safeguards OK');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
