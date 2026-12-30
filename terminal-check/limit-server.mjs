#!/usr/bin/env node
import http from 'node:http'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const [portArg, flagPath, logPath] = process.argv.slice(2)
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
  const parts = String(token || '').split('.')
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
  if (s.includes('fake-acct-a') || s.includes('acct_fake_a') || s.includes('alpha.demo')) return 'A'
  if (s.includes('fake-acct-b') || s.includes('acct_fake_b') || s.includes('beta.demo')) return 'B'
  if (s.includes('fake-acct-c') || s.includes('acct_fake_c') || s.includes('gamma.demo')) return 'C'
  if (
    s.includes('acct_fake_system') ||
    s.includes('system.demo') ||
    s.includes('user_fake_system') ||
    (!s.includes('codex-accounts') && /(?:^|\/)\.codex\/?$/.test(s))
  ) {
    return 'System'
  }
  return null
}

function identifyAccount(req) {
  const codexHome = req.headers['x-qa-codex-home']
  const ch = Array.isArray(codexHome) ? codexHome[0] : codexHome
  const fromHome = classifyTag(ch)
  if (fromHome) return fromHome

  const chatgptAcct = req.headers['chatgpt-account-id']
  const fromHeader = classifyTag(Array.isArray(chatgptAcct) ? chatgptAcct[0] : chatgptAcct)
  if (fromHeader) return fromHeader

  const auth = req.headers.authorization
  const authStr = Array.isArray(auth) ? auth[0] : auth
  const bearer = authStr ? authStr.replace(/^Bearer\s+/i, '').trim() : ''
  const jwt = decodeJwtPayload(bearer)
  if (jwt) {
    const authClaim = jwt['https://api.openai.com/auth'] ?? {}
    for (const candidate of [authClaim.chatgpt_account_id, jwt.email, jwt.sub]) {
      const tag = classifyTag(candidate)
      if (tag) return tag
    }
  }
  return 'unknown'
}

function compactText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(-1200)
}

function extractCodexAllUsers(parsed) {
  if (!parsed) return []
  const inp = parsed.input
  if (typeof inp === 'string') {
    const c = compactText(inp)
    return c ? [c] : []
  }
  if (!Array.isArray(inp)) return []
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
      !t.startsWith('<INSTRUCTIONS>') &&
      !t.startsWith('# AGENTS.md')
  )
  return (nonWrapper.length > 0 ? nonWrapper : texts).map(compactText)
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
      { type: 'response.output_text.delta', item_id: mid, output_index: 0, content_index: 0, delta: text }
    ],
    [
      'response.output_text.done',
      { type: 'response.output_text.done', item_id: mid, output_index: 0, content_index: 0, text }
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
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const urlPath = (req.url || '/').split('?')[0]
    let parsed = null
    if (rawBody) {
      try { parsed = JSON.parse(rawBody) } catch {}
    }
    const account = identifyAccount(req)
    const codexHomeHeader = req.headers['x-qa-codex-home']
    const codexHome = Array.isArray(codexHomeHeader) ? codexHomeHeader[0] : (codexHomeHeader || null)

    if (req.method === 'POST' && urlPath.endsWith('/responses')) {
      const allUserTexts = extractCodexAllUsers(parsed)
      const lastUser = allUserTexts.length > 0 ? allUserTexts[allUserTexts.length - 1] : ''
      const userTurnCount = allUserTexts.length
      const earlierTurns = Math.max(0, userTurnCount - 1)
      const replyText = `Mock Codex reply from account ${account}.`
      logEntry({
        provider: 'codex',
        method: req.method,
        url: urlPath,
        account,
        codexHome,
        status: 200,
        lastUser,
        userTurnCount,
        earlierTurns,
        allUserTexts
      })
      writeCodexSse(res, replyText)
      return
    }

    if (req.method === 'GET' && (urlPath.includes('/wham/usage') || urlPath.endsWith('/usage'))) {
      logEntry({ provider: 'codex', method: req.method, url: urlPath, account, status: 200 })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          plan_type: 'plus',
          rate_limit: {
            primary_window: {
              used_percent: 5,
              limit_window_seconds: 18000,
              reset_at: BASE_RESET_AT + 18000,
              reset_after_seconds: 18000
            },
            secondary_window: {
              used_percent: 5,
              limit_window_seconds: 604800,
              reset_at: BASE_RESET_AT + 86400,
              reset_after_seconds: 86400
            }
          }
        })
      )
      return
    }

    if (req.method === 'GET' && /\/accounts\/check\b/.test(urlPath)) {
      const acctId =
        req.headers['chatgpt-account-id'] ||
        (account === 'C'
          ? 'acct_fake_c'
          : account === 'B'
            ? 'acct_fake_b'
            : account === 'System'
              ? 'acct_fake_system'
              : 'acct_fake_a')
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
      logEntry({ provider: 'codex', method: req.method, url: urlPath, account, status: 200 })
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

    logEntry({ provider: 'other', method: req.method, url: urlPath, account, status: 404 })
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found', path: urlPath }))
  })
})

server.listen(port, '127.0.0.1', () => {
  logEntry({ event: 'listening', port })
})
