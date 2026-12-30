#!/usr/bin/env node
import http from 'node:http'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'

const [portArg, flagPath, logPath, unauthFlagPath] = process.argv.slice(2)
if (!portArg || !flagPath || !logPath) {
  console.error('Usage: node limit-server.mjs <port> <flagPath> <logPath>')
  process.exit(2)
}
const port = Number(portArg)
const BASE_RESET_AT = Math.floor(Date.now() / 1000) + 3600

function logEntry(entry) {
  appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`)
}

function decodeJwtPayload(token) {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

function classifyTag(raw) {
  if (!raw || typeof raw !== 'string') return null
  const s = raw.toLowerCase()
  if (
    s.includes('fake-acct-a') ||
    s.includes('acct_fake_a') ||
    s.includes('qa-fake-oauth-a') ||
    s.includes('qa-claude-a') ||
    s.includes('qa-codex-a') ||
    s.includes('fake-a@') ||
    s.endsWith('-a') ||
    s.endsWith('_a')
  ) {
    return 'A'
  }
  if (
    s.includes('fake-acct-b') ||
    s.includes('acct_fake_b') ||
    s.includes('qa-fake-oauth-b') ||
    s.includes('qa-claude-b') ||
    s.includes('qa-codex-b') ||
    s.includes('fake-b@') ||
    s.endsWith('-b') ||
    s.endsWith('_b')
  ) {
    return 'B'
  }
  if (
    s.includes('fake-acct-c') ||
    s.includes('acct_fake_c') ||
    s.includes('qa-fake-oauth-c') ||
    s.includes('qa-claude-c') ||
    s.includes('qa-codex-c') ||
    s.includes('fake-c@') ||
    s.endsWith('-c') ||
    s.endsWith('_c')
  ) {
    return 'C'
  }
  return null
}

function limitedAccountsFromFlag() {
  return readAccountSet(flagPath)
}

function unauthAccountsFromFlag() {
  return readAccountSet(unauthFlagPath)
}

function readAccountSet(filePath) {
  if (!filePath || !existsSync(filePath)) return new Set()
  let raw = ''
  try {
    raw = readFileSync(filePath, 'utf8').trim().toUpperCase()
  } catch {
    raw = ''
  }
  if (!raw || raw === '1' || raw === 'TRUE') return new Set(['A'])
  const parts = raw
    .split(/[,\s]+/)
    .map((p) => p.trim())
    .filter((p) => p === 'A' || p === 'B' || p === 'C')
  return parts.length > 0 ? new Set(parts) : new Set(['A'])
}

function identifyAccount(req) {
  const codexHome = req.headers['x-qa-codex-home']
  const fromCodexHome = classifyTag(Array.isArray(codexHome) ? codexHome[0] : codexHome)
  if (fromCodexHome) return fromCodexHome

  const chatgptAcct = req.headers['chatgpt-account-id']
  const fromHeader = classifyTag(Array.isArray(chatgptAcct) ? chatgptAcct[0] : chatgptAcct)
  if (fromHeader) return fromHeader

  const auth = req.headers.authorization
  const authStr = Array.isArray(auth) ? auth[0] : auth
  const bearer = authStr ? authStr.replace(/^Bearer\s+/i, '').trim() : ''
  const fromBearer = classifyTag(bearer)
  if (fromBearer) return fromBearer

  const jwt = decodeJwtPayload(bearer)
  if (jwt) {
    const authClaim = jwt['https://api.openai.com/auth'] ?? {}
    for (const candidate of [authClaim.chatgpt_account_id, jwt.email, jwt.sub]) {
      const tag = classifyTag(candidate)
      if (tag) return tag
    }
  }

  const apiKey = req.headers['x-api-key']
  const fromKey = classifyTag(Array.isArray(apiKey) ? apiKey[0] : apiKey)
  if (fromKey) return fromKey

  return 'unknown'
}

function compactText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 300)
}

function extractClaudeLastUser(parsed) {
  if (!parsed || !Array.isArray(parsed.messages)) return ''
  for (let i = parsed.messages.length - 1; i >= 0; i -= 1) {
    const msg = parsed.messages[i]
    if (!msg || msg.role !== 'user') continue
    if (typeof msg.content === 'string') {
      const cleaned = compactText(msg.content)
      if (cleaned) return cleaned
    } else if (Array.isArray(msg.content)) {
      const texts = msg.content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text.trim())
        .filter(Boolean)
      const nonReminder = texts.filter((t) => !t.startsWith('<system-reminder>'))
      const chosen = nonReminder.length > 0 ? nonReminder[nonReminder.length - 1] : texts[texts.length - 1]
      if (chosen) return compactText(chosen)
    }
  }
  return ''
}

function extractCodexLastUser(parsed) {
  if (!parsed) return ''
  const inp = parsed.input
  if (typeof inp === 'string') return compactText(inp)
  if (!Array.isArray(inp)) return ''
  const texts = []
  for (const item of inp) {
    if (!item || item.role !== 'user') continue
    if (typeof item.content === 'string') {
      const t = item.content.trim()
      if (t) texts.push(t)
    } else if (Array.isArray(item.content)) {
      const parts = item.content
        .filter((c) => c && typeof c.text === 'string')
        .map((c) => c.text.trim())
        .filter(Boolean)
      if (parts.length > 0) texts.push(parts.join(' '))
    }
  }
  const nonWrapper = texts.filter(
    (t) =>
      !t.startsWith('<environment_context>') &&
      !t.startsWith('<permissions instructions>') &&
      !t.startsWith('# AGENTS.md')
  )
  const chosen = nonWrapper.length > 0 ? nonWrapper[nonWrapper.length - 1] : texts[texts.length - 1]
  return chosen ? compactText(chosen) : ''
}

function writeClaudeSse(res, model, text, resetAt) {
  const msgId = `msg_mock_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`
  const events = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: msgId,
          type: 'message',
          role: 'assistant',
          model: model || 'claude-sonnet-4-6',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 12, output_tokens: 1 }
        }
      }
    ],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 8 }
      }
    ],
    ['message_stop', { type: 'message_stop' }]
  ]
  const body = events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('')
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'anthropic-ratelimit-unified-status': 'allowed',
    'anthropic-ratelimit-unified-reset': String(resetAt),
    'anthropic-ratelimit-unified-5h-status': 'allowed',
    'anthropic-ratelimit-unified-5h-reset': String(resetAt),
    'anthropic-ratelimit-unified-5h-utilization': '0.05'
  })
  res.end(body)
}

function writeCodexSse(res, text) {
  const rid = `resp_mock_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`
  const mid = `msg_${rid}`
  const events = [
    ['response.created', { type: 'response.created', response: { id: rid, status: 'in_progress' } }],
    [
      'response.output_item.added',
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: mid, type: 'message', role: 'assistant', status: 'in_progress', content: [] }
      }
    ],
    [
      'response.content_part.added',
      {
        type: 'response.content_part.added',
        item_id: mid,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '' }
      }
    ],
    [
      'response.output_text.delta',
      {
        type: 'response.output_text.delta',
        item_id: mid,
        output_index: 0,
        content_index: 0,
        delta: text
      }
    ],
    [
      'response.output_text.done',
      {
        type: 'response.output_text.done',
        item_id: mid,
        output_index: 0,
        content_index: 0,
        text
      }
    ],
    [
      'response.content_part.done',
      {
        type: 'response.content_part.done',
        item_id: mid,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text }
      }
    ],
    [
      'response.output_item.done',
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          id: mid,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text }]
        }
      }
    ],
    [
      'response.completed',
      {
        type: 'response.completed',
        response: {
          id: rid,
          status: 'completed',
          output: [
            {
              id: mid,
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text }]
            }
          ],
          usage: {
            input_tokens: 12,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 8,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 20
          }
        }
      }
    ]
  ]
  const body = events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('')
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'content-length': String(Buffer.byteLength(body))
  })
  res.end(body)
}

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', async () => {
    const rawBody = Buffer.concat(chunks).toString('utf8')
    let parsed = null
    if (rawBody) {
      try {
        parsed = JSON.parse(rawBody)
      } catch {
        parsed = null
      }
    }
    const urlPath = (req.url || '/').split('?')[0]
    const account = identifyAccount(req)
    if(account==='B' && req.method==='GET' && existsSync(flagPath+'.wait')){logEntry({event:'holding',url:urlPath}); for(let i=0;i<170&&existsSync(flagPath+'.wait');i++)await new Promise(r=>setTimeout(r,50))}
    const limitedSet = limitedAccountsFromFlag()
    const unauthSet = unauthAccountsFromFlag()
    const shouldLimit = limitedSet.has(account)
    const shouldUnauth = unauthSet.has(account)
    const hasMarker = rawBody.includes('SEED_CC_CLAUDE_881') || rawBody.includes('SEED_CC_CODEX_881')
    const resetAt = BASE_RESET_AT
    const usageResetAt = shouldLimit ? BASE_RESET_AT : BASE_RESET_AT + 18000

    if (req.method === 'POST' && urlPath.endsWith('/v1/messages/count_tokens')) {
      logEntry({ provider: 'claude', method: req.method, url: urlPath, account, status: 200, limited: false, lastUser: '' })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ input_tokens: 12 }))
      return
    }

    if (req.method === 'POST' && urlPath.includes('/v1/messages')) {
      const lastUser = extractClaudeLastUser(parsed)
      const delayMatch = /\[QA_DELAY_MS=(\d+)\]/.exec(lastUser)
      const delayMs = delayMatch ? Math.min(Number(delayMatch[1]), 15000) : 0
      const finishClaude = () => {
        if (shouldUnauth) {
          logEntry({ provider: 'claude', method: req.method, url: urlPath, account, status: 401, limited: false, unauth: true, hasMarker, lastUser })
          res.writeHead(401, {
            'content-type': 'application/json',
            'x-should-retry': 'false'
          })
          res.end(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'authentication_error',
                message: 'OAuth token has expired. Please run /login to sign in again.'
              }
            })
          )
          return
        }
        if (shouldLimit) {
          logEntry({ provider: 'claude', method: req.method, url: urlPath, account, status: 429, limited: true, hasMarker, lastUser })
          res.writeHead(429, {
            'content-type': 'application/json',
            'anthropic-ratelimit-unified-status': 'rejected',
            'anthropic-ratelimit-unified-representative-claim': 'five_hour',
            'anthropic-ratelimit-unified-reset': String(resetAt),
            'anthropic-ratelimit-unified-5h-status': 'rejected',
            'anthropic-ratelimit-unified-5h-reset': String(resetAt),
            'anthropic-ratelimit-unified-5h-utilization': '1.0',
            'anthropic-ratelimit-unified-overage-status': 'rejected',
            'anthropic-ratelimit-unified-overage-disabled-reason': 'org_level_disabled',
            'x-should-retry': 'false'
          })
          res.end(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'rate_limit_error',
                message: "This request would exceed your account's rate limit."
              }
            })
          )
          return
        }
        const replyText = `Mock Claude reply from account ${account}.`
        logEntry({ provider: 'claude', method: req.method, url: urlPath, account, status: 200, limited: false, hasMarker, lastUser })
        if (parsed && parsed.stream === false) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              id: `msg_mock_${Date.now()}`,
              type: 'message',
              role: 'assistant',
              model: parsed.model || 'claude-sonnet-4-6',
              content: [{ type: 'text', text: replyText }],
              stop_reason: 'end_turn',
              stop_sequence: null,
              usage: { input_tokens: 12, output_tokens: 8 }
            })
          )
          return
        }
        writeClaudeSse(res, parsed?.model, replyText, resetAt)
      }
      if (delayMs > 0) {
        logEntry({ event: 'delay_start', provider: 'claude', account, delayMs, lastUser })
        setTimeout(finishClaude, delayMs)
        return
      }
      finishClaude()
      return
    }

    if (req.method === 'POST' && urlPath.endsWith('/responses')) {
      const lastUser = extractCodexLastUser(parsed)
      const delayMatch = /\[QA_DELAY_MS=(\d+)\]/.exec(lastUser)
      const delayMs = delayMatch ? Math.min(Number(delayMatch[1]), 15000) : 0
      const finishCodex = () => {
        if (shouldUnauth) {
          logEntry({ provider: 'codex', method: req.method, url: urlPath, account, status: 401, limited: false, unauth: true, hasMarker, lastUser })
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              error: {
                type: 'invalid_request_error',
                code: 'token_expired',
                message: 'Your authentication token has expired. Please sign in again.'
              }
            })
          )
          return
        }
        if (shouldLimit) {
          logEntry({ provider: 'codex', method: req.method, url: urlPath, account, status: 429, limited: true, hasMarker, lastUser })
          res.writeHead(429, {
            'content-type': 'application/json',
            'x-codex-primary-used-percent': '100',
            'x-codex-primary-window-minutes': '300',
            'x-codex-primary-reset-at': String(resetAt),
            'x-codex-secondary-used-percent': '5',
            'x-codex-secondary-window-minutes': '10080'
          })
          res.end(
            JSON.stringify({
              error: {
                type: 'usage_limit_reached',
                message: 'The usage limit has been reached',
                plan_type: 'plus',
                resets_at: resetAt,
                resets_in_seconds: 3600
              }
            })
          )
          return
        }
        const replyText = `Mock Codex reply from account ${account}.`
        logEntry({ provider: 'codex', method: req.method, url: urlPath, account, status: 200, limited: false, hasMarker, lastUser })
        writeCodexSse(res, replyText)
      }
      if (delayMs > 0) {
        logEntry({ event: 'delay_start', provider: 'codex', account, delayMs, lastUser })
        setTimeout(finishCodex, delayMs)
        return
      }
      finishCodex()
      return
    }

    if (req.method === 'GET' && (urlPath.includes('/wham/usage') || urlPath.endsWith('/usage'))) {
      const isClaudeUsage = urlPath.includes('/api/oauth/usage')
      logEntry({
        provider: isClaudeUsage ? 'claude' : 'codex',
        method: req.method,
        url: urlPath,
        account,
        status: 200,
        limited: shouldLimit,
        lastUser: ''
      })
      if (isClaudeUsage) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            five_hour: { utilization: shouldLimit ? 100 : 5, resets_at: new Date(usageResetAt * 1000).toISOString() },
            seven_day: { utilization: 5, resets_at: new Date((usageResetAt + 86400) * 1000).toISOString() }
          })
        )
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          plan_type: 'plus',
          rate_limit: {
            primary_window: {
              used_percent: shouldLimit ? 100 : 5,
              limit_window_seconds: 18000,
              reset_at: usageResetAt,
              reset_after_seconds: shouldLimit ? 3600 : 21600
            },
            secondary_window: {
              used_percent: 5,
              limit_window_seconds: 604800,
              reset_at: usageResetAt + 86400,
              reset_after_seconds: 86400
            }
          }
        })
      )
      return
    }

    if (req.method === 'GET' && /\/accounts\/check\b/.test(urlPath)) {
      const acctId = req.headers['chatgpt-account-id'] || (account === 'B' ? 'acct_fake_b' : 'acct_fake_a')
      const origin = `http://127.0.0.1:${port}`
      const entry = {
        account_id: acctId,
        id: acctId,
        name: null,
        structure: 'personal',
        plan_type: 'plus',
        is_deactivated: false,
        can_access_with_session: true,
        is_fedramp_compliant_workspace: false,
        workspace_backend_origin: origin
      }
      logEntry({ provider: 'codex', method: req.method, url: urlPath, account, status: 200, limited: false, lastUser: '' })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          accounts: { [acctId]: { ...entry, account: entry, features: [], entitlement: {} } },
          workspace_backend_origin: origin,
          account_ordering: [acctId]
        })
      )
      return
    }

    if (urlPath.includes('/event_logging') || urlPath.includes('/telemetry')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
      return
    }

    logEntry({ provider: 'other', method: req.method, url: urlPath, account, status: 404, limited: false, lastUser: '' })
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found', path: urlPath }))
  })
})

server.listen(port, '127.0.0.1', () => {
  logEntry({ event: 'listening', port, flagPath })
})
