'use strict';
const { spawn } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { reviewerIdentity, gitCredentialIdentity, cleanGhEnvironment } = require('../../github/reviewer-account');
const { resolveKefaniaFile } = require('./paths');
const { createPonyPublishQueue } = require('../../commits/pony/queue');
const { separateAppsEnabled, stripAppSecrets, getRoleInstallationToken } = require('../../github/app-identity');
const STARLIGHT_LOGIN = 'starlight-pony';
const SOURCE_FOOTER = /((?:^|\n)<details>\s*<summary>(?:🔗 Source|Source details|Source links)<\/summary>(?:(?!<\/details>)[\s\S])*?)\s*<\/details>$/i;

function missingAppRepositoryAccess(error) {
  return error?.code === 'SWEETIEBOT_APP_REPOSITORY_ACCESS' ||
    /\bInstall [a-z][a-z0-9-]* on this repository\b/i.test(String(error?.message || ''));
}

function unavailableApp(error) {
  return missingAppRepositoryAccess(error) ||
    ['SWEETIEBOT_APP_PERMISSIONS', 'SWEETIEBOT_PR_ACCESS_DENIED'].includes(error?.code) ||
    /^(?:Configure (?:SWEETIEBOT_KEFANIA_APP_|KEFANIA_GITHUB_APP_ID)|The kefania GitHub App must have an active repository installation|The GitHub App installation for this repository is suspended|GitHub App kefania request failed \(HTTP (?:401|403|404)\))/.test(error?.message || '');
}

// Independent pony research tabs may finish together; Git index and ref edits must be serialized.
const ponyPublishQueue = createPonyPublishQueue();

