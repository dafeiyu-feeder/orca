import fs from 'node:fs'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
const runDir=import.meta.dirname, repoPath=runDir+'/repo'
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
import {createRequire} from 'node:module'
const {chromium}=createRequire(process.cwd()+'/package.json')('playwright-core')
let browser
for(let i=0;!browser&&i<90;i++){
 await sleep(400)
 browser=await chromium.connectOverCDP('http://127.0.0.1:9800',{timeout:1200}).catch(()=>null)
}
const ctx=browser.contexts()[0]
let page
for(let i=0;!page&&i<100;i++){
 await sleep(300)
 page=ctx.pages().find(p=>p.url().includes('index.html'))
}
await page.waitForFunction(()=>window.api?.runtime?.call!=null)
await page.setViewportSize({width:1350,height:920})
const ev=expression=>page.evaluate(expression)
await sleep(2000)
function b64u(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url')
}
function makeAgyToken(tag, sub) {
  const idToken = `${b64u({ alg: 'RS256', typ: 'JWT' })}.${b64u({
    iss: 'https://accounts.google.com',
    sub,
    aud: 'fake-client-id',
    exp: 4102444800
  })}.fake_sig`
  return JSON.stringify({
    auth_method: 'consumer',
    unified: false,
    token: {
      access_token: `at-acct-${tag}`,
      refresh_token: `rt-acct-${tag}`,
      expiry: '2030-01-01T00:00:00Z',
      token_type: 'Bearer'
    },
    id_token: idToken
  })
}
function writeToken(tag, sub) {
  const dir = path.join(runDir, 'home', '.gemini', 'antigravity-cli')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), makeAgyToken(tag, sub), { mode: 0o600 })
  const instPath = path.join(dir, 'installation_id')
  if (!fs.existsSync(instPath)) {
    fs.writeFileSync(instPath, '00000000-0000-4000-8000-000000000001\n', { mode: 0o600 })
  }
}

async function evalRetry(page, fn, arg) {
  for (let i = 0; i < 6; i++) {
    try {
      return await page.evaluate(fn, arg)
    } catch (e) {
      if (i < 5 && /Execution context was destroyed|Cannot find context/i.test(String(e?.message || e))) {
        await page.waitForFunction(() => Boolean(window.api?.runtime?.call), { timeout: 20_000 })
        await sleep(500)
        continue
      }
      throw e
    }
  }
}

async function rpc(page, method, params = {}, withOrch = false) {
  const payload = {
    method,
    params,
    ...(withOrch ? { orchestration: { contractVersion: 1, requestId: crypto.randomUUID() } } : {})
  }
  const res = await evalRetry(page, (p) => window.api.runtime.call(p), payload)
  if (!res || res.ok === false) throw new Error(`RPC ${method} failed: ${JSON.stringify(res)}`)
  return res.result ?? res.data ?? res
}

async function seedAccountsAndRepo(page, initialSelect = 'a') {
  const defs = [
    { tag: 'a', sub: '1001', name: 'Account A' },
    { tag: 'b', sub: '1002', name: 'Account B' },
    { tag: 'c', sub: '1003', name: 'Account C' }
  ]
  const ids = {}
  for (const d of defs) {
    writeToken(d.tag, d.sub)
    const added = await rpc(page, 'accounts.antigravityAddCurrent', { runtime: 'host' })
    const found = (added.accounts || []).find((a) => a.subject === d.sub)
    if (!found) throw new Error(`Failed to add ${d.name}`)
    ids[d.tag] = found.id
    await rpc(page, 'accounts.antigravityRename', {
      target: { runtime: 'host' },
      accountId: found.id,
      displayName: d.name
    })
  }
  await rpc(page, 'accounts.antigravityReorder', {
    target: { runtime: 'host' },
    accountIds: defs.map((d) => ids[d.tag])
  })
  await rpc(page, 'accounts.antigravitySelect', {
    target: { runtime: 'host' },
    accountId: ids[initialSelect]
  })
  await evalRetry(page, (p) => window.api.repos.add({ path: p }), repoPath)
  await sleep(1000)
  return ids
}

