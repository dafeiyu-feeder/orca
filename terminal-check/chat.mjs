#!/opt/homebrew/bin/node
import { spawnSync } from 'node:child_process'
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
const root=process.env.FIXTURE_ROOT
const scenarioPath=join(root,'scenario')
const logPath=join(root,'events')
const geminiDir = argValue('--gemini-dir') || join(HOME, '.gemini')
const appDataArg = argValue('--app-data-dir')
const appDataDir = appDataArg
  ? appDataArg.startsWith('/')
    ? appDataArg
    : resolve(geminiDir, appDataArg)
  : cliDir

const runId = `agy-${parentPid}-${randomUUID().slice(0, 8)}`
let seq = 0

function readAccountFromToken(){
 try{
 const value=readLogin()
 return value.id_token_email.split('@')[0]
 }catch{return 'none'}
}
function readLogin(){
 if(process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE==='1'&&existsSync(tokenPath))return JSON.parse(readFileSync(tokenPath))
 const r=spawnSync('/usr/bin/security',['find-generic-password','-s','gemini','-a','antigravity','-w'],{encoding:'utf8'})
 return JSON.parse(Buffer.from(r.stdout.trim().replace(/^go-keyring-base64:/,''),'base64'))
}
function publish(login){
 const encoded='go-keyring-base64:'+Buffer.from(JSON.stringify(login)).toString('base64')
 const r=spawnSync('/usr/bin/security',['-i'],{input:'add-generic-password -U -s gemini -a antigravity -w '+encoded+'\n',stdio:['pipe','ignore','ignore']})
 if(r.status!==0)process.exit(61)
}
if(args.includes('renew')){
 const l=readLogin()
 if(l.id_token_email!=='A@example.invalid')process.exit(62)
 l.token.refresh_token='renewed-fixture'
 publish(l)
 process.exit(0)
}
if(args.includes('refuse')){
 const l=readLogin()
 if(l.id_token_email!=='A@example.invalid')process.exit(62)
 writeFileSync(join(root,'waiting'),'')
 const until=Date.now()+3000
 while(Date.now()<until){if(readAccountFromToken()==='B'){publish(l);process.exit(0)}}
 process.exit(63)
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

const MODEL_NAMES = {
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-3-flash': 'Gemini 3 Flash',
  'claude-sonnet-4-6': 'Claude Sonnet 4.6',
  'gpt-5.2': 'GPT 5.2'
}

const DEFAULT_MODELS = ['gemini-4-neon', 'gemini-3-flash', 'claude-sonnet-4-6', 'gpt-5.2']

function quotaGroupOf(model) {
  const id = String(model || '').trim()
  if (/^(?:google\/)?(?:gemini|gemma)-|^tab_/i.test(id)) return 'gemini'
  if (/^(?:anthropic\/|openai\/)?(?:claude-|gpt-|o[134](?:-|$))/i.test(id)) return '3p'
  return 'all'
}

function getAccountCfg() {
  const sc = readScenario()
  const cfg = sc.accounts?.[startupAccount] || {
    models: DEFAULT_MODELS,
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

function makeModelPayload(availableIds, currentId) {
  const availableModels = availableIds.map((id) => ({
    modelId: id,
    name: MODEL_NAMES[id] || id
  }))
  const configOptions = [
    {
      id: 'mode',
      category: 'mode',
      name: 'Permission mode',
      type: 'select',
      currentValue: 'default',
      options: [{ value: 'default', name: 'Default' }]
    },
    {
      id: 'model',
      category: 'model',
      name: 'Model',
      type: 'select',
      currentValue: currentId,
      options: availableIds.map((id) => ({ value: id, name: MODEL_NAMES[id] || id }))
    }
  ]
  return {
    models: { availableModels, currentModelId: currentId },
    configOptions
  }
}

const sessions = new Map()

function readTranscriptContext(sessionId, needle) {
  for (const dir of [appDataDir, cliDir]) {
    const p = join(dir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')
    if (existsSync(p)) {
      try {
        const text = readFileSync(p, 'utf8')
        const lines = text.trim().split('\n').filter(Boolean)
        return {
          exists: true,
          stepCount: lines.length,
          hasNeedle: needle ? text.includes(needle) : false
        }
      } catch {}
    }
  }
  return { exists: false, stepCount: 0, hasNeedle: false }
}

function writeTranscriptTurn(sessionId, userText, assistantText, model) {
  const state = sessions.get(sessionId) || { stepIndex: 0 }
  const userStep = state.stepIndex++
  const modelStep = state.stepIndex++
  const nowIso = new Date().toISOString()
  const lines = [
    JSON.stringify({
      step_index: userStep,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: `<USER_REQUEST>\n${userText}\n</USER_REQUEST>`,
      created_at: nowIso
    }),
    JSON.stringify({
      step_index: modelStep,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      content: assistantText,
      model,
      created_at: nowIso
    })
  ]
  const dirs = new Set([appDataDir, cliDir])
  for (const dir of dirs) {
    try {
      const logsDir = join(dir, 'brain', sessionId, '.system_generated', 'logs')
      mkdirSync(logsDir, { recursive: true })
      appendFileSync(join(logsDir, 'transcript.jsonl'), `${lines.join('\n')}\n`)
      const convDir = join(dir, 'conversations')
      mkdirSync(convDir, { recursive: true })
      const dbPath = join(convDir, `${sessionId}.db`)
      if (!existsSync(dbPath)) writeFileSync(dbPath, '')
    } catch {}
  }
}

function send(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}
function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}
function fail(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } })
}
function notify(method, params) {
  send({ jsonrpc: '2.0', method, params })
}
function extractPromptText(params) {
  const prompt = params?.prompt
  if (typeof prompt === 'string') return prompt
  if (Array.isArray(prompt)) {
    return prompt
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

logEvent('start')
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
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  createInterface({ input: process.stdin }).on('line', async (raw) => {
    const line = raw.trim()
    if (!line) return
    let frame
    try {
      frame = JSON.parse(line)
    } catch {
      return
    }
    const { id, method, params } = frame
    if (!method) return
    const { scenario, cfg } = getAccountCfg()

    if (method === 'initialize') {
      logEvent('initialize', { caseName: scenario.caseName })
      reply(id, {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, list: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } }
        }
      })
      return
    }
    if (method === 'session/list') {
      logEvent('session/list', { caseName: scenario.caseName })
      reply(id, { sessions: [] })
      return
    }
    if (method === 'session/new') {
      const sessionId = `syn-${startupAccount}-${randomUUID().slice(0, 8)}`
      const models = cfg.models || DEFAULT_MODELS
      const current = cfg.defaultModel || models[0]
      sessions.set(sessionId, { model: current, stepIndex: 0, turns: 0 })
      const payload = makeModelPayload(models, current)
      logEvent('session/new', { caseName: scenario.caseName, sessionId, availableModels: models, currentModelId: current })
      reply(id, { sessionId, ...payload })
      return
    }
    if (method === 'session/resume' || method === 'session/load') {
      const sessionId = params?.sessionId || `syn-${startupAccount}-${randomUUID().slice(0, 8)}`
      if (cfg.resumeMode === 'not_found') {
        logEvent(method, { caseName: scenario.caseName, sessionId, result: 'not_found' })
        fail(id, -32002, 'Session not found')
        return
      }
      const models = cfg.models || DEFAULT_MODELS
      const current = cfg.defaultModel || models[0]
      if (!sessions.has(sessionId)) {
        sessions.set(sessionId, { model: current, stepIndex: 0, turns: 0 })
      } else {
        sessions.get(sessionId).model = current
      }
      const payload = makeModelPayload(models, current)
      logEvent(method, { caseName: scenario.caseName, sessionId, availableModels: models, currentModelId: current })
      reply(id, payload)
      return
    }
    if (method === 'session/set_model' || method === 'session/set_config_option') {
      const sessionId = params?.sessionId
      const configId = method === 'session/set_config_option' ? params?.configId : 'model'
      const value = method === 'session/set_config_option' ? params?.value : params?.modelId
      logEvent(method, { caseName: scenario.caseName, sessionId, configId, value })
      const state = sessions.get(sessionId)
      if (state && configId === 'model' && value) {
        state.model = value
      }
      const models = cfg.models || DEFAULT_MODELS
      const current = state?.model || value || cfg.defaultModel || models[0]
      const payload = makeModelPayload(models, current)
      if (method === 'session/set_config_option') {
        reply(id, { configOptions: payload.configOptions })
      } else {
        reply(id, {})
      }
      return
    }
    if (method === 'session/prompt') {
      const sessionId = params?.sessionId
      const state = sessions.get(sessionId) || { model: cfg.defaultModel || 'gemini-4-neon', stepIndex: 0, turns: 0 }
      state.turns += 1
      sessions.set(sessionId, state)
      const promptText = extractPromptText(params)
      const modelGroup = quotaGroupOf(state.model)
      const groupAllowed = !cfg.quotaOnlyGroup || cfg.quotaOnlyGroup === modelGroup
      const triggerPattern = cfg.quotaTrigger || ''
      const hitLimit =
        groupAllowed &&
        (cfg.alwaysQuotaLimit === true ||
          (triggerPattern && promptText.includes(triggerPattern)) ||
          (typeof cfg.quotaLimitOnTurn === 'number' && state.turns >= cfg.quotaLimitOnTurn))

      const contextNeedle = scenario.contextNeedle || 'CTX-MARKER-'
      const tx = readTranscriptContext(sessionId, contextNeedle)
      if (tx.stepCount > state.stepIndex) {
        state.stepIndex = tx.stepCount
      }
      const hasPriorContext = promptText.includes(contextNeedle) || tx.hasNeedle
      logEvent('session/prompt', {
        caseName: scenario.caseName,
        sessionId,
        model: state.model,
        modelGroup,
        turn: state.turns,
        hitLimit,
        hasPriorContext,
        transcriptExists: tx.exists,
        promptLen: promptText.length,
        
      })

      if (hitLimit) {
        if (cfg.quotaDelayMs > 0) await sleep(cfg.quotaDelayMs)
        const resetSpec = formatResetIn(cfg)
        if (scenario.caseName === "case2b-worker") writeTranscriptTurn(sessionId,promptText,"Quota refused",state.model)
        const notice = `\n\u26a0 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ${resetSpec}.\n`
        logEvent('session/quota_refusal', { sessionId, model: state.model, modelGroup, resetSpec, quotaResetAtMs: cfg.quotaResetAtMs ?? null })
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `step-${state.stepIndex + 1}`,
            content: { type: 'text', text: notice }
          }
        })
        reply(id, { stopReason: 'end_turn' })
        return
      }

      const replyText = `Standin reply from account ${startupAccount} on ${state.model} (session ${sessionId}, priorContext=${hasPriorContext}).`
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: `step-${state.stepIndex + 1}`,
          content: { type: 'text', text: replyText }
        }
      })
      writeTranscriptTurn(sessionId, promptText, replyText, state.model)
      reply(id, { stopReason: 'end_turn' })
      return
    }
    if (method === 'session/cancel' || method === 'session/close') {
      logEvent(method, { sessionId: params?.sessionId })
      if (id !== undefined) reply(id, {})
      return
    }
    logEvent('unknown_method', { method })
    if (id !== undefined) fail(id, -32601, `Method not found: ${method}`)
  })
  process.stdin.on('end', () => {
    logEvent('stdin_end')
    process.exit(0)
  })
}