async function kefaniaChildEnvironment(repository, { botOnly = false, personalCli = false, reviewerCli = false,
  repositoryPath, headRepository, env = process.env, roleToken = getRoleInstallationToken,
  reviewer = reviewerIdentity, personal = gitCredentialIdentity } = {}) {
  const child = reviewerCli || personalCli ? cleanGhEnvironment(stripAppSecrets(env)) : stripAppSecrets(env);
  delete child.SWEETIEBOT_PR_PERSONAL_OPENER;
  delete child.SWEETIEBOT_PR_STARLIGHT_OPENER;
  child.PATH = [env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(path.delimiter);
  if (reviewerCli || personalCli) {
    let identity;
    try {
      identity = reviewerCli
        ? await reviewer(undefined, undefined, child)
        : await personal(repositoryPath, headRepository || repository, child);
    } catch (error) {
      error.code = 'SWEETIEBOT_PR_ACCESS_DENIED';
      throw error;
    }
    delete child.KEFANIA_GITHUB_PRIVATE_KEY;
    delete child.KEFANIA_GITHUB_APP_ID;
    delete child.KEFANIA_GITHUB_INSTALLATION_ID;
    child.KEFANIA_GITHUB_AUTH = 'cli';
    child.GH_HOST = 'github.com';
    child.GH_TOKEN = identity.accessToken;
    child.GITHUB_TOKEN = identity.accessToken;
    if (personalCli) child.SWEETIEBOT_PR_PERSONAL_OPENER = '1';
    if (reviewerCli && identity.login?.toLowerCase() === STARLIGHT_LOGIN) child.SWEETIEBOT_PR_STARLIGHT_OPENER = '1';
  } else if (separateAppsEnabled(env)) {
    const auth = await roleToken('kefania', repository, { env });
    // In Kefania's local-pr runner the cli transport accepts a GH_TOKEN
    // installation token; its native app transport still requires codex-pony.
    delete child.KEFANIA_GITHUB_PRIVATE_KEY;
    delete child.KEFANIA_GITHUB_APP_ID;
    delete child.KEFANIA_GITHUB_INSTALLATION_ID;
    child.KEFANIA_GITHUB_AUTH = 'cli';
    child.GH_TOKEN = auth.token;
    child.GITHUB_TOKEN = auth.token;
  } else if (botOnly) {
    child.KEFANIA_GITHUB_AUTH = 'app';
  }
  return child;
}

async function runKefaniaAttempt(repositoryPath, input, { botOnly = false, personalCli = false, reviewerCli = false } = {}) {
  const runner = await resolveKefaniaFile(repositoryPath, path.join('src', 'local-pr.js'), {
    dependencies: ['zod']
  });
  const env = await kefaniaChildEnvironment(input?.repository, { botOnly, personalCli, reviewerCli,
    repositoryPath, headRepository: input?.headRepository });
  return new Promise((resolve, reject) => {
    const child = spawn('node', [__filename, runner],
      { windowsHide: true, cwd: repositoryPath, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', error = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { error = (error + chunk).slice(-4000); });
    child.stdin.on('error', () => {});
    child.on('error', () => reject(new Error('Node is unavailable on the VS Code PATH.')));
    child.on('close', code => {
      if (code !== 0) {
        const failure = new Error(error.trim() || 'Kefania was interrupted. Check GitHub for an existing PR before retrying.');
        if (code === 2) failure.code = 'SWEETIEBOT_PR_ACCESS_DENIED';
        return reject(failure);
      }
      try { resolve(JSON.parse(output)); } catch { reject(new Error('Kefania returned an invalid PR result.')); }
    });
    child.stdin.end(JSON.stringify(input?.preparedDraft ? { ...input, source: undefined } : input));
  });
}

async function runKefania(repositoryPath, input, { attempt = runKefaniaAttempt } = {}) {
  try {
    return await attempt(repositoryPath, input, { botOnly: true });
  } catch (error) {
    if (!unavailableApp(error)) throw error;
  }
  const upstreamPublication = !input?.contextOnly && input?.headRepository &&
    input.headRepository.toLowerCase() !== input.repository?.toLowerCase();
  const reviewerAttempts = upstreamPublication ? 2 : 1;
  for (let attemptNumber = 1; attemptNumber <= reviewerAttempts; attemptNumber++) {
    try {
      // Each attempt verifies the configured account again. Only a definite
      // access failure can trigger another attempt or a change of identity.
      return await attempt(repositoryPath, input, { reviewerCli: true });
    } catch (error) {
      if (error?.code !== 'SWEETIEBOT_PR_ACCESS_DENIED') throw error;
    }
  }
  return attempt(repositoryPath, input, { personalCli: true });
}

/**
 * Pony profiles are optional local enrichment, not part of PR publication.
 * Missing/old Kefania installations and read/write failures are cache misses.
 */
async function runKefaniaPonyCache(repositoryPath, input) {
  let runner;
  try { runner = await resolveKefaniaFile(repositoryPath, path.join('src', 'pony-cache.js')); }
  catch { return { hit: false }; }
  const directory = path.resolve(runner, '../..');
  void ponyPublishQueue.resume(directory);
  return new Promise(resolve => {
    let finished = false, output = '';
    const complete = result => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    };
    const child = spawn('node', [runner], {
      windowsHide: true, cwd: repositoryPath,
      env: { ...stripAppSecrets(), PATH: [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(path.delimiter) },
      stdio: ['pipe', 'pipe', 'ignore']
    });
    const timer = setTimeout(() => { child.kill(); complete({ hit: false }); }, 5000);
    timer.unref?.();
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 100000) { child.kill(); complete({ hit: false }); }
    });
    child.stdin.on('error', () => {});
    child.on('error', () => complete({ hit: false }));
    child.on('close', code => {
      if (code !== 0) return complete({ hit: false });
      let result;
      try { result = JSON.parse(output); }
      catch { return complete({ hit: false }); }
      const saved = input?.action === 'put' && (result?.stored === true
        || result?.reason === 'existing-profile-preserved');
      const cached = input?.action === 'get' && result?.hit === true;
      if (!saved && !cached) return complete(result);
      const pack = String(input.pony?.packId || '').trim().toLowerCase();
      let slug = String(input.pony?.canonicalSlug || input.pony?.slug || '').trim().toLowerCase();
      if (pack === 'g4-stallions' && slug === 'hoofar') slug = 'hoo-far';
      const storedPath = result.path || `${pack}/${slug}.json`;
      if (cached) {
        // A cached biography renders immediately; retrying its unpublished file
        // must not delay the confirmation page or repeat character research.
        void ponyPublishQueue.enqueue(directory, input.pony, storedPath);
        return complete(result);
      }
      // The cache runner has exited, but a Git fetch/push can take longer than
      // its five-second timeout. Do not mark a successful save as a cache miss.
      clearTimeout(timer);
      void ponyPublishQueue.enqueue(directory, input.pony, storedPath)
        .then(publication => complete({ ...result, ...publication }),
          error => complete({ ...result, publicationError: error.message }));
    });
    child.stdin.end(JSON.stringify(input));
  });
}

