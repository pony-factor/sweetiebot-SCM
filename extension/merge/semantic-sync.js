'use strict';

const path = require('node:path').posix;
const { isDeepStrictEqual: equal } = require('node:util');
const { safePatchPath } = require('./patch');

async function jsonAt(git, revision, name) {
  const entry = await git('--literal-pathspecs', 'ls-tree', '-z', revision, '--', name);
  if (!entry) return undefined;
  const match = /^100(?:644|755) blob ([a-f0-9]{40,64})\t([^\0]+)\0?$/.exec(entry);
  if (!match || match[2] !== name) return undefined;
  if (Number(await git('cat-file', '-s', match[1])) > 256 * 1024) return undefined;
  try { return { oid: match[1], value: JSON.parse(await git('cat-file', 'blob', match[1])) }; }
  catch { return undefined; }
}

function references(value, config, pointer = [], result = new Map()) {
  if (!value || typeof value !== 'object') return result;
  for (const [key, child] of Object.entries(value)) {
    const location = [...pointer, key];
    if (key === '$ref' && typeof child === 'string' && /\.json$/i.test(child) &&
        !/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(child) && !/[\\?#]/.test(child)) {
      const target = path.normalize(path.join(path.dirname(config), child));
      if (safePatchPath(target) && target !== config) result.set(JSON.stringify(location), target);
    } else if (typeof child === 'object') references(child, config, location, result);
  }
  return result;
}

// A clean textual merge can leave topic edits in a file the incoming config
// no longer loads. Compare the exact trees, including independently added refs.
async function discoverReferenceMigrations(git, head, incoming) {
  const ancestors = (await git('merge-base', '--all', head, incoming)).trim().split(/\s+/);
  if (ancestors.length !== 1 || !/^[a-f0-9]{40,64}$/.test(ancestors[0])) return [];
  const ancestor = ancestors[0];
  const changed = async tip => (await git('diff', '--no-renames', '--name-only', '-z', ancestor, tip))
    .split('\0').filter(name => safePatchPath(name) && /\.json$/i.test(name));
  const topicPaths = new Set(await changed(head));
  if (!topicPaths.size) return [];
  const migrations = [];
  for (const config of await changed(incoming)) {
    const [topic, upstream] = await Promise.all([jsonAt(git, head, config), jsonAt(git, incoming, config)]);
    if (!topic || !upstream) continue;
    const oldRefs = references(topic.value, config);
    for (const [pointer, destination] of references(upstream.value, config)) {
      const source = oldRefs.get(pointer);
      if (!source || source === destination || !topicPaths.has(source)) continue;
      const [old, prior, replacement] = await Promise.all([
        jsonAt(git, head, source), jsonAt(git, ancestor, source), jsonAt(git, incoming, destination)
      ]);
      if (!old || !replacement || prior?.oid === old.oid) continue;
      migrations.push({ config, pointer: JSON.parse(pointer), source, destination, ancestor,
        comparableAncestor: Boolean(prior) });
    }
  }
  return migrations;
}

function migrationPaths(migrations) {
  return [...new Set(migrations.flatMap(({ config, source, destination }) => [config, source, destination]))].sort();
}

async function migrationReviewPaths(git, migrations) {
  const paths = migrationPaths(migrations);
  if (!paths.length) return [];
  const entries = await git('--literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...paths);
  const result = new Set();
  for (const entry of entries.split('\0').filter(Boolean)) {
    const match = /^100(?:644|755) [a-f0-9]{40,64} [0-3]\t([^\0]+)$/.exec(entry);
    if (!match || !paths.includes(match[1])) throw Error('Unsafe semantic integration path in the merge index.');
    result.add(match[1]);
  }
  return [...result].sort();
}

function keyed(value) {
  if (!Array.isArray(value)) {
    return value && typeof value === 'object' ? new Map(Object.entries(value)) : undefined;
  }
  if (!value.every(row => row && typeof row.source === 'string')) return undefined;
  const map = new Map(value.map(row => [row.source, row]));
  return map.size === value.length ? map : undefined;
}

function compatibleChanges(base, topic, incoming, final) {
  const maps = [base, topic, incoming, final].map(keyed);
  if (maps.some(map => !map) || [base, topic, incoming, final].some(value =>
      Array.isArray(value) !== Array.isArray(base))) return [];
  const [b, t, i, f] = maps;
  const lost = [];
  for (const key of new Set([...b.keys(), ...t.keys(), ...i.keys()])) {
    const before = b.get(key), ours = t.get(key), theirs = i.get(key);
    // Independent changes must survive. Conflicting changes need a decision.
    if (equal(ours, theirs)) {
      if (!equal(before, ours) && !equal(f.get(key), ours)) lost.push(key);
    } else if (equal(before, theirs)) {
      if (!equal(f.get(key), ours)) lost.push(key);
    } else if (equal(before, ours)) {
      if (!equal(f.get(key), theirs)) lost.push(key);
    }
  }
  return lost;
}

async function verifyReferenceMigrations(git, migrations, head, incoming, finalTree) {
  for (const { config, pointer, source, destination, ancestor } of migrations) {
    const [mergedConfig, mergedTarget, prior, topic, upstream] = await Promise.all([
      jsonAt(git, finalTree, config), jsonAt(git, finalTree, destination),
      jsonAt(git, ancestor, source), jsonAt(git, head, source), jsonAt(git, incoming, destination)
    ]);
    if (!mergedConfig || !mergedTarget ||
        references(mergedConfig.value, config).get(JSON.stringify(pointer)) !== destination) {
      throw Error('Semantic integration must retain the incoming active JSON reference: ' + config + ' → ' + destination);
    }
    if (prior && topic && upstream) {
      const lost = compatibleChanges(prior.value, topic.value, upstream.value, mergedTarget.value);
      if (lost.length) throw Error('Semantic integration lost compatible changes in ' + destination +
        ' (keys: ' + lost.slice(0, 10).join(', ') + '). Review the migration again.');
    }
  }
}

function migrationSummary(migrations) {
  return migrations.map(({ config, source, destination, comparableAncestor }) =>
    config + ': ' + source + ' → ' + destination +
    (comparableAncestor ? '' : ' (no common JSON baseline; inspect both histories)')).join('\n');
}

module.exports = { discoverReferenceMigrations, migrationPaths, migrationReviewPaths,
  verifyReferenceMigrations, migrationSummary, compatibleChanges };
