#!/usr/bin/env node
import crypto from 'node:crypto'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)

let casesFilter = null
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i] === '--cases') {
    casesFilter = new Set(
      String(process.argv[++i] || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    )
  }
}

const WORKTREE = process.env.WORKTREE
const ELECTRON_BIN = process.env.ELECTRON_BIN
const CODEX_BIN = process.env.CODEX_BIN || '/opt/homebrew/bin/codex'
const HARNESS_DIR = process.env.HARNESS_DIR || path.dirname(new URL(import.meta.url).pathname)
const QA_ROOT = process.env.QA_ROOT
const OUT_DIR = process.env.OUT_DIR
const TICKET = process.env.TICKET
const CDP_PORT = Number(process.env.CDP_PORT)
const MOCK_PORT = Number(process.env.MOCK_PORT)
const SINK_PORT = Number(process.env.SINK_PORT)
const PW_CORE_PATH = process.env.PW_CORE_PATH || path.join(WORKTREE, 'node_modules', 'playwright-core')

if (!WORKTREE || !ELECTRON_BIN || !QA_ROOT || !OUT_DIR || !TICKET || !CDP_PORT || !MOCK_PORT || !SINK_PORT) {
  console.error('Missing required env vars (WORKTREE, ELECTRON_BIN, QA_ROOT, OUT_DIR, TICKET, CDP_PORT, MOCK_PORT, SINK_PORT)')
  process.exit(2)
}

const { chromium } = require(PW_CORE_PATH)

