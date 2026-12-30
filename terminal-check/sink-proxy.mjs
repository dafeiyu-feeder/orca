#!/usr/bin/env node
import http from 'node:http'
import tls from 'node:tls'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const [portArg, logPath, mockPortArg, certDir] = process.argv.slice(2)
if (!portArg || !logPath) {
  console.error('Usage: node sink-proxy.mjs <port> <logPath> [mockPort] [certDir]')
  process.exit(2)
}
const port = Number(portArg)
const mockPort = mockPortArg ? Number(mockPortArg) : 0

function log(line) {
  appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`)
}

let tlsCtx = null
if (mockPort > 0 && certDir) {
  const keyPath = join(certDir, 'usage-proxy.key')
  const certPath = join(certDir, 'usage-proxy.crt')
  if (existsSync(keyPath) && existsSync(certPath)) {
    tlsCtx = tls.createSecureContext({
      key: readFileSync(keyPath),
      cert: readFileSync(certPath)
    })
  }
}

const ALLOWED_GET_RELAY = new Map([
  ['chatgpt.com', '/backend-api/wham/usage']
])

function createRelayHttpServer(targetHost) {
  return http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0]
    const allowedPath = ALLOWED_GET_RELAY.get(targetHost)
    if (req.method !== 'GET' || urlPath !== allowedPath) {
      log(`BLOCKED_HTTPS ${targetHost} ${req.method} ${urlPath}`)
      res.writeHead(503, { 'content-type': 'text/plain', connection: 'close' })
      res.end('QA sink proxy blocked external HTTPS request\n')
      return
    }
    log(`LOCAL_USAGE_RELAY ${targetHost} ${req.method} ${urlPath}`)
    const fwdHeaders = {}
    for (const h of ['authorization', 'chatgpt-account-id', 'accept', 'user-agent']) {
      if (req.headers[h]) fwdHeaders[h] = req.headers[h]
    }
    const upstream = http.request(
      {
        hostname: '127.0.0.1',
        port: mockPort,
        path: req.url,
        method: 'GET',
        headers: fwdHeaders
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers)
        upRes.pipe(res)
      }
    )
    upstream.on('error', (err) => {
      log(`LOCAL_USAGE_RELAY_ERR ${targetHost} ${err.message}`)
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain', connection: 'close' })
      res.end(`Local relay error: ${err.message}\n`)
    })
    upstream.end()
  })
}

const relayServers = new Map()
for (const host of ALLOWED_GET_RELAY.keys()) {
  relayServers.set(host, createRelayHttpServer(host))
}

const server = http.createServer((req, res) => {
  log(`HTTP ${req.method} ${(req.url || '').split('?')[0]}`)
  res.writeHead(503, { 'content-type': 'text/plain', connection: 'close' })
  res.end('QA sink proxy blocked external request\n')
})

server.on('connect', (req, socket, head) => {
  const target = String(req.url || '')
  const [host, portStr] = target.split(':')
  if (tlsCtx && portStr === '443' && ALLOWED_GET_RELAY.has(host)) {
    log(`CONNECT_LOCAL_USAGE_RELAY ${target}`)
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    const tlsSocket = new tls.TLSSocket(socket, { isServer: true, secureContext: tlsCtx })
    tlsSocket.on('error', () => { try { socket.destroy() } catch {} })
    if (head && head.length > 0) socket.unshift(head)
    relayServers.get(host).emit('connection', tlsSocket)
    return
  }
  log(`CONNECT ${target}`)
  socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
})

server.listen(port, '127.0.0.1', () => {
  log(`LISTENING 127.0.0.1:${port}${tlsCtx ? ` mockPort=${mockPort}` : ''}`)
})
