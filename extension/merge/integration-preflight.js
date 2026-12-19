'use strict';

const { isUtf8 } = require('node:buffer');

const objectId = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;
const stageRecord = /^(100644|100755|120000|160000) ([a-f0-9]{40}(?:[a-f0-9]{24})?) ([123])\t([\s\S]+)$/i;

function gitText(output) {
  if (typeof output === 'string') return output;
  if (Buffer.isBuffer(output) && isUtf8(output)) return output.toString('utf8');
  throw Error('Invalid Git merge-tree output.');
}

// Run with each caller's existing revision order and executor. merge-tree
// may write Git objects, but never changes the index, working files, or refs.
async function inspectIntegrationTree(read, left, right, { namesOnly = false } = {}) {
  const args = ['merge-tree', '--write-tree', ...(namesOnly ? ['--name-only'] : []), '-z', left, right];
  let output, conflicted = false;
  try {
    output = await read(...args);
  } catch (error) {
    if (error.code !== 1) throw error;
    output = error.stdout;
    conflicted = true;
  }
  const [tree, ...records] = gitText(output).split('\0');
  if (!objectId.test(tree) || (conflicted && !records.includes(''))) {
    throw Error('Invalid Git merge-tree output.');
  }
  if (!conflicted) return { tree, conflicted, paths: [], stages: [] };

  const entries = records.slice(0, records.indexOf(''));
  const stages = namesOnly ? [] : entries.map(record => {
    const match = stageRecord.exec(record);
    if (!match || match[2].length !== tree.length) throw Error('Invalid Git merge-tree stage.');
    const [, mode, oid, stage, path] = match;
    return { mode, oid, stage: Number(stage), path };
  });
  const paths = [...new Set(namesOnly ? entries : stages.map(item => item.path))];
  return { tree, conflicted, paths, stages };
}

module.exports = { inspectIntegrationTree };
