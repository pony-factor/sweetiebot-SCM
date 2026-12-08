'use strict';
const assert = require('node:assert/strict');
const { kefaniaChildEnvironment, missingAppRepositoryAccess, runKefania,
  createPublicationActions, DESCRIPTION_TRAILER } = require('../../extension/codex/kefania/runner');
const { gitCredentialIdentity } = require('../../extension/github/reviewer-account');

async function run() {
  const legacy = await kefaniaChildEnvironment('pony-factor/example', {
    botOnly: true, env: { PATH: '/bin', GH_TOKEN: 'personal-token',
      SWEETIEBOT_PR_PERSONAL_OPENER: '1', SWEETIEBOT_PR_STARLIGHT_OPENER: '1' }
  });
  assert.equal(legacy.KEFANIA_GITHUB_AUTH, 'app');
  assert.equal(legacy.GH_TOKEN, 'personal-token');
  assert.equal(legacy.SWEETIEBOT_PR_PERSONAL_OPENER, undefined);
  assert.equal(legacy.SWEETIEBOT_PR_STARLIGHT_OPENER, undefined);

  const directLegacy = await kefaniaChildEnvironment('pony-factor/example',
    { env: { PATH: '/bin' } });
  assert.equal(directLegacy.KEFANIA_GITHUB_AUTH, undefined);

  const env = {
    PATH: '/bin', GH_TOKEN: 'personal-token',
    KEFANIA_GITHUB_APP_ID: 'old-id',
    KEFANIA_GITHUB_PRIVATE_KEY: 'old-key',
    KEFANIA_GITHUB_INSTALLATION_ID: 'old-installation',
    SWEETIEBOT_BOT_IDENTITY_MODE: 'separate-apps',
    SWEETIEBOT_KEFANIA_APP_PRIVATE_KEY: 'sensitive-key',
    SWEETIEBOT_LINDSEY_APP_PRIVATE_KEY: 'other-sensitive-key'
  };
  let calls = 0;
  const child = await kefaniaChildEnvironment('pony-factor/example', {
    botOnly: true, env, async roleToken(role, repository, options) {
      calls++;
      assert.equal(role, 'kefania');
      assert.equal(repository, 'pony-factor/example');
      assert.equal(options.env, env);
      return { token: 'kefania-installation-token' };
    }
  });
  assert.equal(calls, 1);
  assert.equal(child.KEFANIA_GITHUB_AUTH, 'cli');
  assert.equal(child.GH_TOKEN, 'kefania-installation-token');
  assert.equal(child.GITHUB_TOKEN, 'kefania-installation-token');
  assert.equal(child.SWEETIEBOT_PR_PERSONAL_OPENER, undefined);
  assert.equal(child.KEFANIA_GITHUB_PRIVATE_KEY, undefined);
  assert.equal(child.KEFANIA_GITHUB_APP_ID, undefined);
  assert.equal(child.KEFANIA_GITHUB_INSTALLATION_ID, undefined);
  assert.equal(child.SWEETIEBOT_KEFANIA_APP_PRIVATE_KEY, undefined);
  assert.equal(child.SWEETIEBOT_LINDSEY_APP_PRIVATE_KEY, undefined);
  assert.equal(env.GH_TOKEN, 'personal-token', 'Never change the parent environment');
  const personal = await kefaniaChildEnvironment('pony-factor/example', {
    personalCli: true, repositoryPath: '/tmp/fork', headRepository: 'any-user/fork', env,
    async personal(checkout, repository, source) {
      assert.equal(checkout, '/tmp/fork');
      assert.equal(repository, 'any-user/fork');
      assert.equal(source.GH_TOKEN, undefined, 'Ignore inherited tokens');
      return { login: 'any-user', accessToken: 'verified-personal-token' };
    },
    async roleToken() { throw Error('Personal mode must not request an App token'); }
  });
  assert.equal(personal.KEFANIA_GITHUB_AUTH, 'cli');
  assert.equal(personal.GH_TOKEN, 'verified-personal-token');
  assert.equal(personal.GITHUB_TOKEN, 'verified-personal-token');
  assert.equal(personal.SWEETIEBOT_PR_PERSONAL_OPENER, '1');
  assert.equal(personal.KEFANIA_GITHUB_PRIVATE_KEY, undefined);
  assert.equal(personal.KEFANIA_GITHUB_APP_ID, undefined);
  assert.equal(env.GH_TOKEN, 'personal-token');

  const reviewer = await kefaniaChildEnvironment('upstream/project', {
    botOnly: true, reviewerCli: true, env,
    async reviewer(_expected, _run, source) {
      assert.equal(source.GH_TOKEN, undefined);
      assert.equal(source.SWEETIEBOT_KEFANIA_APP_PRIVATE_KEY, undefined);
      return { login: 'dedicated-reviewer', accessToken: 'verified-reviewer-token' };
    },
    async roleToken() { throw Error('Reviewer mode must not request an App token'); }
  });
  assert.equal(reviewer.KEFANIA_GITHUB_AUTH, 'cli');
  assert.equal(reviewer.GH_TOKEN, 'verified-reviewer-token');
  assert.equal(reviewer.GITHUB_TOKEN, 'verified-reviewer-token');
  assert.equal(reviewer.SWEETIEBOT_PR_PERSONAL_OPENER, undefined);
  assert.equal(reviewer.SWEETIEBOT_PR_STARLIGHT_OPENER, undefined);
  assert.equal(reviewer.KEFANIA_GITHUB_PRIVATE_KEY, undefined);
  assert.equal(env.GH_TOKEN, 'personal-token');
  const starlight = await kefaniaChildEnvironment('upstream/project', {
    reviewerCli: true, env,
    async reviewer() { return { login: 'starlight-pony', accessToken: 'verified-reviewer-token' }; }
  });
  assert.equal(starlight.SWEETIEBOT_PR_STARLIGHT_OPENER, '1');
  await assert.rejects(kefaniaChildEnvironment('upstream/project', {
    reviewerCli: true, env, async reviewer() { throw Error('Reviewer not authenticated'); }
  }), /not authenticated/);

  const credential = await gitCredentialIdentity('/tmp/fork', 'any-user/fork', env, {
    async fill(input, options) {
      assert.equal(input, 'protocol=https\nhost=github.com\npath=any-user/fork.git\n\n');
      assert.equal(options.cwd, '/tmp/fork');
      assert.equal(options.env.GIT_TERMINAL_PROMPT, '0');
      assert.equal(options.env.GH_TOKEN, undefined);
      return { stdout: 'username=x-access-token\npassword=fake-git-token\n' };
    },
    async run(command, args, options) {
      assert.equal(command, 'gh');
      assert.deepEqual(args, ['api', 'user', '--hostname', 'github.com', '--jq', '.login']);
      assert.equal(options.env.GH_TOKEN, 'fake-git-token');
      return { stdout: 'any-user\n' };
    }
  });
  assert.equal(credential.login, 'any-user');
  await assert.rejects(gitCredentialIdentity('/tmp/fork', 'any-user/fork', env, {
    async fill() { throw new Error('private helper details'); }
  }), { message: 'Could not verify a personal GitHub account using this checkout’s Git credential helper.' });

  assert.equal(missingAppRepositoryAccess(Error('Install codex-pony on this repository.')), true);
  assert.equal(missingAppRepositoryAccess(Error('Invalid private key')), false);
  const denied = Error('GitHub App kefania request failed (HTTP 404).');
  denied.code = 'SWEETIEBOT_APP_REPOSITORY_ACCESS';
  assert.equal(missingAppRepositoryAccess(denied), true);
  const unauthorized = Object.assign(Error('PR access denied'), { code: 'SWEETIEBOT_PR_ACCESS_DENIED' });

  const upstream = { repository: 'upstream/project', headRepository: 'owner/fork' };
  for (const [input, retryReviewer] of [
    [{ repository: 'owner/project', contextOnly: true }, false],
    [{ repository: 'owner/project', headRepository: 'Owner/Project', preparedDraft: { title: 'Test' } }, false],
    [{ ...upstream, contextOnly: true }, false],
    [{ ...upstream, preparedDraft: { title: 'Test' } }, true],
    [upstream, true]
  ]) {
    const order = [{ botOnly: true }, { reviewerCli: true }];
    if (retryReviewer) order.push({ reviewerCli: true });
    order.push({ personalCli: true });
    for (let attempts = 1; attempts <= order.length; attempts++) {
      const modes = [];
      const result = await runKefania('/tmp/repo', input, {
        async attempt(_root, actual, options) {
          assert.equal(actual, input);
          modes.push(options);
          if (modes.length < attempts) throw options.botOnly ? denied : unauthorized;
          return { ok: true };
        }
      });
      assert.equal(result.ok, true);
      assert.deepEqual(modes, order.slice(0, attempts));
    }
  }
  for (const accessFailures of [[], [denied], [denied, unauthorized]]) {
    let calls = 0;
    await assert.rejects(runKefania('/tmp/repo', { ...upstream, preparedDraft: { title: 'Test' } }, {
      async attempt() {
        const failure = accessFailures[calls++];
        if (failure) throw failure;
        throw Error('GitHub request timed out');
      }
    }), /timed out/);
    assert.equal(calls, accessFailures.length + 1, 'Do not retry an ambiguous write');
  }
  await assert.rejects(kefaniaChildEnvironment('pony-factor/example', {
    botOnly: true, env, async roleToken() { throw Error('App not installed'); }
  }), /App not installed/, 'Other App failures must still fail closed');

  let responseError;
  const fakeActions = ({ request, upstreamRequest }) => {
    assert.equal(request, upstreamRequest, 'A fork must use the same selected identity');
    return {
      context: () => request('repos/owner/project/pulls'),
      create: body => request('repos/owner/project/pulls', { method: 'POST', body })
    };
  };
  const request = async (_endpoint, options) => {
    if (responseError) throw responseError;
    return options?.body;
  };
  const actions = createPublicationActions(fakeActions, request);
  const draft = { title: 'Title', body: 'Body\n\n' + DESCRIPTION_TRAILER };
  assert.deepEqual(await actions.create(draft), { title: 'Title', body: 'Body' });
  const personalActions = createPublicationActions(fakeActions, request, true);
  assert.deepEqual(await personalActions.create(draft), draft);
  assert.deepEqual(await personalActions.create({ ...draft, body: 'Body\n\n<details>Source links</details>' }), {
    ...draft, body: 'Body\n\n<details>Source links</details>\n\n' + DESCRIPTION_TRAILER
  });
  const source = 'Body\n\n<details>\n<summary>🔗 Source</summary>\n\n[Local](https://example.com/chat)';
  const sourceDraft = { ...draft, body: source + '\n\n</details>' };
  let authorLookups = 0;
  const starlightActions = createPublicationActions(fakeActions, request, false, async () => {
    authorLookups++;
    return 'any-user';
  });
  const credited = { ...draft, body: source + '\n\ncc author @any-user\n\n</details>' };
  assert.deepEqual(await starlightActions.create(sourceDraft), credited);
  assert.deepEqual(await starlightActions.create(credited), credited);
  assert.deepEqual(await starlightActions.create(draft), { ...draft, body: 'Body' });
  assert.equal(authorLookups, 2, 'Only look up the author when the published body has a Source footer');
  assert.deepEqual(await createPublicationActions(fakeActions, request, false, async () => 'starlight-pony')
    .create(sourceDraft), sourceDraft);
  assert.deepEqual(await actions.create(sourceDraft), sourceDraft);
  responseError = Object.assign(Error('Forbidden'), { status: 403 });
  await assert.rejects(actions.context(), { status: 403 });
  assert.equal(responseError.code, undefined, 'Never switch identities after a successful create');
  const rejected = createPublicationActions(({ request }) => ({
    create: body => request('repos/owner/project/pulls', { method: 'POST', body })
  }), async () => { throw responseError; });
  await assert.rejects(rejected.create({ body: 'Body' }), { code: 'SWEETIEBOT_PR_ACCESS_DENIED' });
}
run().catch(error => { console.error(error); process.exitCode = 1; });
