'use strict';
const assert = require('node:assert/strict');
const { boundedLaunch, ponyPrompt, ponyArtworkPrompt, prRules, MAX_LAUNCH_BYTES, openWorkflow } = require('../../extension/github/pr-workflows');
const { chatgptPullRequestUrl } = require('../../extension/codex/chatgpt-project');

(async () => {
  const evidence = {instructions:'Do not duplicate these rules.',files:[{filename:'unicode.md',patch:'🦄 漢字 &'.repeat(20000)}]};
  const launch = boundedLaunch(data => JSON.stringify(data), prompt => chatgptPullRequestUrl(prompt), evidence);
  assert(Buffer.byteLength(launch.url) <= MAX_LAUNCH_BYTES);
  assert.equal(launch.evidence.files[0].filename, 'unicode.md');
  assert(launch.evidence.files[0].patchTruncated);
  assert(launch.evidence.incomplete);
  assert(!launch.evidence.instructions);
  assert(!evidence.incomplete, 'Budgeting does not mutate publication evidence');
  const emojiLaunch = boundedLaunch(data => data.files[0].patch, prompt => chatgptPullRequestUrl(prompt),
    {files:[{patch:'🦄'.repeat(20001)}]});
  assert(Buffer.byteLength(emojiLaunch.url) <= MAX_LAUNCH_BYTES, 'Truncation must preserve complete emoji');
  assert.throws(() => boundedLaunch(() => '🦄'.repeat(20000), prompt => chatgptPullRequestUrl(prompt)), /budget/);
  let transcript = 'long conversation '.repeat(9000);
  let shortened = 0;
  const contextLaunch = boundedLaunch(() => transcript, prompt => chatgptPullRequestUrl(prompt), undefined, {
    shortenContext() { shortened++; transcript = transcript.slice(-Math.floor(transcript.length / 2)); return transcript.length >= 50; }
  });
  assert(shortened > 0, 'Oversized transcripts are shortened after repository patches');
  assert(Buffer.byteLength(contextLaunch.url) <= MAX_LAUNCH_BYTES);
  const rules = '## Description\nExplain changes.\n\n## Local Sweetiebot pony profile\nPublish the pull request normally first. After a successful publication, add a compact pony profile to the assistant\'s chat response.\nVerify sources.\n\n## Publishing\nPublish normally.';
  assert(!prRules(rules).includes('Verify sources.'));
  const profile = ponyPrompt({slug:'bushel'}, rules, 'http://127.0.0.1:1234/kefania-draft/test/pony');
  assert(profile.includes('Verify sources.'));
  assert(!profile.includes('Publish the pull request normally first'));
  assert(!profile.includes('Explain changes.'));
  assert.match(profile, /Twibooru requires anonymous uploads/, 'Anonymous booru upload labels must not be mistaken for artist identity');
  assert.match(profile, /Do not add repetitive disclaimers/, 'Routine anonymous uploading should not dominate pony profiles');
  assert.match(profile, /Format ordinary HTTPS references as descriptive Markdown links/, 'Readable link labels must be part of the research prompt');
  assert.match(profile, /never native citation tokens/, 'Returned profiles require portable source links');
  assert(!profile.includes('Preserve creator attribution and distinguish the artist from the uploader.'), 'Old generic uploader warning is superseded');
  assert.match(profile, /prioritize fan art over canonical screenshots/, 'Fan art is the default image source');
  assert.match(profile, /4–8 distinct attributed fan-art images/, 'Research encourages several distinct fan illustrations');
  assert.match(profile, /this is a target, not a maximum/, 'Additional verified artwork is welcome');
  assert.match(profile, /Do not require fan art to illustrate a canonical event/, 'Standalone fan art is welcome');
  assert.match(profile, /show screencap and a traced or closely recreated vector of the same pose as one image/);
  assert.match(profile, /image-count target never overrides visual diversity/);
  assert.match(profile, /Include canonical screenshots only when/, 'Show captures remain available for factual context');
  assert.match(profile, /takes precedence over any conflicting image-count or selection guidance/, 'Legacy image limits cannot override fan-art preferences');
  assert.match(profile, /dedicated `## Important moments` section/, 'Pony research includes a separate character-moment section');
  assert.match(profile, /2–5 character-defining scenes/, 'Moment research prioritizes a small number of meaningful scenes');
  assert.match(profile, /full-episode video with a direct timestamp link/, 'Moment links should open the full episode at the scene');
  assert.match(profile, /youtube\.com\/watch\?v=VIDEO_ID&t=977s/, 'The prompt gives a timestamped YouTube deep-link format');
  assert.match(profile, /standalone clip is optional and not required/, 'A standalone clip is not required when a full episode is available');
  assert.match(profile, /PR confirmation window can render the section/, 'Moment links are intended for the existing confirmation UI');
  assert.match(profile, /must not be copied into the PR description/, 'Independent character research remains local');
  const enrichment = ponyArtworkPrompt({slug:'bushel'}, 'Saved text https://example.com/old-post', [
    {url:'https://example.com/old.png', source:'https://example.com/old-art'}
  ], 'http://127.0.0.1:1234/kefania-draft/test/pony');
  assert.match(enrichment, /already-cached pony/);
  assert.match(enrichment, /Do not rewrite the biography/);
  assert.match(enrichment, /4–8 or more distinct/);
  assert.match(enrichment, /artwork behind the known links/);
  assert.match(enrichment, /show screencap and a traced or closely recreated vector of the same pose as one image/);
  assert(enrichment.includes('https://example.com/old-post'));
  assert(enrichment.includes('https://example.com/old.png'));
  assert(enrichment.includes('https://example.com/old-art'));
  assert(!enrichment.includes('Saved text'), 'Only known URLs are needed, not the saved biography');
  assert(!enrichment.includes('Important moments'), 'Enrichment does not repeat canonical scene research');
  const userTab = {name:'User work'}, workflowTab = {name:'Draft'}, anotherTab = {name:'Later user work'};
  const group = {tabs:[userTab]};
  const closed = [];
  const vscode = {window:{tabGroups:{all:[group],async close(tab){closed.push(tab);group.tabs=group.tabs.filter(item=>item!==tab);}}},commands:{async executeCommand(){group.tabs.push(workflowTab);}}};
  const close = await openWorkflow(vscode, launch.url);
  group.tabs.push(anotherTab);
  await close(); await close();
  assert.deepEqual(closed,[workflowTab], 'Close only the owned intermediate tab, once');
  assert.deepEqual(group.tabs,[userTab,anotherTab]);
  console.log('Independent workflow budget and tab ownership checks passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