// Old Kefania installations continue displaying external artwork without a local cache.
async function openKefaniaArtwork(repositoryPath, pony) {
  if (!pony) return null;
  try {
    const filename = await resolveKefaniaFile(repositoryPath, path.join('src', 'pony-artwork.js'));
    const cache = await import(pathToFileURL(filename).href);
    const directory = path.resolve(filename, '../..');
    const enqueue = entry => {
      if (entry?.path) void ponyPublishQueue.enqueue(directory, pony, entry.path);
    };
    return {
      list: async () => {
        const entries = await cache.listPonyArtwork(pony);
        for (const entry of entries) enqueue(entry);
        return entries;
      },
      save: async artwork => {
        const entry = await cache.cachePonyArtwork(pony, artwork);
        enqueue(entry);
        return entry;
      },
    };
  } catch { return null; }
}

const DESCRIPTION_TRAILER = '<p align="center"><a href="https://github.com/pony-factor"><img src="https://github.com/user-attachments/assets/2d5481b8-54dc-48c6-87e5-b67927d630bd" alt="Write PR descriptions automatically."></a></p>';

function createPublicationActions(createActions, request, personalOpener = false, readAuthorLogin) {
  let published = false;
  const api = async (endpoint, options) => {
    const create = options?.method === 'POST' && /^repos\/[^/]+\/[^/]+\/pulls$/.test(endpoint);
    if (create && readAuthorLogin && typeof options.body?.body === 'string' && SOURCE_FOOTER.test(options.body.body)) {
      const login = await readAuthorLogin();
      if (/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(login || '') && login.toLowerCase() !== STARLIGHT_LOGIN) {
        const body = options.body.body.replace(SOURCE_FOOTER, (_match, source) =>
          source.replace(/\n\s*cc author @[\w-]+\s*$/i, '') + '\n\ncc author @' + login + '\n\n</details>');
        options = { ...options, body: { ...options.body, body } };
      }
    }
    try {
      const result = await request(endpoint, options);
      if (create) published = true;
      return result;
    } catch (error) {
      // Retry only when GitHub explicitly rejected access before creating a PR.
      if (!published && (!options?.method || options.method === 'GET' || create) &&
          [401, 403, 404].includes(error.status) && !/rate limit/i.test(error.message)) {
        error.code = 'SWEETIEBOT_PR_ACCESS_DENIED';
      }
      throw error;
    }
  };
  // Kefania otherwise bypasses its selected transport for fork PRs.
  const actions = createActions({ request: api, upstreamRequest: api });
  return { ...actions, create: args => {
    const body = args.body.replaceAll(DESCRIPTION_TRAILER, '').trimEnd();
    return actions.create({ ...args, body: personalOpener ? body + '\n\n' + DESCRIPTION_TRAILER : body });
  } };
}

async function runLocalPRChild(runner) {
  const moduleUrl = name => pathToFileURL(path.join(path.dirname(runner), name)).href;
  const [{ runLocalPullRequest }, { createActions }, { githubRequest }] = await Promise.all([
    import(pathToFileURL(runner).href), import(moduleUrl('pull-requests.js')), import(moduleUrl('github.js'))
  ]);
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 100000) throw new Error('Local PR request exceeds the size limit.');
  }
  const args = JSON.parse(input);
  const readAuthorLogin = process.env.SWEETIEBOT_PR_STARLIGHT_OPENER === '1' ? async () => {
    const identity = await gitCredentialIdentity(process.cwd(), args.headRepository || args.repository).catch(() => undefined);
    return identity?.login;
  } : undefined;
  const actions = createPublicationActions(createActions, githubRequest,
    process.env.SWEETIEBOT_PR_PERSONAL_OPENER === '1', readAuthorLogin);
  const result = await runLocalPullRequest(args, { actions });
  console.log(JSON.stringify(result));
}

if (require.main === module) {
  runLocalPRChild(process.argv[2]).catch(error => {
    console.error(error.message);
    process.exitCode = error.code === 'SWEETIEBOT_PR_ACCESS_DENIED' ? 2 : 1;
  });
}

module.exports = {
  createPublicationActions, DESCRIPTION_TRAILER, openKefaniaArtwork, missingAppRepositoryAccess,
  kefaniaChildEnvironment, runKefania, runKefaniaPonyCache
};
