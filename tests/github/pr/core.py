
import sys as _sb_sys
from pathlib import Path as _sb_path
for _sb_parent in _sb_path(__file__).resolve().parents:
    _sb_scripts = (_sb_parent if (_sb_parent / 'importaliases.py').is_file()
                   else _sb_parent / 'scripts')
    if (_sb_scripts / 'importaliases.py').is_file():
        if str(_sb_scripts) not in _sb_sys.path:
            _sb_sys.path.insert(0, str(_sb_scripts))
        import importaliases
        importaliases.install()
        break

import contextlib
import io
import json
import subprocess
import tempfile
from pathlib import Path
import unittest
import github_pr

HOST = 'else if((await pr.githubRepository.getMetadata()).delete_branch_on_merge){const result=await prompt(repo,pr);return result.isReply?void 0:result.message}'
HOST_0180 = ('else if((await pr.githubRepository.getMetadata()).delete_branch_on_merge){'
             'const same=(b=(a=pr.head)==null?void 0:a.repositoryCloneUrl.equals(pr.base.repositoryCloneUrl))!=null?b:!1,'
             'result=await prompt(repo,pr,same);return result.isReply?void 0:result.message}')
LINK = 'href:url,title:url,"data-vscode-context":JSON.stringify(context),onClick:wrap(event=>{event.preventDefault(),open()},"onClick")'
TITLE_LINK_0180 = ('href:url,title:url,"data-vscode-context":context?JSON.stringify(context):void 0,'
                   'onClick:open?event=>{event.preventDefault(),event.stopPropagation(),open()}:void 0')
STICKY_LINK_0180 = ('href:pr.url,title:pr.url,"data-vscode-context":JSON.stringify({url:pr.url,'
                    'preventDefaultContextMenuItems:!0,owner:pr.owner,repo:pr.repo,number:pr.number,"github:copyMenu":!0}),'
                    'onClick:wrap(event=>{event.preventDefault(),event.stopPropagation(),open()},"onClick")')


