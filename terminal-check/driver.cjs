const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync, spawnSync } = require('node:child_process')
const { _electron: electron } = require(path.join(process.cwd(), 'node_modules/playwright-core'))
const build=process.argv[2],hosted=process.env.RUNNER_TEMP
if(process.platform!=='darwin'||process.env.GITHUB_ACTIONS!=='true'||process.env.FIXTURE_RUNNER_ENVIRONMENT!=='github-hosted')throw Error('runner')
const runnerHome = fs.realpathSync(process.env.HOME)
const root = path.join(fs.realpathSync(hosted), 'account-fixture-' + build)
const isolatedHome = path.join(root, 'home')
const data = path.join(root, 'data')
const project = path.join(root, 'project')
const bin = path.join(root, 'bin')
const fake = path.join(bin, 'agy')
const chain = path.join(root, 'fixture-' + build + '.keychain-db')
const readyFile = path.join(root, 'ready.json')
const vault = path.join(data, 'antigravity-accounts', 'vault')
const mode = process.argv[4] ?? 'run'
let home = isolatedHome
function markerPath() { return path.join(home, '.gemini', 'antigravity-unified-session') }
const callsFile = path.join(root, 'calls.jsonl')
const hold = path.join(root, 'hold')
const holding = path.join(root, 'holding')
const quota = path.join(root, 'quota.json')
const dialogCheck = path.join(root, 'window-count')
const fixturePassword = 'fixture'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const safeError = (code) => Object.assign(new Error(code), { receiptCode: code })
function assert(ok, code) { if (!ok) throw safeError(code) }
function launchEnv(currentHome = home) {
  return {
    HOME:currentHome, USERPROFILE:currentHome, PATH:[bin,path.dirname(process.execPath),'/usr/bin','/bin','/usr/sbin','/sbin'].join(':'),
    SHELL:'/bin/bash', USER:process.env.USER ?? 'runner', LOGNAME:process.env.LOGNAME ?? 'runner',
    TMPDIR:path.join(root,'tmp'), XDG_CONFIG_HOME:path.join(root,'config'), XDG_CACHE_HOME:path.join(root,'cache'),
    CLAUDE_CONFIG_DIR:path.join(root,'claude'), CODEX_HOME:path.join(root,'codex'),
    ...(process.env.SECURITYSESSIONID ? {SECURITYSESSIONID:process.env.SECURITYSESSIONID} : {}),
    ...(process.env.__CF_USER_TEXT_ENCODING ? {__CF_USER_TEXT_ENCODING:process.env.__CF_USER_TEXT_ENCODING} : {}),
    ORCA_BACKGROUND_LAUNCH:'1',ORCA_DISABLE_MACOS_LOGIN_SHELL:'1',ORCA_E2E_HOME_DIR:currentHome,
    FIXTURE_ROOT:root,AGY_UNIFIED_LOGIN:'0',ORCA_E2E_USER_DATA_DIR:data,ORCA_E2E_HEADLESS:'1',NODE_ENV:'development'
  }
}
function keychainCommand(currentHome,args,options={}) {
  return spawnSync('/usr/bin/security',args,{
    env:launchEnv(currentHome),encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:8000,...options
  })
}
function securityAt(currentHome,...args) {
  const result = keychainCommand(currentHome,args)
  assert(result.status === 0,'security-'+args[0]+'-'+(result.status ?? result.error?.code ?? 'unavailable'))
}
function security(...args) { securityAt(home,...args) }
function configureKeychain(currentHome) {
  securityAt(currentHome,'unlock-keychain','-p',fixturePassword,chain)
  securityAt(currentHome,'default-keychain','-s',chain)
  securityAt(currentHome,'list-keychains','-s',chain)
}
const email=who=>who+'@example.invalid'
function stageCredential(who, unified) {
  const claims = {iss:'https://accounts.google.com',sub:'fixture-'+who,email:email(who),email_verified:true}
  const value = JSON.stringify({
    id_token_email:email(who),id_token:'e30.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.fixture',
    unified,auth_method:'consumer',token:{access_token:'fixture-'+who,refresh_token:'fixture-refresh-'+who,expiry:'2030-01-01T00:00:00Z'}
  })
  const encoded = 'go-keyring-base64:' + Buffer.from(value).toString('base64')
  const account = unified ? 'antigravity-unified' : 'antigravity'
  const input = 'add-generic-password -U -s "gemini" -a "' + account + '" -w ' + encoded + ' "' + chain + '"\n'
  const result = keychainCommand(runnerHome,['-i'],{input,stdio:['pipe','ignore','ignore']})
  assert(result.status === 0,'seed-keychain-'+who+'-'+(result.status ?? result.error?.code ?? 'unavailable'))
}
let app
let page
async function start(checkEncryption = true) {
  app = await electron.launch({
    args: [process.cwd(), '-ApplePersistenceIgnoreState', 'YES'],
    env: launchEnv(),
    timeout:45000
  })
  page = await app.firstWindow({timeout:35000})
  page.setDefaultTimeout(7000)
  await page.setViewportSize({width:1440,height:900})
  const checked = await app.evaluate(async ({ app, safeStorage }, expected) => {
    const fs = process.getBuiltinModule('node:fs')
    const agent = fs.realpathSync(expected.fake)
    return {
      home:fs.realpathSync(app.getPath('home')) === expected.home,
      data:fs.realpathSync(app.getPath('userData')) === expected.data,
      agent:agent === expected.fake,
      encryption:expected.checkEncryption ? safeStorage.isEncryptionAvailable() : null,
      legacy:process.getBuiltinModule('node:child_process').spawnSync('/usr/bin/security',
        ['find-generic-password','-s','gemini','-a','antigravity'],{stdio:'ignore',timeout:3000}).status === 0 ? 'found' : 'not found',
      unified:process.getBuiltinModule('node:child_process').spawnSync('/usr/bin/security',
        ['find-generic-password','-s','gemini','-a','antigravity-unified'],{stdio:'ignore',timeout:3000}).status === 0 ? 'found' : 'not found'
    }
  },{home,data,fake,checkEncryption})
  assert(checked.home && checked.data && checked.agent,'electron-isolation')
  await page.waitForFunction(() => Boolean(window.api?.rateLimits?.refreshAntigravity),null,{timeout:13000})
  const later = page.getByText('Set up later',{exact:true}).first()
  if (await later.isVisible()) await later.click()
  return checked
}
async function stop() {
  if (!app) return
  const running = app
  let child
  try { child = running.process() } catch {}
  app = null
  page = null
  await Promise.race([running.close().catch(()=>{}), wait(7000)])
  if (child?.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
}
async function rpc(method,params) {
  const answer = await page.evaluate((request) => window.api.runtime.call(request), {method,params})
  if (!answer.ok) {
    const message=String(answer.error?.message ?? '')
    const detail=/keychain.*(?:read|access|decode|update|denied|unanswered)/i.test(message) ? ':keychain-access'
      : /sign in with agy/i.test(message) ? ':fixture-login-not-read'
        : /snapshot|vault|safe storage/i.test(message) ? ':saved-vault'
          : /not enabled|disabled/i.test(message) ? ':disabled' : ''
    throw safeError(method + ':' + String(answer.error?.code ?? 'rejected').replace(/[^a-z_]/gi,'') + detail)
  }
  return answer.result
}
async function setup(){
 home=runnerHome
 fs.mkdirSync(root,{mode:0o700})
 for (const dir of [bin,data,project,path.join(root,'tmp'),path.join(home,'.gemini')]) fs.mkdirSync(dir,{recursive:true,mode:0o700})
  securityAt(runnerHome,'create-keychain','-p',fixturePassword,chain)
  configureKeychain(runnerHome)
  for (const name of ['Orca Dev','Orca','Electron','Chromium']) {
    securityAt(runnerHome,'add-generic-password','-U','-A','-s',name+' Safe Storage','-a',name,'-w','fixture-safe-storage',chain)
  }
  stageCredential('A',false)
  assert(current().id_token_email===email('A'),'pathless-keychain')
  fs.writeFileSync(path.join(root,'launcher.c'), `#include <unistd.h>
#include <stdlib.h>
int main(int argc,char **argv) {
  char **args=calloc((size_t)argc+2,sizeof(char*));
  if(!args) return 126;
  args[0]=${JSON.stringify(process.execPath)};
  args[1]=${JSON.stringify(path.join(__dirname,'chat.mjs'))};
  for(int i=1;i<argc;i++) args[i+1]=argv[i];
  execv(args[0],args);
  return 127;
}
`)
  execFileSync('/usr/bin/clang',[path.join(root,'launcher.c'),'-o',fake],{stdio:'ignore',timeout:30000})
  assert(fs.realpathSync(fake) === fake,'fake-path')
  fs.writeFileSync(path.join(data,'orca-data.json'),JSON.stringify({
    settings:{automaticAccountSwitching:true,automaticAccountSwitchFloors:{antigravity:Date.now()-60000},nativeChatProviders:{antigravity:true},agentStatusHooksEnabled:true,nativeChatAutoContinueAfterUsageLimit:true,nativeChatAutoContinueAfterUsageLimitDefaultedOn:true,agentCliUpdateMode:'off',checkAgentCliUpdates:false,agentCmdOverrides:{antigravity:fake},telemetry:{optedIn:false,installId:'00000000-0000-4000-8000-000000000000',existedBeforeTelemetryRelease:false}},
    onboarding:{flowVersion:4,closedAt:1,outcome:'completed',lastCompletedStep:5},
    ui:{usagePercentageDisplayChangeNoticeDismissed:true,sidebarSectionsIntro:'dismissed'}
  }),{mode:0o600})
  execFileSync('/usr/bin/git',['init','-q',project],{stdio:'ignore',timeout:8000})
  execFileSync('/usr/bin/git',['-C',project,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
    'commit','--allow-empty','-qm','Initialize fixture'],{stdio:'ignore',timeout:8000})
}
const out=process.env.OUT_DIR
const target={runtime:'host'}
const ids={}
const log=(stage,detail)=>fs.appendFileSync(path.join(out,build+'.jsonl'),JSON.stringify({stage,detail})+'\n')
function current(){
 const r=keychainCommand(home,['find-generic-password','-s','gemini','-a','antigravity','-w'])
 assert(r.status===0,'missing-item')
 return JSON.parse(Buffer.from(r.stdout.trim().replace(/^go-keyring-base64:/,''),'base64'))
}
const tag=id=>Object.keys(ids).find(k=>ids[k]===id)??null
const select=k=>rpc('accounts.antigravitySelect',{target,accountId:ids[k],runningSessions:'keep'})
async function add(k){
 if(k!=='A')stageCredential(k,false)
 const s=await rpc('accounts.antigravityAddCurrent',target)
 ids[k]=s.accounts.find(a=>a.email===email(k))?.id
 assert(ids[k],'missing-'+k)
}
async function state(){
 const s=await rpc('accounts.antigravityList',target)
 const l=current()
 return {selected:tag(s.selectedAccountId),active:tag(s.activeAccountId),accounts:s.accounts.map(a=>[tag(a.id),a.displayName,a.signedOut]),slot:l.id_token_email.split('@')[0],renewed:l.token.refresh_token==='renewed-fixture'}
}
async function attempt(stage,fn){
 try{log(stage,await fn())}catch(e){log(stage,{error:e.receiptCode??e.name,step:e.stack?.split('\n')[1]?.match(/:[0-9]+:[0-9]+/)?.[0]})}
}
const events=()=>fs.existsSync(path.join(root,'events'))?fs.readFileSync(path.join(root,'events'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[]
const prompts=()=>events().filter(x=>x.event==='session/prompt').map(x=>[x.account,x.sessionId,x.hitLimit,x.hasPriorContext])
async function until(check,ms=20000){
 const end=Date.now()+ms
 while(!check()&&Date.now()<end)await wait(100)
 assert(check(),'wait-expired')
}
let worktree
async function chat(k,limit=false){
 await select(k)
 await wait(900)
 const n=prompts().length
 await rpc('agent.launch',{agent:'antigravity',surface:'chat',target:{kind:'existing',worktree},prompt:{text:limit?'TRIGGER_LIMIT_A':'Turn '+k,delivery:'submit'},presentation:'focused'})
 await until(()=>prompts().length>n)
 await wait(2000)
 if(limit){await until(()=>prompts().length>=n+2,55000);await wait(4500)}
 return {prompts:prompts().slice(n),state:await state(),reply:(await page.locator('body').innerText()).includes('Standin reply from account '+(limit?'B':k))}
}
const sec=(...args)=>execFileSync('/usr/bin/security',args,{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()
const original=sec('list-keychains','-d','user').split('\n').map(s=>s.trim().replaceAll('"','')).filter(Boolean)
const previous=sec('default-keychain','-d','user').replaceAll('"','')
function snapshot(){
 const configs={}
 for(const f of ['.codex/config.toml','.claude/settings.json','.gemini/settings.json','.gemini/antigravity-cli/settings.json']){
  const file=path.join(runnerHome,f)
  configs[f]=fs.existsSync(file)?createHash('sha256').update(fs.readFileSync(file)).digest('hex'):null
 }
 const slots=['antigravity','antigravity-unified'].filter(a=>spawnSync('/usr/bin/security',['find-generic-password','-s','gemini','-a',a],{stdio:'ignore'}).status===0)
 return {configs,slots}
}
async function run(){
 const before=snapshot()
 const config=path.join(runnerHome,'.gemini','antigravity-cli','settings.json')
 assert(!fs.existsSync(config),'existing-config')
 log('before',before)
 assert(!before.slots.length,'unexpected-items')
 try{
 await setup()
 const end=Date.now()+86400000
 fs.writeFileSync(path.join(root,'scenario'),JSON.stringify({accounts:{A:{quotaTrigger:'TRIGGER_LIMIT_A',quotaResetAtMs:end},B:{gemini5hRemaining:.9},C:{gemini5hRemaining:0,geminiWeeklyRemaining:0}}}))
 log('isolation',await start())
 await wait(1800)
 for(const k of ['A','B','C']){await add(k);log('added',k)}
 await rpc('accounts.antigravityReorder',{target,accountIds:Object.values(ids)})
 await select('A')
 log('seed',await state())
 if(build==='head'){
  await rpc('repo.add',{path:project,kind:'git',displayName:'Sample'})
  const list=await rpc('worktree.list',{})
  worktree=list.worktrees.find(x=>x.path===project||x.git?.path===project||x.displayName==='Sample')?.id
  assert(worktree,'missing-worktree')
  await attempt('host',async()=>{
   await rpc('terminal.create',{worktree})
   await wait(1400)
   const file='native/orca-terminal-host/.build/darwin-arm64/orca-terminal-host'
   return {sha:createHash('sha256').update(fs.readFileSync(file)).digest('hex'),live:execFileSync('/usr/sbin/lsof',['-nP','-Fpcn',file],{encoding:'utf8'})}
  })
  for(const k of ['A','B','A','C'])await attempt('chat-'+k,()=>chat(k))
  await select('A')
  await stop();await wait(1200);log('relaunch',await start());await wait(2000);log('restart',await state())
  await attempt('accounts',async()=>{
   await page.getByRole('button',{name:'Usage',exact:true}).click()
   await page.getByRole('menuitem',{name:/Manage Accounts/}).first().click()
   await wait(900)
   const button=page.getByText('Antigravity',{exact:true}).first()
   if(await button.isVisible())await button.click()
   await wait(900)
   await page.screenshot({path:path.join(out,'accounts.png')})
   await page.keyboard.press('Escape')
   return true
  })
 }
 for(let i=0;i<(build==='head'?10:1);i++)await attempt('rename-'+i,async()=>{
  await select('A')
  const name='Third '+i
  const result=await Promise.allSettled([select('B'),rpc('accounts.antigravityRename',{target,accountId:ids.C,displayName:name})])
  return {status:result.map(x=>x.status),name,state:await state()}
 })
 await attempt('renewal',async()=>{
  await select('A')
  execFileSync(fake,['renew'],{env:launchEnv(),stdio:'ignore',timeout:6000})
  assert(current().token.refresh_token==='renewed-fixture','renewal-absent')
  await select('B')
  const b=await state()
  await select('A')
  return {b,a:await state()}
 })
 await attempt('refusal',async()=>{
  await select('A')
  const child=require('node:child_process').spawn(fake,['refuse'],{env:launchEnv(),stdio:'ignore'})
  const done=new Promise(r=>child.once('exit',r))
  await until(()=>fs.existsSync(path.join(root,'waiting')),5000)
  const result=await select('B').then(()=>true,e=>e.receiptCode)
  const helper=await done
  await wait(800)
  return {result,helper,state:await state()}
 })
 if(build==='head'){
  await attempt('roster',async()=>{
   await select('A')
   const added=await Promise.allSettled([add('D'),select('B')])
   const after=await state()
   await select('A')
   const removed=await Promise.allSettled([select('B'),rpc('accounts.antigravityRemove',{target,accountId:ids.D})])
   return {added:added.map(x=>x.status),after,removed:removed.map(x=>x.status),final:await state()}
  })
  await attempt('limit',async()=>{
   await select('A')
   await page.evaluate(()=>window.api.rateLimits.fetchInactiveAntigravityAccounts(true))
   return chat('A',true)
  })
 }
 log('end',await state())
 }finally{
 await stop()
 log('prompts',prompts())
 if(fs.existsSync(chain)){
  securityAt(runnerHome,'list-keychains','-d','user','-s',...original)
  securityAt(runnerHome,'default-keychain','-d','user','-s',previous)
  securityAt(runnerHome,'delete-keychain',chain)
 }
 if(fs.existsSync(config)){
  const scratch=path.join(root,'settings.json')
  fs.renameSync(config,scratch)
  log('fixture-config',createHash('sha256').update(fs.readFileSync(scratch)).digest('hex'))
 }
 const after=snapshot()
 log('after',{...after,unchanged:JSON.stringify(before)===JSON.stringify(after),restored:sec('default-keychain','-d','user').replaceAll('"','')===previous})
 }
}
run().catch(e=>{log('blocked',{code:e.receiptCode??e.name,line:e.stack?.split('\n')[1]?.match(/:[0-9]+:[0-9]+/)?.[0]});process.exitCode=1})
