'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { resolveForkPullRequestTarget, chooseForkPullRequestTarget } = require('../../extension/github/fork-pr-target');
const {
  codexConversationUrl,
  conversationSourceLinks,
  sourceDetailsMarkdown,
  appendSourceDetails,
  githubRepository,
  kefaniaRulesPath,
  matchSweetiebotPonyCatalog,
  normalizeConversationSource,
  sourceWithSharedConversationUrl,
  validSharedConversationUrl,
  pullRequestPrompt,
  readSweetiebotPony,
  readLudicrousMode,
  registerPullRequestCommand,
} = require('../../extension/github/pull-request');

async function run() {
  assert.equal(await readLudicrousMode(async (_git, args) => {
    assert.deepEqual(args, ['config', '--global', '--type=bool', '--get', 'sweetiebot.ludicrous-mode']);
    return {stdout:'true\n'};
  }), true);
  assert.equal(await readLudicrousMode(async () => ({stdout:'false\n'})), false);
  assert.equal(await readLudicrousMode(async () => {throw new Error('Unset preference');}), false);

  for (const remote of ['https://github.com/owner/repo.git', 'git@github.com:owner/repo.git', 'ssh://git@github.com/owner/repo.git']) {
    assert.equal(githubRepository(remote), 'https://github.com/owner/repo');
  }
  for (const remote of ['https://github.com.attacker.test/owner/repo', 'https://user:password@github.com/owner/repo', 'file:///local', undefined]) {
    assert.equal(githubRepository(remote), undefined);
  }


  const readRepository = async endpoint => {
    if (endpoint === 'repos/owner/fork') return { full_name: 'owner/fork', fork: true, parent: { full_name: 'upstream/project' } };
    if (endpoint === 'repos/upstream/project') return { full_name: 'upstream/project', default_branch: 'main' };
    throw new Error('Unexpected endpoint: ' + endpoint);
  };
  const target = await resolveForkPullRequestTarget({}, 'https://github.com/owner/fork', 'main', readRepository);
  assert.deepEqual(target, { repository: 'upstream/project',
    repositoryUrl: 'https://github.com/upstream/project', headRepository: 'owner/fork',
    base: 'main', fork: true });
  const unreadable = await resolveForkPullRequestTarget({}, 'https://github.com/owner/fork', 'main',
    async endpoint => {
      if (endpoint === 'repos/owner/fork') return { full_name: 'owner/fork', fork: true,
        parent: { full_name: 'upstream/project' } };
      throw new Error('GitHub request failed (HTTP 403)');
    });
  assert.equal(unreadable.upstreamAccessError, 'GitHub request failed (HTTP 403)');
  const ordinary = await resolveForkPullRequestTarget({}, 'https://github.com/owner/fork', 'main',
    async () => ({ full_name: 'owner/fork', fork: false }));
  assert.equal(ordinary.headRepository, undefined);
  let choices = ['Try upstream', 'Open PR on fork main'];
  const prompts = [];
  const fakeVscode = { window: { async showWarningMessage(message, _options, ...actions) {
    prompts.push({ message, actions });
    return choices.shift();
  } } };
  const fallback = await chooseForkPullRequestTarget(fakeVscode, '/workspace/fork', target, 'topic',
    { checkApp: async () => false, run: async (_root, input) => {
      assert.equal(input.repository, 'upstream/project');
      assert.equal(input.headRepository, 'owner/fork');
      throw new Error('GitHub request failed (HTTP 403)');
    } });
  assert.equal(fallback.repository, 'owner/fork');
  assert.equal(fallback.base, 'main');
  assert.equal(fallback.fallbackToFork, true);
  choices = ['Open PR on fork main'];
  const unreadableChoice = await chooseForkPullRequestTarget(fakeVscode, '/workspace/fork',
    unreadable, 'topic', { checkApp: async () => false });
  assert.equal(unreadableChoice.repository, 'owner/fork');
  assert.equal(unreadableChoice.fallbackToFork, true);
  assert.match(prompts[0].message, /upstream/);
  assert.match(prompts[1].message, /NOT create a PR on upstream/);
  choices = ['Try upstream', undefined];
  assert.equal(await chooseForkPullRequestTarget(fakeVscode, '/workspace/fork', target, 'topic',
    { checkApp: async () => false, run: async () => { throw new Error('GitHub request failed (HTTP 403)'); } }),
    undefined, 'Declining fork/main must cancel without publishing');
  choices = ['Try upstream'];
  let probes = 0;
  const selected = await chooseForkPullRequestTarget(fakeVscode, '/workspace/fork', target, 'topic',
    { checkApp: async () => false, run: async () => { probes++; } });
  assert.equal(selected.repository, 'upstream/project');
  assert.equal(probes, 1);

  assert.equal(
    kefaniaRulesPath('/workspace/project'),
    path.join('/workspace', '.kefania', 'PULL_REQUEST.md')
  );

  const ponyCatalog = JSON.parse(
    fs.readFileSync(path.join(__dirname, '../../scripts/branch-name-packs.json'), 'utf8')
  );
  const berryPunch = matchSweetiebotPonyCatalog('berry-punch', ponyCatalog);
  assert.equal(berryPunch.packId, 'g4-mares');
  assert.equal(berryPunch.packLabel, 'G4 mares');
  const celena = matchSweetiebotPonyCatalog('celena', ponyCatalog);
  assert.equal(celena.packId, 'idw-comics');
  assert.equal(celena.source, undefined, 'Built-in source URLs now live in Kefania');
  assert(ponyCatalog.packs.every(pack => !pack.sources), 'Migrated catalog sources must not remain duplicated');
  const legacyCelena = matchSweetiebotPonyCatalog('magical-ponycelena', ponyCatalog);
  assert.equal(legacyCelena.slug, 'magical-ponycelena');
  assert.equal(legacyCelena.canonicalSlug, 'celena');
  assert.equal(legacyCelena.name, 'Celena');
  assert.equal(legacyCelena.source, celena.source);
  assert.equal((await readSweetiebotPony('magical-ponycelena')).name, 'Celena');
  assert.equal(ponyCatalog.packs.flatMap(pack => pack.names).filter(name => name === 'celena').length, 1);
  // Every corrected branch remains recognizable without appearing as a new branch option.
  const legacyNames = {
    'athletic-dancerflashdancer': 'flashdancer',
    'builder-ponyambrosia': 'ambrosia',
    'clerkraspberry-vinaigrette': 'raspberry-vinaigrette',
    'inquisitive-shopperrainbowshine': 'rainbowshine',
    'librarianamethyst-maresbury': 'amethyst-maresbury',
    'masseuse-ponyquake': 'quake-masseuse',
    'nasal-ponypretzel': 'pretzel',
    'posh-ponycayenne': 'cayenne-canterlot',
    'pushy-ponyturf': 'turf',
    'salesponyjasmine-leaf': 'jasmine-leaf',
    'serene-dignitaryimmemoria': 'immemoria',
    'announcer-ponymadden': 'madden',
    'astro-ponyneptunio': 'neptunio',
    'caballerons-bandolerobiff': 'biff',
    'caballerons-brigandrogue': 'rogue',
    'caballerons-thugwithers': 'withers',
    'clumsy-clownsponypratfall': 'pratfall',
    'coloraturas-stylistlimelight': 'limelight',
    'dancing-clownsponycaramel': 'caramel',
    'elite-ponyponet': 'ponet',
    'emt-ponyhermes': 'hermes',
    'eyeshade-ponykarat': 'karat',
    'henchponypickpocket': 'pickpocket',
    'horticultural-pegasusevergreen': 'evergreen',
    'messy-stallionpigpen': 'pigpen',
    'pegasus-dadnightjar': 'nightjar',
    'sandbars-dadbeachcomber': 'beachcomber',
    'security-guardlockdown': 'lockdown',
    'snide-bullyscore': 'score',
    'train-conductorsteamer': 'steamer',
    'conductorall-aboard': 'all-aboard',
    'clever-schoolponyboysenberry': 'boysenberry',
    'rookie-archaeologistgentiana': 'gentiana',
    'the-great-and-powerfultwily': 'twily',
  };
  assert.equal(Object.keys(legacyNames).length + 1, 35); // Celena is tested above.
  const allSelectableNames = ponyCatalog.packs.flatMap(pack => pack.names);
  const correctedNames = new Set([...Object.values(legacyNames), 'celena']);
  assert.equal(correctedNames.size, 35);
  for (const name of correctedNames) {
    assert.equal(allSelectableNames.filter(candidate => candidate === name).length, 1,
      `${name} must be offered in exactly one built-in pony pack`);
  }
  for (const [old, target] of Object.entries(legacyNames)) {
    const legacy = matchSweetiebotPonyCatalog(old, ponyCatalog);
    const canonical = matchSweetiebotPonyCatalog(target, ponyCatalog);
    assert(canonical, `Missing target: ${target}`);
    assert(legacy, `Missing legacy alias: ${old}`);
    assert.equal(legacy.slug, old);
    assert.equal(legacy.packId, canonical.packId);
    assert.equal(legacy.name, canonical.name || target.split('-').map(part => part[0].toUpperCase() + part.slice(1)).join(' '));
    assert.equal(legacy.source, canonical.source);
    assert(!ponyCatalog.packs.some(pack => pack.names.includes(old)));
  }
  assert.equal(matchSweetiebotPonyCatalog('quake-masseuse', ponyCatalog).name, 'Quake');
  assert.equal(matchSweetiebotPonyCatalog('cayenne-canterlot', ponyCatalog).name, 'Cayenne');
  assert.equal(matchSweetiebotPonyCatalog('quake', ponyCatalog).packId, 'g4-stallions');
  assert.equal(matchSweetiebotPonyCatalog('cayenne', ponyCatalog).packId, 'fallout-equestria');
  assert.equal(matchSweetiebotPonyCatalog('not-a-sweetiebot-pony', ponyCatalog), undefined);
  assert.equal((await readSweetiebotPony('berry-punch')).packId, 'g4-mares');
  const honeyDrop = matchSweetiebotPonyCatalog('honey-drop', ponyCatalog);
  assert.equal(honeyDrop.packId, 'g4-fillies');
  assert.deepEqual(honeyDrop.images, [{
    url: 'https://www.twibooru.org/107469',
    label: 'Twibooru #107469',
    kind: 'show screenshot'
  }]);
  assert.equal((await readSweetiebotPony('honey-drop')).images[0].url, 'https://www.twibooru.org/107469');

  const chatSource = {
    kind: 'chatgpt',
    uuid: '11111111-2222-4333-8444-555555555555',
    url: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555'
  };
  assert.deepEqual(normalizeConversationSource(chatSource), chatSource);
  assert.equal(normalizeConversationSource({ ...chatSource, uuid: 'not-a-uuid' }), undefined);
  assert.equal(normalizeConversationSource({ ...chatSource, url: 'file:///tmp/source' }), undefined);
  const share = 'https://chatgpt.com/s/cx_6adb2bd8052c8191a37230ab0c89afde';
  assert.equal(validSharedConversationUrl(share), share);
  for (const invalid of ['https://evil.example/s/cx_6adb2bd8052c8191a37230ab0c89afde',
    'https://chatgpt.com/s/cx_6adb2bd8052c8191a37230ab0c89afde?forward=1',
    'codex://threads/11111111-2222-4333-8444-555555555555']) {
    assert.equal(validSharedConversationUrl(invalid), undefined);
  }
  const codexSource = { kind: 'codex', uuid: '019c56c3-06fc-7db3-a928-9c3607e17129',
    url: codexConversationUrl('019c56c3-06fc-7db3-a928-9c3607e17129'),
    desktopUrl: 'codex://threads/019c56c3-06fc-7db3-a928-9c3607e17129' };
  assert.equal(conversationSourceLinks({ ...codexSource, desktopUrl: undefined }).desktop, codexSource.desktopUrl,
    'Derive the Desktop link from the same thread ID as Local when native copy is unavailable');
  assert.equal(conversationSourceLinks({ ...codexSource, desktopUrl: 'codex://threads/11111111-2222-4333-8444-555555555555' }).desktop,
    codexSource.desktopUrl, 'An invalid copied route falls back to the originating thread');
  assert.equal(conversationSourceLinks({ ...codexSource, desktopUrl: codexSource.desktopUrl + '?host=remote' }).desktop,
    codexSource.desktopUrl + '?host=remote', 'Preserve the copied native route parameters');
  const stored = { [codexSource.uuid]: share };
  assert.deepEqual(sourceWithSharedConversationUrl({ globalState: { get: () => stored } }, codexSource),
    { ...codexSource, sharedUrl: share });
  const withOrigin = pullRequestPrompt({
    branch: 'draft', repositoryUrl: 'https://github.com/owner/repo', base: 'main',
    instructions: 'Use current branch evidence.', source: { ...codexSource, sharedUrl: share },
    conversationContext: 'Full Codex transcript context',
    conversationModel: { name: 'GPT-6 Codex', effort: 'Extra High' }
  });
  assert(withOrigin.includes('Originating conversation browser link: ' + share));
  assert(withOrigin.includes('Full Codex transcript context'), 'Sharing must preserve the actual drafting context');
  assert(withOrigin.includes('GPT-6 Codex'));
  assert(withOrigin.includes('Extra High'));
  assert.match(withOrigin, /snapshot, not a live transcript/);
  const codexLinks = conversationSourceLinks({ ...codexSource, sharedUrl: share });
  assert.deepEqual(codexLinks, { online: share,
    local: codexConversationUrl(codexSource.uuid),
    desktop: 'codex://threads/' + codexSource.uuid });
  const decorated = appendSourceDetails('Actual change.', { ...codexSource, sharedUrl: share });
  assert(decorated.endsWith(sourceDetailsMarkdown({ ...codexSource, sharedUrl: share })));
  assert.match(decorated, /<summary>🔗 Source<\/summary>/);
  assert(!decorated.includes('**Privacy:**'));
  assert(decorated.includes('[Local](' + codexConversationUrl(codexSource.uuid) + ')'));
  assert.equal(new URL(codexLinks.local).searchParams.get('url'),
    `vscode://openai.chatgpt/local/${codexSource.uuid}`);
  const desktopWeb = new URL(decorated.match(/\[Desktop\]\(([^)]+)\)/)[1]);
  assert.equal(desktopWeb.origin,'https://wooten.link','Desktop links use the independent HTTPS launcher');
  assert.equal(desktopWeb.pathname,'/codex/'+codexSource.uuid);
  assert.equal(desktopWeb.searchParams.get('url'),null,'Default native links need no query parameters');
  assert.equal(appendSourceDetails(decorated, { ...codexSource, sharedUrl: share }), decorated);
  assert(!appendSourceDetails('Local only.', codexSource).includes('[Online]('),
    'Unavailable web links must be omitted');
  assert(decorated.includes('[Online](' + share + ') · [Local]('),
    'Each source appears once on a dot-separated line');
  const oldSource = 'Body.\n\n<details>\n<summary>Source details</summary>\n\n'
    + '- **Online:** [Online](' + share + ')\n'
    + '- **Local:** [Local](' + codexLinks.local + ')\n'
    + '- **Desktop:** [Desktop](' + codexLinks.desktop + ')\n\n</details>';
  assert.equal(appendSourceDetails(oldSource, { ...codexSource, sharedUrl: share }),
    decorated.replace('Actual change.', 'Body.'),
    'Reappending sources upgrades an older footer without duplication');
  assert(!appendSourceDetails('Local only.', codexSource).includes('Sweetiebot cannot unpublish'));
  assert.equal(appendSourceDetails('Body.', undefined), 'Body.');
  // Unshared ChatGPT metadata must not create an empty Source links section.
  const unlinkedSource = { kind: 'chatgpt', uuid: codexSource.uuid,
    url: 'https://example.com/not-a-conversation-link' };
  assert.equal(sourceDetailsMarkdown(unlinkedSource), '');
  assert.equal(appendSourceDetails('Body.', unlinkedSource), 'Body.');
  assert.equal(appendSourceDetails(oldSource, unlinkedSource), 'Body.',
    'Old source footers disappear entirely when no links are available');
  assert.equal(appendSourceDetails(decorated, undefined), 'Actual change.',
    'An absent source strips any stale generated footer');
  const unlinkedPrompt = pullRequestPrompt({
    branch: 'draft', repositoryUrl: 'https://github.com/owner/repo', base: 'main',
    instructions: '', source: unlinkedSource
  });
  assert.match(unlinkedPrompt, /omit the entire Source links disclosure/);
  assert(!unlinkedPrompt.includes('<summary>🔗 Source</summary>'));
  assert(!unlinkedPrompt.includes('End the published PR description with exactly this expandable'));
  assert.equal(appendSourceDetails('Body.\n\n' + sourceDetailsMarkdown(codexSource), unlinkedSource),
    'Body.', 'New-style source footers also disappear without links');
  {
    const githubBulletUrl = 'https://github.com/pony-factor/sweetiebot-SCM/pull/495';
    const bulletInput = [
      '- Linked to ' + githubBulletUrl + '.',
      '  - Linked to [PR #495](' + githubBulletUrl + ')!',
      '- Linked to ' + githubBulletUrl + ', with additional context.',
      '- Linked to https://example.com/pull/495.',
      'This paragraph ends in ' + githubBulletUrl + '.',
      '- Ordinary sentence.',
      '- Linked to ' + githubBulletUrl + '?  '
    ].join('\n');
    const bulletExpected = [
      '- Linked to ' + githubBulletUrl,
      '  - Linked to [PR #495](' + githubBulletUrl + ')',
      '- Linked to ' + githubBulletUrl + ', with additional context.',
      '- Linked to https://example.com/pull/495.',
      'This paragraph ends in ' + githubBulletUrl + '.',
      '- Ordinary sentence.',
      '- Linked to ' + githubBulletUrl + '  '
    ].join('\n');
    assert.equal(appendSourceDetails(bulletInput, undefined), bulletExpected);
    assert.equal(appendSourceDetails(bulletInput, codexSource).split('\n\n<details>')[0], bulletExpected.trimEnd(),
      'Source detail insertion trims trailing whitespace without restoring URL punctuation');
  }
  const withoutShare = pullRequestPrompt({
    branch: 'draft', repositoryUrl: 'https://github.com/owner/repo', base: 'main',
    instructions: '', source: codexSource
  });
  assert.match(withoutShare, /No verified ChatGPT browser-view link/);
  assert(!withoutShare.includes('Originating conversation browser link:'));
  assert.deepEqual(sourceWithSharedConversationUrl({ globalState: { get: () => stored } }, chatSource), chatSource);

  const codexUrl = codexConversationUrl('019c56c3-06fc-7db3-a928-9c3607e17129');
  assert.match(codexUrl, /^https:\/\/vscode\.dev\/redirect\?url=/);
  assert(codexUrl.includes('019c56c3-06fc-7db3-a928-9c3607e17129'));

  const rules = '# Canonical Kafania rules\n\nExplain the actual diff.';
  const prompt = pullRequestPrompt({
    branch: 'draft',
    repositoryPath: '/repo with spaces',
    repositoryUrl: 'https://github.com/owner/repo',
    base: 'main',
    instructions: rules,
    source: chatSource,
    conversationContext: 'The conversation wanted to preserve provenance.',
    pony: berryPunch,
    mcpServer: 'codex-drafter',
    mcpTool: 'github_create_pull_request'
  });
  assert(prompt.includes('in repository https://github.com/owner/repo, against'));
  assert(!prompt.includes('/repo with spaces'));
  assert(prompt.includes(rules));
  assert(prompt.includes('same bug emoji as the earliest bug-fix commit belonging to this branch'));
  assert(prompt.includes('Exclude commits inherited from the base branch'));
  assert.match(prompt, /Prefer Kafania's connected MCP server "codex-drafter"/);
  assert.match(prompt, /"github_create_pull_request"/);
  assert.match(prompt, /github_get_pull_request_context/);
  assert.match(prompt, /expectedHeadSha/);
  assert.match(prompt, /continue using the authenticated GitHub fallback/);
  assert.match(prompt, /A VS Code stdio registration alone does not expose tools to ChatGPT/);
  assert(!prompt.includes('instead of substituting a different GitHub writer'));
  assert(!prompt.includes('If the Kefania tools are unavailable here, stop'));
  assert.match(prompt, /Do not claim publication succeeded/);
  assert(prompt.includes(chatSource.uuid));
  assert(prompt.includes(chatSource.url));
  assert.match(prompt, /intentSummary/);
  assert.match(prompt, /provenance summary may differ from the final diff/);
  assert(prompt.includes('The conversation wanted to preserve provenance.'),
    'Online links supplement the captured transcript in every drafting mode');
  assert.match(prompt, /Local Sweetiebot pony profile/);
  assert(prompt.includes('berry-punch'));
  assert.match(prompt, /Place every GitHub pull-request, issue, and commit cross-reference in a Markdown bullet-list item/);
  assert.match(prompt, /Keep each reference as a complete raw HTTPS URL/);
  assert.match(prompt, /When a bullet ends immediately after a GitHub URL, omit any punctuation/);
  const browserPrompt = pullRequestPrompt({
    branch: 'draft', repositoryPath: '/repo', repositoryUrl: 'https://github.com/owner/repo',
    base: 'main', instructions: rules,
    browserDraft: { evidence: { files: [] }, callback: 'http://127.0.0.1:1234/kefania-draft/test' },
  });
  assert.match(browserPrompt, /Place every GitHub pull-request, issue, and commit cross-reference in a Markdown bullet-list item/);
  assert.match(browserPrompt, /Keep each reference as a complete raw HTTPS URL/);
  assert.match(browserPrompt, /When a bullet ends immediately after a GitHub URL, omit any punctuation/);
  assert(browserPrompt.indexOf(rules) < browserPrompt.indexOf('Place every GitHub pull-request'),
    'Cross-reference placement overrides older canonical layout instructions');
  assert(!browserPrompt.includes('Weave each GitHub reference into the same sentence'),
    'The browser instructions should not retain the older paragraph-placement wording');
  assert.match(prompt, /local chat context only/);
  assert(!prompt.includes('2d5481b8-54dc-48c6-87e5-b67927d630bd'));

  for (const repositoryUrl of [undefined, null, '', '   ', 'invalid', 'https://gitlab.com/owner/repo']) {
    const fallback = pullRequestPrompt({
      branch: 'draft',
      repositoryPath: '/repo with spaces',
      repositoryUrl,
      base: 'main',
      instructions: rules
    });
    assert(fallback.includes('in repository "/repo with spaces", against'));
    assert.match(fallback, /Do not invent a source UUID/);
  }

  let callback;
  let eligibilityCallback;
  let duplicateCallback;
  let activeDraft = false;
  let setupCallback;
  let shareCallback;
  let captureCallback;
  let sharedInput;
  const sharedState = new Map();
  let uriHandler;
  let browserAvailable = true;
  let codexSnapshot;
  const calls = [];
  let launchInSeparateWorkspace = false;
  const sessionLaunches = [];
  const shownPonies = [];
  const uri = { scheme: 'file', fsPath: '/workspace/project' };
  const repository = {
    rootUri: uri,
    state: { HEAD: { name: 'draft' }, remotes: [{ name: 'origin', fetchUrl: 'git@github.com:owner/repo.git' }] },
    async status() {}
  };
  const gitExtension = { async activate() {
    return { getAPI: () => ({ getRepository(root) { assert.equal(root, uri); return repository; } }) };
  } };
  const codexExtension = { isActive: true, async activate() {} };
  let configuredProject = '';
  let autoShareCodexChat = false;
  let nativeShareCalls = 0;
  let ludicrousMode = false;
  let commitWait;
  let onComparison;
  let publishedHead = 'a'.repeat(40);
  let contextReads = 0;
  let contextFailure;
  let aheadBy = 1;
  const ponyLookups = [];
  let cachedProfile;
  const referencePages = [
    { url: 'https://x.com/cheekibat/status/2111134531751493961', label: 'Character source' },
    { url: 'https://x.com/cheekibat/status/2111066237820133658', label: 'Artwork and context' },
  ];
  const cacheOperations = [];
  const artworkLookups = [];
  let publicationFailure;
  let existingPullRequest;
  let repeatedStartingBase = false;
  const informationMessages = [];
  const warningMessages = [];
  const vscode = {
    workspace: { getConfiguration(section) {
      assert.equal(section, 'sweetiebot');
      return { get(key, fallback) { if (key === 'kefaniaCloseAfterMerge' || key === 'kefaniaUseThemeColors' || key === 'kefaniaShowCloseButton' || key === 'kefaniaCloseButtonLeft' || key === 'kefaniaCloseButtonPosition') return fallback; if (key === 'autoPublishPullRequests') return true; if (key === 'kefaniaAutoShareCodexChat') return autoShareCodexChat; assert.equal(key, 'chatgptProjectUrl'); return configuredProject || fallback; } };
    } },
    Uri: {
      from: components => components,
      parse: value => ({ value })
    },
    window: {
      registerUriHandler(handler) { uriHandler = handler; return { dispose() {} }; },
      async withProgress(_options, task) { return task(); },
      async showInformationMessage(message) { informationMessages.push(message); },
       async showInputBox(options) {
         assert.match(options.prompt, /included in future PR descriptions/);
         return sharedInput;
       },
      async showWarningMessage(message) { warningMessages.push(message); },
      showErrorMessage() { return new Promise(() => {}); },
    },
    ProgressLocation: { Notification: 1 },
    extensions: {
      getExtension(id) {
        if (id === 'vscode.git') return gitExtension;
        if (id === 'openai.chatgpt') return codexSnapshot ? codexExtension : undefined;
        return undefined;
      }
    },
    commands: {
      registerCommand(id, handler) {
        if (id === 'sweetiebot.openPullRequestChat') callback = handler;
        else if (id === 'sweetiebot.capturePullRequestSource') captureCallback = handler;
        else if (id === 'sweetiebot.pullRequestEligibility') eligibilityCallback = handler;
        else if (id === 'sweetiebot.warnAboutDuplicatePullRequest') duplicateCallback = handler;
        else if (id === 'sweetiebot.explainPullRequestSetup') setupCallback = handler;
         else if (id === 'sweetiebot.setCodexSharedConversationUrl') shareCallback = handler;
        else assert.fail('Unexpected command: ' + id);
        return { dispose() {} };
      },
      async getCommands() {
        return browserAvailable
          ? ['workbench.action.browser.open', 'workbench.action.moveEditorToNewWindow',
            ...(codexSnapshot ? ['sweetiebot.readCodexConversation', 'sweetiebot.readCodexIdentity',
              'sweetiebot.readCodexMarkdown', 'sweetiebot.readCodexDeeplink'] : [])]
          : [];
      },
      async executeCommand(id, ...args) {
        if (id === 'sweetiebot.kefaniaThemeColors') return null;
        if (id === 'sweetiebot.readCodexConversation' || id === 'sweetiebot.readCodexMarkdown') return codexSnapshot;
        if (id === 'sweetiebot.readCodexIdentity') return { threadId: codexSnapshot?.source?.uuid };
        if (id === 'sweetiebot.readCodexDeeplink') return { source: codexSnapshot?.source };
        if (id === 'sweetiebot.shareCodexConversation') { nativeShareCalls++; return { ...codexSnapshot.source, sharedUrl: share }; }
        calls.push({ id, args });
      }
    }
  };
  const context = { subscriptions: [], globalState: {
    get: (key, fallback) => key === 'scmToolkit.useRegularChatForWebActions' ? true : (sharedState.get(key) ?? fallback),
    update: async (key, value) => { sharedState.set(key, value); },
  } };
  registerPullRequestCommand(vscode, context, {
    findOpenPullRequest: async () => existingPullRequest,
    hasActivePRDraft: async () => activeDraft,
    trackPRDraft: async () => ({ id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', handoff() {}, dispose() {} }),
    resolveForkPullRequestTarget: async (_vscode, repositoryUrl, base) => ({
      repository: repositoryUrl.slice('https://github.com/'.length), repositoryUrl, base
    }),
    verifyPublishedBranch: async () => publishedHead,
    pendingPRCommits: async () => {
      if (!commitWait) return;
      const wait = commitWait;
      return async () => {
        if (commitWait === wait) commitWait = undefined;
        await wait();
      };
    },
    readLudicrousMode: async () => ludicrousMode,
    async launchPRSession(_vscode, _context, root, options) {
      if (!launchInSeparateWorkspace) return false;
      sessionLaunches.push({ root, options });
      return true;
    },
    async runKefania(repositoryPath, input) {
      assert.equal(repositoryPath, uri.fsPath);
      if (input.contextOnly) {
        contextReads++;
        if (contextFailure) throw contextFailure;
        const headSha = onComparison?.() || publishedHead;
        return { aheadBy, headSha, files: [],
          newPullRequest: existingPullRequest
            ? { allowed: false, reason: 'open-pr', pullRequest: existingPullRequest }
            : repeatedStartingBase
              ? { allowed: false, reason: 'same-starting-base',
                pullRequest: { number: 41, url: 'https://github.com/owner/repo/pull/41' } }
              : { allowed: aheadBy > 0, reason: aheadBy > 0 ? 'new-starting-base' : 'no-commits' },
          ...(existingPullRequest ? { existingPullRequest } : {}) };
      }
      if (publicationFailure) throw publicationFailure;
      assert.equal(input.head, 'draft', 'Publish the branch captured before checkout changed');
      assert.equal(input.expectedHeadSha, 'a'.repeat(40));
      assert.deepEqual(input.preparedDraft, { title: '🔧 Improve setup',
         body: appendSourceDetails('Keep the verified source reference.', input.source) });
      return { url: 'https://github.com/owner/repo/pull/1' };
    },
    readInstructions: async repositoryPath => {
      assert.equal(repositoryPath, uri.fsPath);
      return rules;
    },
    readPony: async branch => {
      ponyLookups.push(branch);
      return branch === 'draft'
        ? { slug: 'draft', packId: 'test-pack', packLabel: 'Test ponies', packDescription: 'Test only.' }
        : undefined;
    },
    showPony: async input => { shownPonies.push(input); },
    openKefaniaArtwork: async (repositoryPath, pony) => {
      assert.equal(repositoryPath, uri.fsPath);
      artworkLookups.push(pony);
      return { list: async () => [], save: async () => { throw new Error('Unexpected artwork save'); } };
    },
    cachePony: async input => {
      cacheOperations.push(input);
      if (input.action === 'get') return cachedProfile
        ? { hit: true, profile: cachedProfile, sources: referencePages }
        : { hit: false, sources: referencePages };
      if (input.action === 'put') { cachedProfile = input.profile; return { stored: true }; }
      return { hit: false };
    }
  });

  codexSnapshot = { source: codexSource, text: 'A previously shared Codex conversation' };
  const captured = await captureCallback();
  assert.equal(captured.source.uuid, codexSource.uuid);
  assert.equal(captured.text, codexSnapshot.text);
  assert.equal(nativeShareCalls, 0, 'Capturing a queued PR source must not publish the chat');
  sharedInput = share;
  assert.equal(await shareCallback(), true);
  assert.equal(sourceWithSharedConversationUrl(context, codexSource).sharedUrl, share);
  sharedInput = '';
  assert.equal(await shareCallback(), true);
  assert.equal(sourceWithSharedConversationUrl(context, codexSource).sharedUrl, undefined);
  sharedInput = share;
  await shareCallback();
  codexSnapshot = undefined;

  launchInSeparateWorkspace = true;
  const sessionResult = await callback({ rootUri: uri }, {
    branch: 'draft', remote: 'origin', base: 'main', source: chatSource,
  });
  assert.equal(sessionResult.launched, true);
  assert.equal(sessionLaunches[0].root, uri);
  assert.equal(sessionLaunches[0].options.branch, 'draft');
  assert.deepEqual(sessionLaunches[0].options.source, chatSource);
  assert.equal(calls.length, 0, 'Source host must not own any PR browser or confirmation window');
  const regularExecute = vscode.commands.executeCommand;
  vscode.commands.executeCommand = async (id, ...args) => {
    if (id === 'sweetiebot.shareCodexConversation') throw Error('Native Share timed out');
    return regularExecute(id, ...args);
  };
  codexSnapshot = { text: 'Unanswered PR intent', source: codexSource };
  const shareCallsBeforeOptOut = nativeShareCalls;
  const privateSession = await callback(uri, { branch: 'draft', remote: 'origin', base: 'main' });
  assert.equal(privateSession.launched, true);
  assert.equal(nativeShareCalls, shareCallsBeforeOptOut, 'Opted-out Kefania must not invoke native public Share');
  assert.equal(sessionLaunches.at(-1).options.source.sharedUrl, undefined,
    'Opting out must not silently reattach a previously saved public snapshot');
  assert.equal(sessionLaunches.at(-1).options.conversationContext, 'Unanswered PR intent');
  const beforeCaptureFailure = vscode.commands.executeCommand;
  vscode.commands.executeCommand = async (id, ...args) => {
    if (id === 'sweetiebot.readCodexIdentity') {
      throw Error('The active Codex chat changed during capture.');
    }
    return beforeCaptureFailure(id, ...args);
  };
  const resumedDraft = await callback(uri, { branch: 'draft', remote: 'origin', base: 'main' });
  assert.equal(resumedDraft.launched, true, 'An interrupted capture must not block PR drafting');
  assert.equal(sessionLaunches.at(-1).options.source, undefined,
    'Never substitute a different chat after a branch switch');
  assert.equal(sessionLaunches.at(-1).options.conversationContext, '',
    'Do not send a partial or stale transcript');
  assert.match(warningMessages.at(-1), /^Could not identify the originating Codex chat.*active Codex chat changed/);
  vscode.commands.executeCommand = beforeCaptureFailure;
  autoShareCodexChat = true;
  const unshared = await callback(uri, { branch: 'draft', remote: 'origin', base: 'main',
    explicitNewPullRequest: true });
  assert.equal(unshared.launched, true, 'A failed public Share cannot block PR drafting');
  assert.equal(sessionLaunches.at(-1).options.conversationContext, 'Unanswered PR intent');
  assert.equal(sessionLaunches.at(-1).options.source.desktopUrl, codexSource.desktopUrl,
    'A failed Share must not discard a successful native deeplink');
  assert.match(warningMessages.at(-1), /^The chat could not be shared\./,
    'Share failures must use the native warning notification without a prefixed emoji');
  autoShareCodexChat = false;

  // Markdown, deeplink, and public Share must be separately recoverable.
  const captureWarnings = [];
  const originalShowWarning = vscode.window.showWarningMessage;
  vscode.window.showWarningMessage = async message => { captureWarnings.push(message); };
  autoShareCodexChat = true;
  vscode.commands.executeCommand = async (id, ...args) => {
    if (id === 'sweetiebot.readCodexMarkdown') {
      throw new Error('Native Markdown export failed.');
    }
    return regularExecute(id, ...args);
  };
  const shareBeforeMarkdownFailure = nativeShareCalls;
  const continuedDraft = await callback(uri, { branch: 'draft', remote: 'origin', base: 'main',
    explicitNewPullRequest: true });
  assert.equal(continuedDraft.launched, true, 'Markdown capture failure must not block PR drafting');
  assert.equal(nativeShareCalls, shareBeforeMarkdownFailure + 1,
    'Share must still run when Markdown copy fails');
  assert.equal(sessionLaunches.at(-1).options.source.uuid, codexSource.uuid);
  assert.equal(sessionLaunches.at(-1).options.source.desktopUrl, codexSource.desktopUrl,
    'Failed Markdown capture must not suppress the native deeplink');
  assert.equal(sessionLaunches.at(-1).options.source.sharedUrl, share,
    'Failed Markdown capture must not suppress public Share');
  assert.equal(sessionLaunches.at(-1).options.conversationContext, '',
    'An unavailable Markdown export cannot be replaced by guessed transcript text');
  assert.equal(captureWarnings.length, 1);
  assert.match(captureWarnings[0], /^Could not copy the originating Codex chat Markdown/,
    'Markdown failure must use a native warning notification without a prefixed emoji');

  // The inverse failure must keep the valid transcript and still try Share.
  vscode.commands.executeCommand = async (id, ...args) => {
    if (id === 'sweetiebot.readCodexDeeplink') {
      throw new Error('Native deeplink copy failed.');
    }
    return regularExecute(id, ...args);
  };
  const shareBeforeDeeplinkFailure = nativeShareCalls;
  const withoutDeeplink = await callback(uri, { branch: 'draft', remote: 'origin', base: 'main',
    explicitNewPullRequest: true });
  assert.equal(withoutDeeplink.launched, true);
  assert.equal(nativeShareCalls, shareBeforeDeeplinkFailure + 1,
    'Deeplink copy failure must not suppress the public Share step');
  assert.equal(sessionLaunches.at(-1).options.conversationContext, 'Unanswered PR intent');
  assert.equal(sessionLaunches.at(-1).options.source.desktopUrl, undefined,
    'Do not fabricate a desktop route after a failed native deeplink');
  assert.equal(sessionLaunches.at(-1).options.source.sharedUrl, share);
  assert.equal(captureWarnings.length, 2);
  assert.match(captureWarnings[1], /^Could not copy the originating Codex deeplink/,
    'Deeplink failure must use a native warning notification without a prefixed emoji');

  // If identity itself is unverified, none of the copied links may be
  // attributed to a different Codex chat.
  vscode.commands.executeCommand = async (id, ...args) => {
    if (id === 'sweetiebot.readCodexIdentity') {
      throw new Error('The active Codex chat changed during capture.');
    }
    return regularExecute(id, ...args);
  };
  const shareBeforeIdentityFailure = nativeShareCalls;
  const withoutIdentity = await callback(uri, { branch: 'draft', remote: 'origin', base: 'main',
    explicitNewPullRequest: true });
  assert.equal(withoutIdentity.launched, true);
  assert.equal(nativeShareCalls, shareBeforeIdentityFailure,
    'Unverified chat identity must not initiate public sharing');
  assert.equal(sessionLaunches.at(-1).options.source, undefined,
    'Do not attach a source from an unverified thread');
  assert.equal(sessionLaunches.at(-1).options.conversationContext, '');
  assert.equal(captureWarnings.length, 3);
  assert(captureWarnings.every(message => !message.startsWith('⚠️')),
    'Warning message text must not duplicate the native notification icon');
  assert.match(captureWarnings[2], /^Could not identify the originating Codex chat/,
    'Identity failure must use a native warning notification without a prefixed emoji');
  assert.match(captureWarnings[2], /active Codex chat changed during capture/);
  vscode.window.showWarningMessage = originalShowWarning;
  vscode.commands.executeCommand = regularExecute;
  autoShareCodexChat = false;
  codexSnapshot = undefined;
  launchInSeparateWorkspace = false;

  await callback({ rootUri: uri }, {
    branch: 'draft',
    remote: 'origin',
    base: 'main',
    mcpServer: 'codex-drafter',
    mcpTool: 'github_create_pull_request',
    source: chatSource
  });
  assert.equal(shownPonies.length, 0, 'Pony information appears only in the confirmation window');
  assert.equal(artworkLookups.at(-1)?.packId, 'test-pack', 'Artwork uses the selected pony without accessing a real Kefania installation');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].id, 'workbench.action.browser.open');
  assert.equal(calls[2].id, 'workbench.action.browser.open');
  const browserOptions = calls[1].args[0];
  const url = new URL(browserOptions.url);
  assert.equal(url.origin, 'https://chatgpt.com');
  assert.equal(url.searchParams.has('q'), false, 'PR prompt must not enter the HTTP request target');
  assert(url.searchParams.get('sweetiebot_launch'), 'Each workflow must load a fresh document');
  assert.equal(new URLSearchParams(url.hash.slice(1)).get('sweetiebot_pr'), '1');
  const openedPrompt = new URLSearchParams(url.hash.slice(1)).get('q');
  assert.match(openedPrompt, /"draft"/);
  assert(openedPrompt.includes(rules));
  assert(openedPrompt.includes(chatSource.uuid));
  assert(!openedPrompt.includes('test-pack'), 'PR drafting must not receive pony metadata');
  const profileUrl = new URL(calls[2].args[0].url);
  const profilePrompt = new URLSearchParams(profileUrl.hash.slice(1)).get('q');
  assert(profilePrompt.includes('test-pack'));
  assert(profilePrompt.includes(referencePages[0].url));
  assert(profilePrompt.includes(referencePages[1].url), 'Source-only cache misses retain both context pages');
  assert(!profilePrompt.includes('headSha'), 'Pony research must not receive repository evidence');
  assert.match(profilePrompt, /independently/);
  assert.equal(new URLSearchParams(profileUrl.hash.slice(1)).get('return_to').endsWith('/pony'), true);
  assert.equal(new URLSearchParams(url.hash.slice(1)).get('return_to').endsWith('/draft'), true);
  assert.match(calls[0].args[0].url, /^http:\/\/127\.0\.0\.1:/);
  assert.match(openedPrompt, /Do not publish through any GitHub connector/);
  assert.match(openedPrompt, /primary sources/);
  assert.match(openedPrompt, /Sweetiebot handles publication and any required disclosure image locally/);
  assert.equal(calls[2].args[0].openToSide, true, 'Pony research opens beside the PR draft');
  const firstConfirmation = calls[0].args[0].url;
  const savedProfile = 'Berry Punch — sourced profile with https://example.org/pony';
  await fetch(firstConfirmation + '/pony', { method: 'POST',
    headers: { Origin: new URL(firstConfirmation).origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ profile: savedProfile }) });
  for (let i = 0; i < 20 && cachedProfile !== savedProfile; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(cachedProfile, savedProfile, 'A completed pony lookup is cached separately from its PR');
  assert(cacheOperations.some(item => item.action === 'put' && item.pony.packId === 'test-pack'
    && item.pony.references?.length === 2), 'Collected profile retains its indexed references');
  calls.length = 0;
  await callback(uri, { branch: 'draft', remote: 'origin', base: 'main', source: chatSource });
  assert.deepEqual(calls.map(call => call.id), [
    'workbench.action.browser.open', 'workbench.action.browser.open', 'workbench.action.browser.open'
  ], 'Cache hits open an independent artwork-only research tab');
  const enrichmentPrompt = new URLSearchParams(new URL(calls[2].args[0].url).hash.slice(1)).get('q');
  assert.match(enrichmentPrompt, /already-cached pony/);
  assert(enrichmentPrompt.includes('https://example.org/pony'), 'Previously known links are excluded');
  assert(!enrichmentPrompt.includes('headSha'));
  const cachedConfirmation = calls[0].args[0].url;
  const cachedState = await (await fetch(cachedConfirmation + '/state')).json();
  assert.equal(cachedState.profile, savedProfile, 'Cached results immediately appear in the new confirmation');
  assert.equal(cachedState.ludicrousMode, false);
  ludicrousMode = true;
  assert.equal((await (await fetch(cachedConfirmation + '/state')).json()).ludicrousMode, true, 'The Kefania dialog reads the current magic-wand preference');
  ludicrousMode = false;
  assert.equal(cachedState.draft, undefined, 'PR drafting remains independent');
  assert.equal(cachedState.artworkRefreshPending, true);
  const priorPuts = cacheOperations.filter(item => item.action === 'put').length;
  const artMarkdown = '[![Artist](https://example.com/new.png)](https://example.com/new-post)';
  const artResponse = await fetch(cachedConfirmation + '/pony', {method:'POST',
    headers:{Origin:new URL(cachedConfirmation).origin,'Content-Type':'application/json'},
    body:JSON.stringify({profile:artMarkdown})});
  assert.equal(artResponse.status, 200);
  const enrichedState = await (await fetch(cachedConfirmation + '/state')).json();
  assert.equal(enrichedState.profile, savedProfile);
  assert.equal(enrichedState.ponyArt, artMarkdown);
  assert.equal(enrichedState.artworkRefreshPending, false);
  assert.equal(cacheOperations.filter(item => item.action === 'put').length, priorPuts, 'Enrichment cannot overwrite the saved biography');
  cachedProfile = undefined;
  const draftPath = openedPrompt.match(/http:\/\/127\.0\.0\.1:\d+(\/kefania-draft\/[0-9a-f-]{36})/)[1];
  assert.equal(browserOptions.openToSide, false);
  calls.length = 0;
  repository.state.HEAD.name = 'main';
  const messagesBeforePublication = informationMessages.length;
  await uriHandler.handleUri({ path: draftPath, query: new URLSearchParams({ title: '🔧 Improve setup', body: 'Keep the verified source reference.' }).toString() });
  repository.state.HEAD.name = 'draft';
  assert.equal(calls.length, 0, 'Publication stays on the confirmation page');
  assert.equal(informationMessages.length, messagesBeforePublication, 'Publication does not interrupt the independent confirmation window with a success toast');
  calls.length = 0;
  await uriHandler.handleUri({ path: draftPath, query: 'title=Replay&body=Replay' });
  assert.equal(calls.length, 0, 'A consumed draft must never publish twice');

  assert.equal((await eligibilityCallback(uri, {
    branch: 'draft', base: 'main', remote: 'origin',
  })).allowed, true, 'The button permits a new starting base');

  let warning, warningChoice;
  const openedSetup = [];
  vscode.window.showWarningMessage = async (...args) => { warning = args; return warningChoice; };
  vscode.env = { async openExternal(url) { openedSetup.push(url.value); } };
  warningChoice = 'Manage app access';
  assert.equal(await setupCallback('Install codex-pony on this repository before creating a bot PR.'), false);
  assert.match(warning[0], /include this repository/);
  assert.deepEqual(openedSetup, ['https://github.com/settings/apps/codex-pony/installations']);
  warningChoice = 'Retry';
  assert.equal(await setupCallback('GitHub request failed (HTTP 503).'), true);
  assert.deepEqual(warning.slice(1), ['Retry'], 'Other failures must not claim the app needs installation');

  activeDraft = true;
  const draftOptions = { branch: 'draft', base: 'main', remote: 'origin', explicitNewPullRequest: true };
  assert.equal((await eligibilityCallback(uri, draftOptions)).reason, 'drafting');
  calls.length = 0;
  assert.deepEqual(await callback(uri, draftOptions), { drafting: true });
  assert.match(warning[0], /already being drafted/);
  assert.deepEqual(calls, [], 'An active draft must block any duplicate launch');
  activeDraft = false;

  // Repeated clicks must reuse an open PR for the head even if its base differs.
  existingPullRequest = { number: 42, url: 'https://github.com/owner/repo/pull/42', head: 'draft', base: 'release' };
  launchInSeparateWorkspace = true;
  const launchesBeforeExisting = sessionLaunches.length;
  calls.length = 0;
  const existingResult = await callback(uri, { branch: 'draft', remote: 'origin', base: 'main', source: chatSource });
  assert.equal(existingResult.existing, true);
  assert.equal(existingResult.base, 'release');
  assert.deepEqual(calls.map(call => call.id), ['vscode.open']);
  assert.equal(calls[0].args[0].value, existingPullRequest.url);
  assert.match(informationMessages.at(-1), /already exists/);
  assert.equal(sessionLaunches.length, launchesBeforeExisting,
    'An existing PR must block the independent workspace before any drafting starts');
  existingPullRequest.isDraft = true;
  const draftEligibility = await eligibilityCallback(uri, draftOptions);
  assert.equal(draftEligibility.reason, 'open-pr');
  assert.equal(draftEligibility.pullRequest.isDraft, true);
  calls.length = 0;
  warningChoice = 'Open Pull Request';
  await duplicateCallback('draft', draftEligibility);
  assert.match(warning[0], /Draft PR #42 already exists/);
  assert.deepEqual(calls.map(call => call.id), ['vscode.open']);
  calls.length = 0;
  warningChoice = undefined;
  assert.equal((await callback(uri, draftOptions)).existing, true);
  assert.deepEqual(calls, [], 'A second New PR click warns without opening anything when dismissed');
  launchInSeparateWorkspace = false;
  browserAvailable = false;
  calls.length = 0;
  await callback(uri, { branch: 'draft', remote: 'origin', base: 'main', source: chatSource });
  assert.deepEqual(calls.map(call => call.id), ['vscode.open'],
    'Existing PR must open even without the Integrated Browser');
  browserAvailable = true;
  existingPullRequest = undefined;
  repeatedStartingBase = true;
  calls.length = 0;
  assert.equal((await eligibilityCallback(uri, {
    branch: 'draft', base: 'main', remote: 'origin',
  })).reason, 'same-starting-base');
  const skippedRepeatedBase = await callback(uri, {
    branch: 'draft', remote: 'origin', base: 'main', source: chatSource,
  });
  assert.equal(skippedRepeatedBase.reason, 'same-starting-base');
  assert.equal(calls.length, 0, 'A previously used starting base must not open ChatGPT');
  assert.match(informationMessages.at(-1), /already used the starting base/);
  repeatedStartingBase = false;

  // An unmodified published branch must not launch a PR draft, pony research,
  // or even the confirmation window. Existing PR reuse is tested above.
  aheadBy = 0;
  calls.length = 0;
  const lookupCount = ponyLookups.length;
  const noCommits = await callback(uri, { branch: 'draft', remote: 'origin', base: 'main', source: chatSource });
  assert.deepEqual(noCommits, { skipped: true, reason: 'no-commits', repositoryUrl: 'https://github.com/owner/repo' });
  assert.equal(calls.length, 0, 'No browser or workflow may open when there are zero published commits');
  assert.equal(ponyLookups.length, lookupCount, 'Do not even look up pony metadata for an empty branch');
  assert.match(informationMessages.at(-1), /No published commits.*Commit and push changes/);
  aheadBy = 1;

  configuredProject = 'https://chatgpt.com/g/g-p-test123/project';
  calls.length = 0;
  await callback(uri, { branch: 'draft', remote: 'origin', base: 'main', source: chatSource });
  assert.equal(new URL(calls[1].args[0].url).pathname, '/g/g-p-test123/project');
  assert.equal(new URLSearchParams(new URL(calls[1].args[0].url).hash.slice(1)).get('sweetiebot_pr'), '1');
  assert.match(new URLSearchParams(new URL(calls[1].args[0].url).hash.slice(1)).get('q'), /"draft"/);
  const scopedPonyUrl = new URL(calls[2].args[0].url);
  assert.equal(scopedPonyUrl.pathname, '/g/g-p-test123/project',
    'Independent pony research must use the configured ChatGPT project, too');
  assert.equal(new URLSearchParams(scopedPonyUrl.hash.slice(1)).get('sweetiebot_pr'), '1');
  assert.equal(new URLSearchParams(scopedPonyUrl.hash.slice(1)).get('return_to').endsWith('/pony'), true,
    'Project-scoped pony research must retain its independent local callback');
  assert.match(new URLSearchParams(scopedPonyUrl.hash.slice(1)).get('q'), /test-pack/);
  configuredProject = '';

  const failedPublicationUrl = calls[0].args[0].url;
  publicationFailure = new Error('Remote head changed');
  await fetch(failedPublicationUrl + '/draft', { method: 'POST', headers: { Origin: new URL(failedPublicationUrl).origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '🔧 Improve setup', body: 'Keep the verified source reference.' }) });
  await new Promise(resolve => setTimeout(resolve, 20));
  const publicationState = await (await fetch(failedPublicationUrl + '/state')).json();
  assert.equal(publicationState.publishing, false, 'Unanswered error notifications cannot block completion');
  assert.equal(publicationState.errors.publish, publicationFailure.message);
  publicationFailure = undefined;

  contextFailure = new Error('Published comparison unavailable');
  calls.length = 0;
  await callback(uri, { branch: 'draft', remote: 'origin', base: 'main', source: chatSource });
  assert.equal(calls.length, 2, 'Pony research and confirmation still open when PR preparation fails');
  const independentPrompt = new URLSearchParams(new URL(calls[1].args[0].url).hash.slice(1)).get('q');
  assert(independentPrompt.includes('test-pack'));
  const failedState = await (await fetch(calls[0].args[0].url + '/state')).json();
  assert.equal(failedState.errors.draft, contextFailure.message);
  contextFailure = undefined;

  calls.length = 0;
  codexSnapshot = {
    text: 'The Codex conversation asked for provenance separate from the implementation.',
    source: {
      kind: 'codex',
      uuid: '019c56c3-06fc-7db3-a928-9c3607e17129',
      url: codexUrl
    }
  };
  autoShareCodexChat = true;
  const shareCallsBeforeOptIn = nativeShareCalls;
  await callback(uri, { branch: 'draft', remote: 'origin', base: 'main' });
  assert.equal(nativeShareCalls, shareCallsBeforeOptIn, 'Automatic launches must never publish a chat');
  calls.length = 0;
  await callback(uri, { branch: 'draft', remote: 'origin', base: 'main', explicitNewPullRequest: true });
  assert.equal(nativeShareCalls, shareCallsBeforeOptIn + 1, 'Opted-in Kefania shares the originating Codex chat once');
  const codexLaunchUrl = new URL(calls.find(call => call.id === 'workbench.action.browser.open' && call.args[0].url.startsWith('https://chatgpt.com')).args[0].url);
  assert.equal(new URLSearchParams(codexLaunchUrl.hash.slice(1)).get('sweetiebot_pr'), '1');
  const codexPrompt = new URLSearchParams(codexLaunchUrl.hash.slice(1)).get('q');
  assert(codexPrompt.includes(codexSnapshot.source.uuid));
  assert(codexPrompt.includes(share), 'Attached online link is forwarded unchanged');
  assert(codexPrompt.includes(codexSnapshot.text), 'The browser launch receives the actual chat text alongside its share link');
  autoShareCodexChat = false;

  calls.length = 0;
  await uriHandler.handleUri({ path: '/codex/019c56c3-06fc-7db3-a928-9c3607e17129' });
  assert.equal(calls[0].id, 'vscode.openWith');
  assert.equal(calls[0].args[0].value, 'openai-codex:/local/019c56c3-06fc-7db3-a928-9c3607e17129');
  assert.equal(calls[0].args[1], 'chatgpt.conversationEditor');

  browserAvailable = false;
  await assert.rejects(callback(uri, { branch: 'draft', remote: 'origin', base: 'main' }), /Update VS Code/);
  browserAvailable = true;
  // Checkout changes during the asynchronous startup must not cancel or
  // redirect a PR launched for the picker-selected branch.
  const originalStatus = repository.status;
  repository.state.HEAD.name = 'draft';
  repository.status = async () => { repository.state.HEAD.name = 'other'; };
  calls.length = 0;
  await callback(uri, { branch: 'draft', base: 'main', remote: 'origin' });
  const switchedConfirmation = calls.find(call => call.id === 'workbench.action.browser.open'
    && call.args[0].url.startsWith('http://127.0.0.1:')).args[0].url;
  const draftResponse = await fetch(switchedConfirmation + '/draft', {
    method: 'POST',
    headers: { Origin: new URL(switchedConfirmation).origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '🔧 Improve setup', body: 'Keep the verified source reference.' })
  });
  assert.equal(draftResponse.status, 200);
  let switchedState;
  for (let attempt = 0; attempt < 20; attempt++) {
    switchedState = await (await fetch(switchedConfirmation + '/state')).json();
    if (switchedState.result) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(switchedState.result?.url, 'https://github.com/owner/repo/pull/1',
    'A background PR publishes the captured branch after checkout switches');
  assert.equal(repository.state.HEAD.name, 'other', 'Publication does not switch the worktree back');
  repository.status = originalStatus;
  await assert.rejects(callback(uri, { branch: 'main', base: 'main' }), /other than/);
  repository.state.HEAD.name = 'draft';

  calls.length = 0;
  cachedProfile = undefined;
  const beforeWaitReads = contextReads;
  let releaseCommits, signalWaiting, waitTimeout;
  const waitingForCommits = new Promise(resolve => { signalWaiting = resolve; });
  commitWait = () => new Promise(resolve => {
    releaseCommits = resolve;
    signalWaiting();
  });
  const waitingPR = callback(uri, { branch: 'draft', base: 'main', remote: 'origin', source: chatSource });
  try {
    await Promise.race([
      waitingForCommits,
      waitingPR.then(() => { throw new Error('PR preparation completed before waiting for commits'); }),
      new Promise((_, reject) => {
        waitTimeout = setTimeout(() => reject(new Error('PR preparation did not reach the pending-commit checkpoint')), 5000);
      }),
    ]);
  } finally {
    clearTimeout(waitTimeout);
  }
  assert.equal(typeof releaseCommits, 'function');
  assert.equal(contextReads, beforeWaitReads, 'Do not capture provisional commit evidence');
  assert.equal(calls.length, 2, 'Confirmation and independent pony research open before commit naming finishes');
  const waitingUrl = calls[0].args[0].url + '/state';
  const waitingState = await (await fetch(waitingUrl)).json();
  assert.equal(waitingState.waitingForCommits, true);
  assert.equal(waitingState.draftStopped, undefined);
  const waitingPrompt = new URLSearchParams(new URL(calls[1].args[0].url).hash.slice(1)).get('q');
  assert(waitingPrompt.includes('test-pack'));
  releaseCommits();
  await waitingPR;
  assert.equal(contextReads, beforeWaitReads + 1, 'Read fresh published evidence after commit naming and push');
  assert.equal((await (await fetch(waitingUrl)).json()).waitingForCommits, false);
  assert.equal(calls.length, 3, 'Launch PR drafting once the commit is ready');
  const readyPrompt = new URLSearchParams(new URL(calls[2].args[0].url).hash.slice(1)).get('q');
  assert(readyPrompt.includes('headSha'));
  calls.length = 0;
  commitWait = async () => { throw new Error('Commit naming paused'); };
  const failedWaitReads = contextReads;
  await callback(uri, { branch: 'draft', base: 'main', remote: 'origin', source: chatSource });
  assert.equal(contextReads, failedWaitReads, 'A failed commit never starts drafting from provisional evidence');
  assert.equal(calls.length, 2, 'Keep confirmation and independent pony research on a paused commit');
  const pausedState = await (await fetch(calls[0].args[0].url + '/state')).json();
  assert.equal(pausedState.errors.draft, 'Commit naming paused');
  assert.equal(pausedState.waitingForCommits, false);
  calls.length = 0;
  aheadBy = 0;
  onComparison = () => {
    // Enqueue while GitHub is comparing the previous published head.
    onComparison = undefined;
    commitWait = async () => { aheadBy = 1; };
  };
  const beforeEnqueueRace = contextReads;
  await callback(uri, { branch: 'draft', base: 'main', remote: 'origin', source: chatSource });
  assert.equal(contextReads, beforeEnqueueRace + 2, 'Discard the empty comparison and reread after the new push');
  assert.equal(calls.length, 3, 'Launch drafting from the new comparison without stopping the window');
  const racedState = await (await fetch(calls[0].args[0].url + '/state')).json();
  assert.equal(racedState.draftStopped, undefined);
  assert.equal(racedState.waitingForCommits, false);
  calls.length = 0;
  aheadBy = 0;
  const previousHead = publishedHead;
  onComparison = () => {
    publishedHead = 'b'.repeat(40);
    onComparison = () => {
      aheadBy = 1;
      onComparison = undefined;
    };
    return previousHead;
  };
  const beforeStaleComparison = contextReads;
  await callback(uri, { branch: 'draft', base: 'main', remote: 'origin', source: chatSource });
  assert.equal(contextReads, beforeStaleComparison + 2, 'Retry an empty comparison for the pre-push head');
  assert.equal(calls.length, 3, 'A stale empty comparison cannot stop PR drafting');
  publishedHead = previousHead;
  calls.length = 0;
  commitWait = async () => {};
  aheadBy = 0;
  const skippedAfterWait = await callback(uri, { branch: 'draft', base: 'main', remote: 'origin', source: chatSource });
  assert.equal(skippedAfterWait.reason, 'no-commits');
  assert.equal(calls.length, 2, 'No drafting chat opens after an empty published comparison');
  const stoppedState = await (await fetch(calls[0].args[0].url + '/state')).json();
  assert.match(stoppedState.draftStopped, /No published commits on draft ahead of main/);
  assert.equal(stoppedState.errors.draft, undefined);
  aheadBy = 1;
  commitWait = undefined;

  const packageJson = require('../../extension/package.json');
  assert(packageJson.activationEvents.includes('onCommand:sweetiebot.openPullRequestChat'));
  assert(packageJson.activationEvents.includes('onUri'));

  const source = fs.readFileSync(require.resolve('../../assets/workbench/picker.js'), 'utf8');
  const preflightSource = source.match(/async function scmToolkitCheckPullRequestMcp\([\s\S]*?\n\}/)[0];
  let statusResult = { content: [{ type: 'text', text: '{"ready":true}' }] };
  let missingTool;
  const preflightCalls = [];
  const preflightContext = vm.createContext({
    async scmToolkitKafaniaTool(_doc, _service, server, name) {
      assert.equal(server, 'codex-drafter');
      preflightCalls.push(name);
      return name === missingTool ? undefined : { async call() { return statusResult; } };
    },
    scmToolkitMcpError: result => result.content[0].text,
  });
  vm.runInContext(`${preflightSource}\nthis.check = scmToolkitCheckPullRequestMcp;`, preflightContext);
  const preflightSettings = { mcpPrServer: 'codex-drafter', mcpPrTool: 'github_create_pull_request' };
  await preflightContext.check({}, {}, preflightSettings);
  assert.deepEqual(preflightCalls, ['kefania_status', 'github_get_pull_request_context', 'github_create_pull_request']);
  missingTool = 'kefania_status';
  await assert.rejects(preflightContext.check({}, {}, preflightSettings), /MCP: List Servers/);
  missingTool = 'github_create_pull_request';
  await assert.rejects(preflightContext.check({}, {}, preflightSettings), /missing the MCP tool/);
  missingTool = undefined;
  statusResult = { isError: true, content: [{ type: 'text', text: 'Login required' }] };
  await assert.rejects(preflightContext.check({}, {}, preflightSettings), /cannot access GitHub/);
  statusResult = { content: [{ type: 'text', text: 'not-json' }] };
  await assert.rejects(preflightContext.check({}, {}, preflightSettings), /invalid connection status/);
  const callbackSource = source.match(/    const createPullRequest = ([\s\S]*?)\n    };/)[1];
  const chatSourceFunction = source.match(/function scmToolkitChatgptConversationSource\(doc\) \{[\s\S]*?\n\}/)[0];
  const coordinatesFunction = source.match(/function scmToolkitGithubCoordinates\(repositoryUrl\) \{[\s\S]*?\n\}/)[0];
  const helperContext = vm.createContext({});
  vm.runInContext(`${chatSourceFunction}\n${coordinatesFunction}\nthis.chatSource = scmToolkitChatgptConversationSource; this.coordinates = scmToolkitGithubCoordinates;`, helperContext);
  const browserUuid = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  const browserSource = helperContext.chatSource({
    querySelectorAll() {
      return [
        { value: 'https://example.com', getClientRects: () => [1] },
        { value: `https://chatgpt.com/c/${browserUuid}`, getClientRects: () => [1] }
      ];
    }
  });
  assert.equal(browserSource.uuid, browserUuid);
  assert.equal(browserSource.url, `https://chatgpt.com/c/${browserUuid}`);
  assert.equal(helperContext.coordinates('https://github.com/owner/repo').owner, 'owner');
  assert.equal(helperContext.coordinates('https://github.com/owner/repo').repo, 'repo');
  assert.equal(helperContext.coordinates('https://gitlab.com/owner/repo'), undefined);

  const pickerSource = {
    kind: 'chatgpt',
    uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  };
  const recorded = [];
  const sandbox = vm.createContext({
    doc: {},
    currentBranch: 'draft',
    currentRepositoryUri: uri,
    currentDefaultBranch: 'develop',
    settings: {
      mcpPullRequest: true,
      defaultBranch: 'main',
      remote: 'origin',
      mcpPrServer: 'codex-drafter',
      mcpPrTool: 'github_create_pull_request'
    },
    pending: false,
    deletingBranch: false,
    creatingPullRequest: false,
    creatingPonyBranch: false,
    recheckPullRequestEligibility: false,
    pullRequestEligibility: { allowed: true, reason: 'new-starting-base' },
    scmToolkitChatgptConversationSource() { return pickerSource; },
    recorded,
    async scmToolkitRecordPullRequestSource(_doc, _mcpService, _settings, launch, branch, base, source) {
      recorded.push({ launch, branch, base, source });
    },
    mcpService: {},
    async scmToolkitCheckPullRequestMcp() {},
    refreshBranchControls() {},
    refreshPullRequestOnFocus() {},
    notifications: { error(error) { throw error; } },
    commands: { async executeCommand(id, root, options) {
      assert.equal(id, 'sweetiebot.openPullRequestChat');
      assert.equal(root, uri);
      assert.equal(options.branch, 'draft');
      assert.equal(options.base, 'develop');
      assert.equal(options.mcpServer, 'codex-drafter');
      assert.equal(options.mcpTool, 'github_create_pull_request');
      assert.deepEqual(options.source, pickerSource);
      return { source: pickerSource, repositoryUrl: 'https://github.com/owner/repo' };
    } }
  });
  const click = vm.runInContext(`(${callbackSource}\n    })`, sandbox);
  await click({ stopPropagation() {} });
  await Promise.resolve();
  assert.equal(sandbox.creatingPullRequest, false);
  assert.equal(sandbox.recorded.length, 0);
  sandbox.pullRequestEligibility = { allowed: false, reason: 'no-commits' };
  const beforeDisabledClick = sandbox.recorded.length;
  await click({ stopPropagation() {} });
  assert.equal(sandbox.recorded.length, beforeDisabledClick, 'Disabled New PR must not invoke the drafter');
  const launchCommand = sandbox.commands.executeCommand;
  for (const reason of ['drafting', 'open-pr', 'same-starting-base']) {
    sandbox.pullRequestEligibility = { allowed: false, reason };
    let warnings = 0;
    sandbox.commands.executeCommand = async (id, branch, eligibility) => {
      assert.equal(id, 'sweetiebot.warnAboutDuplicatePullRequest');
      assert.equal(branch, 'draft');
      assert.equal(eligibility.reason, reason);
      warnings++;
    };
    await click({ stopPropagation() {} });
    assert.equal(warnings, 1);
  }
  let accessWarnings = 0, refreshedAccess = 0;
  sandbox.pullRequestEligibility = { allowed: false, reason: 'unavailable', message: 'Install codex-pony on this repository before creating a bot PR.' };
  sandbox.pullRequestEligibilityKey = 'cached-failure';
  sandbox.refreshPullRequest = () => { refreshedAccess += 1; };
  sandbox.commands.executeCommand = async (id, message) => {
    assert.equal(id, 'sweetiebot.explainPullRequestSetup', 'Missing access must explain setup without launching or publishing');
    assert.match(message, /Install codex-pony/);
    accessWarnings += 1;
    return true;
  };
  await click({ stopPropagation() {} });
  assert.equal(accessWarnings, 1);
  assert.equal(refreshedAccess, 1);
  assert.equal(sandbox.pullRequestEligibilityKey, undefined, 'Retry clears the cached failure');
  assert.equal(sandbox.creatingPullRequest, false);
  sandbox.commands.executeCommand = launchCommand;
  sandbox.pullRequestEligibility = { allowed: true, reason: 'new-starting-base' };
  sandbox.scmToolkitCheckPullRequestMcp = async () => { throw new Error('Kefania unavailable'); };
  let fallbackLaunches = 0;
  sandbox.commands.executeCommand = async (id) => {
    if (id === 'sweetiebot.openPullRequestChat') throw Object.assign(new Error('Browser unavailable'), { name: 'SweetiebotBrowserUnavailable' });
    assert.equal(id, 'sweetiebot.createLocalPullRequest');
    fallbackLaunches += 1;
    return { repositoryUrl: 'https://github.com/owner/repo' };
  };
  await click({ stopPropagation() {} });
  await Promise.resolve();
  assert.equal(fallbackLaunches, 1);
  assert.equal(sandbox.creatingPullRequest, false);
  assert.equal(sandbox.recorded.length, 0);
  sandbox.commands.executeCommand = async () => { throw new Error('A chat may already be running'); };
  await assert.rejects(click({ stopPropagation() {} }), /already be running/);
  assert.equal(fallbackLaunches, 1, 'An uncertain browser launch must never start a second drafter');

  console.log('Kafania pull-request bridge checks passed.');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