const rpcall=(m,p)=>rpc(page,m,p)
const sessions=()=>ev('window.api.pty.listSessions()')
const write=(id,data)=>page.evaluate(([id,data])=>window.api.pty.write(id,data,'driving'),[id,data])
const fg=id=>page.evaluate(id=>window.api.pty.getForegroundProcess(id),id)
const launch=(agent,title)=>rpcall('agent.launch',{agent,target:{kind:'existing',worktree:'path:'+repoPath},surface:'terminal',sessionOptions:{model:{codex:'gpt-5.4',claude:'claude-opus-5-6[1m]',antigravity:'gemini-3-pro-m'}[agent]},prompt:{text:'SEED '+title,delivery:'submit'},presentation:'focused'})
const log=(...x)=>console.log(Date.now(),...x)
async function switchAccountUI(provider,targetLabel) {
    log(`[${provider}] UI switch Codex account -> ${targetLabel}`)
    const trigger = page.locator(`button[aria-label*="Open ${provider} details and account switcher" i]`).first()
    const hasDirect = await trigger.waitFor({ state: 'visible', timeout: 600 }).then(() => true, () => false)
    if (hasDirect) {
      await trigger.click({ force: true })
    } else {
      const usageBtn = page.locator('button[aria-label="Usage"]').first()
      await usageBtn.waitFor({ state: 'visible', timeout: 8_000 })
      await usageBtn.click({ force: true })
      await sleep(300)
      const sub = page.locator(`[data-slot="dropdown-menu-sub-trigger"]:has-text("${provider}")`).first()
      await sub.waitFor({ state: 'visible', timeout: 5_000 })
      await sub.hover({ force: true })
      await sleep(300)
    }
    await sleep(500)
    const item = page
      .locator(
        `[role="menu"] [role="menuitem"]:has-text("${targetLabel}"), [role="menu"] [role="menuitemradio"]:has-text("${targetLabel}"), [role="menu"] button:has-text("${targetLabel}")`
      )
      .first()
    await item.waitFor({ state: 'visible', timeout: 8_000 })
    await item.click({ force: true })
    await sleep(600)
}
async function findLiveAgentTerminalHandle(page, excludeHandles = []) {
  const res = await rpc(page, 'terminal.list', { worktree: `path:${repoPath}` })
  const list = res?.terminals || []
  const excl = new Set(excludeHandles.filter(Boolean))
  const agy = list.find((t) => !excl.has(t.handle) && (t.agent === 'antigravity' || t.agentType === 'antigravity' || /agy|antigravity/i.test(String(t.title || t.command || ''))))
  if (agy?.handle) return agy.handle
  const any = list.find((t) => !excl.has(t.handle))
  return any?.handle || list[0]?.handle || null
}

