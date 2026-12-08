'use strict';
const assert = require('node:assert/strict');
const { createLindseyTransport } = require('../../extension/merge/lindsey-transport');
const { configuredMergeActor, commitIdentityArgs } = require('../../extension/github/app-commit-identity');

(async () => {
  const {decodeKeychainPassword} = require('../../extension/github/app-settings');
  const fixture = 'TEST MULTILINE\nKEYCHAIN PASSWORD\n';
  assert.equal(decodeKeychainPassword(Buffer.from(fixture).toString('hex')),fixture.trim());
  assert.equal(decodeKeychainPassword(fixture),fixture.trim());
  assert.equal(decodeKeychainPassword('abc'),'abc','Odd-length hex text is preserved');
  let clock = 0, minted = 0;
  const writes = [];
  const transport = createLindseyTransport('owner/repo', {
    env: {SWEETIEBOT_BOT_IDENTITY_MODE:'separate-apps'}, now:()=>clock,
    async getToken(role, repository, options) {
      assert.equal(role,'lindsey'); assert.equal(repository,'owner/repo');
      minted++;
      return {token:options.readOnly?'lindsey-read':`lindsey-write-${minted}`,
        expiresAt:new Date(clock+3600000).toISOString()};
    },
    async fetchImpl(url, options) {
      writes.push({url,options});
      return {ok:true,status:200,json:async()=>({ok:true})};
    }
  });
  await transport.api('repos/owner/repo/pulls/12');
  assert.equal(writes[0].options.headers.Authorization,'Bearer lindsey-read');
  await assert.rejects(transport.api('repos/owner/repo/pulls/12/merge','PUT',['-f','merge_method=squash']),
    { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });
  assert.equal(writes.length, 1, 'Uninspectable merges never reach authenticated fetch');
  assert.equal(minted, 1, 'Uninspectable merges do not request a write credential');
  await transport.api('repos/owner/repo/issues/12/comments','POST',['-f','body=Fictional review comment']);
  const token = await transport.gitToken();
  assert.equal(writes[1].options.headers.Authorization,'Bearer '+token);
  assert.equal(JSON.parse(writes[1].options.body).body,'Fictional review comment');
  assert.equal(minted,2,'Git and authorized review writes share Lindsey credentials');
  for (const route of ['branches/fix%2Fsummarize-port-disconnect', 'rules/branches/release%2Fv1%2E2']) {
    await transport.api('repos/owner/repo/' + route);
    assert.equal(writes.at(-1).url, 'https://api.github.com/repos/owner/repo/' + route);
    assert.equal(writes.at(-1).options.headers.Authorization, 'Bearer lindsey-read');
  }
  for (const route of ['branches/fix%2F..%2Fother', 'branches/fix%5Cother',
    'branches/fix%252Fother%2Fbranch', 'branches/fix%2F%2Fother',
    'pulls%2F12', 'branches%2Ffix']) {
    const before = writes.length;
    await assert.rejects(transport.api('repos/owner/repo/' + route), /outside|restricted/);
    assert.equal(writes.length, before, 'Invalid paths never reach authenticated fetch');
  }
  await assert.rejects(transport.api('repos/owner/repo/branches/fix%2Fbranch', 'DELETE'), /outside/);
  clock = 3590000;
  assert.notEqual(await transport.gitToken(),token,'Long CI waits refresh expiring credentials');
  await assert.rejects(transport.api('repos/other/repo/issues/1/comments','POST'),/outside/);
  await assert.rejects(transport.api('repos/owner/repo/../other/issues','POST'),/outside/);
  const legacy = createLindseyTransport('owner/repo',{env:{SWEETIEBOT_BOT_IDENTITY_MODE:'legacy'},
    fetchImpl:()=>assert.fail('Never fall back to user authentication')});
  await assert.rejects(legacy.gitToken(),/Lindsey GitHub App/);
  await assert.rejects(legacy.api('repos/owner/repo'),/Lindsey GitHub App/);
  const bot = { name: 'Lindsey Pony', email: '346700433+sync@users.noreply.github.com' };
  let authenticated = false;
  const actor = await configuredMergeActor('owner/repo', { enabled: () => true,
    transport: repo => { assert.equal(repo, 'owner/repo'); return { gitToken: async () => { authenticated = true; } }; },
    identity: async () => { assert(authenticated, 'App authentication precedes commit identity');
      return { ...bot, login: 'lindsey-fixture[bot]' }; }
  });
  assert.deepEqual(actor.author, bot);
  assert.equal(actor.login, 'lindsey-fixture[bot]', 'App merge actor is distinct from Git author');
  await assert.rejects(configuredMergeActor('owner/repo', { enabled: () => true,
    transport: () => ({ gitToken: async () => { throw Error('App unavailable'); } }),
    identity: () => assert.fail('No identity or fallback after App failure') }), /App unavailable/);
  assert.equal(await configuredMergeActor('owner/repo', { enabled: () => false,
    transport: () => assert.fail('Disabled mode must not request an App') }), null);
  const args = commitIdentityArgs(bot);
  for (const key of ['author', 'committer']) {
    assert(args.includes(key + '.name=' + bot.name));
    assert(args.includes(key + '.email=' + bot.email));
  }
  assert.throws(() => commitIdentityArgs({ name: 'bad\nname', email: bot.email }), /identity/);
  const { implementationEngine } = require('../../extension/merge/blocker-actions');
  assert.equal(implementationEngine('web', {id:'fix-checks'}, true), 'kefania');
  assert.equal(implementationEngine('web', {id:'resolve-conflicts'}, true), 'kefania');
  assert.equal(implementationEngine('web', {id:'fix-checks'}, false), 'web');
  assert.equal(implementationEngine('web', {id:'fix-checks',automatic:true}, false), 'kefania',
    'Automatic repairs must never silently fall back to user-authenticated web writes');
  assert.equal(implementationEngine('web', {id:'suggest-options'}, true), 'web');
  assert.equal(implementationEngine('codex', {id:'fix-checks'}, true), 'codex');
  console.log('Lindsey read/write identity, Git credentials, refresh and repository scope passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
