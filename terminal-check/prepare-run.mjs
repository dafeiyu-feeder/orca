#!/usr/bin/env node
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const positional = []
let accountCount = 3
let autoSwitchOff = true
let statusBarDetailed = true
let repoDirOverride = null

for (let i = 2; i < process.argv.length; i += 1) {
  const a = process.argv[i]
  if (a === '--accounts') accountCount = Number(process.argv[++i] || 3)
  else if (a === '--repo-dir') repoDirOverride = process.argv[++i] || null
  else if (a === '--auto-switch-on') autoSwitchOff = false
  else if (a === '--auto-switch-off') autoSwitchOff = true
  else positional.push(a)
}

const [runDirArg, portArg, codexBinArg] = positional
if (!runDirArg || !portArg) {
  console.error('Usage: node prepare-run.mjs <runDir> <mockPort> [codexBin] [--accounts N] [--repo-dir DIR]')
  process.exit(2)
}

const runDir = resolve(runDirArg)
const mockPort = Number(portArg)
const codexBin = codexBinArg ? resolve(codexBinArg) : '/opt/homebrew/bin/codex'

if (existsSync(join(runDir, 'userData'))) {
  throw new Error(`Refusing to reuse existing userData in ${runDir}`)
}

mkdirSync(runDir, { recursive: true })
const realRunDir = realpathSync(runDir)

const homeDir = join(realRunDir, 'home')
const userData = join(realRunDir, 'userData')
const repoDir = repoDirOverride ? resolve(repoDirOverride) : join(realRunDir, 'repo')
const binDir = join(realRunDir, 'bin')
const wsDir = join(realRunDir, 'workspaces')
const tmpDir = join(realRunDir, 'tmp')

for (const d of [
  homeDir,
  join(homeDir, '.codex'),
  join(homeDir, '.claude'),
  join(homeDir, '.config'),
  join(homeDir, '.local', 'share'),
  join(homeDir, '.local', 'state'),
  join(homeDir, '.cache'),
  userData,
  repoDir,
  binDir,
  wsDir,
  tmpDir
]) {
  if (existsSync(d) && lstatSync(d).isSymbolicLink()) {
    throw new Error(`Refusing to write through symlink: ${d}`)
  }
  mkdirSync(d, { recursive: true })
  const realD = realpathSync(d)
  if (d !== repoDir && realD !== realRunDir && !realD.startsWith(`${realRunDir}/`)) {
    throw new Error(`Refusing to write outside runDir: ${d} -> ${realD}`)
  }
}

writeFileSync(join(homeDir, '.bashrc'), 'export PS1="$ "\n')
writeFileSync(join(homeDir, '.zshrc'), 'export PROMPT="$ "\n')
writeFileSync(join(homeDir, '.profile'), 'export PS1="$ "\n')

if (codexBin && existsSync(codexBin)) {
  symlinkSync(codexBin, join(binDir, 'codex'))
}

execFileSync(
  process.env.QA_OPENSSL || 'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '2',
    '-keyout',
    join(tmpDir, 'usage-proxy.key'),
    '-out',
    join(tmpDir, 'usage-proxy.crt'),
    '-subj',
    '/CN=qa-local-relay',
    '-addext',
    'subjectAltName=DNS:api.anthropic.com,DNS:chatgpt.com,DNS:us.i.posthog.com'
  ],
  { stdio: 'ignore' }
)

writeFileSync(
  join(repoDir, 'README.md'),
  '# QA Demo Repo\n\nSample workspace.\n'
)
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: repoDir })
execFileSync('git', ['config', 'user.email', 'qa-demo@example.invalid'], { cwd: repoDir })
execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir })

function makeFakeCodexJwt(email, sub, provId) {
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const header = { alg: 'none', typ: 'JWT' }
  const payload = {
    email,
    email_verified: true,
    sub,
    iat: now - 60,
    exp: now + 30 * 86400,
    'https://api.openai.com/auth': {
      chatgpt_account_id: provId,
      chatgpt_plan_type: 'plus',
      chatgpt_user_id: sub,
      user_id: sub
    },
    'https://api.openai.com/profile': { email, email_verified: true }
  }
  return `${b64u(header)}.${b64u(payload)}.qa_fake_sig`
}

function makeConfigToml() {
  return `model = "gpt-5.4"
model_provider = "mock"
cli_auth_credentials_store = "file"
mcp_oauth_credentials_store = "file"
check_for_update_on_startup = false
chatgpt_base_url = "http://127.0.0.1:${mockPort}/backend-api"
approval_policy = "never"
sandbox_mode = "danger-full-access"

[features]
apps = false

[model_providers.mock]
name = "Mock"
base_url = "http://127.0.0.1:${mockPort}/v1"
env_key = "MOCK_OPENAI_KEY"
wire_api = "responses"
supports_websockets = false
env_http_headers = { "x-qa-codex-home" = "CODEX_HOME" }

[projects.${JSON.stringify(repoDir)}]
trust_level = "trusted"
`
}