async function worker(){const MODEL_GEM={modelId:'gemini-3-pro-m'}
      const coordTerm = await rpc(page, 'terminal.create', { worktree: `path:${repoPath}` })
      const coordHandle = coordTerm?.terminal?.handle || coordTerm?.handle
      if (!coordHandle) throw new Error(`No coordinator handle: ${JSON.stringify(coordTerm)}`)

      const runRes = await rpc(page, 'orchestration.runCreate', { from: coordHandle, objective: 'Terminal check' }, true)
      const workerRes = await rpc(
        page,
        'orchestration.workerStart',
        {
          from: coordHandle,
          agent: 'antigravity',
          model: MODEL_GEM.modelId,
          worktree: `path:${repoPath}`,
          spec: 'SEED_WORKER Confirm worker setup and wait.'
        },
        true
      )

      const workerSessionId =
        workerRes?.worker?.orcaSessionId ||
        workerRes?.dispatch?.assignee_orca_session_id ||
        workerRes?.orcaSessionId ||
        workerRes?.sessionId ||
        null
      let workerTermHandle =
        workerRes?.workerAddress ||
        workerRes?.agentTerminalHandle ||
        workerRes?.worker?.terminalHandle ||
        workerRes?.terminal?.handle ||
        workerRes?.terminalHandle ||
        (await findLiveAgentTerminalHandle(page, [coordHandle])) ||
        null
log('worker',workerTermHandle,workerSessionId);return coordHandle}
const kind=process.argv[2], out=process.env.OUT_DIR+'/'+process.argv[3]
const events=()=>fs.existsSync(runDir+'/events')?fs.readFileSync(runDir+'/events','utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[]
async function waitFor(fn,seconds=35){
 for(let i=0;i<seconds*4;i++){if(await fn())return;await sleep(250)}
 throw Error('Condition timed out '+fn.toString())
}
const host=()=>{
 const file='native/orca-terminal-host/.build/darwin-arm64/orca-terminal-host'
 log('host',execFileSync('/usr/sbin/lsof',['-nP','-Fpcn',file],{encoding:'utf8'}),execFileSync('shasum',['-a','256',file],{encoding:'utf8'}))
}
const text=()=>ev('Array.from(document.querySelectorAll("[data-sonner-toast],[role=dialog],[role=menu]")).map(x=>x.innerText)')
async function restart(){
 await sleep(700)
 log('prompt',await text())
 const button=page.locator('[role=dialog] button:visible,[data-sonner-toast] button:visible').filter({hasText:/^Restart/}).first()
 await button.click({timeout:7000,force:true})
 log('clicked')
}
const snap=async label=>{
 const rows=[]
 for(const s of await sessions()){
  const {id,rootProcessId,paneKey}=s
  rows.push({id,rootProcessId,paneKey,fg:await fg(id).catch(()=>null)})
 }
 log(label,JSON.stringify(rows),await text())
 for(const item of items){
  const data=await rpcall('terminal.read',{terminal:item.handle,limit:15}).catch(()=>null)
  log(item.state,JSON.stringify(data?.terminal?.tail?.slice(-12)))
 }
 for(const pid of new Set(events().filter(x=>['tui/start','tool'].includes(x.event)).map(x=>x.pid))){
  try{log('process',execFileSync('ps',['-p',String(pid),'-o','pid=,pgid=,tpgid=,state=,comm='],{encoding:'utf8',stdio:['ignore','pipe','ignore']}))}catch{}
 }
}
const items=[]
try{
 const ids=await seedAccountsAndRepo(page)
 if(kind==='worker'||kind==='terminal'){
  await ev('window.api.rateLimits.fetchInactiveAntigravityAccounts(true)')
  await sleep(4000)
  const coord=kind==='worker'?await worker():null
  if(!coord)await launch('antigravity','ordinary')
  const turns=()=>events().filter(e=>e.event==='tui/prompt'||e.event==='initial'&&!['ready','resumed'].includes(e.initialPrompt))
  await waitFor(()=>turns().length>=1)
  host()
  for(const [i,tag] of ['A','B'].entries()){
   await sleep(2500)
   const terminal=await findLiveAgentTerminalHandle(page,coord?[coord]:[])
   await rpcall('terminal.send',{terminal,text:'TRIGGER_'+tag,enter:true})
   await waitFor(()=>turns().length>=3+2*i,45)
  }
  await sleep(3000)
  log('turns',JSON.stringify(turns()))
 }else{
  const real=['codex','claude'].includes(kind)
  for(const state of real?[kind]:['empty','half','editor','suspended','live','tool']){
   const {outcome:{handle,paneKey}}=await launch(real?kind:'antigravity',state)
   const s=(await sessions()).find(x=>x.paneKey===paneKey)
   items.push({...s,state,handle})
  }
  await sleep(real?12000:5000)
  host()
  await snap('seed')
  if(real){
   await switchAccountUI(kind==='codex'?'Codex':'Claude',kind==='codex'?'fake-b':'qa-b')
   await restart()
   await sleep(12000)
   await snap('restart')
   const last=(await sessions()).find(x=>x.paneKey===items[0].paneKey)
   if(last&&String(await fg(last.id)).toLowerCase().includes(kind)){
    await write(last.id,'NEXT');await sleep(300);await write(last.id,'\r');await sleep(6000)
   }
   await snap('final')
  }else{
   const target={runtime:'host'}
   const desktop=kind==='desktop'
   const change=async()=>rpcall('accounts.antigravitySelect',{target,accountId:ids.b,...desktop&&{movesRunningSessions:true}})
   let next
   if(desktop)next=await change()
   for(const [i,s] of items.entries()){
    if(i<4)await write(s.id,i===3?'\x1a':'\x03')
    if(i===5)await write(s.id,'TOOL\r')
   }
   await sleep(1500)
   await write(items[1].id,'echo HALF')
   await write(items[2].id,'vim -Nu NONE -n draft\r')
   await sleep(900);await write(items[2].id,'iUNSAVED')
   await sleep(500);await snap('before')
   if(desktop){
    const file=fs.readdirSync('out/renderer/assets').find(f=>f.startsWith('antigravity-account-switch-sessions-')&&f.endsWith('.js'))
    const opts={owner:{kind:'local'},target,previous:null,next,accountId:ids.b}
    await ev("import('./assets/"+file+"').then(x=>Object.values(x).find(f=>f.toString().includes('runningTerminals'))("+JSON.stringify(opts)+"))")
    await restart()
   }else await change()
   await sleep(1000);await snap('1s')
   await sleep(9000);await snap('10s')
   await sleep(50000);await snap('60s')
  }
 }
}catch(e){log('error',e.stack,await text().catch(()=>null))}
finally{
 await page.screenshot({path:out+'.png',timeout:4000}).catch(()=>{})
 await Promise.race([(await browser.newBrowserCDPSession()).send('Browser.close').catch(()=>{}),sleep(3000)])
 await browser.close().catch(()=>{})
}

process.exit(0)
