#!/opt/homebrew/bin/node
import { spawnSync,spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const rawArgs = process.argv.slice(2)
const isTuiChild = rawArgs[0] === '--tui-child'
const parentPid = isTuiChild ? Number(rawArgs[1] || process.pid) : process.pid
const args = isTuiChild ? rawArgs.slice(2) : rawArgs

if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('1.5.30\n')
  process.exit(0)
}

function argValue(flag) {
  const eq = args.find((a) => a.startsWith(`${flag}=`))
  if (eq) return eq.slice(flag.length + 1)
  const idx = args.indexOf(flag)
  return idx !== -1 ? args[idx + 1] : undefined
}

const HOME = process.env.HOME || ''
const cliDir = join(HOME, '.gemini', 'antigravity-cli')
const tokenPath = join(cliDir, 'antigravity-oauth-token')
const scenarioPath = process.env.QA_AGY_SCENARIO || join(cliDir, 'qa-scenario.json')
const logPath = process.env.QA_AGY_LOG || join(cliDir, 'agy-events.jsonl')
const geminiDir = argValue('--gemini-dir') || join(HOME, '.gemini')
const appDataArg = argValue('--app-data-dir')
const appDataDir = appDataArg
  ? appDataArg.startsWith('/')
    ? appDataArg
    : resolve(geminiDir, appDataArg)
  : cliDir

if (![HOME,cliDir,tokenPath,scenarioPath,logPath,geminiDir,appDataDir].every(p=>resolve(p).startsWith(process.env.CHECK_ROOT+"/")) || process.env.AGY_ADC_AUTH) throw Error("unsafe standin path or ADC")
const runId = `agy-${parentPid}-${randomUUID().slice(0, 8)}`
let seq = 0

function readAccountFromToken() {
  try {
    if (!existsSync(tokenPath)) return 'none'
    const raw = JSON.parse(readFileSync(tokenPath, 'utf8'))
    const idToken = raw.id_token || raw.token?.id_token
    if (typeof idToken === 'string') {
      const parts = idToken.split('.')
      if (parts.length === 3) {
        const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
        if (typeof claims.sub === 'string' && claims.sub) return ({1001:'A',1002:'B',1003:'C'})[claims.sub]
      }
    }
    if (typeof raw.id_token_email === 'string') return raw.id_token_email.split('@')[0]
    return 'unknown'
  } catch {
    return 'error'
  }
}

function readScenario() {
  try {
    if (existsSync(scenarioPath)) {
      return JSON.parse(readFileSync(scenarioPath, 'utf8'))
    }
  } catch {}
  return {
    caseName: 'default',
    accounts: {}
  }
}

const startupAccount = readAccountFromToken()

function logEvent(event, extra = {}) {
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    const entry = {
      ts: new Date().toISOString(),
      ms: Date.now(),
      syntheticId: `${runId}#${++seq}`,
      pid: parentPid,
      account: startupAccount,
      diskAccount: readAccountFromToken(),
      event,
      ...extra
    }
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
  } catch {}
}

function getAccountCfg() {
  const sc = readScenario()
  const cfg = sc.accounts?.[startupAccount] || {
    models: [],
    defaultModel: 'gemini-4-neon',
    resumeMode: 'ok',
    optionWriteBehavior: 'ok'
  }
  return { scenario: sc, cfg }
}

function formatResetIn(cfg) {
  if (typeof cfg.quotaResetAtMs === 'number' && Number.isFinite(cfg.quotaResetAtMs)) {
    const diffSec = Math.max(60, Math.round((cfg.quotaResetAtMs - Date.now()) / 1000))
    const h = Math.floor(diffSec / 3600)
    const m = Math.floor((diffSec % 3600) / 60)
    const s = diffSec % 60
    return `${h}h${m}m${s}s`
  }
  return cfg.quotaResetIn || '4h0m0s'
}

logEvent('start', { tokenPath, forceFile:process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE==='1', args, isTuiChild, appDataDir, geminiDir, cwd: process.cwd(), paneKey: process.env.ORCA_PANE_KEY || null })
process.on('exit', (code) => logEvent('exit', { code }))
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    logEvent('signal', { signal: sig })
    process.exit(0)
  })
}

if (args[0] === 'usage' || args.includes('/usage')) {
  const { cfg } = getAccountCfg()
  const defRem = typeof cfg.usageRemainingFraction === 'number' ? cfg.usageRemainingFraction : 0.9
  const gem5h = typeof cfg.gemini5hRemaining === 'number' ? cfg.gemini5hRemaining : defRem
  const gemWk = typeof cfg.geminiWeeklyRemaining === 'number' ? cfg.geminiWeeklyRemaining : defRem
  const tp5h = typeof cfg.tp5hRemaining === 'number' ? cfg.tp5hRemaining : 0.9
  const tpWk = typeof cfg.tpWeeklyRemaining === 'number' ? cfg.tpWeeklyRemaining : 0.9
  const gemReset =
    cfg.geminiResetTime ||
    (typeof cfg.quotaResetAtMs === 'number' ? new Date(cfg.quotaResetAtMs).toISOString() : null) ||
    new Date(Date.now() + 4 * 3600 * 1000).toISOString()
  const tpReset = cfg.tpResetTime || new Date(Date.now() + 4 * 3600 * 1000).toISOString()
  logEvent('usage', { gem5h, gemWk, tp5h, tpWk, gemReset, tpReset })
  process.stdout.write(
    `${JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini',
              buckets: [
                {
                  id: 'gemini-5h',
                  name: '5h',
                  window: '5h',
                  remaining_fraction: gem5h,
                  reset_time: gemReset
                },
                {
                  id: 'gemini-weekly',
                  name: 'Weekly',
                  window: 'weekly',
                  remaining_fraction: gemWk,
                  reset_time: gemReset
                }
              ]
            },
            {
              name: 'Claude / GPT',
              buckets: [
                {
                  id: '3p-5h',
                  name: '5h',
                  window: '5h',
                  remaining_fraction: tp5h,
                  reset_time: tpReset
                },
                {
                  id: '3p-weekly',
                  name: 'Weekly',
                  window: 'weekly',
                  remaining_fraction: tpWk,
                  reset_time: tpReset
                }
              ]
            }
          ]
        }
      }
    })}\n`
  )
  process.exit(0)
}

