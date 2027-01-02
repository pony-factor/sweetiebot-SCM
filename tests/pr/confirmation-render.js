'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const html=fs.readFileSync(require.resolve('../../extension/ui/draft-confirmation.html'),'utf8')
  .replace('__MARKDOWN_RENDERER__',fs.readFileSync(require.resolve('../../extension/merge/dashboard-markdown.js'),'utf8'));
assert.match(html,/\.merge-buttons\{display:flex;align-items:center;gap:8px/,'Merge method buttons retain spacing beside the PR badge');
assert.match(html,/id="merge-local-signed"[^>]*title=/,'Local signed squash remains an explicit recovery choice with a tooltip');
assert.doesNotMatch(html,/id="merge-(?:history|local-signed)-help"/,'Merge explanations do not occupy permanent space below the controls');
assert.match(html,/class="merge-spinner" aria-hidden="true"/,'The progress indicator includes a visible spinner');
assert.match(html,/@media\(prefers-reduced-motion:reduce\)\{\.merge-spinner\{animation:none\}\}/,
  'The merge spinner respects reduced-motion preferences');
// Themed borders—including the left warning accent—must use the current
// workbench's line color instead of a hard-coded warning border color.
const themedBorderRule=html.match(/[^{}]+\{border-color:var\(--line\)\}/g)
  ?.find(rule=>rule.includes('[data-theme-colors] .merge-issue'));
assert(themedBorderRule,'The merge warning must inherit the VS Code border color');
for(const selector of ['.card','.mark','figure','.actions','.pr-number','.status.pack-tag',
  '.merge-issue','.lightbox-footer','.lightbox-nav','button']){
  assert(themedBorderRule.includes('[data-theme-colors] '+selector),
    'Missing theme border override for '+selector);
}
assert.match(html,/\.merge-issue\{[^}]*border-left:5px solid var\(--kefania-error,#f28f79\)/,
  'When theme colors are disabled, keep the existing semantic warning border');
const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
new vm.Script(script);
class Element {
  constructor(tag){this.tag=tag;this.children=[];this._text='';this.listeners={};this.open=false;this.hidden=false;this.style={};this.classList={add(){},toggle(){}};}
  get textContent(){return this._text+this.children.map(node=>String(node.textContent??'')).join('');}
  set textContent(value){this._text=String(value);this.children=[];}
  append(...nodes){this.children.push(...nodes);}
  appendChild(node){this.children.push(node);return node;}
  get ownerDocument(){return document;}
  replaceChildren(...nodes){this._text='';this.children=nodes;}
  setAttribute(name,value){this[name]=value;}
  addEventListener(name,listener){(this.listeners[name]??=[]).push(listener);}
  fire(name,other={}){const event={target:this,type:name,preventDefault(){this.defaultPrevented=true;},...other};for(const listener of this.listeners[name]||[])listener(event);return event;}
  showModal(){this.open=true;}
  close(){this.open=false;this.fire('close');}
  focus(){this.focused=true;}
  getBoundingClientRect(){return {left:100,top:100,right:900,bottom:700};}
}
const elements=new Map(),focused=new Element('button');
const getElementById=id=>{if(!elements.has(id))elements.set(id,new Element(id==='image-lightbox'?'dialog':'div'));return elements.get(id);};
const pendingImages=[];
const document={getElementById,createElement:tag=>{const item=new Element(tag);if(tag==='img')pendingImages.push(item);return item;},createTextNode:text=>({textContent:text}),activeElement:focused,querySelector:selector=>getElementById(selector==='main'?'main':selector==='h1'?'h1':'subtitle')};
const images=getElementById('images');
const mockWindow={innerWidth:960,innerHeight:1920,listeners:{},addEventListener(name,listener){this.listeners[name]=listener;}};
const context=vm.createContext({URL,URLSearchParams,AbortSignal,location:{pathname:'/kefania-draft/test',hash:''},history:{replaceState(){}},document,window:mockWindow});
vm.runInContext(script.slice(0,script.lastIndexOf('(async()=>')),context);
context.showMergeStarting();
assert.equal(getElementById('merge-progress').hidden,false,'Clicking merge immediately reveals progress');
assert.equal(getElementById('merge-progress-text').textContent,'Starting merge…');
assert.equal(vm.runInContext("mergeStageLabels['waiting-checks']",context),'Waiting for CI checks…');
// The clip follows the fitted image edges rather than the letterboxed element.
const artwork={clientWidth:1000,clientHeight:600,naturalWidth:400,naturalHeight:600,style:{}};
context.roundArtwork(artwork);
assert.equal(artwork.style.clipPath,'inset(0px 300px round 64pt)');
Object.assign(artwork,{clientWidth:600,clientHeight:1000,naturalWidth:600,naturalHeight:400});
context.roundArtwork(artwork);
assert.equal(artwork.style.clipPath,'inset(300px 0px round 64pt)');
Object.assign(artwork,{clientWidth:600,clientHeight:400});
context.roundArtwork(artwork);
assert.equal(artwork.style.clipPath,'inset(0px 0px round 64pt)');
// Theme colors update in place, and disabling the option removes stale tokens.
const themeProperties=new Map();
document.documentElement={
  toggleAttribute(name,value){this[name]=value;},
  style:{setProperty:(key,value)=>themeProperties.set(key,value),removeProperty:key=>themeProperties.delete(key)}
};
context.CSS={supports:(kind,value)=>typeof value==='string'&&/^#[0-9a-f]{6}$/i.test(value)};
context.applyAppearance({bg:'#101010',text:'#eeeeee',line:'#34495e',button:'#00aa55',controlText:'#55dd88'});
assert.equal(document.documentElement['data-theme-colors'],true);
assert.equal(themeProperties.get('--kefania-controlText'),'#55dd88');
assert.equal(themeProperties.get('--kefania-line'),'#34495e','Themed borders use the supplied VS Code line color');
context.applyAppearance({bg:'#ffffff',text:'#111111'});
assert.equal(themeProperties.get('--kefania-bg'),'#ffffff','Changing themes updates the page');
assert.equal(themeProperties.has('--kefania-button'),false,'Missing theme colors cannot retain stale values');
assert.equal(themeProperties.has('--kefania-line'),false,'Missing line theme color resets the old border override');
context.applyAppearance(null);
assert.equal(document.documentElement['data-theme-colors'],false);
assert.equal(themeProperties.size,0);
assert.equal(context.safeLink('javascript:alert(1)'),null);
assert.equal(context.safeLink('https://user:password@example.com'),null);
assert.equal(context.cleanProfileReferences('Roma citeturn985362search0 [source](https://example.com/roma) :contentReference[oaicite:2]{index=2}'), 'Roma  [source](https://example.com/roma) ');
const output=new Element('div');
context.renderMarkdown(output,'## Profile\n\nA **recognizable** pony with <script>alert(1)</script>.\n\n- [Source](https://example.com/pony)');
assert.equal(output.children[0].tag,'h2');
assert(output.children[1].children.some(node=>node.tag==='strong'));
assert(output.children[1].textContent.includes('<script>'),'Raw HTML remains inert text');
assert(!output.children[1].children.some(node=>node.tag==='a'),'Raw HTML cannot become relative links');
const sourceId='019c56c3-06fc-7db3-a928-9c3607e17129';
const sourceShared='https://chatgpt.com/s/cx_6adb2bd8052c8191a37230ab0c89afde';
const localLink=`vscode://openai.chatgpt/local/${sourceId}`;
const desktopLink='codex://threads/'+sourceId;
const sourceBlock='Body.\n\n<details>\n<summary>Source details</summary>\n\n'
  +'- **Online:** '+sourceShared+'\n'
  +'- **Local:** ['+localLink+']('+localLink+')\n'
  +'- **Desktop:** ['+desktopLink+']('+desktopLink+')\n\n</details>';
context.renderMarkdown(output,sourceBlock);
assert.equal(output.children.at(-1).tag,'details','Legacy source footer still renders as a collapsed disclosure');
assert.equal(output.children.at(-1).children[0].tag,'summary');
assert.equal(output.children.at(-1).children[0].textContent,'🔗 Source');
const sourceLinks=output.children.at(-1).children[1].children.filter(node=>node.tag==='a');
assert.deepEqual(sourceLinks.map(node=>node.href),[sourceShared,localLink,desktopLink]);
assert.deepEqual(sourceLinks.map(node=>node.textContent),['Online','Local','Desktop']);
assert.equal(output.children.at(-1).children[1].textContent,'Online · Local · Desktop');
assert(!output.textContent.includes('<details>'),'The preview must not display raw source HTML');
const generatedSource=require('../../extension/github/pull-request').sourceDetailsMarkdown({
  kind:'codex',uuid:sourceId,
  url:require('../../extension/github/pull-request').codexConversationUrl(sourceId)
});
context.renderMarkdown(output,'Body.\n\n'+generatedSource);
const generatedLinks=output.children.at(-1).children[1].children.filter(node=>node.tag==='a');
assert.equal(generatedLinks.length,2,'Local and Desktop links are available without a shared Online link');
assert(generatedLinks[0].href.startsWith('https://vscode.dev/redirect?'));
assert.equal(generatedLinks[0].textContent,'Local');
assert.equal(generatedLinks[1].href,'https://wooten.link/codex/'+sourceId,
  'Generate a standalone HTTPS Codex launcher link without Sweetiebot');
assert.equal(generatedLinks[1].textContent,'Desktop');
const copiedDesktopSource=require('../../extension/github/pull-request').sourceDetailsMarkdown({
  kind:'codex',uuid:sourceId,
  url:require('../../extension/github/pull-request').codexConversationUrl(sourceId),
  desktopUrl:desktopLink+'?host=remote'
});
context.renderMarkdown(output,'Body.\n\n'+copiedDesktopSource);
const copiedDesktopLinks=output.children.at(-1).children[1].children.filter(node=>node.tag==='a');
assert.equal(copiedDesktopLinks.length,2);
assert.equal(new URL(copiedDesktopLinks[1].href).searchParams.get('url'),desktopLink+'?host=remote',
  'Preserve query parameters on verified copied native Codex routes');
const githubDesktop=generatedLinks[1].href;
for(const invalid of [
  'https://wooten.link/codex/not-a-thread',
  githubDesktop+'?url='+encodeURIComponent('https://evil.example/'),
  githubDesktop+'?url='+encodeURIComponent('codex://threads/11111111-2222-4333-8444-555555555555'),
  githubDesktop+'?url='+encodeURIComponent(desktopLink)+'&url='+encodeURIComponent(desktopLink),
  githubDesktop+'#fragment'
]) {
  context.renderMarkdown(output,'Body.\n\n'+generatedSource.replace(githubDesktop,invalid));
  const links=output.children.at(-1).children[1].children.filter(node=>node.tag==='a');
  assert.equal(links.length,1,'A Desktop link must reference a valid same-thread Codex destination');
}
context.renderMarkdown(output,sourceBlock.replaceAll(desktopLink,desktopLink+'#fragment'));
const rejectedDesktopLinks=output.children.at(-1).children[1].children.filter(node=>node.tag==='a');
assert.deepEqual(rejectedDesktopLinks.map(node=>node.href),[sourceShared,localLink],
  'Desktop links with URL fragments must remain unclickable');
const legacyLocalLink='vscode://jfwooten4.scm-toolkit-workspace-search/codex/'+sourceId;
context.renderMarkdown(output,sourceBlock.replaceAll(localLink,legacyLocalLink));
const legacyLinks=output.children.at(-1).children[1].children.filter(node=>node.tag==='a');
assert.equal(legacyLinks[1].href,legacyLocalLink,
  'Historical Codex links remain renderable inside the compact disclosure');
const previousSweetiebotLink='vscode://pony-factor.sweetiebot-scm/codex/'+sourceId;
context.renderMarkdown(output,sourceBlock.replaceAll(localLink,previousSweetiebotLink));
const previousLinks=output.children.at(-1).children[1].children.filter(node=>node.tag==='a');
assert.equal(previousLinks[1].href,previousSweetiebotLink,
  'Earlier Sweetiebot handlers remain renderable inside the compact disclosure');
const untrustedLocalLink='vscode://other.extension/codex/'+sourceId;
context.renderMarkdown(output,sourceBlock.replaceAll(localLink,untrustedLocalLink));
const validLinks=output.children.at(-1).children[1].children.filter(node=>node.tag==='a');
assert.deepEqual(validLinks.map(node=>node.href),[sourceShared,desktopLink],
  'Unrecognized URI handlers must never be linked in the preview');

const sharedSource=require('../../extension/github/pull-request').sourceDetailsMarkdown({
  kind:'codex',uuid:sourceId,
  url:require('../../extension/github/pull-request').codexConversationUrl(sourceId),
  sharedUrl:sourceShared
});
context.renderMarkdown(output,'Body.\n\n'+sharedSource);
const sharedLinks=output.children.at(-1).children[1].children.filter(node=>node.tag==='a');
assert.deepEqual(sharedLinks.map(node=>node.href),[
  sourceShared,require('../../extension/github/pull-request').codexConversationUrl(sourceId),generatedLinks[1].href
]);
assert.deepEqual(sharedLinks.map(node=>node.textContent),['Online','Local','Desktop']);
assert.equal(output.children.at(-1).children[1].textContent,'Online · Local · Desktop');
assert(!sharedSource.includes('**Privacy:**'),'Source links contains only available verified links');

context.renderMarkdown(output,'Body.\n\n<details>\n<summary>Source details</summary>\n\n- **Online:** javascript:alert(1)\n</details>');
assert(!output.children.some(node=>node.tag==='details'),
  'Untrusted source links must not become clickable or produce empty controls');
context.renderMarkdown(output,'Body.\n\n<details>\n<summary>Source links</summary>\n\n\n</details>');
assert(!output.children.some(node=>node.tag==='details'),
  'No input links must suppress the entire Source links feature');
context.renderMarkdown(output,'Source: <https://example.com/pony>.');
assert.equal(output.children[0].children.find(node=>node.tag==='a').href,'https://example.com/pony','Explicit angle-bracket HTTPS links still work');
context.renderMarkdown(output,'Maud in *Friendship Is Magic*, _Rock Solid Friendship_, **adult mare**, and `*literal*`.');
const inlineNodes=output.children[0].children;
assert.deepEqual(inlineNodes.filter(node=>node.tag==='em').map(node=>node.textContent),['Friendship Is Magic','Rock Solid Friendship']);
assert.equal(inlineNodes.find(node=>node.tag==='strong').textContent,'adult mare');
assert.equal(inlineNodes.find(node=>node.tag==='code').textContent,'*literal*');
context.renderMarkdown(output,'ordinary_name_part and https://example.com/rock_solid_friendship');
assert(!output.children[0].children.some(node=>node.tag==='em'),'Underscores in words and URLs remain literal');
// Image credits commonly use italics and sometimes include a space before a link URL.
context.renderMarkdown(output,'*Image: Friendship Is Magic episode still (Hasbro/Studio B), preserved by [Twibooru] (https://www.twibooru.org/3559729); not independently created fan art.*');
const credit=output.children[0].children.find(node=>node.tag==='em');
assert(credit,'The attribution stays italic');
const creditLink=credit.children.find(node=>node.tag==='a');
assert(creditLink,'The source link inside italics is clickable');
assert.equal(creditLink.textContent,'Twibooru');
assert.equal(creditLink.href,'https://www.twibooru.org/3559729');
assert.equal(creditLink.target,'_blank');
assert.equal(creditLink.rel,'noopener noreferrer');
context.renderMarkdown(output,'*Source: [Twibooru](https://www.twibooru.org/3559729)* and **[More](https://example.com/more)**');
const highlighted=output.children[0].children;
assert(highlighted.find(node=>node.tag==='em').children.some(node=>node.tag==='a'),'Standard links work inside italics');
assert(highlighted.find(node=>node.tag==='strong').children.some(node=>node.tag==='a'),'Links work inside bold text');
context.renderMarkdown(output,'*Unsafe [script](javascript:alert(1)) remains plain text; `[literal](https://example.com)` is code.*');
const unsafe=output.children[0].children.find(node=>node.tag==='em').children;
assert(!unsafe.some(node=>node.tag==='a'),'Unsafe links are not activated');
assert.equal(unsafe.find(node=>node.tag==='code').textContent,'[literal](https://example.com)');
// Nested Markdown emphasis must not consume single stars from strong delimiters.
context.renderMarkdown(output,'**bold *italic* ending** and *italic **bold** ending* plus ***both***.');
const nested=output.children[0].children;
const outerBold=nested.find(node=>node.tag==='strong');
assert.equal(outerBold.textContent,'bold italic ending');
assert.equal(outerBold.children.find(node=>node.tag==='em').textContent,'italic');
const outerItalic=nested.find(node=>node.tag==='em');
assert.equal(outerItalic.textContent,'italic bold ending');
assert.equal(outerItalic.children.find(node=>node.tag==='strong').textContent,'bold');
const triple=nested.filter(node=>node.tag==='strong').at(-1);
assert.equal(triple.children[0].tag,'em');
assert.equal(triple.textContent,'both');
assert.equal(output.textContent,'bold italic ending and italic bold ending plus both.');
context.renderMarkdown(output,'**Who she is:** A recurring *G4 Friendship is Magic background unicorn mare*, seen in Ponyville.');
assert.equal(output.textContent,'Who she is: A recurring G4 Friendship is Magic background unicorn mare, seen in Ponyville.');
assert.equal(output.children[0].children.find(node=>node.tag==='em').textContent,'G4 Friendship is Magic background unicorn mare');
context.renderMarkdown(output,'**[Source](https://example.com/source) with *credit***');
const linkedBold=output.children[0].children.find(node=>node.tag==='strong');
assert.equal(linkedBold.children.find(node=>node.tag==='a').href,'https://example.com/source');
assert.equal(linkedBold.children.find(node=>node.tag==='em').textContent,'credit');
context.renderMarkdown(output,'\\*literal\\* and **unfinished');
assert.equal(output.textContent,'*literal* and **unfinished');
context.renderMarkdown(output,'\x60**literal**\x60');
assert.equal(output.children[0].children.find(node=>node.tag==='code').textContent,'**literal**');
const remainder=context.imageIndex('Profile\n![Pony credit](https://example.com/image.png)\n![Duplicate](https://example.com/image.png)');
assert(!remainder.includes('!['));
assert.equal(images.children.length,0,'Image cards are not shown before loading');
const img=pendingImages.at(-1);
img.naturalWidth=300;
img.naturalHeight=250;
img.onload();
assert.equal(images.children.length,1,'A successfully loaded thumbnail becomes visible');
const figure=images.children[0],trigger=figure.children[0],stage=trigger.children[0];
assert.equal(stage.children[0],img);
assert.equal(trigger.tag,'button');
assert.equal(trigger.type,'button');
assert.equal(img.referrerPolicy,'no-referrer');
assert.equal(img.src,'https://example.com/image.png');
assert.equal(figure.children[1].textContent,'Pony credit');
trigger.fire('click');
const lightbox=getElementById('image-lightbox');
assert.equal(lightbox.open,true,'Thumbnails open a modal instead of a new tab');
assert(Number.parseInt(lightbox.style.height,10)<mockWindow.innerHeight*0.7,'An image does not inherit a nearly full-viewport column of empty space');
assert.equal(getElementById('lightbox-image').src,'https://example.com/image.png');
assert.equal(getElementById('lightbox-source').href,'https://example.com/image.png');
assert.equal(getElementById('lightbox-caption').textContent,'Pony credit · 1 of 1');
assert.equal(getElementById('lightbox-prev').hidden,true);
assert.equal(getElementById('lightbox-next').hidden,true);
getElementById('lightbox-image').fire('error');
assert.equal(getElementById('lightbox-error').hidden,false,'Failed full images offer a source fallback');
lightbox.fire('click',{target:getElementById('lightbox-error')});
assert.equal(lightbox.open,false,'Clicking outside artwork dismisses the modal');
assert.equal(focused.focused,true,'Focus returns to thumbnail');
img.onerror();
assert.equal(images.children.length,0,'Failed thumbnails disappear entirely, including their attribution-only cards');
const artStart=pendingImages.length;
context.imageIndex('[![Art credit](https://example.com/art.png)](https://example.com/posts/42)');
assert.equal(images.children.length,0);
const artImage=pendingImages[artStart];
artImage.naturalWidth=250;
artImage.onload();
images.children[0].children[0].fire('click');
assert.equal(getElementById('lightbox-image').src,'https://example.com/art.png','The image still uses its direct asset');
assert.equal(getElementById('lightbox-source').href,'https://example.com/posts/42','The source opens the contextual artwork page');
lightbox.close();
const offlineKey='a'.repeat(64);
context.imageIndex('Previously sourced pony.',{slug:'happy-trails'},[{key:offlineKey,url:'https://derpicdn.net/cache.png',source:'https://derpibooru.org/images/42',credit:'Hasbro'}],true);
const offlineArt=pendingImages.at(-1);
assert.equal(offlineArt.src,'https://derpicdn.net/cache.png','Stored references load from their original hosts');
offlineArt.naturalWidth=300;
offlineArt.onload();
images.children[0].children[0].fire('click');
assert.equal(getElementById('lightbox-image').src,'https://derpicdn.net/cache.png');
assert.equal(getElementById('lightbox-source').href,'https://derpibooru.org/images/42');
lightbox.close();
assert.equal(context.imageSourcePage('https://derpicdn.net/img/download/2022/9/26/2954957__safe.png'),'https://derpibooru.org/images/2954957');
assert.equal(context.imageSourcePage('https://static.manebooru.art/img/2021/12/25/4017785/large.png'),'https://manebooru.art/images/4017785');
assert.equal(context.imageSourcePage('https://example.com/img/2021/12/25/4017785/large.png'),'https://example.com/img/2021/12/25/4017785/large.png','Unknown hosts are not guessed');
const randomGallery=[
  {url:'https://example.com/one.png',source:'https://example.com/one',credit:'First artist'},
  {url:'https://example.com/two.png',source:'https://example.com/two',credit:'Second artist'},
  {url:'https://example.com/three.png',source:'https://example.com/three',credit:'Third artist'},
];
vm.runInContext('globalThis.oldRandom=Math.random; globalThis.draws=[0.9,0.2,0.5]; Math.random=()=>draws.shift()',context);
const renderRandomGallery=entries=>{
  const start=pendingImages.length;
  context.imageIndex('A pony profile.',{packId:'g4-mares',slug:'pony-test'},entries);
  const batch=pendingImages.slice(start);
  for(const item of batch){item.naturalWidth=300;item.onload();}
  return batch;
};
const randomImages=renderRandomGallery(randomGallery);
assert.equal(images.children[0].children[1].textContent,'Second artist','The smallest random rank is first');
images.children[0].children[0].fire('click');
assert.equal(getElementById('lightbox-source').href,'https://example.com/two','Random order preserves source credit');
lightbox.close();
randomImages[1].onerror();
assert.equal(images.children[0].children[1].textContent,'Third artist','A failed lead uses the next loaded backup');
renderRandomGallery([...randomGallery].reverse());
assert.equal(images.children[0].children[1].textContent,'Second artist','Existing ranks survive refresh and polling order changes');
assert.equal(vm.runInContext('draws.length',context),0);
vm.runInContext('Math.random=oldRandom',context);
const duplicatePostStart=pendingImages.length;
context.imageIndex('[![Large](https://derpicdn.net/large.png)](https://derpibooru.org/images/42)\n[![Medium](https://derpicdn.net/medium.png)](https://www.derpibooru.org/42?ref=gallery)\n[![Different](https://derpicdn.net/different.png)](https://derpibooru.org/images/43)');
for(const item of pendingImages.slice(duplicatePostStart)){item.naturalWidth=400;item.onload();}
assert.equal(images.children.length,2,'Different representations of one individual post collapse, but distinct posts remain');
assert.equal(images.children[0].children[1].textContent,'Large');
const orderingStart=pendingImages.length;
context.imageIndex('![First](https://example.com/first.png)\n![Second](https://example.com/second.png)\n![Duplicate](https://example.com/first.png)');
assert.equal(images.children.length,0,'Unverified image URLs never reserve empty card slots');
const firstImage=pendingImages[orderingStart],secondImage=pendingImages[orderingStart+1];
secondImage.naturalWidth=320;
secondImage.naturalHeight=160;
secondImage.onload();
assert.equal(images.children.length,1);
assert.equal(images.children[0].children[1].textContent,'Second','Only loaded artwork participates in the gallery');
images.children[0].children[0].fire('click');
assert.equal(getElementById('lightbox-next').hidden,true,'Navigation excludes unloaded artwork');
firstImage.naturalWidth=320;
firstImage.naturalHeight=640;
firstImage.onload();
assert.equal(images.children.length,2,'Late images appear in source order');
assert.equal(images.children[0].children[1].textContent,'First');
assert.equal(images.children[1].children[1].textContent,'Second');
assert.equal(getElementById('lightbox-caption').textContent,'Second · 2 of 2','Loading a preceding image preserves the displayed artwork');
assert.equal(getElementById('lightbox-prev').hidden,false);
const galleryHeight=lightbox.style.height;
const galleryWidth=lightbox.style.width;
getElementById('lightbox-next').fire('click');
assert.equal(lightbox.style.height,galleryHeight,'The viewer never changes height on previous/next navigation');
assert.equal(lightbox.style.width,galleryWidth,'The widest fitted image fixes both arrow positions across navigation');
const envelope=vm.runInContext(`(()=>{
  const saved=imageSources;
  try{
    imageSources=[{width:400,height:1600}];
    fitLightboxToGallery();
    const portraitWidth=parseFloat(lightbox.style.width);
    imageSources.push({width:1600,height:400});
    fitLightboxToGallery();
    return {portraitWidth,width:parseFloat(lightbox.style.width),height:parseFloat(lightbox.style.height)};
  }finally{imageSources=saved;fitLightboxToGallery()}
})()`,context);
const arrowGutters=2*(48+12);
const fittedPortraitWidth=(1920*.95-48-16)/4;
assert.equal(envelope.portraitWidth,Math.ceil(fittedPortraitWidth+arrowGutters),'Portrait-only galleries collapse to their fitted artwork plus external arrow gutters');
assert.equal(envelope.width,960*.72,'A wide image sets the common outer boundary within the viewport budget');
assert.equal(envelope.height,1920*.95,'The tallest fitted image sets a stable common height');
mockWindow.innerHeight=1100;
mockWindow.listeners.resize();
assert(Number.parseInt(lightbox.style.height,10)<=mockWindow.innerHeight*0.95,'Resizing keeps the viewer within the viewport');
assert.equal(getElementById('lightbox-image').src,'https://example.com/first.png');
lightbox.fire('keydown',{key:'ArrowRight'});
assert.equal(getElementById('lightbox-image').src,'https://example.com/second.png','Next wraps');
lightbox.fire('keydown',{key:'ArrowLeft'});
assert.equal(getElementById('lightbox-image').src,'https://example.com/first.png','Previous wraps');
for(const id of ['lightbox-image','lightbox-prev','lightbox-next']){
  lightbox.fire('click',{target:getElementById(id)});
  assert.equal(lightbox.open,true,'Artwork and arrow clicks do not dismiss');
}
lightbox.fire('click',{target:new Element('div'),clientX:400,clientY:400});
assert.equal(lightbox.open,false,'Empty space inside the viewer dismisses');
trigger.fire('click');
lightbox.fire('click',{target:getElementById('lightbox-caption')});
assert.equal(lightbox.open,false,'The credits strip also dismisses');
trigger.fire('click');
lightbox.fire('click',{clientX:40,clientY:40});
assert.equal(lightbox.open,false,'Backdrop click closes');
const blockedStart=pendingImages.length;
context.imageIndex('[![Blocked Smolder](https://buffy.mlpforums.com/unavailable.png)](https://mlpforums.com/topic/203315-vectors-of-smolder-and-yona/)\n![Working](https://example.com/working.png)');
pendingImages[blockedStart].onerror();
assert.equal(images.children.length,0,'An inaccessible image does not produce a source-only card');
pendingImages[blockedStart+1].naturalWidth=420;
pendingImages[blockedStart+1].onload();
assert.equal(images.children.length,1);
assert.equal(images.children[0].children[1].textContent,'Working');
const staleStart=pendingImages.length;
context.imageIndex('![Old result](https://example.com/old.png)');
const stale=pendingImages[staleStart];
context.imageIndex('![New result](https://example.com/new.png)');
stale.naturalWidth=400;
stale.onload();
assert.equal(images.children.length,0,'Late events from previous research cannot populate new galleries');
pendingImages[staleStart+1].naturalWidth=400;
pendingImages[staleStart+1].onload();
assert.equal(images.children.length,1);
assert.equal(images.children[0].children[1].textContent,'New result');
assert(html.includes('<div class="pr-heading"><h2 id="title">Preparing your draft</h2></div>'), 'Publication heading stays clear of the PR number');
assert(html.includes('<div class="merge-action-row"><div id="merge-buttons" class="merge-buttons"><button id="merge" type="button">Squash and merge</button>'), 'Merge buttons have a dedicated action row');
assert.match(html, /<button id="merge-local-signed"[^>]*>Squash with local Git signer<\/button><\/div><a id="pr-number"[^>]*hidden><\/a><\/div>/, 'PR badge follows every merge method including signed squash');
assert(html.includes('.merge-action-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}'), 'Merge row wraps on narrow screens');
assert(html.includes('.merge-action-row .pr-number{margin-left:auto}'), 'PR badge stays at the right side');
assert.doesNotMatch(html, /<main><header>[^\n]*id="pr-number"/, "The page header has no PR number badge");
assert.match(html, /\.merge-controls\{margin:12px 0 14px;padding:4px 8px\}\.merge-controls button\{padding:10px 15px;border-radius:10pt\}/, "Merge buttons have 10pt rounding and breathing room");
assert.match(html, /\.close-confirmation\{[^}]*border-radius:10pt/, "Close control has 10pt rounding");
assert.match(html, /id="close-confirmation"[^>]*title="Close window">×<\/button>/, 'Close action appears in the initial page HTML');
assert.doesNotMatch(html, /id="close-confirmation"[^>]*\shidden(?:\s|>)/, 'Close must not wait for draft publication');
assert.match(html, /const closeVisible=state\.showKefaniaCloseButton!==false/, 'Close visibility follows the existing preference at every generation stage');
assert.match(html, /root\+'\/close'/, 'Close action uses local handoff');
assert.match(html, /grid-template-columns:minmax\(0,3fr\) minmax\(0,2fr\)/, 'Pony takes 60% on the left of the wide confirmation layout');
assert.match(html, /\.layout:has\(#pony-section\[hidden\]\)\{grid-template-columns:minmax\(0,1fr\)\}/, 'PR-only confirmation uses the full grid width');
assert.match(html, /\.layout:has\(#pony-section\[hidden\]\) \.pony-column\{display:none\}/, 'An absent pony does not leave an empty grid item');
assert.match(html, /<section id="pony-section" class="card" hidden>/, 'Pony layout starts hidden until matching research exists');
assert.match(html, /el\('pony-section'\)\.hidden=!state\.pony;/, 'Pony visibility follows live state');
assert.match(html, /\.close-confirmation\{[^}]*position:fixed;top:20px;left:20px;right:auto[^}]*width:36px;height:36px[^}]*color:#fff/, 'Close action defaults to a left-aligned white X');
assert.match(html, /\.close-confirmation\.on-right\{left:auto;right:20px\}/, 'Window-right option remains fixed');
assert.match(html, /\.pony-column\{display:flex;flex-direction:column;min-width:0\}/, 'Pony content owns the left-hand column');
assert(html.indexOf('<div class="pony-column">') < html.indexOf('<section class="card"><div class="card-head"><p class="eyebrow">Pull request'), 'The pony column appears before the PR preview in desktop and stacked layouts');
assert.match(html, /<main><header>[^\n]*<button id="close-confirmation"[^>]+>×<\/button><\/header>/, 'Middle X belongs in the page title header');
assert.match(html, /<div class="pony-column"><section id="pony-section"/, 'Pony card starts at the top of its column without a preceding X');
assert.doesNotMatch(html, /<div class="pony-column"><button id="close-confirmation"/, 'Close button must not consume pony-column height');
assert.match(html, /\.close-button-middle header\{position:relative;padding-right:60px\}/, 'Header reserves space for the middle X');
assert.match(html, /\.close-button-middle \.close-confirmation\{position:absolute;top:50%;left:auto;right:8px;transform:translateY\(-50%\);margin:0\}/, 'Middle X is right-aligned in the title row and does not shift either card');
assert.match(html, /for\(const position of \['left','middle','right'\]\)document\.querySelector\('main'\)\.classList\.toggle/, 'All three placements update on the live state poll');
assert.match(html, /\.close-button-left header\{padding-left:44px\}/, 'Only visible left X reserves header space');
assert.match(html, /\.lightbox\[open\]\{display:grid;grid-template-rows:minmax\(0,1fr\) auto\}/, 'Lightbox has only image and footer rows');
assert.doesNotMatch(html, /class="lightbox-toolbar"/, 'No empty top banner');
assert.doesNotMatch(html, /lightbox-close/, 'The image viewer has no X button');
assert.match(html, /\.lightbox-nav\{[^}]*position:absolute;top:50%[^}]*height:min\(75%,560px\)/, 'Arrows resize with the compact image stage instead of spanning empty space');
assert.match(html, /function fitLightboxToGallery\(\)/, 'Artwork dimensions determine a common height across the carousel');
assert.match(html, /source\.height=img\.naturalHeight/, 'Natural image dimensions are retained for fitting');
assert.match(html, /\.lightbox-stage img\{[^}]*width:0;height:100%[^}]*object-fit:contain/, 'All images use one contained stage size');
assert.match(html, /padding:8px calc\(var\(--arrow-width\) \+ var\(--arrow-gap\)\)/, 'Image padding reserves the full arrow width plus a gap on each side');
assert.match(html, /\.lightbox-nav\{[^}]*width:var\(--arrow-width\)/, 'Arrow widths match the reserved gutters');
assert.doesNotMatch(html, /PR drafting and pony research finish independently\./, 'Redundant footer is removed');
assert.match(html, /state\.pony\?' and supporting character research':''/, 'Pony research is named only when there is a matching pony');
assert.match(html, /const confirmationToken =/, 'Unique tab token lets VS Code close the moved confirmation safely');
console.log('Confirmation Markdown, lightbox, image fallback, and close action checks passed.');

(async()=>{
  // Exercise the real refresh() transitions so PR-only, pony, and published states
  // cannot accidentally leave a narrow column or a stale research subtitle.
  let layoutState={errors:{}};
  context.fetch=async()=>({ok:true,json:async()=>layoutState});
  await context.refresh();
  assert.equal(getElementById('close-confirmation').hidden,false,'The close X is visible while the PR is still being drafted');
  layoutState={errors:{},showKefaniaCloseButton:false};
  await context.refresh();
  assert.equal(getElementById('close-confirmation').hidden,true,'The existing hide-X preference applies during generation');
  layoutState={errors:{},showKefaniaCloseButton:true};
  await context.refresh();
  assert.equal(getElementById('close-confirmation').hidden,false,'Enabling the preference restores the X before publication');
  assert.equal(getElementById('pony-section').hidden,true,'An ordinary branch hides the pony section');
  assert.equal(getElementById('subtitle').textContent,'Review the pull request draft.');
  layoutState={errors:{},pony:{name:'Kefania',slug:'kefania'},result:{number:23,url:'https://github.com/pony-factor/sweetiebot-SCM/pull/23'}};
  await context.refresh();
  assert.equal(getElementById('pony-section').hidden,false,'A pony match restores the split layout');
  assert.equal(getElementById('subtitle').textContent,'Pull request published. Review the details and supporting character research.');
  layoutState={...layoutState,pony:null};
  await context.refresh();
  assert.equal(getElementById('pony-section').hidden,true,'Switching back to PR-only removes the pony column');
  assert.equal(getElementById('subtitle').textContent,'Pull request published. Review the details.');
  layoutState={...layoutState,mergeIssue:{kind:'access',message:'The Lindsey GitHub App does not have access.'},mergeHelpAvailable:true};
  await context.refresh();
  assert.equal(getElementById('merge-issue-title').textContent,'GitHub access required');
  assert.equal(getElementById('pr-number').href,layoutState.result.url);
  assert.equal(getElementById('merge-help').hidden,true);
  layoutState={...layoutState,mergeIssue:undefined,ci:{state:'pending',message:'CI checks are still running or queued — Compile bridge.'}};
  await context.refresh();
  assert.equal(getElementById('ci-status').hidden,false,'CI is visible before a merge attempt');
  assert.match(getElementById('ci-status').textContent,/running or queued.*Compile bridge/);
  const checkNames=['GitHub pull requests','Commit system','Installation and configuration','Lindsey bulk merge','Build, test','<script>literal name</script>'];
  layoutState={...layoutState,ci:{state:'pending',message:'CI checks are still running or queued — GitHub pull requests and 5 more.',summary:'CI checks are still running or queued.',names:checkNames}};
  await context.refresh();
  const ciList=getElementById('ci-status').children[0];
  assert.equal(ciList.tag,'ul');
  assert.equal(ciList.className,'ci-check-list');
  assert.deepEqual(ciList.children.map(item=>item.tag),checkNames.map(()=> 'li'));
  assert.deepEqual(ciList.children.map(item=>item.textContent),checkNames);
  await context.refresh();
  assert.equal(getElementById('ci-status').children[0],ciList,'Unchanged polls preserve the live region contents');
  layoutState={...layoutState,ci:{...layoutState.ci,names:['Build, test']}};
  await context.refresh();
  assert.deepEqual(getElementById('ci-status').children[0].children.map(item=>item.textContent),['Build, test']);
  layoutState={...layoutState,mergeIssue:{kind:'ci-pending',message:layoutState.ci.message},mergeHelpAvailable:true};
  await context.refresh();
  assert.equal(getElementById('merge-issue-title').textContent,'Waiting for CI checks');
  assert.equal(getElementById('merge-help').hidden,true);
  layoutState={...layoutState,mergeIssue:{kind:'ci-failed',message:'CI checks failed — Test suite.'}};
  await context.refresh();
  assert.equal(getElementById('merge-issue-title').textContent,'CI checks failed');
  assert.match(getElementById('merge-error').textContent,/Test suite/);
  assert.equal(getElementById('merge-help').hidden,false);
  layoutState={...layoutState,ci:{state:'passed',message:'CI checks passed.'},mergeIssue:undefined};
  await context.refresh();
  assert.equal(getElementById('ci-status').textContent,'CI checks passed.');
  assert.equal(getElementById('ci-status').children.length,0,'No per-check evidence leaves only the summary');
  const allChecks=[{name:'Build',result:'success'},{name:'Test',result:'in_progress'},{name:'Lint',result:'queued'},{name:'Optional',result:'skipped'}];
  layoutState={...layoutState,ci:{state:'pending',summary:'CI checks are still running or queued.',checks:allChecks}};
  await context.refresh();
  const rows=()=>getElementById('ci-status').children[0].children;
  assert.deepEqual(rows().map(item=>item['data-check-state']),['running','pending','skipped','passed']);
  assert.equal(rows()[3]['aria-label'],'Build — success');
  assert.deepEqual(rows().map(item=>item.textContent),['Test','Lint','Optional','Build']);
  assert.deepEqual(allChecks.map(check=>check.name),['Build','Test','Lint','Optional'],'Rendering does not reorder the source evidence');
  layoutState={...layoutState,ci:{...layoutState.ci,checks:[
    {name:'Passed first',result:'success'},{name:'Skipped first',result:'neutral'},
    {name:'Queued first',result:'queued'},{name:'Failed first',result:'timed_out'},
    {name:'Running second',result:'in_progress'},{name:'Failed second',result:'failure'},
    {name:'Unknown third',result:'unrecognized'},{name:'Skipped second',result:'skipped'},
    {name:'Passed second',result:'success'}
  ]}};
  await context.refresh();
  assert.deepEqual(rows().map(item=>item.textContent),[
    'Failed first','Failed second','Queued first','Running second','Unknown third',
    'Skipped first','Skipped second','Passed first','Passed second'
  ],'Stable priority groups keep failures first, unfinished next, skipped next and successes last');
  const orderedList=getElementById('ci-status').children[0];
  await context.refresh();
  assert.equal(getElementById('ci-status').children[0],orderedList,'Unchanged sorted polls preserve the live region');
  layoutState={...layoutState,ci:{state:'failed',summary:'CI checks failed.',checks:allChecks.map(check=>check.name==='Test'?{...check,result:'failure'}:check)},mergeIssue:{kind:'ci-failed',message:'Test failed.'}};
  await context.refresh();
  assert.equal(getElementById('ci-status').hidden,false,'CI details remain visible beside a merge blocker');
  assert.deepEqual(rows().map(item=>item['data-check-state']),['failed','pending','skipped','passed']);
  layoutState={...layoutState,ci:{state:'passed',summary:'CI checks passed.',checks:allChecks.map(check=>check.result==='skipped'?check:{...check,result:'success'})},mergeIssue:undefined};
  await context.refresh();
  assert.deepEqual(rows().map(item=>item.textContent),['Optional','Build','Test','Lint'],'Completed checks remain visible in priority order');
  assert.deepEqual(rows().map(item=>item['data-check-state']),['skipped','passed','passed','passed']);
  layoutState={...layoutState,merging:true,mergeProgress:{stage:'checks-polled',ci:{state:'pending',message:'Waiting for CI checks.',checks:allChecks}}};
  await context.refresh();
  assert.equal(getElementById('ci-status').hidden,false,'Live merge polling displays individual checks');
  assert.deepEqual(rows().map(item=>item['data-check-state']),['running','pending','skipped','passed']);
  layoutState={...layoutState,merging:false,mergeProgress:undefined};
  assert.equal(getElementById('merge-issue').hidden,true);
  layoutState={errors:{merge:'Resolve the overlapping edits.'},result:{number:479,url:'https://github.com/pony-factor/sweetiebot-SCM/pull/479'},mergeIssue:{kind:'conflict',message:'Resolve the overlapping edits.'},mergeHelpAvailable:true};
  await context.refresh();
  assert.equal(getElementById('title').textContent,'Merge conflicts need resolution');
  assert.equal(getElementById('merge-issue').hidden,false,'Conflict notice is prominent rather than a tiny published-PR footnote');
  assert.equal(getElementById('merge-issue-title').textContent,'Merge conflicts need resolution');
  assert.equal(getElementById('merge-help').hidden,false,'The shared Lindsey recovery entry is available');
  assert.match(getElementById('subtitle').textContent,/published, but not merged/);
  layoutState={...layoutState,mergeIssue:{kind:'method',message:'Select merge method'}};
  await context.refresh();
  assert.equal(getElementById('title').textContent,'Merge method required');
  assert.equal(getElementById('merge-help').hidden,true,'Authorship choice uses the existing method controls');
  layoutState={...layoutState,mergeResult:{merged:true}};
  await context.refresh();
  assert.equal(getElementById('merge-issue').hidden,true,'Verified merge removes the blocker banner');
  assert.equal(getElementById('merge-controls').hidden,false,'Merged PR retains its PR link');
  assert.equal(getElementById('merge-buttons').hidden,true,'Merged PR hides merge methods but keeps the PR badge');
  assert.equal(getElementById('pr-number').hidden,false,'PR badge stays visible after merge');
  layoutState={errors:{},draft:{title:'🐞 Preserve branch windows',body:'The PR description.'},publishing:true};
  await context.refresh();
  assert.equal(getElementById('h1').textContent,'🐞 Preserve branch windows');
  assert.equal(getElementById('title').textContent,'Publishing…');
  assert.equal(getElementById('pr-number').hidden,true);
  layoutState={...layoutState,publishing:false,result:{number:439,url:'https://github.com/pony-factor/sweetiebot-SCM/pull/439'}};
  await context.refresh();
  assert.equal(getElementById('title').textContent,'Successfully published');
  assert.equal(getElementById('pr-number').textContent,'#439');
  assert.equal(getElementById('merge-controls').hidden,false,'Published PR shows the merge action row');
  assert.equal(getElementById('merge-buttons').hidden,false,'Published PR shows merge methods');
  assert.equal(getElementById('pr-number').href,layoutState.result.url);
  assert.equal(getElementById('draft-status').hidden,true,'No duplicate publication status below the controls');
  assert.equal(getElementById('merge-local-signed').hidden,true,'No local handler means no signer action');
  layoutState={...layoutState,localSignedMergeAvailable:true};
  await context.refresh();
  assert.equal(getElementById('merge-local-signed').hidden,true,'Normal publication shows only the ordinary squash even with a local signing handler');
  assert.equal(getElementById('merge').hidden,false,'Ordinary squash remains visible');
  assert.equal(getElementById('merge-history').hidden,true,'History-preserving merge still requires an attribution choice');
  layoutState={...layoutState,mergeChoice:'SQUASH_AUTHOR_CHOICE_REQUIRED'};
  await context.refresh();
  assert.equal(getElementById('merge-history').hidden,false,'Attribution choice exposes history-preserving merge');
  assert.equal(getElementById('merge-local-signed').hidden,false,'Explicit signer is available for attribution recovery');
  layoutState={...layoutState,merging:true};
  await context.refresh();
  assert.equal(getElementById('merge-local-signed').disabled,true,'Signer recovery is disabled during a merge');
  assert.equal(getElementById('merge-history').disabled,true,'History recovery is disabled during a merge');
  layoutState={...layoutState,merging:false,localSignedMergeAvailable:false};
  await context.refresh();
  assert.equal(getElementById('merge-local-signed').hidden,true,'Attribution recovery does not expose an unavailable signer');
  layoutState={...layoutState,localSignedMergeAvailable:true};
  layoutState={...layoutState,mergeChoice:undefined,mergeResult:{merged:false}};
  await context.refresh();
  assert.equal(getElementById('merge-local-signed').hidden,true,'An already-published squash cannot be repeated');
  layoutState={...layoutState,mergeResult:undefined};
  layoutState={...layoutState,result:null,errors:{publish:'GitHub rejected publication: branch has no new commits.'}};
  await context.refresh();
  assert.equal(getElementById('title').textContent,'Publication failed');
  assert.equal(getElementById('draft-status').textContent,layoutState.errors.publish,'Show the specific error');
  assert.equal(getElementById('draft-status').hidden,false);
  assert.equal(getElementById('pr-number').hidden,true,'An unsuccessful publication has no PR badge');
  layoutState={...layoutState,errors:{},waitingForCommits:true};
  await context.refresh();
  assert.equal(getElementById('title').textContent,'Waiting for queued commits');
  assert.equal(getElementById('publish').hidden,true);
  layoutState={...layoutState,waitingForCommits:false,draftStopped:'No published commits ahead of main.'};
  await context.refresh();
  assert.equal(getElementById('title').textContent,'No draft needed');
  assert.equal(getElementById('draft-status').textContent,layoutState.draftStopped);
  assert.equal(getElementById('publish').hidden,true);
  layoutState={...layoutState,draftStopped:undefined,result:{number:439},mergeResult:{merged:true,alreadyMerged:true}};
  await context.refresh();
  assert.equal(getElementById('title').textContent,'Already merged');
  assert.equal(getElementById('merge-buttons').hidden,true);
  // A PR initially open in this very window can be merged elsewhere.
  const published={errors:{},result:{number:439,url:'https://github.com/pony-factor/sweetiebot-SCM/pull/439'},
    pullRequestState:'open',ci:{state:'passed',message:'CI checks passed.'},localSignedMergeAvailable:true,mergeChoice:'SQUASH_AUTHOR_CHOICE_REQUIRED'};
  layoutState=published;
  await context.refresh();
  assert.equal(getElementById('merge').disabled,false);
  let finishOlderPoll;
  context.fetch=async()=>new Promise(resolve=>{finishOlderPoll=resolve;});
  const olderPoll=context.refresh();
  layoutState={...published,pullRequestState:'closed',ci:undefined};
  context.fetch=async()=>({ok:true,json:async()=>layoutState});
  await context.refresh();
  assert.equal(getElementById('title').textContent,'Closed without merging');
  assert.equal(getElementById('merge-buttons').hidden,true);
  assert.equal(getElementById('merge').disabled,true);
  assert.equal(getElementById('merge-history').disabled,true);
  assert.equal(getElementById('merge-local-signed').disabled,true);
  assert.equal(getElementById('pr-number').hidden,false);
  finishOlderPoll({ok:true,json:async()=>published});
  await olderPoll;
  assert.equal(getElementById('title').textContent,'Closed without merging','A delayed open response cannot re-enable merge controls');
  context.fetch=async()=>{throw Error('Local status temporarily unavailable')};
  await context.refresh();
  assert.equal(getElementById('title').textContent,'Closed without merging','A local status error retains the confirmed lifecycle');
  assert.equal(getElementById('merge').disabled,true);
  layoutState=published;
  context.fetch=async()=>({ok:true,json:async()=>layoutState});
  await context.refresh();
  assert.equal(getElementById('merge').disabled,false,'Reopened PR can be reviewed and merged explicitly again');
  layoutState={...published,ci:{state:'loading',message:'Checking GitHub status'}};
  await context.refresh();
  assert.equal(getElementById('merge').disabled,true,'Initial status is checked before offering a merge');
  layoutState={...published,ci:{state:'unavailable',message:'Could not load GitHub status'}};
  await context.refresh();
  assert.equal(getElementById('merge').disabled,true,'Unavailable live status does not present an active merge action');
  layoutState={...published,pullRequestState:'merged',mergeResult:{merged:true,alreadyMerged:true}};
  let unwantedPosts=0;
  context.fetch=async(url,options)=>{
    if(options?.method==='POST')unwantedPosts++;
    return {ok:true,json:async()=>layoutState};
  };
  await context.refresh();
  assert.equal(getElementById('title').textContent,'Already merged');
  assert.equal(getElementById('merge-buttons').hidden,true);
  assert.equal(getElementById('pr-number').href,published.result.url);
  for(const id of ['merge','merge-history','merge-local-signed'])await getElementById(id).onclick();
  assert.equal(unwantedPosts,0,'Stale click handlers cannot initiate a merge after a terminal status');
  console.log('Kefania title, number badge and publication status checks passed.');

  let merges=0, prompts=0;
  let state={result:{number:2,base:'main'}};
  context.fetch=async (url, options)=>{
    if(options?.method==='POST'){merges++;return {ok:true,json:async()=>({merged:true})};}
    return {ok:true,json:async()=>state};
  };
  context.refresh=async()=>state;
  context.confirm=()=>{prompts++;return false;};
  await getElementById('merge').onclick();
  assert.equal(prompts,1,'Default mode asks before merging');
  assert.equal(merges,0,'Cancelling confirmation cannot merge');
  state.ludicrousMode=true;
  context.confirm=()=>{throw new Error('Ludicrous mode must skip confirmation');};
  await getElementById('merge').onclick();
  assert.equal(merges,1,'Ludicrous mode merges on the explicit button click');
  state.merging=true;
  await getElementById('merge').onclick();
  assert.equal(merges,1,'A merge already in progress stays guarded');
  state={ludicrousMode:true};
  await getElementById('merge').onclick();
  assert.equal(merges,1,'Ludicrous mode cannot merge an unpublished PR');
  state={result:{number:2},ludicrousMode:false};
  context.confirm=()=>{prompts++;return true;};
  await getElementById('merge').onclick();
  assert.equal(prompts,2,'Turning the setting off restores confirmation');
  assert.equal(merges,2);
  let signerPrompts=0,signerCalls=0,approveSigner=false;
  state={result:{number:2},mergeChoice:'SQUASH_AUTHOR_CHOICE_REQUIRED',localSignedMergeAvailable:true,ludicrousMode:true};
  context.confirm=message=>{
    signerPrompts++;
    assert.match(message,/original PR branch will remain unchanged/);
    assert.match(message,/GitHub may not mark the PR merged/);
    return approveSigner;
  };
  context.fetch=async (url,options)=>{
    if(options?.method==='POST'){
      assert.match(url,/\/merge-local-signed$/);
      signerCalls++;
      return {ok:true,json:async()=>({merged:true})};
    }
    return {ok:true,json:async()=>state};
  };
  await getElementById('merge-local-signed').onclick();
  assert.equal(signerPrompts,1,'Even Ludicrous mode requires explicit signed squash approval');
  assert.equal(signerCalls,0,'Cancelling cannot publish a signed squash');
  state.mergeChoice=undefined;
  approveSigner=true;
  await getElementById('merge-local-signed').onclick();
  assert.equal(signerPrompts,1,'Hidden recovery action cannot prompt during normal publication');
  assert.equal(signerCalls,0,'Hidden recovery action cannot publish');
  state.mergeChoice='SQUASH_AUTHOR_CHOICE_REQUIRED';
  await getElementById('merge-local-signed').onclick();
  assert.equal(signerPrompts,2,'Recovery signed squash still requires confirmation');
  assert.equal(signerCalls,1,'Explicit approval posts exactly one signed squash request');
  for(const blocked of [
    {result:null},
    {localSignedMergeAvailable:false},
    {merging:true},
    {mergeResult:{merged:true}},
    {mergeResult:{merged:false}}
  ]){
    const available=state;
    state={...available,...blocked};
    await getElementById('merge-local-signed').onclick();
    state=available;
  }
  assert.equal(signerPrompts,2,'Unavailable signed squash actions cannot prompt');
  assert.equal(signerCalls,1,'Unavailable signed squash actions cannot publish');
  // Restore the normal successful merge mock for close-after-merge assertions.
  state={result:{number:2},ludicrousMode:false};
  context.confirm=()=>{prompts++;return true;};
  context.fetch=async (url,options)=>{
    if(options?.method==='POST'){merges++;return {ok:true,json:async()=>({merged:true})};}
    return {ok:true,json:async()=>state};
  };
  let closes=0;
  const originalClose=getElementById('close-confirmation').onclick;
  getElementById('close-confirmation').onclick=async()=>{closes++;};
  await getElementById('merge').onclick();
  assert.equal(closes,0,'Disabled close-after-merge keeps the window open');
  state.closeAfterMerge=true;
  await getElementById('merge').onclick();
  assert.equal(closes,1,'Confirmed merge closes the window when enabled');
  context.fetch=async (_url,options)=>options?.method==='POST'
    ? {ok:false,json:async()=>({error:'Merge conflict'})}
    : {ok:true,json:async()=>state};
  await getElementById('merge').onclick();
  assert.equal(closes,1,'Failed merge leaves the window open');
  context.fetch=async (_url,options)=>options?.method==='POST'
    ? {ok:true,json:async()=>({merged:false})}
    : {ok:true,json:async()=>state};
  await getElementById('merge').onclick();
  assert.equal(closes,1,'Unconfirmed merge leaves the window open');
  // Keep the existing close-after-merge preference for ordinary PRs, but
  // never auto-close a confirmation before independent pony research finishes.
  context.fetch=async (_url,options)=>options?.method==='POST'
    ? {ok:true,json:async()=>({merged:true})}
    : {ok:true,json:async()=>state};
  state.pony={slug:'maud-pie'};
  await getElementById('merge').onclick();
  assert.equal(closes,1,'Pending pony research keeps the merged PR confirmation visible');
  state.profile='Research has completed.';
  state.ponyCachePending=true;
  await getElementById('merge').onclick();
  assert.equal(closes,1,'Pending pony cache storage keeps the confirmation visible');
  state.ponyCachePending=false;
  state.artworkRefreshPending=true;
  await getElementById('merge').onclick();
  assert.equal(closes,1,'Pending fan art enrichment keeps a merged confirmation visible');
  state.artworkRefreshPending=false;
  state.errors={ponyCache:'Publication failed'};
  await getElementById('merge').onclick();
  assert.equal(closes,1,'Failed pony cache publication remains inspectable');
  state.errors={};
  context.refresh=async()=>undefined;
  await getElementById('merge').onclick();
  assert.equal(closes,1,'Failed status refresh must not close the confirmation');
  context.refresh=async()=>state;
  await getElementById('merge').onclick();
  assert.equal(closes,2,'Confirmed merge closes after pony profile and cache finish');
  state={result:{number:2},closeAfterMerge:false,pony:{slug:'maud-pie'}};
  context.refresh=async()=>assert.fail('An externally merged PR closes without refreshing the status');
  context.fetch=async (_url,options)=>options?.method==='POST'
    ? {ok:true,json:async()=>({merged:true,alreadyMerged:true})}
    : {ok:true,json:async()=>state};
  await getElementById('merge').onclick();
  assert.equal(closes,3,'An externally merged PR closes on click even with automatic closing disabled');
  context.refresh=async()=>state;
  getElementById('close-confirmation').onclick=originalClose;
  let nativeCloses=0;
  mockWindow.close=()=>{nativeCloses++;};
  context.fetch=async()=>{throw new TypeError('Failed to fetch');};
  await originalClose();
  assert.equal(nativeCloses,1,'A missing local server closes only this browser tab');
  context.fetch=async()=>({ok:false,status:410});
  await originalClose();
  assert.equal(nativeCloses,2,'An expired handoff still permits the browser close fallback');
  context.fetch=async(_url,options)=>{assert.equal(options.signal.aborted,false);return {ok:true};};
  await originalClose();
  assert.equal(nativeCloses,2,'Successful host closure does not also close another tab');
  // Reproduce the cached Happy Trails profile's dead image, then load the
  // production capture returned by the independent recovery source.
  let recoveryRequests=0;
  context.fetch=async(url,options)=>{
    recoveryRequests++;
    assert.equal(new URL(url).searchParams.get('q'),'safe, screencap, happy trails');
    assert.equal(options.credentials,'omit');
    return {ok:true,json:async()=>({images:[
      {id:851096,tags:['safe','screencap','happy trails'],representations:{large:'https://derpicdn.net/img/2015/3/16/851096/full.png'}},
      {id:2,tags:['safe','screencap','wrong pony'],representations:{large:'https://derpicdn.net/wrong.png'}},
      {id:3,tags:['safe','screencap','happy trails'],representations:{large:'https://untrusted.example/image.png'}}
    ]})};
  };
  const drain=async()=>{for(let step=0;step<10;step++)await Promise.resolve()};
  context.imageIndex('![Happy Trails](https://img3.wikia.nocookie.net/__cb20121231055640/mlp/images/a/ad/UES1_S02E12.png)',{slug:'happy-trails'});
  assert.equal(recoveryRequests,0,'Working originals are attempted before fallback');
  pendingImages.at(-1).onerror();
  await drain();
  assert.equal(recoveryRequests,1,'All failed originals trigger one recovery search');
  assert.equal(images.children.length,0,'Recovery candidates must load before display');
  const recovered=pendingImages.at(-1);
  assert.equal(recovered.src,'https://derpicdn.net/img/2015/3/16/851096/full.png');
  Object.assign(recovered,{naturalWidth:800,naturalHeight:600});
  recovered.onload();
  assert.equal(images.children.length,1,'A dead cached URL recovers actual artwork');
  images.children[0].children[0].fire('click');
  assert.equal(getElementById('lightbox-source').href,'https://derpibooru.org/images/851096');
  recovered.onerror();
  await drain();
  assert.equal(recoveryRequests,1,'Failed recovered artwork cannot loop requests');
  let finishRecovery;
  context.fetch=async()=>new Promise(resolve=>{finishRecovery=resolve});
  context.imageIndex('No embedded image.',{slug:'happy-trails'});
  const before=pendingImages.length;
  context.imageIndex('Different profile.');
  finishRecovery({ok:true,json:async()=>({images:[{id:851096,tags:['safe','screencap','happy trails'],representations:{large:'https://derpicdn.net/old.png'}}]})});
  await drain();
  assert.equal(pendingImages.length,before,'Stale recovery cannot populate a newer profile');
  assert.equal((await context.recoverPonyImages({slug:'unsafe, query'})).length,0,'Identity cannot inject search operators');
  // A decoded Fandom placeholder is not a successful image, even though
  // browsers may fire load for its 404 image response.
  context.fetch=async url=>url.includes('wikia.nocookie.net')
    ? {ok:false,headers:{get:()=>null},body:{cancel:()=>Promise.resolve()}}
    : {ok:true,json:async()=>({images:[{id:851096,tags:['safe','screencap','happy trails'],representations:{large:'https://derpicdn.net/recovered.png'}}]})};
  context.imageIndex('![Happy Trails](https://static.wikia.nocookie.net/mlp/missing.png)',{slug:'happy-trails'});
  const placeholder=pendingImages.at(-1);
  Object.assign(placeholder,{naturalWidth:300,naturalHeight:171});
  await placeholder.onload();
  await drain();
  assert.equal(images.children.length,0,'Decoded 404 placeholders cannot become artwork cards');
  assert.equal(pendingImages.at(-1).src,'https://derpicdn.net/recovered.png');
  context.imageIndex('![Happy Trails in a *Friendship Is Magic* show still](https://example.com/still.png)');
  const captionImage=pendingImages.at(-1);
  Object.assign(captionImage,{naturalWidth:800,naturalHeight:600});
  await captionImage.onload();
  const formatted=images.children[0].children[1];
  assert.equal(formatted.children.find(node=>node.tag==='em').textContent,'Friendship Is Magic');
  assert.equal(captionImage.alt,'Happy Trails in a Friendship Is Magic show still');
  images.children[0].children[0].fire('click');
  assert.equal(getElementById('lightbox-caption').children.find(node=>node.tag==='em').textContent,'Friendship Is Magic');
  assert(getElementById('lightbox-caption').textContent.endsWith(' · 1 of 1'));
  const inertCaption=new Element('span');
  context.renderImageCaption(inertCaption,'**Credit** <script>alert(1)</script> [link](javascript:alert(1))');
  assert.equal(inertCaption.children[0].tag,'strong');
  assert(!inertCaption.children.some(node=>node.tag==='a'||node.tag==='script'),'Caption formatting cannot activate links or HTML');
  console.log('Automatic failed-image recovery and stale result checks passed.');
  console.log('Ludicrous mode and offline close fallback checks passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