const codexConfigToml = makeConfigToml()

writeFileSync(join(homeDir, '.codex', 'config.toml'), codexConfigToml)
const sysJwt = makeFakeCodexJwt('system.demo', 'user_fake_system', 'acct_fake_system')
writeFileSync(
  join(homeDir, '.codex', 'auth.json'),
  JSON.stringify(
    {
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: {
        id_token: sysJwt,
        access_token: sysJwt,
        refresh_token: 'fake-refresh-system-login',
        account_id: 'acct_fake_system'
      },
      last_refresh: new Date().toISOString()
    },
    null,
    2
  ),
  { mode: 0o600 }
)

const nowMs = Date.now()
const codexDefs = [
  { id: 'fake-acct-a', email: 'alpha.demo', provId: 'acct_fake_a', label: 'alpha.demo' },
  { id: 'fake-acct-b', email: 'beta.demo', provId: 'acct_fake_b', label: 'beta.demo' },
  { id: 'fake-acct-c', email: 'gamma.demo', provId: 'acct_fake_c', label: 'gamma.demo' }
].slice(0, accountCount)

const codexManagedAccounts = codexDefs.map(({ id, email, provId, label }, i) => {
  const managedHomePath = join(userData, 'codex-accounts', id, 'home')
  mkdirSync(managedHomePath, { recursive: true })
  writeFileSync(join(managedHomePath, '.orca-managed-home'), `${id}\n`)
  const jwt = makeFakeCodexJwt(email, `user_${id}`, provId)
  const auth = {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt,
      access_token: jwt,
      refresh_token: `fake-refresh-${id}`,
      account_id: provId
    },
    last_refresh: new Date().toISOString()
  }
  writeFileSync(join(managedHomePath, 'auth.json'), JSON.stringify(auth, null, 2), { mode: 0o600 })
  writeFileSync(join(managedHomePath, 'config.toml'), codexConfigToml)
  return {
    id,
    email,
    displayName: label,
    managedHomePath,
    managedHomeRuntime: 'host',
    providerAccountId: provId,
    workspaceAccountId: provId,
    workspaceLabel: 'Plus',
    chatgptUser: { id: `user_${id}` },
    createdAt: nowMs - 120_000 + i,
    updatedAt: nowMs - 120_000 + i,
    lastAuthenticatedAt: nowMs - 120_000 + i
  }
})

const settings = {
  workspaceDir: wsDir,
  agentStatusHooksEnabled: true,
  claudeOAuthUsageEnabled: false,
  codexShareHistoryAcrossAccounts: true,
  automaticAccountSwitching: !autoSwitchOff,
  automaticUpdateMode: 'off',
  automaticUpdates: false,
  checkAgentCliUpdates: false,
  nativeChatInheritShellEnvironment: false,
  nativeChatProviders: { claude: false, codex: false, antigravity: false },
  ...(statusBarDetailed ? { statusBarUsageMode: 'verbose', usagePercentageDisplay: 'used' } : {}),
  telemetry: {
    optedIn: false,
    installId: '00000000-0000-4000-8000-000000000000',
    existedBeforeTelemetryRelease: false
  },
  automaticAccountSwitchFloors: {
    codex: nowMs - 60_000,
    claude: nowMs - 60_000,
    antigravity: nowMs - 60_000
  },
  codexManagedAccounts,
  activeCodexManagedAccountId: codexManagedAccounts[0]?.id ?? null,
  activeCodexManagedAccountIdsByRuntime: { host: codexManagedAccounts[0]?.id ?? null, wsl: {} },
  providerAccountOrder: {
    codex: codexManagedAccounts.map((a) => a.id)
  }
}

const orcaData = {
  settings,
  onboarding: { flowVersion: 4, closedAt: 1, outcome: 'completed', lastCompletedStep: 5 },
  ui: {
    contextualToursAutoEligible: false,
    usagePercentageDisplayChangeNoticeDismissed: true,
    ...(statusBarDetailed
      ? {
          statusBarUsageMode: 'verbose',
          usagePercentageDisplay: 'used',
          statusBarUsageCompactNoticeDismissed: true
        }
      : {})
  }
}

writeFileSync(join(userData, 'orca-data.json'), JSON.stringify(orcaData, null, 2))
writeFileSync(join(userData, 'settings.json'), JSON.stringify(settings, null, 2))

console.log(
  JSON.stringify(
    {
      runDir: realRunDir,
      homeDir,
      userData,
      repoDir,
      binDir,
      tmpDir,
      mockPort,
      accountCount
    },
    null,
    2
  )
)