class GitHubPRTests(unittest.TestCase):

    def test_automatic_pr_matching_requires_exact_canonical_head_repository(self):
        # These shapes come from the official 0.188.0 desktop/browser bundles.
        # GraphQL's repo.name is actually the branch refName.
        fixture = (
            'const trustWarning="Trust was revoked for {0} while pull request #{1} is checked out.";'
            'class GitHubRepository {async getPullRequestForBranch(branch,owner,throwOnError=!1){'
            'const matches=this.rows.filter(pr=>pr.head&&compare(pr.head.repo.owner,owner)===0);'
            'return matches.find(pr=>pr.state==="OPEN")??matches[0]}'
            'async getStackCandidate(branch){return this.getPullRequestForBranch(branch,this.remote.owner,!0)}}'
            'class FolderRepositoryManager {async bulk(repo,branch,metadata){'
            'return await repo.getPullRequestForBranch(branch,metadata.owner.login)}'
            'async lookup(other,ref,headMetadata){return await other.getPullRequestForBranch(ref,headMetadata.owner.login)}}'
        )
        patched = github_pr.transform_association(fixture)
        self.assertEqual(github_pr.transform_association(patched), patched)
        self.assertEqual(github_pr.transform_association(patched, remove=True), fixture)
        self.assertIn('const trustWarning="Trust was revoked for {0} while pull request #{1} is checked out.";', patched)
        with self.assertRaises(ValueError):
            github_pr.transform_association(fixture + fixture)
        with self.assertRaises(ValueError):
            github_pr.transform_association(fixture.replace('repo.getPullRequestForBranch(branch,metadata.owner.login)', 'undefined', 1))
        with self.assertRaises(ValueError):
            github_pr.transform_association(patched.replace('sweetiebotExpectedHeadUrl){', 'changed){', 1))
        old = fixture.replace('Trust was revoked for', 'Older extension')
        self.assertEqual(github_pr.transform_association(old), old)
        script = r'''
const assert=require('node:assert/strict');
const compare=(a,b)=>a.toLowerCase().localeCompare(b.toLowerCase());
PATCHED
(async()=>{
 const repo=new GitHubRepository(), folder=new FolderRepositoryManager();
 repo.remote={owner:'org',repositoryName:'actual-repo',normalizedHost:'https://github.com'};
 const metadata={owner:{login:'org'},html_url:'https://github.com/org/actual-repo'};
 const row=(url,state='OPEN',owner='org')=>({state,head:{repo:{cloneUrl:url,owner,name:'topic'}}});
 const good=row('https://github.com/ORG/Actual-Repo/','CLOSED');
 repo.rows=[row('https://github.com/org/wrong-repo'),row('https://other.example/org/actual-repo'),
            row('https://github.com/org/actual-repo','OPEN','different-owner'),row(undefined),row(''),good];
 assert.equal(await repo.getStackCandidate('topic'),good);
 assert.equal(await folder.bulk(repo,'topic',metadata),good);
 assert.equal(await folder.lookup(repo,'topic',metadata),good);
 const fork=row('https://github.com/org/wrong-repo');
 repo.rows.unshift(fork);
 assert.equal(await folder.lookup(repo,'topic',{...metadata,html_url:'https://github.com/org/wrong-repo'}),fork,
   'Actual forks still match when their verified repository is the expected one');
 assert.equal(await folder.lookup(repo,'topic',{owner:{login:'org'}}),undefined);
 assert.equal(await folder.lookup(repo,'topic',{...metadata,html_url:''}),undefined);
 assert.equal(await folder.lookup(repo,'topic',{...metadata,html_url:'https://github.com/org/no-match'}),undefined);
 assert.equal(trustWarning,'Trust was revoked for {0} while pull request #{1} is checked out.');
})().catch(error=>{console.error(error);process.exitCode=1});
'''.replace('PATCHED', patched)
        subprocess.run(['node', '-'], input=script.encode('utf-8'), check=True)

    def test_checkout_preserves_source_trust_guard(self):
        source = ('class Checkout {async checkoutExistingPullRequestBranch(repo,pr,status){}'
                  'async fetchAndCheckout(repo,remotes,pr,status){}}'
                  'class Review {async switch(pr){var a,b;if(!await trusted(pr)){'
                  'v.window.showErrorMessage(v.l10n.t("Untrusted #{0}",pr.number));return}'
                  'this._switchedToPullRequest=pr;await this._folderRepoManager.fetchAndCheckout(pr,{})}}'
                  'const pick=()=>v.commands.executeCommand("pr.pick");')
        patched = github_pr.transform_checkout(source)
        review = patched.split("async switch(pr)", 1)[1]
        self.assertLess(review.index("await trusted(pr)"), review.index("sweetiebot.checkoutBranchStrip"))
        self.assertEqual(github_pr.transform_checkout(patched, remove=True), source)

    def test_checkout_routes_both_pr_entry_points_without_native_git(self):
        source = ('class Checkout { async fetchAndCheckout(repo,remotes,pr,progress){nativeCalls++;}'
                  'async checkoutExistingPullRequestBranch(repo,pr,progress){nativeCalls++;return false;} }'
                  'class Review {async switch(pr){this._switchedToPullRequest=pr;'
                  'await this._folderRepoManager.checkoutExistingPullRequestBranch(pr,{});nativeCalls++;}}'
                  'const pick=()=>v.commands.executeCommand("pr.pick");')
        patched = github_pr.transform_checkout(source)
        self.assertEqual(github_pr.transform_checkout(patched), patched)
        self.assertEqual(github_pr.transform_checkout(patched, remove=True), source)
        with self.assertRaises(ValueError):
            github_pr.transform_checkout(source + source)
        script = '''
const assert=require('node:assert/strict');
let nativeCalls=0,calls=0,fail=false;
const repo={rootUri:{fsPath:'/selected-window'}};
const pr={number:42,head:{ref:'topic'},base:{ref:'main'}};
const v={commands:{async executeCommand(id,uri,options){
 assert.equal(id,'sweetiebot.checkoutBranchStrip');
 assert.equal(uri,repo.rootUri);
 assert.deepEqual(options,{pullRequest:pr});
 calls++;
 if(fail) throw new Error('handoff failed');
 return true;
}}};
PATCHED
(async()=>{
 const checkout=new Checkout();
 assert.equal(await checkout.checkoutExistingPullRequestBranch(repo,pr,{}),true);
 await checkout.fetchAndCheckout(repo,[],pr,{});
 const review=new Review();
 review._repository=repo;
 await review.switch(pr);
 assert.equal(calls,3);
 assert.equal(nativeCalls,0,'Neither helper nor review switch may modify the original checkout');
 fail=true;
 await assert.rejects(checkout.fetchAndCheckout(repo,[],pr,{}),/handoff failed/);
 assert.equal(nativeCalls,0,'Failed routing never falls back to native checkout');
})().catch(error=>{console.error(error);process.exitCode=1});
'''.replace('PATCHED', patched)
        subprocess.run(['node', '-'], input=script.encode('utf-8'), check=True)

    def test_refresh_helper_loads_without_sweetiebot_modules_on_host(self):
        script = '''
const assert = require('node:assert/strict');
const vm = require('node:vm');
const helper = vm.runInNewContext(HELPER, {
  require(id) { throw new Error('Unexpected host dependency: ' + id); }
});
assert.equal(typeof helper.installPullRequestRefresh, 'function');
assert.equal(typeof helper.checkFolderMergeEligibility, 'function');
helper.checkFolderMergeEligibility({}, '').then(result => assert.equal(result.eligible, false));
'''.replace('HELPER', json.dumps(github_pr.bundled_refresh_helper()))
        subprocess.run(['node', '-'], input=script.encode('utf-8'), check=True)

    def test_new_build_tree_handlers_survive_unsupported_optional_cleanup(self):
        source = ('s.window.createTreeView("pr:github",{treeDataProvider:this,showCollapseAll:!0,canSelectMany:ji(),manageCheckboxStateManually:!0});'
                  'a=>{this.prsTreeModel.forceClearCache()}')
        with tempfile.TemporaryDirectory() as temporary:
            extension = Path(temporary)
            asset = extension / 'dist/extension.js'
            asset.parent.mkdir()
            asset.write_text(source)
            edits = github_pr.patch_files(extension)
            self.assertEqual(len(edits), 1)
            patched = edits[0][2]
            self.assertNotIn(github_pr.START, patched)
            self.assertIn("registerCommand('sweetiebot.github.squashMergeTreePullRequest'", patched)
            asset.write_text(patched)
            self.assertEqual(github_pr.patch_files(extension)[0][2], patched)
            self.assertEqual(github_pr.patch_files(extension, remove=True)[0][2], source)

    def test_description_hydrates_only_incomplete_models_before_initialization(self):
        source = 'async updateItemNow(e){var t,i,r;this._item=e,this.context={body:e.body,bodyHTML:e.bodyHTML}}'
        patched = github_pr.transform_description(source)
        self.assertEqual(github_pr.transform_description(patched), patched)
        self.assertEqual(github_pr.transform_description(patched, remove=True), source)
        with self.assertRaises(ValueError):
            github_pr.transform_description(source + source)
        with self.assertRaises(ValueError):
            github_pr.transform_description(patched.replace('sweetiebotResolved;', 'changed;', 1))
        script = '''
const assert=require('node:assert/strict');
class Panel { getStackRecommendationKey(model){return model.number} PATCHED }
(async()=>{
 for(const [body,bodyHTML,expected] of [['Text',undefined,1],['Text','',1],
   ['Text','  ',1],['Text','<p>Text</p>',0],['',undefined,0]]) {
  const panel=new Panel();let calls=0;
  const model={body,bodyHTML,remote:{owner:'owner',repositoryName:'repo'},number:214};
  panel._folderRepositoryManager={resolvePullRequest:async(...args)=>{
   calls++;assert.deepEqual(args,['owner','repo',214]);
   return {...model,bodyHTML:'<p>Text</p>'};
  }};
  await panel.updateItemNow(model);
  assert.equal(calls,expected);
  assert.equal(panel.context.bodyHTML,expected?'<p>Text</p>':bodyHTML);
 }
 const panel=new Panel();
 panel._folderRepositoryManager={resolvePullRequest:async()=>{throw new Error('offline')}};
 await assert.rejects(panel.updateItemNow({body:'Text',remote:{},number:214}),/offline/);
 assert.equal(panel.context,undefined);
})().catch(error=>{console.error(error);process.exitCode=1});
'''
        stacked = source.replace('this._item=e,',
                                 'const same=!!this._item&&this.getStackRecommendationKey(this._item)===this.getStackRecommendationKey(e);this._item=e,')
        # Official 0.168–0.174 builds use two var declarations.
        for variant in (source, stacked, source.replace('var t,i,r;', 'var t,i;')):
            with self.subTest(variant=variant):
                transformed = github_pr.transform_description(variant)
                self.assertEqual(github_pr.transform_description(transformed), transformed)
                self.assertEqual(github_pr.transform_description(transformed, remove=True), variant)
                subprocess.run(['node', '-e', script.replace('PATCHED', transformed)], check=True)

    def test_timeout_notice_is_short_and_preserves_other_errors(self):
        notice = 's.l10n.t("Fetching pull requests failed: {0}",Pe(l))'
        source = ('s.window.createTreeView("pr:github",{treeDataProvider:this,showCollapseAll:!0,manageCheckboxStateManually:!0});'
                  'a=>{this.prsTreeModel.forceClearCache(),this.refreshAllQueryResults(!0)};'
                  's.window.showErrorMessage(' + notice + ',...u)')
        patched = github_pr.transform_refresh(source)
        self.assertEqual(github_pr.transform_refresh(patched), patched)
        self.assertEqual(github_pr.transform_refresh(patched, remove=True), source)
        subprocess.run(['node', '--check'], input=patched, text=True, check=True)
        metadata = patched.split(github_pr.REFRESH_START)[1].split(github_pr.REFRESH_END)[0]
        replacement = json.loads(metadata.removeprefix('/* edits:').removesuffix(' */'))[-1][1]
        script = '''
const assert = require('node:assert/strict');
const s = {l10n:{t:(template, message)=>template.replace('{0}',message)}};
const Pe = error => error.message;
const errors = [];
globalThis.__sweetiebotGitHubPrRefreshError = message => errors.push(message);
function format(l) { return REPLACEMENT; }
for (const message of ['Connect Timeout Error (attempted address: api.github.com:443, timeout: 10000ms)',
                       'request timed out', 'UND_ERR_CONNECT_TIMEOUT']) {
 assert.equal(format({message}), '⏳ GitHub took too long to respond. Try refreshing.');
}
for (const message of ['Bad credentials', 'Not Found']) {
 assert.equal(format({message}), 'Fetching pull requests failed: ' + message);
}
assert.equal(format({message:'API rate limit exceeded'}), 'GitHub API rate limit reached. Automatic refresh is paused; use Retry after reset in the GitHub notification.');
assert.equal(errors.length, 6);
assert(errors.includes('API rate limit exceeded'));
'''.replace('REPLACEMENT', replacement)
        subprocess.run(['node', '-'], input=script.encode('utf-8'), check=True)

    def test_tree_refresh_is_reversible_idempotent_and_guarded(self):
        source = 's.window.createTreeView("pr:github",{treeDataProvider:this,showCollapseAll:!0,manageCheckboxStateManually:!0});' + 'a=>{this.prsTreeModel.forceClearCache(),this.refreshAllQueryResults(!0)}'
        patched = github_pr.transform_refresh(source)
        # Embedded dependency comments must not terminate the edit metadata early.
        metadata = patched.split(github_pr.REFRESH_START)[1].split(github_pr.REFRESH_END)[0]
        self.assertNotIn('*/', metadata.removeprefix('/* edits:').removesuffix(' */'))
        self.assertIn('*\\/', metadata)
        # Compile the actual injected code, including all helper declarations.
        subprocess.run(['node', '--check'], input=patched, text=True, check=True)
        self.assertEqual(github_pr.transform_refresh(patched), patched)
        self.assertEqual(github_pr.transform_refresh(patched, remove=True), source)
        self.assertIn('return this.prsTreeModel', patched)
        with self.assertRaises(ValueError):
            github_pr.transform_refresh(source + source)
        with self.assertRaises(ValueError):
            github_pr.transform_refresh(patched.replace('120000', '10000', 1))

    def test_tree_refresh_supports_multiselect_option_in_0168(self):
        source = ('s.window.createTreeView("pr:github",{treeDataProvider:this,showCollapseAll:!0,canSelectMany:cn(),manageCheckboxStateManually:!0});'
                  'a=>{this.prsTreeModel.forceClearCache(),this.refreshAllQueryResults(!0)}')
        patched = github_pr.transform_refresh(source)
        subprocess.run(['node', '--check'], input=patched, text=True, check=True)
        self.assertIn("registerCommand('sweetiebot.github.squashMergeTreePullRequest'", patched)
        self.assertIn('canSelectMany:cn()', patched)
        self.assertEqual(github_pr.transform_refresh(patched), patched)
        self.assertEqual(github_pr.transform_refresh(patched, remove=True), source)

    def test_tree_refresh_supports_cache_only_refresh_in_0170(self):
        source = ('s.window.createTreeView("pr:github",{treeDataProvider:this,showCollapseAll:!0,canSelectMany:ji(),manageCheckboxStateManually:!0});'
                  'a=>{this.prsTreeModel.forceClearCache()}')
        patched = github_pr.transform_refresh(source)
        subprocess.run(['node', '--check'], input=patched, text=True, check=True)
        self.assertIn("registerCommand('sweetiebot.github.squashMergeTreePullRequest'", patched)
        self.assertIn('a=>{return this.prsTreeModel.forceClearCache()}', patched)
        self.assertNotIn('this.refreshAllQueryResults', patched)
        self.assertEqual(github_pr.transform_refresh(patched), patched)
        self.assertEqual(github_pr.transform_refresh(patched, remove=True), source)

    def test_tree_merge_command_supports_boolean_multiselect_in_0174(self):
        for value in ['!0', '!1']:
            source = ('o.window.createTreeView("pr:github",{treeDataProvider:this,showCollapseAll:!0,canSelectMany:'
                      + value + ',manageCheckboxStateManually:!0});'
                      'a=>{this.prsTreeModel.forceClearCache()}')
            patched = github_pr.transform_refresh(source)
            subprocess.run(['node', '--check'], input=patched, text=True, check=True)
            self.assertIn("registerCommand('sweetiebot.github.squashMergeTreePullRequest'", patched)
            self.assertIn('canSelectMany:' + value, patched)
            self.assertEqual(github_pr.transform_refresh(patched), patched)
            self.assertEqual(github_pr.transform_refresh(patched, remove=True), source)

    def test_reversible_idempotent_and_guarded(self):
        for kind, original in [('host', HOST), ('webview', LINK)]:
            source = 'prefix;' + original + ';suffix;'
            patched = github_pr.transform(source, kind)
            self.assertEqual(github_pr.transform(patched, kind), patched)
            self.assertEqual(github_pr.transform(patched, kind, remove=True), source)
            with self.assertRaises(ValueError):
                github_pr.transform(original + original, kind)
            with self.assertRaises(ValueError):
                github_pr.transform(patched.replace('data-sweetiebot-url' if kind == 'webview' else 'return void 0', 'changed', 1), kind)

    def test_prompt_only_suppressed_for_repository_auto_deletion(self):
        original = 'if(configured)await automatic(repo,pr);' + HOST
        patched = github_pr.transform(HOST, 'host').split(github_pr.START)[0]
        script = '''
const assert = require('node:assert/strict');
async function check(body, configured, deletes) {
 let prompts=0, automaticCalls=0;
 const repo={}, pr={githubRepository:{getMetadata:async()=>({delete_branch_on_merge:deletes})},
   head:{repositoryCloneUrl:{equals:()=>true}},base:{repositoryCloneUrl:{}}};
 let a,b;
 const prompt=async()=>{prompts++;return {isReply:false,message:{}}};
 const automatic=async()=>{automaticCalls++};
 const fn = new Function('configured','repo','pr','prompt','automatic','return (async()=>{'+body+'})()');
 await fn(configured,repo,pr,prompt,automatic);
 return {prompts,automaticCalls};
}
(async()=>{
 const before=BEFORE, after=AFTER;
 assert.equal((await check(before,false,true)).prompts,1);
 assert.deepEqual(await check(after,false,true),{prompts:0,automaticCalls:0});
 assert.deepEqual(await check(after,false,false),{prompts:0,automaticCalls:0});
 assert.deepEqual(await check(after,true,true),{prompts:0,automaticCalls:1});
})().catch(error=>{console.error(error);process.exitCode=1});
'''
        for host in (HOST, HOST_0180):
            with self.subTest(modern=host == HOST_0180):
                transformed = github_pr.transform(host, 'host')
                self.assertEqual(github_pr.transform(transformed, 'host'), transformed)
                self.assertEqual(github_pr.transform(transformed, 'host', remove=True), host)
                prefix = 'if(configured)await automatic(repo,pr);'
                subprocess.run(['node', '-e', script.replace('BEFORE', json.dumps(prefix + host))
                                .replace('AFTER', json.dumps(prefix + transformed.split(github_pr.START)[0]))], check=True)

    def test_shared_and_sticky_number_links_each_open_once_in_0180(self):
        source = 'const title=({' + TITLE_LINK_0180 + '}),sticky=({' + STICKY_LINK_0180 + '});'
        for invalid in (TITLE_LINK_0180, STICKY_LINK_0180, source + source):
            with self.assertRaises(ValueError):
                github_pr.transform(invalid, 'webview')
        script = '''
const assert=require('node:assert/strict');
let opens=0;
const url='https://github.com/owner/repo/pull/33',context={},wrap=fn=>fn;
const pr={url,owner:'owner',repo:'repo',number:33};
function links(open){PATCHED;return [title,sticky];}
const [title,sticky]=links(()=>{opens++});
for(const link of [title,sticky]){
 const before=opens;
 if(link.href)opens++;
 link.onClick({preventDefault(){},stopPropagation(){}});
 assert.equal(opens,before+1,'one click opens only once');
 link.onKeyDown({key:'Enter',preventDefault(){}});
 assert.equal(opens,before+2);
 assert.equal(link.title,url);
 assert.equal(link.role,'link');assert.equal(link.tabIndex,0);
}
assert.equal(title['data-vscode-context'],JSON.stringify(context));
assert.equal(JSON.parse(sticky['data-vscode-context']).number,33);
const [nativeTitle]=links(undefined);
assert.equal(nativeTitle.href,url,'shared title without callback keeps native navigation');
assert.equal(nativeTitle.onClick,undefined);
nativeTitle.onKeyDown({key:'Enter',preventDefault(){throw new Error('native navigation was blocked')}});
'''
        # Official 0.168.0 used both number links without stopPropagation.
        for variant in (source, source.replace('event.stopPropagation(),', '')):
            with self.subTest(variant=variant):
                patched = github_pr.transform(variant, 'webview')
                self.assertEqual(github_pr.transform(patched, 'webview'), patched)
                self.assertEqual(github_pr.transform(patched, 'webview', remove=True), variant)
                subprocess.run(['node', '-'], input=script.replace('PATCHED', patched).encode('utf-8'), check=True)

    def test_unknown_bundle_warnings_identify_extension_and_asset(self):
        with tempfile.TemporaryDirectory() as temporary:
            extension = Path(temporary) / 'github.vscode-pull-request-github-unknown'
            for filename in ('extension.js', 'browser/extension.js', 'webview-pr-description.js'):
                asset = extension / 'dist' / filename
                asset.parent.mkdir(parents=True, exist_ok=True)
                asset.write_text('/* unknown bundle */')
            warnings = io.StringIO()
            with contextlib.redirect_stdout(warnings):
                edits = github_pr.patch_files(extension)
            self.assertEqual(len(edits), 3)
            self.assertTrue(all(old == updated for _, old, updated in edits))
            for filename in ('extension.js', 'browser/extension.js', 'webview-pr-description.js'):
                self.assertIn(f'{extension.name}/dist/{filename};', warnings.getvalue())

    def test_number_link_uses_one_opener_and_retains_keyboard_support(self):
        patched = github_pr.transform(LINK, 'webview').split(github_pr.START)[0]
        script = '''
const assert = require('node:assert/strict');
let opens=0;
const url='https://github.com/owner/repo/pull/33',context={},wrap=fn=>fn,open=()=>{opens++};
const before=({BEFORE}),after=({AFTER});
function click(link){if(link.href)opens++;link.onClick({preventDefault(){}});}
click(before);assert.equal(opens,2);
opens=0;click(after);assert.equal(opens,1);
after.onKeyDown({key:'Enter',preventDefault(){}});assert.equal(opens,2);
after.onKeyDown({key:'Escape'});assert.equal(opens,2);
assert.equal(after.role,'link');assert.equal(after.tabIndex,0);
assert.equal(after.title,url);assert.equal(after['data-vscode-context'],JSON.stringify(context));
'''.replace('BEFORE', LINK).replace('AFTER', patched)
        subprocess.run(['node', '-'], input=script.encode('utf-8'), check=True)