if (args.includes('acp')) {
  process.exit(1)
} else {
  const resumeArg = argValue('--conversation') || argValue('--resume') || argValue('-r')
  const convId = resumeArg || randomUUID()
  const model = argValue('--model') || argValue('-model') || 'gemini-4-neon'
  const hooksJsonPath = join(HOME, '.gemini', 'config', 'hooks.json')
  const paneKey = process.env.ORCA_PANE_KEY || null
  const tuiTranscriptPath = join(cliDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')

  function appendTuiTranscript(userText) {
    try {
      mkdirSync(dirname(tuiTranscriptPath), { recursive: true })
      const entry = JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `<USER_REQUEST>\n${userText}\n</USER_REQUEST>`,
        created_at: new Date().toISOString()
      })
      appendFileSync(tuiTranscriptPath, `${entry}\n`)
      const presenceDir = join(cliDir, 'presence')
      mkdirSync(presenceDir, { recursive: true })
      writeFileSync(join(presenceDir, `${convId}.lock`), `${parentPid}\n`)
    } catch {}
  }

  function runAgyHook(eventName, payloadObj) {
    const results = []
    let hookCount = 0
    if (existsSync(hooksJsonPath)) {
      try {
        const cfg = JSON.parse(readFileSync(hooksJsonPath, 'utf8'))
        const payload = JSON.stringify({ transcript_path: tuiTranscriptPath, ...payloadObj })
        for (const bundle of Object.values(cfg || {})) {
          const entries = bundle?.[eventName]
          if (!Array.isArray(entries)) continue
          for (const h of entries) {
            if (h?.type === 'command' && typeof h.command === 'string' && h.command.trim()) {
              hookCount += 1
              const cmd = h.command.replace(/ORCA_HOOK_AGENT_PID="\$\{PPID:-\}"/g, `ORCA_HOOK_AGENT_PID="${parentPid}"`)
              const r = spawnSync('/bin/sh', ['-c', cmd], {
                input: payload,
                encoding: 'utf8',
                timeout: 5000,
                env: { ...process.env, ORCA_HOOK_AGENT_PID: String(parentPid) }
              })
              results.push({ status: r.status, stderr: (r.stderr || '').slice(0, 200) })
            }
          }
        }
      } catch (e) {
        results.push({ error: String(e) })
      }
    }
    logEvent('tui/hook', { eventName, convId, hookCount, results, paneKey })
  }

  logEvent('tui/start', { convId, resumed: Boolean(resumeArg), model, paneKey })
  process.stdout.write(`\x1b[?2004h\n────────────\n> \n────────────\n? for shortcuts\nAGY_TUI_READY account=${startupAccount} conv=${convId} resumed=${Boolean(resumeArg)}\n`)

  const initialPrompt = argValue('--prompt-interactive') || argValue('-i') || (resumeArg ? 'resumed' : 'ready')
  logEvent('initial',{convId,initialPrompt});appendTuiTranscript(initialPrompt)
  runAgyHook('PreInvocation', { conversation_id: convId, model, lastUserInput: initialPrompt })
  runAgyHook('Stop', { conversation_id: convId, model, fullyIdle: true, terminationReason: 'COMPLETE' })

  const rl = createInterface({ input: process.stdin,terminal:false })
  let turnNum = 0
  rl.on('line', (raw) => {
    const text = raw.replace(/\x1b\[200~|\x1b\[201~/g, '').trim()
    if (!text) return
    if(text==='TOOL'){const child=spawn('sleep',['160']);logEvent('tool',{pid:child.pid,convId});return}
    turnNum += 1
    const { cfg } = getAccountCfg()
    const hitLimit =
      cfg.tuiAlwaysQuotaLimit === true ||
      (cfg.tuiQuotaTrigger && text.includes(cfg.tuiQuotaTrigger)) ||
      text.includes('TRIGGER_LIMIT')
    logEvent('tui/prompt', { convId, resumed: Boolean(resumeArg), turn: turnNum, model, text: text.slice(0, 200), hitLimit, paneKey })

    runAgyHook('PreInvocation', { conversation_id: convId, model, lastUserInput: text })
    setTimeout(() => {
      if (hitLimit) {
        const resetSpec = formatResetIn(cfg)
        const errMsg = `Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ${resetSpec}.`
        logEvent('tui/quota_refusal', { convId, model, resetSpec, quotaResetAtMs: cfg.quotaResetAtMs ?? null, paneKey })
        process.stdout.write(`\n\u26a0 ${errMsg}\n`)
        runAgyHook('Stop', {
          conversation_id: convId,
          model,
          fullyIdle: true,
          terminationReason: 'ERROR',
          error: errMsg
        })
      } else {
        process.stdout.write(`TUI_REPLY account=${startupAccount} conv=${convId} text=${text}\n`)
        runAgyHook('Stop', {
          conversation_id: convId,
          model,
          fullyIdle: true,
          terminationReason: 'COMPLETE'
        })
      }
    }, 300)
  })
  rl.on('close', () => {
    logEvent('tui/stdin_close', { convId, paneKey })
    process.exit(0)
  })
}

