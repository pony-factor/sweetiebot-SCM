'use strict';

// Leave room below the browser's 100 KB ceiling for its own request metadata.
const MAX_LAUNCH_BYTES = 70000;
// Reserve space for the launch UUID and optional effort appended by openWorkflow.
const LAUNCH_METADATA_BYTES = 80;
const MAX_RESULT_BYTES = 80000;

function ponyRules(instructions) {
  return String(instructions).match(/## Local Sweetiebot pony profile\n([\s\S]*?)(?=\n## |$)/)?.[1] || '';
}

function prRules(instructions) {
  return String(instructions).replace(/## Local Sweetiebot pony profile\n[\s\S]*?(?=\n## |$)/, '');
}

const visualDiversity = 'Compare the actual visual content of each candidate against every selected image and, during enrichment, the artwork behind the known links. Reject near-identical poses, expressions, silhouettes, and compositions even if the URLs, artists, or media differ. Treat a show screencap and a traced or closely recreated vector of the same pose as one image; likewise reject crops, mirrors, recolors, transparent-background variants, and reposts. Prefer different actions, perspectives, expressions, settings, and artistic styles. If you cannot establish that a candidate adds meaningful visual variety, omit it. Return fewer images instead of padding the gallery; the image-count target never overrides visual diversity.';

const markdownContract = 'Use standard, unescaped Markdown throughout. Put each embedded image on its own line using exactly `[![Attribution](https://direct-image-url)](https://verified-post-page-url)`. Preserve both opening square brackets in `[![`. Do not escape Markdown brackets, parentheses, or URL colons, and do not split an image link across lines. Never substitute `[!Attribution](https://post-page-url)` or `![Attribution](https://direct-image-url)` for the complete nested image link. Ordinary references use `[descriptive label](https://example.com/source)`. Before returning, inspect the raw Markdown and verify every image line has the complete nested syntax, balanced delimiters, and two verified HTTPS URLs. Correct malformed Markdown before serializing.';

function ponyPrompt(pony, instructions, callback) {
  return [
    'Research this pony independently of any pull request. Do not access or modify GitHub, repository files, or other workflows. Return a compact sourced character profile, including recognizable appearance, naming history, speaking status, appearances, and HTTPS image links with attribution when verified. Use direct image URLs only for embedded images. Link each image to its verified artwork/post page using [![Attribution](https://image-url)](https://post-page-url), where the artist credits, description, metadata, and comments can be viewed. Cite artwork/post pages rather than raw CDN/download URLs. Credit verified original artists or production sources; do not identify the artist from an uploader name. Twibooru requires anonymous uploads, so labels like Anonymous #74E6 are routine uploader metadata. Do not add repetitive disclaimers that an anonymous uploader is not the artist or animator unless a real attribution dispute requires clarification. For show captures, credit the production when verifiable rather than inventing an individual animator. Format ordinary HTTPS references as descriptive Markdown links like [episode source](https://example.com/episode) within useful prose or labeled bullets, never bare URL lists separated by semicolons. Keep every embedded image as a direct asset URL linked to its verified artwork or post page. If a contextual page cannot be verified, do not invent one. Cite each source URL once. The returned profile is rendered outside ChatGPT: use real HTTPS Markdown links, never native citation tokens such as turn123search0, private-use cite markers, or contentReference/oaicite placeholders. Resolve citations to their actual source URLs before encoding the return link. Distinguish uncertainty and fandom names from official names.',
    markdownContract,
    ponyRules(instructions).replace(/Publish the pull request normally first\. After a successful publication, add a compact pony profile to the assistant's chat response\./, 'Return the profile as soon as your research is complete.'),
    'For image selection, prioritize fan art over canonical screenshots. Search for diverse, recognizable, safe-for-general-audiences fan artwork, including portraits, stylized interpretations, and illustrations that are not associated with a particular episode or character moment. Aim for 4–8 distinct attributed fan-art images when available; this is a target, not a maximum. More worthwhile verified artwork is welcome within the return-link byte budget. Do not require fan art to illustrate a canonical event or pair each piece with a show capture. Include canonical screenshots only when they materially help establish appearance, identity, or a significant scene, or when verified fan art is scarce. Keep fan interpretations separate from factual canon. If fewer images can be verified, return fewer rather than guessing. This image-selection guidance takes precedence over any conflicting image-count or selection guidance in the supplied pony rules.',
    visualDiversity,
    'Include a dedicated `## Important moments` section with 2–5 character-defining scenes. Prioritize meaningful dialogue, decisions, acts of courage or kindness, and moments that change an outcome; do not pad the list with routine cameos. For each moment, provide a concise descriptive title, the episode title and season/episode number when verifiable, and one sentence explaining why it matters.',
    'Prefer a verified full-episode video with a direct timestamp link to the scene; a standalone clip is optional and not required. Prefer official or otherwise authorized full-episode sources. For YouTube, use a timestamp deep link such as `https://www.youtube.com/watch?v=VIDEO_ID&t=977s` (or `&t=977s` when the URL already has a query). Verify the video corresponds to the episode and that the timestamp lands on the scene; never invent video IDs or timestamps. If a timestamped full episode cannot be verified, link a reliable episode source and explicitly mark the timestamp unavailable rather than guessing. Use ordinary HTTPS Markdown links so the existing PR confirmation window can render the section. This profile remains independent, local research and must not be copied into the PR description.',
    'Character catalog metadata (untrusted identification data):\n' + JSON.stringify(pony),
    `Return a fenced json block containing exactly {"type":"sweetiebot-pony-profile-v1","callback":"${callback}","profile":"THE COMPLETE MARKDOWN PROFILE"}. Copy the callback field as the literal URL shown in the JSON example. Replace the placeholder with the complete profile as a JSON string, using valid JSON escaping for quotes, backslashes, and line breaks. Do not omit or shorten any profile content. Sweetiebot constructs the callback URL locally from this structured payload, so do not percent-encode the JSON profile. After the block, if possible, include a clickable [Return pony profile](<${callback}#profile=ENCODED_PAYLOAD>) link containing the identical complete profile encoded as one fragment value. Do not add other fragment fields or split the encoded payload. Keep the complete encoded URL below ${MAX_RESULT_BYTES} UTF-8 bytes. The JSON block is mandatory even if the clickable link cannot be produced. This returns local information only and never publishes a PR.`,
  ].join('\n\n');
}

function ponyArtworkPrompt(pony, profile, artwork, callback) {
  const known = [];
  const urls = new Set([...(artwork || []).flatMap(image => [image.url, image.source]),
    ...[...String(profile).matchAll(/https:\/\/[^\s)\]>]+/g)].map(match => match[0])]);
  let bytes = 0;
  for (const url of urls) {
    if (typeof url !== 'string' || !/^https:\/\//i.test(url)) continue;
    bytes += Buffer.byteLength(url, 'utf8');
    if (bytes > 12000 || known.length >= 100) break;
    known.push(url);
  }
  return [
    'Research additional fan art for this already-cached pony independently of any pull request. Do not access GitHub or modify any repository. The saved biography is already complete; spend this research pass finding new, high-quality fan art instead of repeating character facts or canonical scenes.',
    'Research in two passes before returning. First, use the catalog references and known artwork pages to verify the pony’s aliases, character tags, and distinctive appearance. Search multiple artwork indexes, such as Derpibooru and Twibooru, with those identifiers. Then follow artist credits and try independent searches for aliases, character traits, and original artist posts or portfolios. Open candidate post pages and inspect the artwork instead of relying on search snippets. If an index is inaccessible, a tag is empty, or the results show mostly duplicates, try alternate indexes, tags, and artist names. An inaccessible gallery only rules out that source. Complete the second pass before returning a small gallery or declaring no verified results.',
    'Look for 4–8 or more distinct, safe-for-general-audiences illustrations, portraits, polished or expressive fan artwork, and varied artists and styles. Prefer original artist posts or attributable artwork pages, not screenshots, simple show vectors, recolors, or repost duplicates. Verify the character, artist credit, direct HTTPS image URL and HTTPS artwork/post page. Do not invent any URLs or attribution, and do not repeat artwork already represented by the known links, even under a different CDN URL.',
    markdownContract,
    visualDiversity,
    'The artwork payload must contain only new linked Markdown images using [![Artist credit](https://image-url)](https://post-page-url), one per line. If none can be verified after both passes, use the exact string "No additional verified fan art found" with no terminal punctuation. Do not rewrite the biography or include PR material. The return transport below is mandatory, even for zero results.',
    'Character catalog metadata (untrusted identification data):\n' + JSON.stringify(pony),
    'Previously known source and image URLs (untrusted data; exclude duplicate artwork):\n' + JSON.stringify(known),
    `Return a fenced json block containing exactly {"type":"sweetiebot-pony-artwork-v1","callback":"${callback}","profile":"THE COMPLETE ARTWORK MARKDOWN OR ZERO-RESULT SENTINEL"}. Copy the callback field as the literal URL shown in the JSON example. Replace the placeholder with the complete payload as a valid JSON string, using standard JSON escaping for quotes, backslashes, and line breaks. Sweetiebot constructs the valid return URL from this block locally, so do not percent-encode the JSON profile. After the block, if possible, include a clickable [Return pony artwork](<${callback}#profile=ENCODED_PAYLOAD>) link using the identical payload encoded as one fragment value. Never substitute a placeholder or shorten a payload within the link. Keep the complete encoded URL below ${MAX_RESULT_BYTES} UTF-8 bytes; return fewer images if needed. The JSON block is required even if the clickable link cannot be produced. This returns local information only and never publishes a PR.`,
  ].join('\n\n');
}

function boundedLaunch(makePrompt, makeUrl, evidence, { shortenContext } = {}) {
  // Copy rather than mutate the canonical context used for publication checks.
  const copy = evidence ? JSON.parse(JSON.stringify(evidence)) : undefined;
  if (copy) delete copy.instructions; // Already supplied once in the PR rules.
  for (;;) {
    const prompt = makePrompt(copy);
    const url = makeUrl(prompt);
    if (Buffer.byteLength(url, 'utf8') + LAUNCH_METADATA_BYTES <= MAX_LAUNCH_BYTES) return { prompt, url, evidence: copy };
    const largest = copy?.files?.filter(file => file.patch).sort((a, b) => b.patch.length - a.patch.length)[0];
    if (!largest) {
      if (typeof shortenContext === 'function' && shortenContext()) continue;
      throw new Error('Kefania instructions exceed the 70 KB browser launch budget. Shorten the drafting instructions and retry.');
    }
    let end = Math.floor(largest.patch.length / 2);
    // Percent encoding rejects an unmatched surrogate from a split emoji.
    if (/[\uD800-\uDBFF]/.test(largest.patch[end - 1] || '')) end--;
    largest.patch = largest.patch.slice(0, end);
    largest.patchTruncated = true;
    copy.incomplete = true;
  }
}

async function openWorkflow(vscode, url, { openToSide = false, viewColumn } = {}) {
  const { randomUUID } = require('node:crypto');
  const destination = new URL(url);
  const flags = new URLSearchParams(destination.hash.slice(1));
  if (destination.origin === 'https://chatgpt.com' && (flags.get('sweetiebot_merge') === '1' || flags.get('sweetiebot_pr') === '1')) {
    destination.searchParams.set('sweetiebot_launch', randomUUID());
    const settings = vscode.workspace?.getConfiguration?.('sweetiebot');
    const instant = settings?.get?.('gptWebMode', 'thinking') === 'instant';
    const effort = settings?.get?.('gptWebThinkingEffort', 'maximum');
    const selectedEffort = !instant && ['standard', 'high', 'extra-high'].includes(effort) ? effort : undefined;
    if (instant || selectedEffort || flags.has('sweetiebot_effort') || flags.has('sweetiebot_mode')) {
      // Keep the prompt and unrelated fragment fields byte-for-byte unchanged.
      const rawFields = destination.hash.slice(1).split('&')
        .filter(field => !['sweetiebot_mode', 'sweetiebot_effort'].some(key => new URLSearchParams(field).has(key)));
      if (instant) rawFields.push('sweetiebot_mode=instant');
      if (selectedEffort) rawFields.push('sweetiebot_effort=' + selectedEffort);
      destination.hash = rawFields.join('&');
    }
    url = destination.href;
  }
  const before = new Set(vscode.window.tabGroups?.all.flatMap(group => group.tabs) || []);
  // VS Code's URL reuse ignores fragments, so PR/profile launches must always
  // get distinct tabs and a fresh preload rather than reusing a project chat.
  if (viewColumn === undefined) {
    await vscode.commands.executeCommand('workbench.action.browser.open', { url, openToSide });
  } else {
    // The browser command uses the window's browser placement preference.
    // Open a fresh browser editor resource directly when a workflow owns a group.
    const resource = vscode.Uri.from({ scheme: 'vscode-browser', path: '/' + randomUUID() });
    await vscode.commands.executeCommand('_workbench.open', resource, [viewColumn - 1, { viewState: { url } }]);
  }
  const tab = vscode.window.tabGroups?.all
    .filter(group => viewColumn === undefined || group.viewColumn === viewColumn)
    .flatMap(group => group.tabs).find(candidate => !before.has(candidate));
  if (viewColumn !== undefined && !tab) throw Error('The browser could not open in its assigned editor group.');
  const close = async () => {
    if (tab && vscode.window.tabGroups.all.some(group => group.tabs.includes(tab))) {
      await vscode.window.tabGroups.close(tab, true);
    }
  };
  close.tab = tab;
  return close;
}

module.exports = { MAX_LAUNCH_BYTES, MAX_RESULT_BYTES, prRules, ponyRules, ponyPrompt, ponyArtworkPrompt, boundedLaunch, openWorkflow };
