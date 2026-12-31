'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {execFile}=require('node:child_process');
const run=require('node:util').promisify(execFile);
const {humanSquashMerge,localSquashReceiptDirectory}=require('../../extension/merge/local-human-squash');
const {squashMessage}=require('../../extension/merge/squash-attribution');
const {collectChangeInventory}=require('../../extension/merge/sync-audit');
const {inspectGitPublicationPlan,guardRemotePublication}=require('../../extension/commits/push-protection');
const testHome=path.join(os.tmpdir(),'sweetiebot-receipt-home');
assert.equal(localSquashReceiptDirectory('darwin',testHome),
  path.join(testHome,'Library','Application Support','Sweetiebot','local-squash-receipts'));
assert.equal(localSquashReceiptDirectory('linux',testHome),
  path.join(testHome,'.config','sweetiebot','local-squash-receipts'));
assert.equal(localSquashReceiptDirectory('win32','C:\\Users\\Example','D:\\Local Data'),
  'D:\\Local Data\\Sweetiebot\\local-squash-receipts');
assert.equal(localSquashReceiptDirectory(),localSquashReceiptDirectory(process.platform,os.homedir()));
async function fixture({protectedBase=false,rules=[],failed=false,pending=false,race=false,advanceBase=false,humanOpener=false,kefaniaOpener=false,starlightOpener=false,otherOpenerType,prepared=false,failedOriginalOnly=false,lostAck=false,privateRepository=false,rulesUnavailable=false,rulesForbidden=false,requireSignedCommit=false,conflict=false,remainingIncoming=false,missingSigningKey=false,githubCannotVerifySignature=false,appMode=false,syncOnly=false,protectedHead=false,dependentPR=false,closeRetry=false,localSigningEnabled=false,userGraphQL=false,squashSetting=true,directLocal=false}={}) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'lindsey-local-author-'));
  const remote=path.join(root,'remote.git'),work=path.join(root,'work');
  const author={name:'Original Human',email:'human@example.test'};
  const signer={name:'Local Signer',email:'signer@example.test'};
  const bot={name:'lindsey-fixture[bot]',email:'123+lindsey-fixture[bot]@users.noreply.github.com'};
  const kefania={name:'kefania-pony[bot]',email:'456+kefania-pony[bot]@users.noreply.github.com'};
  const starlight={name:'starlight-pony',email:'789+starlight-pony@users.noreply.github.com'};
  const otherLogin=otherOpenerType==='Bot'?'another-opener[bot]':'another-opener';
  const otherOpener={name:otherLogin,email:'234+'+otherLogin+'@users.noreply.github.com'};
  const creditedOpener=kefaniaOpener?kefania:starlightOpener?starlight:otherOpenerType?otherOpener:null;
  const opener=humanOpener?{type:'User',login:'human',id:123}:creditedOpener?
    {type:otherOpenerType||(starlightOpener?'User':'Bot'),login:creditedOpener.name,
      id:kefaniaOpener?456:starlightOpener?789:234}:null;
  const expectedSigner=signer;
  const git=async(...args)=>(await run('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false',
    '-c','user.name='+author.name,'-c','user.email='+author.email,...args])).stdout.trim();
  const inWork=(...args)=>git('-C',work,...args);
  const inRemote=(...args)=>git('--git-dir='+remote,...args);
  const pushes=[];
  const inspectCalls=[];
  let lastPlan;
  let raceInjected=false;
  const oldGlobalConfig=process.env.GIT_CONFIG_GLOBAL;
  try {
    if(!missingSigningKey) {
      await run('ssh-keygen',['-q','-t','ed25519','-N','','-C',author.email,'-f',path.join(root,'signing_key')]);
      const publicKey=(await fs.readFile(path.join(root,'signing_key.pub'),'utf8')).trim();
      const allowed=path.join(root,'allowed_signers');
      await fs.writeFile(allowed,[author.email,signer.email,bot.email].map(email=>email+' '+publicKey).join('\n')+'\n');
      const config=path.join(root,'gitconfig');
      await fs.writeFile(config,'[gpg]\n\tformat = ssh\n[gpg "ssh"]\n\tallowedSignersFile = '+allowed+'\n[user]\n\tname = '+signer.name+'\n\temail = '+signer.email+'\n\tsigningkey = '+path.join(root,'signing_key')+'\n');
    }
    // Isolate the fixture from the developer's global Git settings. Without
    // a signer, Lindsey may publish only an explicitly unsigned fallback.
    const config=path.join(root,'gitconfig');
    if(missingSigningKey)await fs.writeFile(config,'[gpg]\n\tformat = ssh\n');
    process.env.GIT_CONFIG_GLOBAL=config;
    await git('init','--quiet','--bare','--initial-branch=main',remote);
    await git('init','--quiet','--initial-branch=main',work);
    await inWork('remote','add','origin',remote);
    await fs.writeFile(path.join(work,'file.txt'),'base\n');
    await inWork('add','file.txt');await inWork('commit','--quiet','-m','Base');
    let baseSha=await inWork('rev-parse','HEAD');
    await inWork('checkout','--quiet','-b','feature');
    const commits=[];
    const featureTexts=prepared?['prepared feature\n']:['first feature\n','finished feature\n'];
    for(const [index,text] of featureTexts.entries()) {
      await fs.writeFile(path.join(work,'file.txt'),text);
      const commitMessage=prepared
        ? '✨ Complete feature (#1)\n\n__________\n\nCo-authored-by: Codex <noreply@openai.com>'
        : '✨ Feature step '+index+'\n\nCo-authored-by: Codex <noreply@openai.com>';
      await inWork('commit','--quiet','-am',commitMessage);
      const sha=await inWork('rev-parse','HEAD');
      commits.push({sha,author:{type:'User',login:'human'},commit:{author,message:await inWork('show','-s','--format=%B',sha)}});
    }
    const headSha=commits.at(-1).sha;
    if(advanceBase){
      await inWork('checkout','--quiet','main');await fs.writeFile(path.join(work,'base-only.txt'),'Retain the new base behavior\n');
      if(conflict)await fs.writeFile(path.join(work,'file.txt'),'main behavior\n');
      await inWork('add',...(conflict?(remainingIncoming?['file.txt','base-only.txt']:['file.txt']):['base-only.txt']));await inWork('commit','--quiet','-m','Advance base');baseSha=await inWork('rev-parse','HEAD');
      await inWork('checkout','--quiet','feature');
    }
    await inWork('push','--quiet','origin','main','feature');
    const branch=name=>inRemote('rev-parse','refs/heads/'+name);
    let manuallyClosed=false, closeAttempts=0, nativeMerged=false;
    const pr=async()=>{
      const tip=await branch('main');
      // GitHub recognizes a direct push only when the PR head is included.
      // Pushing an unrelated squash to main must not fake a merged response.
      const merged=nativeMerged || !directLocal && tip!==baseSha && !race &&
        (humanOpener&&!appMode&&!requireSignedCommit&&!conflict || tip===await branch('feature'));
      return {node_id:'PR_fixture',state:merged||manuallyClosed?'closed':'open',merged,merged_at:merged?'2026-10-28':null,
        merge_commit_sha:merged?tip:null,title:prepared?'✨ Complete feature (#1)':'✨ Complete feature',mergeable:!conflict,mergeable_state:conflict?'dirty':pending?'blocked':'clean',
        user:opener,head:{ref:'feature',sha:await branch('feature'),repo:{full_name:'owner/repo'}},
        base:{ref:'main',sha:tip,repo:{full_name:'owner/repo'}}};
    };
    const mergeOutcome=async values=>{
      if(protectedBase)throw Error('Base branch is protected.');
      if(rules.length)throw Error('Base branch has active branch rules.');
      if(rulesForbidden||rulesUnavailable&&!privateRepository)throw Object.assign(Error('HTTP 403'),{status:403});
      assert(opener,'Native merge requires a known PR opener');
      assert(lastPlan,'GitHub merge must follow local publication inspection');
      assert.equal(values.sha,lastPlan.headSha);
      assert(['squash','rebase'].includes(values.merge_method));
      await inRemote('fetch','--quiet',lastPlan.root,lastPlan.localSha);
      const commitMessage=values.merge_method==='rebase'
        ? lastPlan.message
        : values.commit_title+'\n\n'+values.commit_message;
      const commitAuthor=values.merge_method==='rebase' ? author : (creditedOpener||author);
      const committer=appMode ? author : {name:'GitHub',email:'noreply@github.com'};
      const {stdout}=await run('git',['--git-dir='+remote,'-c','user.name='+committer.name,'-c','user.email='+committer.email,
        'commit-tree',lastPlan.localSha+'^{tree}','-p',baseSha,'-m',commitMessage],
        {env:{...process.env,GIT_AUTHOR_NAME:commitAuthor.name,GIT_AUTHOR_EMAIL:commitAuthor.email}});
      const mergedSha=stdout.trim();
      await inRemote('update-ref','refs/heads/main',mergedSha,baseSha);
      nativeMerged=true;
      if(lostAck)throw Error('Merge response was lost');
      return {merged:true,sha:mergedSha};
    };
    const api=async (endpoint,method,fields=[])=>{
      if(endpoint==='graphql'){
        assert(!creditedOpener, 'A different opener uses the co-author trailer without an author email override');
        assert.equal(method,'POST');
        const query=fields[1].slice('query='.length);
        guardRemotePublication(endpoint,method,{query});
        const value=key=>JSON.parse(query.match(new RegExp(key+':("(?:[^"\\\\]|\\\\.)*")'))[1]);
        assert.equal(value('pullRequestId'),'PR_fixture');
        assert.equal(value('authorEmail'),author.email);
        assert.equal(value('expectedHeadOid'),await branch('feature'));
        assert(query.includes('mergeMethod:SQUASH'));
        const outcome=await mergeOutcome({sha:value('expectedHeadOid'),merge_method:'squash',
          commit_title:value('commitHeadline'),commit_message:value('commitBody')});
        return {data:{mergePullRequest:{pullRequest:{merged:outcome.merged,mergeCommit:{oid:outcome.sha}}}}};
      }
      if(endpoint==='repos/owner/repo')return {default_branch:'main',...(squashSetting===null?{}:{allow_squash_merge:squashSetting,allow_rebase_merge:true}),allow_rebase_merge:true,private:privateRepository};
      if(endpoint.endsWith('/pulls/1/merge')&&method==='PUT'){
        const values=Object.fromEntries(fields.filter((_,i)=>i%2).map(value=>{const i=value.indexOf('=');return [value.slice(0,i),value.slice(i+1)];}));
        guardRemotePublication(endpoint,method,values);
        return mergeOutcome(values);
      }
      if(endpoint.endsWith('/pulls/1')&&method==='PATCH') {
        assert.deepEqual(fields,['-f','state=closed']);
        assert.notEqual(await branch('main'),baseSha,'Publish before closing');
        assert.equal(await branch('feature'),headSha,'Closing must preserve the original PR head');
        if(closeRetry&&closeAttempts++===0)throw Error('Close temporarily unavailable');
        manuallyClosed=true; return pr();
      }
      if(endpoint.endsWith('/pulls/1'))return pr();
      if(endpoint.includes('/pulls/1/commits?'))return commits;
      if(endpoint.includes('/pulls?state=open&per_page=100&page='))return dependentPR?[{number:2,head:{ref:'child'},base:{ref:'feature'}}]:[];
      if(endpoint.includes('/compare/'))return {status:'ahead'};
       if(endpoint.includes('/rules/branches/')){
        if(rulesUnavailable||rulesForbidden)throw Object.assign(Error('HTTP 403'),{status:403,githubMessage:rulesUnavailable?'Upgrade to GitHub Pro or make this repository public to enable this feature.':'Resource not accessible by integration'});
        return rules;
      }
      if(endpoint.includes('/branches/')){const name=decodeURIComponent(endpoint.split('/').at(-1));return {protected:name==='main'?protectedBase:protectedHead,commit:{sha:await branch(name)}};}
      if(endpoint.includes('/check-runs?'))return {check_runs:pending?[{name:'regression',status:'queued'}]:failed||failedOriginalOnly?[{name:'regression',status:'completed',conclusion:failed||endpoint.includes(headSha)?'failure':'success'}]:[]};
      if(endpoint.includes('/check-suites?'))return {check_suites:[]};
      if(endpoint.includes('/status?'))return {statuses:[]};
      if(endpoint.includes('/commits/')){
        const sha=endpoint.split('/').at(-1);
        const [name,email,committerName,committerEmail,...message]=(await inRemote('show','-s','--format=%an%x00%ae%x00%cn%x00%ce%x00%B',sha)).split('\0');
        const signed=/(?:^|\n)gpgsig /.test(await inRemote('cat-file','-p',sha));
        return {author:{login:name===creditedOpener?.name?creditedOpener.name:'human'},
          commit:{author:{name,email},committer:{name:committerName,email:committerEmail},message:message.join('\0'),
          tree:{sha:await inRemote('rev-parse',sha+'^{tree}')},
          verification:{verified:signed&&!githubCannotVerifySignature,
            reason:!signed?'unsigned':githubCannotVerifySignature?'bad_email':'valid'}}, 
          parents:(await inRemote('show','-s','--format=%P',sha)).split(' ').map(sha=>({sha}))};
      }
      throw Error('Unexpected API write or endpoint: '+endpoint);
    };
    let competing;
    const localGit=async(...args)=>{
      if(localSigningEnabled && args.includes('config') && args.at(-1)==='commit.gpgsign')return 'true';
      if(!missingSigningKey && args.includes('config') && args.at(-1)==='user.name')return signer.name;
      if(!missingSigningKey && args.includes('config') && args.at(-1)==='user.email')return signer.email;
      if(args[0]==='clone') {
        assert(!(failed && !directLocal && !conflict),
          'A conflict-free native squash must report failed checks before cloning');
        args[3]=remote;
      }
      if(args.includes('push')){
        pushes.push(args);
        assert(!args.some(arg=>arg.startsWith('--force')||arg==='-f'||arg.startsWith('+')),
          'Force-pushes are forbidden on every branch');
        assert(directLocal ? args.at(-1).endsWith(':refs/heads/main') : (syncOnly||conflict)&&args.at(-1).endsWith(':refs/heads/feature'),
          'Only conflict repair may append to the PR head; main is merged by GitHub');
        if(race){competing=await inRemote('commit-tree',baseSha+'^{tree}','-p',baseSha,'-m','Concurrent base update');await inRemote('update-ref','refs/heads/main',competing,baseSha);}
      }
      return git(...args);
    };
    const inspectPublicationPlan=async (runner,options)=>{
      inspectCalls.push(options);
      lastPlan=options;
      if(race&&!directLocal&&!raceInjected) {
        const {stdout}=await run('git',['--git-dir='+remote,'-c','user.name=Competing Writer',
          '-c','user.email=competing@example.test','commit-tree',baseSha+'^{tree}','-p',baseSha,'-m','competing base update']);
        competing=stdout.trim();
        await inRemote('update-ref','refs/heads/main',competing,baseSha);
        raceInjected=true;
      }
      return inspectGitPublicationPlan(async()=>({stdout:'',stderr:''}),options);
    };
    const action=(options={})=>humanSquashMerge('owner/repo',1,{inspectPublicationPlan,api:appMode&&!directLocal?()=>assert.fail('App mode must not borrow the user API'):api,
      git:localGit,localGitMerge:true,requireSignedCommit,directLocal,
      nativeAPI:appMode?()=>assert.fail('App merges never borrow the human native API'):userGraphQL?api:undefined,
      getAppActor:async()=>{if(directLocal)assert.fail('Ordinary local squash must not resolve Lindsey credentials');return appMode?{api,gitToken:async()=> 'fixture-app-token',author:bot}:null;},
      expected:{headSha,baseSha,head:'feature',base:'main',title:prepared?'✨ Complete feature (#1)':'✨ Complete feature'},
      publicationDirectory:path.join(root,'receipts'),
      temporaryDirectory:()=>fs.mkdtemp(path.join(root,'executor-')),...options});
    if(directLocal) {
      if(humanOpener && localSigningEnabled) {
        const cancelled=await action({confirmLocalPublication:async()=>false,temporaryDirectory:assert.fail});
        assert.equal(cancelled.cancelled,true);
        assert.equal(pushes.length,0);
        assert.equal(await branch('main'),baseSha);
      }
      if(protectedBase||rules.length||missingSigningKey) {
        await assert.rejects(action());
        assert.equal(pushes.length,0);
        assert.equal(await branch('main'),baseSha);
      } else {
        const result=await action({confirmLocalPublication:async()=>true});
        if(failed||pending) {
          assert.equal(result.status,pending?'waiting':'checks_failed');
          assert.match(result.reason,pending?/running or queued.*regression/:/CI checks failed.*regression/);
          assert.equal(pushes.length,0);
        }
        else {
          assert.equal(result.status,'published');assert.equal(result.githubMerged,false);
          assert.equal(result.publicationVerified,!githubCannotVerifySignature);
          assert.equal(result.sha,await branch('main'));assert.equal(pushes.length,1);
          assert.equal(await inRemote('show','-s','--format=%P',result.sha),baseSha);
          assert.equal(await inRemote('show',result.sha+':file.txt'),'finished feature');
          assert.equal(await inRemote('show','-s','--format=%an',result.sha),author.name);
          assert.equal(result.signed,requireSignedCommit||localSigningEnabled);
          if(result.signed) {assert.equal(result.verified,!githubCannotVerifySignature);await inRemote('verify-commit',result.sha);}
          const repeated=await action();assert.equal(repeated.sha,result.sha);assert.equal(repeated.status,'published');assert.equal(pushes.length,1,'A receipt prevents duplicate publication');
          assert.equal(repeated.publicationVerified,result.publicationVerified);
          if(kefaniaOpener) {
            const standard=await action({directLocal:false,requireSignedCommit:false,getAppActor:async()=>null});
            assert.equal(standard.sha,result.sha,'A GitHub squash retry recognizes the old locally signed publication');
            assert.equal(standard.status,'published');
            assert.equal(nativeMerged,false,'An existing publication must not trigger a second squash on GitHub');
            assert.equal(pushes.length,1);
          }
        }
      }
      assert.equal(await branch('feature'),headSha);assert.equal(manuallyClosed,false);
      return;
    }
    if(!syncOnly && (!opener || requireSignedCommit || (squashSetting===false && !prepared))) {
      const blocked = await action();
      assert.equal(blocked.merged,false,'Unsupported attribution/signing must not be reported as merged');
      assert.equal(blocked.status,conflict?'needs_resolution':'blocked');
      assert.equal(await branch('main'),baseSha,'A blocked merge never publishes directly to main');
      assert.equal(await branch('feature'),headSha,'A blocked merge preserves PR history');
      assert.equal(manuallyClosed,false,'A blocked merge must never close the PR');
      assert.equal(pushes.length,0);
      return;
    }
    if(rulesForbidden||rulesUnavailable&&!privateRepository){await assert.rejects(action(),/HTTP 403/);assert.equal(pushes.length,0);}
    else if(race){await assert.rejects(action(),/rejected|fetch first|non-fast-forward|base changed/i);assert.equal(await branch('main'),competing);}
    else if(protectedBase||rules.length){await assert.rejects(action(),/protected|active branch rules/);assert.equal(pushes.length,0);}
    else {
      if(conflict){
        const pending=await action(syncOnly?{operation:'sync'}:{});
        assert.equal(pending.status,'needs_resolution','A genuine conflict requests a current-base decision');
        assert.equal(pushes.length,0,'Conflict discovery never synchronizes the PR head');
      }
      const resolutionPatch=conflict?
        'diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-main behavior\n+combined feature and main\n':null;
      const inventory=conflict?await collectChangeInventory(work,{head:headSha,incoming:baseSha,paths:['file.txt']}):{files:[]};
      const changeAudit=inventory.files.flatMap(file=>file.changes.map(change=>({
        id:change.id,disposition:'adapted',
        reason:'The fixture combines the topic feature and incoming behavior in one resolved line.',
        evidence:'combined feature and main'
      })));
      if(closeRetry) await assert.rejects(action(),/Close temporarily unavailable/);
      const result=await action({...(syncOnly?{operation:'sync'}:{}),...(conflict?{resolutionPatch,decisions:[{path:'file.txt',
        title:'🛠️ Preserve both behaviors',description:'Combine main behavior and the PR feature.'}],
        changeAudit,assistantModelNumber:'6'}:{})});
      if(result.merged) {
        assert(inspectCalls.length>0,'Every GitHub merge must have a locally inspected publication plan');
        const plan=inspectCalls.at(-1);
        assert.equal(plan.url,'https://github.com/owner/repo.git');
        assert.equal(plan.remoteRef,'refs/heads/main');
        assert.equal(plan.remoteSha,baseSha);
        assert.equal(await inRemote('rev-parse',result.sha+'^{tree}'),plan.treeSha,
          'The landed commit tree must match the locally inspected plan');
      }
      if(syncOnly) {
        assert.equal(result.status,'synced');
        assert.equal(await branch('main'),baseSha);
        assert.equal(await branch('feature'),result.sha);
        const history=(await inRemote('rev-list','--first-parent',headSha+'..'+result.sha)).split('\n');
        assert.equal(history.length,remainingIncoming?2:1,
          'Only substantive repair and incoming changes create commits');
        assert.equal(await inRemote('rev-parse',history.at(-1)+'^1'),headSha);
        assert.equal(await inRemote('rev-parse',result.sha+'^2'),baseSha,'Retain incoming ancestry');
        assert.equal(result.resolutionCommits.length,1);
        const repairSha=result.resolutionCommits[0].sha;
        assert.equal(repairSha,history.at(-1));
        assert.equal(await inRemote('show',repairSha+':file.txt'),'combined feature and main');
        assert.equal(await inRemote('show',result.sha+':file.txt'),'combined feature and main');
        if(remainingIncoming) {
          assert.notEqual(result.sha,repairSha);
          assert.equal(await inRemote('show','-s','--format=%P',repairSha),headSha);
          assert.equal(await inRemote('show','-s','--format=%s',result.sha),'🔄 Sync branch to main');
          assert.equal(await inRemote('show',result.sha+':base-only.txt'),'Retain the new base behavior');
        } else {
          assert.equal(result.sha,repairSha,'The final category records ancestry without an empty sync marker');
          assert.equal(await inRemote('show','-s','--format=%s',result.sha),'🛠️ Preserve both behaviors');
        }
        for(const sha of history) {
          assert.notEqual(await inRemote('rev-parse',sha+'^{tree}'),await inRemote('rev-parse',sha+'^1^{tree}'),
            'Every appended commit must change its first-parent tree');
          assert.equal(await inRemote('show','-s','--format=%an <%ae>|%cn <%ce>',sha),
            `${bot.name} <${bot.email}>|${bot.name} <${bot.email}>`,'All appended commits belong to the App');
        }
        assert.equal(await inRemote('show','-s','--format=%an',headSha),author.name);
        assert.equal(pushes.length,1);
        return;
      }
      if(protectedBase||rules.length||failed||failedOriginalOnly){assert.equal(result.merged,false);assert.equal(pushes.length,0);assert.equal(await branch('main'),baseSha);}
      else {
        assert.equal(result.merged,true,JSON.stringify(result));
        assert.equal(pushes.length,conflict?1:0,'Only an actual conflict repair appends to the PR branch');
        if(conflict)await inRemote('merge-base','--is-ancestor',headSha,await branch('feature'));
        assert.equal(await inRemote('show','-s','--format=%P',result.sha),baseSha,
          'GitHub squash creates one commit with the selected base as its only parent');
        assert.equal((await pr()).merged,true,'A successful result requires GitHub merged state');
        if(advanceBase&&!conflict)assert.equal(await inRemote('show',result.sha+':base-only.txt'),'Retain the new base behavior');
        assert.equal(await inRemote('show',result.sha+':file.txt'),prepared?'prepared feature':conflict?'combined feature and main':'finished feature');
        assert.equal(await inRemote('show','-s','--format=%an',result.sha),(creditedOpener||author).name);
        if(creditedOpener) {
          const message=await inRemote('show','-s','--format=%B',result.sha);
          const formatted=squashMessage('✨ Complete feature',1,commits);
          assert.equal(message,`${formatted.title}\n\n${formatted.message}`.trimEnd());
          assert.equal(message.split('\n').filter(line=>line===`Co-authored-by: ${author.name} <${author.email}>`).length,1);
          assert.equal(await branch('feature'),headSha);
        } else if(appMode) {
          const committer=author;
          assert.equal(await inRemote('show','-s','--format=%cn <%ce>',result.sha),`${committer.name} <${committer.email}>`,
            'App-authenticated squashes retain a human committer');
          assert.deepEqual(result.author,author,'Merge reports the verified human author');
          const message=await inRemote('show','-s','--format=%B',result.sha);
          assert(!message.includes(`Co-authored-by: ${author.name} <${author.email}>`),'The primary author needs no duplicate co-author trailer');
          assert(message.includes('Co-authored-by: Codex <noreply@openai.com>'),'Retain original assistant credit');
          assert.equal(await inRemote('show','-s','--format=%an',headSha),author.name,'Original human commits remain unchanged');
        }
      }
    }
    if(protectedBase||rules.length||failed||failedOriginalOnly||humanOpener&&!appMode&&!requireSignedCommit&&!conflict)assert.equal(await branch('feature'),headSha,
      'Blocked and native merges leave the original PR head untouched');
  } finally {
    if(oldGlobalConfig===undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL=oldGlobalConfig;
    await fs.rm(root,{recursive:true,force:true});
  }
}
(async()=>{for(const options of [{kefaniaOpener:true,requireSignedCommit:true,appMode:true},{humanOpener:true,localSigningEnabled:true},{kefaniaOpener:true},{protectedBase:true},{rules:[{type:'pull_request'}]},{failed:true},{pending:true,requireSignedCommit:true},{requireSignedCommit:true,missingSigningKey:true},{requireSignedCommit:true,githubCannotVerifySignature:true}])await fixture({...options,directLocal:true});
 for(const options of [{},{protectedBase:true},{rules:[{type:'pull_request'}]},{failed:true},{race:true},{advanceBase:true},{advanceBase:true,conflict:true},{advanceBase:true,humanOpener:true,failedOriginalOnly:true},{privateRepository:true,rulesUnavailable:true},{rulesUnavailable:true},{privateRepository:true,rulesForbidden:true},{advanceBase:true,humanOpener:true,requireSignedCommit:true},{missingSigningKey:true},{githubCannotVerifySignature:true}])await fixture(options);
 await fixture({humanOpener:true,prepared:true,squashSetting:false});
 // Keep response-loss recovery separate from the branch-rules safety matrix.
 await fixture({humanOpener:true,lostAck:true});
 await fixture({humanOpener:true,userGraphQL:true,lostAck:true});
 await fixture({kefaniaOpener:true,userGraphQL:true});
 await fixture({starlightOpener:true,userGraphQL:true,localSigningEnabled:true});
 await fixture({otherOpenerType:'User',userGraphQL:true});
 await fixture({otherOpenerType:'Bot',userGraphQL:true});
 await fixture({kefaniaOpener:true,appMode:true});
 await fixture({appMode:true});
 await fixture({appMode:true,closeRetry:true});
 await fixture({appMode:true,humanOpener:true});
 await fixture({appMode:true,humanOpener:true,squashSetting:null});
 await fixture({appMode:true,humanOpener:true,squashSetting:false});
 await fixture({appMode:true,humanOpener:true,localSigningEnabled:true,lostAck:true});
 await fixture({appMode:true,humanOpener:true,localSigningEnabled:true,advanceBase:true,conflict:true});
 await fixture({protectedHead:true});
 await fixture({dependentPR:true});
 await fixture({appMode:true,missingSigningKey:true});
 await fixture({appMode:true,advanceBase:true,conflict:true});
 await fixture({appMode:true,advanceBase:true,conflict:true,syncOnly:true});
 await fixture({appMode:true,advanceBase:true,conflict:true,syncOnly:true,remainingIncoming:true});
 await fixture({appMode:true,advanceBase:true,humanOpener:true,requireSignedCommit:true});
 console.log('Local fallback squashes retain one base parent, human authorship, signing, credits and publication guards; explicit sync stays append-only.');
})().catch(error=>{console.error(error);process.exitCode=1;});