fs.mkdirSync(QA_ROOT, { recursive: true })
fs.mkdirSync(OUT_DIR, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ts = () => new Date().toISOString().slice(11, 23)
const log = (msg) => console.log(`[${ts()}] ${msg}`)

function relTo(base, p) {
  if (!p) return null
  return String(p).replaceAll(base, '<RUN>')
}

function sqliteQueryJson(dbPath, sql) {
  if (!fs.existsSync(dbPath)) return []
  const res = spawnSync('sqlite3', ['-readonly', '-json', dbPath, sql], { encoding: 'utf8', timeout: 10_000 })
  if (res.status !== 0 || !res.stdout.trim()) return []
  try {
    return JSON.parse(res.stdout)
  } catch {
    return []
  }
}

function sqliteExec(dbPath, sql) {
  const res = spawnSync('sqlite3', [dbPath, sql], { encoding: 'utf8', timeout: 10_000 })
  if (res.status !== 0) {
    throw new Error(`sqlite3 failed (${res.status}): ${res.stderr || res.stdout}`)
  }
  return res.stdout.trim()
}

class CaseEnv {
  constructor(name) {
    this.name = name
    this.runDir = path.join(QA_ROOT, 'runs', `${name}-${Date.now().toString(36)}`)
    fs.mkdirSync(this.runDir, { recursive: true })
    this.runDir = fs.realpathSync(this.runDir)
    this.homeDir = path.join(this.runDir, 'home')
    this.userData = path.join(this.runDir, 'userData')
    this.repoDir = path.join(this.runDir, 'repo')
    this.binDir = path.join(this.runDir, 'bin')
    this.tmpDir = path.join(this.runDir, 'tmp')
    this.pidfile = path.join(this.runDir, 'app.pid')
    this.serverLogPath = path.join(this.runDir, 'server.jsonl')
    this.sinkLogPath = path.join(this.runDir, 'sink.log')
    this.flagPath = path.join(this.runDir, 'limit.flag')
    this.mockProc = null
    this.sinkProc = null
    this.browser = null
    this.page = null
    this.cdp = null
    this.bootCount = 0
  }

  async prepare(extraArgs = []) {
    const res = spawnSync(
      process.execPath,
      [path.join(HARNESS_DIR, 'prepare-run.mjs'), this.runDir, String(MOCK_PORT), CODEX_BIN, '--accounts', '3', ...extraArgs],
      { encoding: 'utf8', timeout: 30_000 }
    )
    if (res.status !== 0) {
      throw new Error(`prepare-run failed: ${res.stderr || res.stdout}`)
    }
    this.mockProc = spawn(
      process.execPath,
      [path.join(HARNESS_DIR, 'limit-server.mjs'), String(MOCK_PORT), this.flagPath, this.serverLogPath],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    )
    this.sinkProc = spawn(
      process.execPath,
      [path.join(HARNESS_DIR, 'sink-proxy.mjs'), String(SINK_PORT), this.sinkLogPath, String(MOCK_PORT), this.tmpDir],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    )
    await sleep(450)
  }

  readServerLog() {
    if (!fs.existsSync(this.serverLogPath)) return []
    return fs
      .readFileSync(this.serverLogPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try { return JSON.parse(l) } catch { return { raw: l } }
      })
  }

  codexInferences(fromIdx = 0) {
    return this.readServerLog()
      .slice(fromIdx)
      .filter((e) => e && !e.event && e.provider === 'codex' && e.method === 'POST' && String(e.url || '').endsWith('/responses'))
  }

  readAppPid() {
    if (!fs.existsSync(this.pidfile)) return null
    const m = /^pid=(\d+)/m.exec(fs.readFileSync(this.pidfile, 'utf8'))
    return m ? Number(m[1]) : null
  }

  listMyProcs() {
    const out = execFileSync('ps', ['-ax', '-o', 'pid=,ppid=,stat=,comm=,args='], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024
    })
    const rows = []
    const byPid = new Map()
    for (const line of out.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line)
      if (!m) continue
      const row = { pid: Number(m[1]), ppid: Number(m[2]), stat: m[3], comm: m[4], args: m[5] }
      rows.push(row)
      byPid.set(row.pid, row)
    }
    const births=new Map(execFileSync('ps',['-ax','-o','pid=,lstart='],{encoding:'utf8'}).trim().split('\n').map(l=>[Number(l.trim().split(/\s/)[0]),l.trim().replace(/^\d+\s+/, '')]))
    for (const r of rows) r.birth=births.get(r.pid)
    const roots = new Set()
    const appPid = this.readAppPid()
    if (appPid && byPid.get(appPid)?.args.includes(this.userData)) roots.add(appPid)
    for (const r of rows) {
      if (r.args.includes(this.userData) || r.args.includes(this.runDir)) {
        if (r.pid === process.pid) continue
        if (this.mockProc && r.pid === this.mockProc.pid) continue
        if (this.sinkProc && r.pid === this.sinkProc.pid) continue
        roots.add(r.pid)
      }
    }
    const mine = []
    for (const r of rows) {
      if (r.stat.startsWith('Z')) continue
      if (r.pid === process.pid) continue
      if (this.mockProc && r.pid === this.mockProc.pid) continue
      if (this.sinkProc && r.pid === this.sinkProc.pid) continue
      let cur = r
      let belongs = false
      for (let hop = 0; hop < 16 && cur; hop++) {
        if (roots.has(cur.pid)) { belongs = true; break }
        cur = byPid.get(cur.ppid)
      }
      if (belongs) mine.push(r)
    }
    return mine
  }

  listCodexProcs() {
    const out = []
    for (const r of this.listMyProcs()) {
      const base = path.basename(r.comm)
      const isCodex = base === 'codex' || /^(?:\S*\/)?codex(?:\s|$)/.test(r.args.trim())
      if (!isCodex) continue
      const rm = /\bresume\s+['"]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})['"]?/i.exec(r.args)
      out.push({
        pid: r.pid,
        ppid: r.ppid,
        stat: r.stat,
        resumeId: rm ? rm[1].toLowerCase() : null,
        args: r.args.slice(0, 260)
      })
    }
    return out
  }

  listAllRollouts() {
    const dirs = []
    const acctsBase = path.join(this.userData, 'codex-accounts')
    if (fs.existsSync(acctsBase)) {
      for (const acct of fs.readdirSync(acctsBase)) {
        dirs.push({ scope: `acct:${acct}:sessions`, homePath: path.join(acctsBase, acct, 'home'), dir: path.join(acctsBase, acct, 'home', 'sessions') })
        dirs.push({ scope: `acct:${acct}:archived`, homePath: path.join(acctsBase, acct, 'home'), dir: path.join(acctsBase, acct, 'home', 'archived_sessions') })
      }
    }
    dirs.push({ scope: 'home:sessions', homePath: path.join(this.homeDir, '.codex'), dir: path.join(this.homeDir, '.codex', 'sessions') })
    dirs.push({ scope: 'home:archived', homePath: path.join(this.homeDir, '.codex'), dir: path.join(this.homeDir, '.codex', 'archived_sessions') })

    const out = []
    const seenReal = new Set()
    const walk = (dir, scope, homePath) => {
      if (!fs.existsSync(dir)) return
      let entries
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const ent of entries) {
        const full = path.join(dir, ent.name)
        if (ent.isDirectory()) walk(full, scope, homePath)
        else if (ent.isFile() && ent.name.startsWith('rollout-') && /\.jsonl(\.zst)?$/.test(ent.name)) {
          let real = full
          try { real = fs.realpathSync(full) } catch {}
          const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i.exec(ent.name)
          const st = fs.statSync(full)
          out.push({
            scope,
            homePath,
            file: full,
            realFile: real,
            unique: !seenReal.has(real),
            threadId: m ? m[1].toLowerCase() : null,
            mtimeMs: st.mtimeMs,
            size: st.size
          })
          seenReal.add(real)
        }
      }
    }
    for (const d of dirs) walk(d.dir, d.scope, d.homePath)
    return out
  }

  checkOrcaSharedHistoryLinks() {
    const status = {}
    for (const id of ['fake-acct-a', 'fake-acct-b', 'fake-acct-c']) {
      const sess = path.join(this.userData, 'codex-accounts', id, 'home', 'sessions')
      if (!fs.existsSync(sess)) {
        status[id] = 'missing'
      } else {
        const st = fs.lstatSync(sess)
        status[id] = st.isSymbolicLink() ? `symlink->${relTo(this.runDir, fs.readlinkSync(sess))}` : 'dir'
      }
    }
    return status
  }

  inspectOrcaRecords() {
    const rec = {}
    for (const fname of ['codex-pane-accounts.json', 'terminal-pane-accounts.json']) {
      const f = path.join(this.userData, fname)
      if (fs.existsSync(f)) {
        try {
          const j = JSON.parse(fs.readFileSync(f, 'utf8'))
          const panes = j.panes || j
          rec[fname] = Object.values(panes).map((v) => ({
            accountId: v?.accountId ?? null,
            homeRoute: v?.homeRoute ?? null,
            sessionId: v?.sessionId ?? null
          }))
        } catch {}
      }
    }
    const hookDb = path.join(this.userData, 'agent-hooks', 'last-status.db')
    if (fs.existsSync(hookDb)) {
      const rows = sqliteQueryJson(hookDb, 'SELECT key, value FROM rows;')
      rec.hookRows = rows.map((r) => {
        try {
          const v = JSON.parse(r.value)
          return {
            paneKey: r.key,
            sessionId: v?.providerSession?.id ?? null,
            transcriptPath: relTo(this.runDir, v?.providerSession?.transcriptPath ?? null),
            ended: Boolean(v?.agentPresence?.ended)
          }
        } catch {
          return { paneKey: r.key }
        }
      })
    }
    const profDb = path.join(this.userData, 'profiles', 'local-default', 'profile-state.db')
    if (fs.existsSync(profDb)) {
      const rows=sqliteQueryJson(profDb,"SELECT part_key,payload FROM profile_state_document_parts WHERE part_key LIKE '%sleepingAgentSessionsByPaneKey%'")
      rec.sleepingRecords=rows.map(row=>{
        const e=JSON.parse(row.payload)
        return {paneKey:e.paneKey??row.part_key,sessionId:e.providerSession?.id,transcriptPath:relTo(this.runDir,e.providerSession?.transcriptPath)}
      })
    }
    return rec
  }

  archiveConversation(convId, acctId) {
    const needle = convId.toLowerCase()
    const rolls = this.listAllRollouts().filter((r) => r.threadId === needle && r.scope.endsWith(':sessions'))
    const hit = rolls.find((r) => r.scope === `acct:${acctId}:sessions`) || rolls[0]
    if (!hit) throw new Error(`No live rollout found for ${convId} to archive`)

    const archivedDir = path.join(hit.homePath, 'archived_sessions')
    fs.mkdirSync(archivedDir, { recursive: true })
    const dest = path.join(archivedDir, path.basename(hit.file))
    fs.renameSync(hit.file, dest)

    const candidateHomes = [
      hit.homePath,
      path.join(this.userData, 'codex-accounts', acctId, 'home'),
      path.join(this.homeDir, '.codex')
    ]
    const seenDb = new Set()
    let sqliteUpdated = 0
    const nowSec = Math.floor(Date.now() / 1000)
    for (const h of candidateHomes) {
      if (!fs.existsSync(h)) continue
      for (const f of fs.readdirSync(h)) {
        if (!/^state(_\d+)?\.sqlite$/.test(f)) continue
        const fullDb = path.join(h, f)
        let realDb = fullDb
        try { realDb = fs.realpathSync(fullDb) } catch {}
        if (seenDb.has(realDb)) continue
        seenDb.add(realDb)
        try {
          const cols = sqliteQueryJson(realDb, 'PRAGMA table_info(threads);').map((c) => c.name)
          if (cols.includes('archived') && cols.includes('rollout_path')) {
            const escDest = dest.replaceAll("'", "''")
            const escId = needle.replaceAll("'", "''")
            let sql = `UPDATE threads SET archived = 1, rollout_path = '${escDest}'`
            if (cols.includes('archived_at')) sql += `, archived_at = ${nowSec}`
            sql += ` WHERE id = '${escId}'; SELECT changes();`
            const out = sqliteExec(realDb, sql)
            sqliteUpdated += Number(out.split('\n').pop() || 0)
          }
        } catch (err) {
          log(`archive sqlite note (${realDb}): ${err.message}`)
        }
      }
    }
    return { from: relTo(this.runDir, hit.file), to: relTo(this.runDir, dest), sqliteUpdated }
  }

  async waitForCdp(port, timeoutMs = 50_000) {
    const dead = Date.now() + timeoutMs
    while (Date.now() < dead) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })
        if (r.ok) return await r.json()
      } catch {}
      await sleep(300)
    }
    throw new Error(`CDP port ${port} did not become ready`)
  }

  async launch(label) {
    this.bootCount += 1
    const evt=path.join(this.homeDir,'restore-local.jsonl')
    this.launchLabel=label
    this.prevEvents=fs.existsSync(evt)?fs.readFileSync(evt,'utf8').length:0
    const appLog = path.join(this.runDir, `app-${label}.log`)
    const env = {
      SHELL:'/bin/zsh',LANG:'en_US.UTF-8',USER:process.env.USER,ORCA_TELEMETRY_DISABLED:'1',
      HOME: this.homeDir,
      USERPROFILE: this.homeDir,
      XDG_CONFIG_HOME: path.join(this.homeDir, '.config'),
      XDG_DATA_HOME: path.join(this.homeDir, '.local', 'share'),
      XDG_STATE_HOME: path.join(this.homeDir, '.local', 'state'),
      XDG_CACHE_HOME: path.join(this.homeDir, '.cache'),
      CLAUDE_CONFIG_DIR: path.join(this.homeDir, '.claude'),
      CODEX_HOME: path.join(this.homeDir, '.codex'),
      MOCK_OPENAI_KEY: 'fake-key-for-mock',
      TMPDIR: this.tmpDir,
      PS1: '$ ',
      ORCA_BACKGROUND_LAUNCH: '1',
      ORCA_DISABLE_MACOS_LOGIN_SHELL: '1',
      ORCA_E2E_USER_DATA_DIR: this.userData,
      ORCA_E2E_HOME_DIR: this.homeDir,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      DO_NOT_TRACK: '1',
      HTTP_PROXY: `http://127.0.0.1:${SINK_PORT}`,
      HTTPS_PROXY: `http://127.0.0.1:${SINK_PORT}`,
      NO_PROXY: '127.0.0.1,localhost',
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
      NODE_EXTRA_CA_CERTS: path.join(this.tmpDir, 'usage-proxy.crt'),
      SSL_CERT_FILE: path.join(this.tmpDir, 'usage-proxy.crt'),
      PATH: `${this.binDir}:${process.env.PATH}`
    }
    for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'ELECTRON_RUN_AS_NODE']) {
      delete env[k]
    }

    this.launchedAt=Date.now()
    const fd=fs.openSync(appLog,'a')
    this.child=spawn(ELECTRON_BIN,[
        WORKTREE,
        `--user-data-dir=${this.userData}`,
        `--remote-debugging-port=${CDP_PORT}`,
        '--remote-debugging-address=127.0.0.1',
        '--password-store=basic',
        '--use-mock-keychain',
        '--ignore-certificate-errors',
        `--proxy-server=http://127.0.0.1:${SINK_PORT}`,
        '--proxy-bypass-list=localhost,127.0.0.1'
      ],
      { env, stdio:['ignore',fd,fd] })
    fs.closeSync(fd)
    fs.writeFileSync(this.pidfile,'pid='+this.child.pid)
    const activePort=CDP_PORT
    await this.waitForCdp(activePort, 50_000).catch(e=>{
      log(JSON.stringify(fs.readFileSync(appLog,'utf8').match(/ERR_[A-Z_]+|Error: [A-Za-z ]+|[A-Za-z]+Error|ENOENT|EPERM|EACCES|EADDRINUSE|ENOTDIR|MODULE_NOT_FOUND|DevTools listening|SIG[A-Z]+/g)?.slice(-24)))
      throw e
    })

    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${activePort}`, { timeout: 25_000 })
    let page = null
    const dead = Date.now() + 35_000
    while (Date.now() < dead && !page) {
      for (const ctx of this.browser.contexts()) {
        for (const p of ctx.pages()) {
          try {
            if (await p.evaluate(() => Boolean(window.api?.runtime?.call && window.api?.pty && window.api?.repos))) {
              page = p
              break
            }
          } catch {}
        }
        if (page) break
      }
      if (!page) await sleep(300)
    }
    if (!page) throw new Error(`Renderer page not ready (${this.name}:${label})`)
    this.page = page
    await page.setViewportSize({ width: 1280, height: 800 })
    this.cdp = await page.context().newCDPSession(page)
    await sleep(1800)
    await this.installToastRecorder()
    await this.dismissPopups()
    return { browser: this.browser, page: this.page, cdp: this.cdp }
  }

  async stopGraceful() {
    if(!this.child)return {graceful:false}
    if (!fs.existsSync(this.pidfile)) return { graceful: false, output: 'no pidfile' }
    try{
      const host=path.join(WORKTREE,'native/orca-terminal-host/.build/darwin-arm64/orca-terminal-host')
      const live=execFileSync('/usr/sbin/lsof',['-nP','-Fpcn',host],{encoding:'utf8'}).trim()
      const hash=crypto.createHash('sha256').update(fs.readFileSync(host)).digest('hex')
      fs.appendFileSync(path.join(OUT_DIR,'hosts.jsonl'),JSON.stringify({name:this.name,boot:this.launchLabel,app:this.readAppPid(),live,hash})+'\n')
    }catch{log('no live host observed for '+this.launchLabel)}
    try{
      const session=await this.browser.newBrowserCDPSession()
      await Promise.race([session.send('Browser.close').catch(()=>{}),sleep(3000)])
    }catch{}
    const child=this.child
    const exited=()=>child.exitCode!==null||child.signalCode!==null
    for(let i=0;i<160&&!exited();i++)await sleep(100)
    const graceful=exited()&&child.exitCode===0
    log('stop '+this.launchLabel+' exit '+child.exitCode+' signal '+child.signalCode)
    if(!exited())child.kill('SIGKILL')
    this.child=null
    await this.browser?.close().catch(()=>{})
    this.browser=null;this.page=null;this.cdp=null
    await sleep(1000)
    if(this.launchLabel) {
      const evt=path.join(this.homeDir,'restore-local.jsonl')
      const events=(fs.existsSync(evt)?fs.readFileSync(evt,'utf8').slice(this.prevEvents):'').split('\n').filter(Boolean).map(l=>JSON.parse(l))
      fs.appendFileSync(path.join(OUT_DIR,'events.jsonl'),JSON.stringify({name:this.name,boot:this.launchLabel,events})+'\n')
      this.launchLabel=null
    }
    return {graceful,output:String(child.exitCode)}
  }

  async cleanup() {
    try { await this.stopGraceful() } catch {}
    for(const f of [this.serverLogPath,this.sinkLogPath])if(fs.existsSync(f))fs.copyFileSync(f,path.join(OUT_DIR,this.name+'-'+path.basename(f)))
    for (const child of [this.mockProc, this.sinkProc]) {
      if (child && !child.killed) {
        try { child.kill('SIGTERM') } catch {}
      }
    }
    this.mockProc = null
    this.sinkProc = null
  }

  async installToastRecorder() {
    await this.page.evaluate(() => {
      if (window.__qaToastObserver) {
        try { window.__qaToastObserver.disconnect() } catch {}
      }
      window.__qaToastSeenEls = new WeakSet()
      window.__qaToasts = []
      const record = () => {
        for (const el of document.querySelectorAll('[data-sonner-toast]')) {
          const text = (el.textContent || '').replace(/\s+/g, ' ').trim()
          if (!text || window.__qaToastSeenEls.has(el)) continue
          window.__qaToastSeenEls.add(el)
          window.__qaToasts.push({ at: Date.now(), text })
        }
      }
      record()
      const obs = new MutationObserver(record)
      obs.observe(document.body, { childList: true, subtree: true, characterData: true })
      window.__qaToastObserver = obs
    })
  }

  async resetToasts() {
    await this.page.evaluate(() => {
      for (const b of document.querySelectorAll('[data-sonner-toast] button[aria-label*="Close" i], [data-sonner-toast] [data-close-button]')) {
        b.click()
      }
      window.__qaToasts = []
      window.__qaToastSeenEls = new WeakSet()
    }).catch(() => {})
    await sleep(250)
  }

  async readNotices() {
    return await this.page.evaluate(() => {
      const toasts = (window.__qaToasts || []).map((t) => t.text)
      const dialogs = [...document.querySelectorAll('[role="dialog"]')]
        .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
        .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300))
      const alerts = [...document.querySelectorAll('[role="alert"], [role="status"], [data-terminal-sleeping-pane]')]
        .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
        .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300))
        .filter((t) => t && !/^(0|1|2|3|4|5|6|7|8|9)$/.test(t))
      return { toasts, dialogs, alerts }
    }).catch(() => ({ toasts: [], dialogs: [], alerts: [] }))
  }

  async dismissPopups() {
    for (let r = 0; r < 5; r++) {
      const n = await this.page.evaluate(() => {
        let count = 0
        for (const b of document.querySelectorAll('button')) {
          const t = (b.textContent || '').trim()
          const rect = b.getBoundingClientRect()
          if (rect.width <= 0 || rect.height <= 0) continue
          if (/^(Keep Minimal|Stay in terminal|Got it|Dismiss|Skip|Not now|Later|No thanks)$/i.test(t)) {
            b.click()
            count++
          }
        }
        return count
      }).catch(() => 0)
      const search = this.page.locator('[role="dialog"]:has-text("Enable session search")').last()
      if (await search.isVisible().catch(() => false)) {
        await search.locator('button:has-text("Close")').last().click({ force: true, timeout: 1000 }).catch(() => {})
      }
      if (n === 0) break
      await sleep(250)
    }
  }

  async rpc(method, params = {}) {
    const resp = await this.page.evaluate((a) => window.api.runtime.call(a), { method, params })
    if (!resp || resp.ok === false) throw new Error(`RPC ${method} failed: ${JSON.stringify(resp)}`)
    return resp.result ?? resp.data ?? resp
  }

  async ptys() {
    const ptys=await this.page.evaluate(() => window.api.pty.listSessions())
    return ['c4','c10a'].includes(this.name)?ptys.filter(p=>p.id.includes(this.repoDir)||p.cwd===this.repoDir||p.worktreeId?.includes(this.repoDir)):ptys
  }

  async getScreenText(ptyId) {
    return await this.page.evaluate(async (id) => {
      try {
        const s = await window.api.pty.getMainBufferSnapshot(id)
        const raw = typeof s === 'string'
          ? s
          : [s?.data, s?.frameRestoreAnsi, s?.scrollbackAnsi, s?.snapshotAnsi, s?.text]
              .filter((v) => typeof v === 'string' && v.length > 0)
              .join('\n')
        return raw
          .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
          .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
          .replace(/\x1b[@-Z\\-_]/g, '')
      } catch {
        return ''
      }
    }, ptyId)
  }

  async waitScreen(ptyId, regex, timeoutMs = 30_000) {
    const dead = Date.now() + timeoutMs
    let last = ''
    while (Date.now() < dead) {
      last = await this.getScreenText(ptyId)
      if (regex.test(last)) return { matched: true, text: last }
      await sleep(250)
    }
    return { matched: false, text: last }
  }

  async sendPrompt(ptyId, text) {
    await this.page.evaluate(({ id, t }) => window.api.pty.write(id, t, 'driving'), { id: ptyId, t: text })
    await sleep(250)
    await this.page.evaluate((id) => window.api.pty.write(id, '\r', 'driving'), ptyId)
  }

  async waitTurn(fromIdx, marker, timeoutMs = 45_000) {
    const dead = Date.now() + timeoutMs
    while (Date.now() < dead) {
      const hits = this.codexInferences(fromIdx)
      const hit = hits.find((e) => !marker || String(e.lastUser || '').includes(marker))
      if (hit) { log(JSON.stringify({marker,answer:hit.account,prior:hit.earlierTurns,home:relTo(this.runDir,hit.codexHome)}));return hit }
      await sleep(180)
    }
    throw new Error(`Timeout waiting for Codex turn marker=${marker}`)
  }

  async snap(fileName) {
    const outPath = path.join(OUT_DIR, fileName)
    await this.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))).catch(() => {})
    const { data } = await this.cdp.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(outPath, Buffer.from(data, 'base64'))
    log(`[${this.name}] screenshot -> ${fileName}`)
    return outPath
  }

  async addRepo() {
    await this.page.evaluate((p) => window.api.repos.add({ path: p, kind: 'git' }), this.repoDir)
    await sleep(1200)
  }

  async selectAccountAPI(accountId) {
    await this.page.evaluate((id) => window.api.codexAccounts.select({ accountId: id, runtime: 'host' }), accountId)
    await sleep(700)
  }

  async switchAccountUI(targetLabel) {
    log(`[${this.name}] UI switch Codex account -> ${targetLabel}`)
    const trigger = this.page.locator('button[aria-label*="Open Codex details and account switcher" i]').first()
    const hasDirect = await trigger.waitFor({ state: 'visible', timeout: 600 }).then(() => true, () => false)
    if (hasDirect) {
      await trigger.click({ force: true })
    } else {
      const usageBtn = this.page.locator('button[aria-label="Usage"]').first()
      await usageBtn.waitFor({ state: 'visible', timeout: 8_000 })
      await usageBtn.click({ force: true })
      await sleep(300)
      const sub = this.page.locator('[data-slot="dropdown-menu-sub-trigger"]:has-text("Codex")').first()
      await sub.waitFor({ state: 'visible', timeout: 5_000 })
      await sub.hover({ force: true })
      await sleep(300)
    }
    await sleep(500)
    const item = this.page
      .locator(
        `[role="menu"] [role="menuitem"]:has-text("${targetLabel}"), [role="menu"] [role="menuitemradio"]:has-text("${targetLabel}"), [role="menu"] button:has-text("${targetLabel}")`
      )
      .first()
    await item.waitFor({ state: 'visible', timeout: 8_000 })
    await item.click({ force: true })
    await sleep(600)
    const menuStillOpen = await this.page.locator('[role="menu"]').first().isVisible().catch(() => false)
    if (menuStillOpen) {
      if (hasDirect) await trigger.click({ force: true }).catch(() => {})
      else await this.page.mouse.click(5, 5).catch(() => {})
      await sleep(300)
    }
  }

  async launchCodexPane(marker, promptPrefix = 'Hello') {
    const beforePids = new Set(this.listCodexProcs().map((p) => p.pid))
    const beforeRolls = new Set(this.listAllRollouts().filter((r) => r.threadId).map((r) => r.threadId))
    const idx = this.readServerLog().length

    const launch = await this.rpc('agent.launch', {
      agent: 'codex',
      surface: 'terminal',
      target: { kind: 'existing', worktree: `path:${this.repoDir}` },
      prompt: { text: `${promptPrefix} [QA_MARKER=${marker}]`, delivery: 'submit' },
      presentation: 'focused'
    })
    const paneKey = launch?.outcome?.paneKey ?? launch?.paneKey
    let pty = null
    const dead = Date.now() + 25_000
    while (Date.now() < dead) {
      pty = (await this.ptys()).find((p) => p.paneKey === paneKey)
      if (pty) break
      await sleep(200)
    }
    if (!pty) throw new Error(`PTY not found for paneKey=${paneKey}`)

    const turn = await this.waitTurn(idx, marker, 45_000)
    await this.waitScreen(pty.id, /Worked for|Ask Codex|for shortcuts|Mock Codex reply/i, 20_000)
    await sleep(1400)
    await this.dismissPopups()

    const pidObj = this.listCodexProcs().find((p) => !beforePids.has(p.pid)) || null
    const roll = this.listAllRollouts().find((r) => r.threadId && !beforeRolls.has(r.threadId)) || null
    return {
      ptyId: pty.id,
      paneKey,
      pid: pidObj?.pid ?? null,
      convId: roll?.threadId ?? null,
      turn: {
        account: turn.account,
        codexHome: relTo(this.runDir, turn.codexHome),
        earlierTurns: turn.earlierTurns,
        totalTurns: turn.userTurnCount
      },
      marker
    }
  }

  async doTurn(ptyId, marker, origMarkers = []) {
    await this.waitScreen(ptyId, /for shortcuts|Ask Codex|Worked for|Mock Codex reply/i, 22_000)
    await sleep(600)
    const idx = this.readServerLog().length
    await this.sendPrompt(ptyId, `Turn [QA_MARKER=${marker}]`)
    const t = await this.waitTurn(idx, marker, 35_000)
    await this.waitScreen(ptyId, /Mock Codex reply|Worked for|for shortcuts/i, 15_000)
    await sleep(1300)
    const proc = this.listCodexProcs()
    const notices = await this.readNotices()
    const missingOrig = origMarkers.filter((m) => !(t.allUserTexts || []).some((u) => u.includes(m)))
    return {
      marker,
      account: t.account,
      codexHome: relTo(this.runDir, t.codexHome),
      earlierTurns: t.earlierTurns,
      totalTurns: t.userTurnCount,
      hasAllOrigMarkers: missingOrig.length === 0,
      missingOrig,
      resumeIds: proc.map((p) => p.resumeId).filter(Boolean),
      notices
    }
  }

  async waitRestartDialog(expectAllCount = null, timeoutMs = 18_000) {
    const dead = Date.now() + timeoutMs
    while (Date.now() < dead) {
      const dialog = this.page.locator('[role="dialog"]:visible').filter({ hasText: /Codex account switched/i }).first()
      if (await dialog.isVisible().catch(() => false)) {
        const text = (await dialog.innerText().catch(() => '')).replace(/\s+/g, ' ').trim()
        if (expectAllCount == null || text.includes(`Restart all (${expectAllCount})`)) {
          return { dialog, text }
        }
      }
      await sleep(250)
    }
    throw new Error(`Restart dialog did not appear (expectAllCount=${expectAllCount})`)
  }

  async clickRestart(all = false, expectAllCount = null) {
    const { dialog, text } = await this.waitRestartDialog(expectAllCount)
    log(`[${this.name}] Restart dialog: ${text.slice(0, 220)}`)
    const btn = all
      ? dialog.locator('button:visible').filter({ hasText: /Restart all/i }).first()
      : dialog.locator('button:visible').filter({ hasText: /^Restart$/i }).first()
    await btn.click({ force: true, timeout: 8_000 })
    await sleep(700)
    if (all) {
      const confirm = this.page.locator('[role="dialog"]:visible').filter({ hasText: /Restart \d+ Codex session/i }).first()
      if (await confirm.isVisible().catch(() => false)) {
        await confirm.getByRole('button', { name: /Restart all/i }).first().click({ force: true })
        await sleep(500)
      }
    }
    return text
  }

  async clickKeepOld(ms=18000) {
    const { dialog, text } = await this.waitRestartDialog(null,ms)
    log(`[${this.name}] Keep old dialog: ${text.slice(0, 220)}`)
    await dialog.locator('button:visible').filter({ hasText: /Keep old/i }).first().click({ force: true, timeout: 8_000 })
    await sleep(600)
    return text
  }

  async waitChangedPtys(oldPtyIds, wantCount, timeoutMs = 30_000) {
    const oldSet = new Set(oldPtyIds)
    const dead = Date.now() + timeoutMs
    while (Date.now() < dead) {
      const cur = (await this.ptys()).filter((p) => !oldSet.has(p.id))
      if (cur.length >= wantCount) return cur
      await sleep(250)
    }
    throw new Error(`Timed out waiting for ${wantCount} new PTY(s)`)
  }

  async away() {
    const other=path.join(this.runDir,'away')
    if(!fs.existsSync(other)){
      execFileSync('git',['init','-q','-b','main',other])
      execFileSync('git',['-C',other,'-c','user.name=Demo','-c','user.email=demo@example.invalid','commit','-q','--allow-empty','-m','seed'])
      await this.page.evaluate(p=>window.api.repos.add({path:p,kind:'git'}),other)
      await sleep(700)
    }
    await this.page.locator('[id^=worktree-list-option-][data-worktree-id$="/away"]').first().click({timeout:5000})
    await sleep(800)
  }
  async back() {
    const before=await this.ptys()
    log(JSON.stringify({sleep:this.name,ptys:before.filter(p=>p.id.includes(this.repoDir)).length,codex:this.listCodexProcs().length}))
    if(before.length||this.listCodexProcs().length) throw Error('target still awake');await this.page.locator('[id^=worktree-list-option-][data-worktree-id$="/repo"]').first().click({timeout:5000})
    await sleep(800)
  }
  async wakeAfterStart(expectedCount = 1, clickWorkspaceIfSlept = false) {
    await sleep(3000)
    await this.dismissPopups()

    const tryClickResumeOverlay = async () => {
      const btn = this.page
        .locator('[data-terminal-sleeping-pane] button:visible')
        .filter({ hasText: /Resume this terminal|^Resume$/i })
        .first()
      if (await btn.isVisible().catch(() => false)) {
        await btn.click({ force: true }).catch(() => {})
        await sleep(1800)
        return true
      }
      const overlay = this.page.locator('[data-terminal-sleeping-pane]:visible').first()
      if (await overlay.isVisible().catch(() => false)) {
        await overlay.click({ force: true }).catch(() => {})
        await sleep(1800)
        return true
      }
      return false
    }

    if (clickWorkspaceIfSlept) {
      const repoName = path.basename(this.repoDir)
      const wsBtn = this.page.locator(`aside button:has-text("${repoName}"), [data-sidebar] :text("${repoName}")`).first()
      if (await wsBtn.isVisible().catch(() => false)) {
        await wsBtn.click({ force: true }).catch(() => {})
        await sleep(1200)
      }
    }

    await tryClickResumeOverlay()

    for (let round = 0; round < 3; round++) {
      if ((await this.ptys()).length >= expectedCount) break
      await tryClickResumeOverlay()
      const tabs = await this.page.locator('[data-tab-id]:visible').all()
      for (const tab of tabs) {
        await tab.click({ position: { x: 34, y: 13 }, force: true, timeout: 2000 }).catch(() => {})
        await sleep(1800)
        await tryClickResumeOverlay()
        if ((await this.ptys()).length >= expectedCount) break
      }
    }

    return await this.waitChangedPtys([], expectedCount, 30_000)
  }

  checkSinkClean() {
    if (!fs.existsSync(this.sinkLogPath)) return { clean: true, blockedCount: 0, lines: 0 }
    const lines = fs.readFileSync(this.sinkLogPath, 'utf8').split('\n').filter(Boolean)
    const externalOk = lines.filter((l) => !/LISTENING|LOCAL_USAGE_RELAY|CONNECT_LOCAL_USAGE_RELAY|BLOCKED_HTTPS|CONNECT |HTTP /.test(l))
    const blocked = lines.filter((l) => /BLOCKED_HTTPS|CONNECT (?!.*LOCAL_USAGE_RELAY)|HTTP /.test(l))
    return { clean: externalOk.length === 0, blockedCount: blocked.length, totalLines: lines.length }
  }
}


async function runCase1() {
  log('=== CASE 1: Terminal started on B, 1 turn; quit & start 3x, 1 turn each ===')
  const env = new CaseEnv('c1')
  try {
    await env.prepare()
    await env.launch('boot1')
    await env.addRepo()
    await env.selectAccountAPI('fake-acct-b')

    const m1 = `C1_T1_${crypto.randomBytes(2).toString('hex')}`
    const pane = await env.launchCodexPane(m1, 'Case 1 start on B')
    const links = env.checkOrcaSharedHistoryLinks()
    const boots = [{ boot: 1, ...pane.turn, convId: pane.convId, notices: await env.readNotices(), links }]

    const origMarkers = [m1]
    for (let b = 2; b <= 4; b++) {
      const stop = await env.stopGraceful()
      if (!stop.graceful) throw new Error(`Case 1 boot ${b - 1} stop not graceful: ${stop.output}`)
      await env.launch(`boot${b}`)
      const [pty] = await env.wakeAfterStart(1)
      const m = `C1_T${b}_${crypto.randomBytes(2).toString('hex')}`
      const t = await env.doTurn(pty.id, m, origMarkers)
      origMarkers.push(m)
      boots.push({ boot: b, ...t, convId: t.resumeIds[0] || pane.convId })
      if (b === 4) await env.snap('case1-boot4.png')
    }

    const allB = boots.every((x) => x.account === 'B' && String(x.codexHome || '').includes('fake-acct-b'))
    const turnsOk = boots.every((x, i) => x.earlierTurns === i && (i === 0 || x.hasAllOrigMarkers))
    const sameConv = boots.every((x) => x.convId === pane.convId)
    const noWrongNotice = boots.slice(1).every((x) => !x.notices.dialogs.some((d) => /account switched/i.test(d)))
    const linkedByOrca = String(links['fake-acct-b'] || '').startsWith('symlink->')
    return {
      case: 1,
      convId: pane.convId,
      linkedByOrca,
      boots,
      sink: env.checkSinkClean(),
      pass: allB && turnsOk && sameConv && noWrongNotice && linkedByOrca
    }
  } finally {
    await env.cleanup()
  }
}

class ExistingCaseEnv extends CaseEnv {
  constructor(name, fixedDir) {
    super(name)
    fs.rmSync(this.runDir, { recursive: true, force: true })
    fs.mkdirSync(fixedDir, { recursive: true })
    this.runDir = fs.realpathSync(fixedDir)
    this.homeDir = path.join(this.runDir, 'home')
    this.userData = path.join(this.runDir, 'userData')
    this.repoDir = path.join(this.runDir, 'repo')
    this.binDir = path.join(this.runDir, 'bin')
    this.tmpDir = path.join(this.runDir, 'tmp')
    this.pidfile = path.join(this.runDir, 'app.pid')
    this.serverLogPath = path.join(this.runDir, 'server.jsonl')
    this.sinkLogPath = path.join(this.runDir, 'sink.log')
    this.flagPath = path.join(this.runDir, 'limit.flag')
  }

  async attachServersOnly() {
    this.mockProc = spawn(
      process.execPath,
      [path.join(HARNESS_DIR, 'limit-server.mjs'), String(MOCK_PORT), this.flagPath, this.serverLogPath],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    )
    this.sinkProc = spawn(
      process.execPath,
      [path.join(HARNESS_DIR, 'sink-proxy.mjs'), String(SINK_PORT), this.sinkLogPath, String(MOCK_PORT), this.tmpDir],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    )
    await sleep(450)
  }
}

async function runCase13Base() {
  log('=== CASE 13 PHASE 1 (MERGE BASE f8ecbcc9414): seed c13a (A->B), verify old bug on c13a, restore pristine c13a, seed c13b (System) ===')
  const runsRoot = path.join(QA_ROOT, 'runs')
  fs.mkdirSync(runsRoot, { recursive: true })
  const dirA = path.join(runsRoot, 'c13a-fixed')
  const dirB = path.join(runsRoot, 'c13b-fixed')
  const tarA = path.join(runsRoot, 'c13a-seeded.tar')
  const stateFile = path.join(runsRoot, 'c13-state.json')

  for (const d of [dirA, dirB, tarA]) {
    if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true })
  }

  let seedA
  {
    const env = new ExistingCaseEnv('c13a-seed', dirA)
    try {
      await env.prepare()
      await env.launch('base-boot1')
      await env.addRepo()
      await env.selectAccountAPI('fake-acct-a')

      const m1 = `C13A_T1_${crypto.randomBytes(2).toString('hex')}`
      const pane = await env.launchCodexPane(m1, 'Case 13a merge base start on A')
      const oldPtys = await env.ptys()
      await env.switchAccountUI('beta.demo')
      await env.clickRestart(false)
      const [moved] = await env.waitChangedPtys(oldPtys.map((p) => p.id), 1)
      const m2 = `C13A_T2_${crypto.randomBytes(2).toString('hex')}`
      const t2 = await env.doTurn(moved.id, m2, [m1])

      const stop = await env.stopGraceful()
      if (!stop.graceful) throw new Error('Case 13a base seed stop not graceful')
      const recordsAfterBaseQuit = env.inspectOrcaRecords()
      seedA = { paneKey:pane.paneKey, convId: pane.convId, m1, m2, initialA: pane.turn, afterRestartB: t2, recordsAfterBaseQuit }
    } finally {
      await env.cleanup()
    }
  }

  execFileSync('tar', ['-cf', tarA, '-C', runsRoot, 'c13a-fixed'])
  log(`[c13-base] archived pristine c13a -> ${tarA}`)

  let baseOldBehavior
  {
    const env = new ExistingCaseEnv('c13a-base-check', dirA)
    try {
      await env.attachServersOnly()
      await env.launch('base-boot2')
      const [woken] = await env.wakeAfterStart(1)
      const m3 = `C13A_BASE_T3_${crypto.randomBytes(2).toString('hex')}`
      const t3 = await env.doTurn(woken.id, m3, [seedA.m1, seedA.m2])
      await env.snap('case13a-base-old-behavior.png')
      baseOldBehavior = {
        ...t3,
        reproducedOldBug: t3.account === 'System' && String(t3.codexHome || '').endsWith('/.codex'),
        sink: env.checkSinkClean()
      }
    } finally {
      await env.cleanup()
    }
  }

  fs.rmSync(dirA, { recursive: true, force: true })
  execFileSync('tar', ['-xf', tarA, '-C', runsRoot])

  let seedB
  {
    const env = new ExistingCaseEnv('c13b-seed', dirB)
    try {
      await env.prepare()
      await env.launch('base-boot1')
      await env.addRepo()
      await env.selectAccountAPI(null) // System default

      const m1 = `C13B_T1_${crypto.randomBytes(2).toString('hex')}`
      const pane = await env.launchCodexPane(m1, 'Case 13b merge base start on System')
      await env.switchAccountUI('beta.demo')
      await env.clickKeepOld().catch(() => {})
      await sleep(800)

      const stop = await env.stopGraceful()
      if (!stop.graceful) throw new Error('Case 13b base seed stop not graceful')
      seedB = { convId: pane.convId, m1, initialSys: pane.turn, recordsAfterBaseQuit: env.inspectOrcaRecords() }
    } finally {
      await env.cleanup()
    }
  }

  const state = { seedA, baseOldBehavior, seedB, dirA, dirB, tarA }
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))
  return {
    case: '13-base',
    ...state,
    pass:
      seedA.initialA.account === 'A' &&
      seedA.afterRestartB.account === 'B' &&
      baseOldBehavior.reproducedOldBug &&
      seedB.initialSys.account === 'System'
  }
}

async function runCase13Head() {
  log('=== CASE 13 PHASE 2 (NEW HEAD): (13a) same merge-base userData -> B; (13b) System -> stays System; (13c) remove B before first start -> refuses twice ===')
  const runsRoot = path.join(QA_ROOT, 'runs')
  const stateFile = path.join(runsRoot, 'c13-state.json')
  if (!fs.existsSync(stateFile)) throw new Error(`Missing ${stateFile}; run --cases 13-base first`)
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  const { seedA, seedB, dirA, dirB, tarA } = state

  if(process.env.ONLY_REFUSAL!=='1'){
  if(process.env.REPLAY_A==='1'){
    fs.renameSync(dirA,dirA+'-invalid-'+Date.now())
    execFileSync('tar',['-xf',tarA,'-C',runsRoot])
  }
  var headA
  {
    const env = new ExistingCaseEnv('c13a-head', dirA)
    try {
      await env.attachServersOnly()
      await env.launch('head-boot1')
      const [woken] = await env.wakeAfterStart(1)
      const m3 = `C13A_HEAD_T3_${crypto.randomBytes(2).toString('hex')}`
      const t3 = await env.doTurn(woken.id, m3, [seedA.m1, seedA.m2])
      await env.snap('case13a-head-repaired.png')
      headA = {
        convId: seedA.convId,
        afterUpgradeBoot: t3,
        sink: env.checkSinkClean(),
        pass:
          t3.account === 'B' &&
          String(t3.codexHome || '').includes('fake-acct-b') &&
          t3.earlierTurns === 2 &&
          t3.hasAllOrigMarkers &&
          (t3.resumeIds[0] || seedA.convId) === seedA.convId
      }
    } finally {
      await env.cleanup()
    }
  }

  execFileSync('tar',['-cf',path.join(runsRoot,'corrected.tar'),'-C',runsRoot,'c13a-fixed'])
  if(process.env.REPLAY_A==='1')return headA
  var headB
  {
    const env = new ExistingCaseEnv('c13b-head', dirB)
    try {
      await env.attachServersOnly()
      await env.launch('head-boot1')
      const [woken] = await env.wakeAfterStart(1)
      const m2 = `C13B_HEAD_T2_${crypto.randomBytes(2).toString('hex')}`
      const t2 = await env.doTurn(woken.id, m2, [seedB.m1])
      headB = {
        convId: seedB.convId,
        afterUpgradeBoot: t2,
        sink: env.checkSinkClean(),
        pass:
          t2.account === 'System' &&
          String(t2.codexHome || '').endsWith('/.codex') &&
          t2.earlierTurns === 1 &&
          t2.hasAllOrigMarkers &&
          (t2.resumeIds[0] || seedB.convId) === seedB.convId
      }
    } finally {
      await env.cleanup()
    }
  }

  }
  fs.rmSync(dirA, { recursive: true, force: true })
  execFileSync('tar', ['-xf', tarA, '-C', runsRoot])

  const userDataA = path.join(dirA, 'userData')
  for (const fname of ['orca-data.json', 'settings.json']) {
    const f = path.join(userDataA, fname)
    if (!fs.existsSync(f)) continue
    const j = JSON.parse(fs.readFileSync(f, 'utf8'))
    const s = fname === 'orca-data.json' ? j.settings : j
    if (s) {
      s.codexManagedAccounts = (s.codexManagedAccounts || []).filter((a) => a.id !== 'fake-acct-b')
      s.activeCodexManagedAccountId = 'fake-acct-a'
      if (s.activeCodexManagedAccountIdsByRuntime) s.activeCodexManagedAccountIdsByRuntime.host = 'fake-acct-a'
      if (s.providerAccountOrder?.codex) {
        s.providerAccountOrder.codex = s.providerAccountOrder.codex.filter((id) => id !== 'fake-acct-b')
      }
    }
    fs.writeFileSync(f, JSON.stringify(j, null, 2))
  }
  const profile=path.join(userDataA,'profiles','local-default','profile-state.db')
  const changed=sqliteExec(profile,`UPDATE profile_state_documents SET payload=json_set(json_remove(payload,'$.codexManagedAccounts[1]','$.providerAccountOrder.codex[1]'),'$.activeCodexManagedAccountId','fake-acct-a','$.activeCodexManagedAccountIdsByRuntime.host','fake-acct-a') WHERE domain='settings' AND json_extract(payload,'$.codexManagedAccounts[1].id')='fake-acct-b'; SELECT changes();`)
  if(changed.trim()!=='1') throw Error('B fixture removal did not apply')
  const payload=sqliteExec(profile, "SELECT payload FROM profile_state_documents WHERE domain='settings'").trim()
  const digest=crypto.createHash('sha256').update(payload).digest('hex')
  sqliteExec(profile,`UPDATE profile_state_documents SET content_hash='${digest}' WHERE domain='settings'`)
  const acctBDir = path.join(userDataA, 'codex-accounts', 'fake-acct-b')
  if (fs.existsSync(acctBDir)) fs.rmSync(acctBDir, { recursive: true, force: true })

  let headC
  {
    const env = new ExistingCaseEnv('c13c-rmB-head', dirA)
    try {
      await env.attachServersOnly()
      const attempts = []
      for (let attempt = 1; attempt <= 2; attempt++) {
        const infBefore = env.codexInferences().length
        await env.launch(`head-rmB-attempt${attempt}`)
        await sleep(3000)
        const btn = env.page.locator('[data-terminal-sleeping-pane] button:visible').first()
        if (await btn.isVisible().catch(() => false)) {
          await btn.click({ force: true }).catch(() => {})
          await sleep(3000)
        }
        await sleep(2000)
        if (attempt === 1) await env.snap('case13c-refuse-1.png')
        const procs = env.listCodexProcs()
        const infAfter = env.codexInferences().length
        const notices = await env.readNotices()
        const bodySnippet = await env.page.evaluate(() => {
          const els = [...document.querySelectorAll('[role="alert"], [role="status"], [data-sonner-toast], [data-terminal-pane]')]
          return els.map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 8)
        }).catch(() => [])
        const joined = [...notices.toasts, ...notices.dialogs, ...notices.alerts, ...bodySnippet].join(' | ')
        const refused = /temporarily unavailable|credentials|cannot|can’t|can't|failed/i.test(joined)
        attempts.push({
          attempt,
          codexProcs: procs,
          newInferences: infAfter - infBefore,
          notices,
          refused,
          noOtherLoginUsed: procs.length === 0 && infAfter === infBefore
        })
        await env.stopGraceful()
        attempts.at(-1).saved=env.inspectOrcaRecords()
      }
      headC = {
        convId: seedA.convId,
        attempts,
        sink: env.checkSinkClean(),
        pass: attempts.length === 2 && attempts.every((a) => a.refused && a.noOtherLoginUsed)
      }
    } finally {
      await env.cleanup()
    }
  }

  if(process.env.ONLY_REFUSAL==='1')return headC
  return {
    case: '13-head',
    baseOldBehavior: state.baseOldBehavior,
    part13aHead: headA,
    part13bHead: headB,
    part13cHeadRmB: headC,
    pass: Boolean(state.baseOldBehavior?.reproducedOldBug) && headA.pass && headB.pass && headC.pass
  }
}

async function six(seed){
 const root=path.join(QA_ROOT,'runs'),dir=path.join(root,'six'+(process.env.SIX||'')),file=dir+'.json'
 const env=new ExistingCaseEnv(seed?'seed18':'head18',dir)
 try{
 if(seed){
  await env.prepare();await env.launch('seed');await env.addRepo()
  const panes=[]
  for(let i=0;i<6;i++){
   if(i){
    await env.switchAccountUI(i<4?'alpha.demo':'beta.demo')
    await env.clickKeepOld(3500).catch(()=>{})
   }
   const p=await env.launchCodexPane('C18_P'+i+'_T1','Seed '+i)
   p.account=i<2?'B':i<4?'C':'A'
   const old=(await env.ptys()).map(x=>x.id)
   await env.switchAccountUI(i<2?'beta.demo':i<4?'gamma.demo':'alpha.demo')
   await env.clickRestart(false)
   const [next]=await env.waitChangedPtys(old,1)
   if(next.paneKey!==p.paneKey)throw Error('unexpected restart target')
   p.moved=await env.doTurn(next.id,'C18_P'+i+'_T2',[p.marker])
   if(p.turn.account!==(i<4?'A':'B')||p.moved.account!==p.account||!p.moved.hasAllOrigMarkers)throw Error('seed mismatch')
   panes.push(p)
  }
  if(!(await env.stopGraceful()).graceful)throw Error('seed quit')
  fs.writeFileSync(file,JSON.stringify(panes))
  return {panes,records:env.inspectOrcaRecords(),pass:true}
 }
 const panes=JSON.parse(fs.readFileSync(file)),boots=[]
 await env.attachServersOnly()
 for(let b=0;b<2;b++){
  const start=Date.now()
  await env.launch('boot'+b)
  const ready=Date.now()-start
  const tabs=await env.page.locator('[data-tab-id]:visible').all()
  if(tabs.length!==6)throw Error('expected six tabs')
  for(const tab of tabs){
   await tab.click({position:{x:34,y:13},force:true,timeout:1500})
   await sleep(220)
  }
  const ps=await env.waitChangedPtys([],6,45000)
  const rows=[]
  for(const p of panes){
   const x=ps.find(t=>t.paneKey===p.paneKey)
   if(!x||!(await env.waitScreen(x.id,/for shortcuts|Ask Codex/i,30000)).matched)throw Error('no prompt '+p.paneKey)
  }
  const usable=Date.now()-env.launchedAt
  log(JSON.stringify({b,ready,usable}))
  for(let i=0;i<6;i+=2)await Promise.all([i,i+1].map(async j=>{
    const p=panes[j],x=ps.find(t=>t.paneKey===p.paneKey)
    const t=await env.doTurn(x.id,'C18_P'+j+'_T'+(3+b),[p.marker,p.moved.marker,...(b?['C18_P'+j+'_T3']:[])])
    rows.push({j,id:p.convId,...t,pass:t.hasAllOrigMarkers&&t.account===p.account&&t.earlierTurns===2+b&&t.resumeIds.includes(p.convId)})
  }))
  if(!(await env.stopGraceful()).graceful)throw Error('quit')
  boots.push({ready,usable,rows,records:env.inspectOrcaRecords()})
 }
 return {boots,pass:boots.every(b=>b.rows.every(r=>r.pass))}
 }finally{await env.cleanup()}
}

async function unreadable(variant='restart'){
 const root=path.join(QA_ROOT,'runs')
 const {seedA,dirA,tarA}=JSON.parse(fs.readFileSync(path.join(root,'c13-state.json')))
 fs.renameSync(dirA,dirA+'-removed-'+Date.now())
 execFileSync('tar',['-xf',variant==='mainclose'?path.join(root,'corrected.tar'):tarA,'-C',root])
 const env=new ExistingCaseEnv('c19-'+variant,dirA)
 const home=path.join(dirA,'userData/codex-accounts/fake-acct-b/home')
 const files=fs.readdirSync(path.join(home,'sessions'),{recursive:true}).filter(x=>x.endsWith(seedA.convId+'.jsonl'))
 if(files.length!==1)throw Error('Missing B copy')
 const file=path.join(home,'sessions',files[0]),dir=path.dirname(file),mode=fs.statSync(dir).mode&511
 const link=path.join(home,'sessions')
 if(!fs.lstatSync(link).isSymbolicLink())throw Error('expected shared sessions')
 execFileSync('python3',[path.join(HARNESS_DIR,'share.py'),env.userData])
 fs.renameSync(link,link+'.saved')
 fs.mkdirSync(dir,{recursive:true})
 try{
  await env.attachServersOnly()
  const before=env.codexInferences().length
  let refused,notices,records
  const tab=()=>env.page.locator('[data-tab-id="'+seedA.paneKey.split(':')[0]+'"]').first().click({position:{x:30,y:13},force:true,timeout:4000})
  const stages=[]
  const record=async stage=>{
   await sleep(3500)
   const tabs=await env.page.locator('[data-tab-id]:visible').evaluateAll(ns=>ns.map(n=>[n.dataset.tabId,n.dataset.active]))
   const ptys=(await env.ptys()).map(p=>[p.id,p.paneKey])
   const procs=env.listCodexProcs().map(p=>[p.pid,p.resumeId])
   stages.push({stage,tabs,ptys,procs,notices:await env.readNotices()})
   log(JSON.stringify(stages.at(-1)))
   return procs.some(p=>p[1]===seedA.convId)
  }
  try{
   fs.chmodSync(dir,0)
   fs.accessSync(path.join(link+'.saved',files[0]),fs.constants.R_OK)
   try{fs.lstatSync(file);throw Error('access was not blocked')}catch(e){if(e.code!=='EACCES')throw e}
   log('private EACCES, shared copy readable')
   await env.launch('no-access')
   await sleep(4000)
   notices=await env.readNotices()
   refused=/credentials|temporarily unavailable/i.test(JSON.stringify(notices))&&!env.listCodexProcs().length&&env.codexInferences().length===before
   if(variant==='restart'){
    if(!(await env.stopGraceful()).graceful)throw Error('failed stop')
   }else if(variant.endsWith('close')){
    await env.page.keyboard.press('Meta+t');await record('other');await tab();await record('denied')
   }
   records=env.inspectOrcaRecords()
  }finally{fs.chmodSync(dir,mode);fs.renameSync(link,link+'.blocked');fs.renameSync(link+'.saved',link)}
  if(variant!=='restart'){
   let live=await record('restored')
   if(!live&&variant==='tabs'){
    await env.page.keyboard.press('Meta+t');await record('other');await tab();live=await record('back')
   }else if(!live){
    await env.page.keyboard.press('Meta+w');await sleep(650)
    const confirm=env.page.getByRole('dialog').getByRole('button',{name:/^Close|^Kill|^Stop$|^Terminate/i}).first()
    if(await confirm.isVisible())await confirm.click({force:true})
    await record('closed');await env.page.keyboard.press('Meta+Shift+t');live=await record('reopened')
   }
   const p=stages.at(-1).ptys.find(p=>p[1]===seedA.paneKey)??stages.at(-1).ptys.at(-1)
   const result=live?await env.doTurn(p[0],'C19_TAB',[seedA.m1,seedA.m2]):null
   return {refused,notices,records,stages,result,pass:refused&&(live?result.account==='B'&&result.earlierTurns===2&&result.hasAllOrigMarkers:variant.endsWith('close')&&stages.at(-1).stage==='reopened'&&stages.at(-1).ptys.length>stages.at(-2).ptys.length)}
  }
  execFileSync('python3',[path.join(HARNESS_DIR,'share.py'),env.userData,'on'])
  await env.launch('recovered')
  const [w]=await env.wakeAfterStart(1)
  const result=await env.doTurn(w.id,'C19_T3',[seedA.m1,seedA.m2])
  const quit=await env.stopGraceful()
  return {refused,notices,records,result,id:seedA.convId,pass:quit.graceful&&refused&&JSON.stringify(records).includes(seedA.convId)&&result.account==='B'&&result.hasAllOrigMarkers&&result.earlierTurns===2&&result.resumeIds.includes(seedA.convId)}
 }finally{await env.cleanup()}
}
const RUNNERS = {
 '19':unreadable,'19-tabs':()=>unreadable('tabs'),'19-close':()=>unreadable('close'),'19-mainclose':()=>unreadable('mainclose'),
 '18-base':()=>six(true),'18':()=>six(false),
  '1':runCase1, '13-base':runCase13Base, '13-head':runCase13Head
}

async function main() {
  const keys = casesFilter ? [...casesFilter] : ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12']
  const results = {}
  for (const k of keys) {
    const fn = RUNNERS[k]
    if (!fn) {
      log(`Unknown case ${k}`)
      continue
    }
    try {
      const r = await fn()
      results[k] = r
      log(`[RESULT CASE ${k}] pass=${r.pass} ${JSON.stringify(r)}`)
      if (!r.pass) {
        log(`[ALERT CASE ${k}] FAILED — inspect before continuing!`)
      }
    } catch (err) {
      results[k] = { case: Number(k), pass: false, error: err?.stack || String(err) }
      log(`[ERROR CASE ${k}] ${err?.stack || err}`)
    }
    const outJson = path.join(OUT_DIR, `results-${keys.join('-')}.json`)
    fs.writeFileSync(outJson, JSON.stringify(results, null, 2))
  }
  const passed = Object.values(results).filter((r) => r.pass).length
  log(`=== SUMMARY: ${passed}/${Object.keys(results).length} passed ===`)
}

main().then(()=>process.exit(0)).catch((err) => {
  console.error(err)
  process.exitCode = 1
})
