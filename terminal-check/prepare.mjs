#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

const positional = []
let accountCount = 2
let codexOnly = false
let usageRelay = true
let autoSwitchOff = false
let autoContinueOff = false
let nativeChatOn = false
let standinClaude = false
let wrapPs = false
for (let i = 2; i < process.argv.length; i += 1) {
  const a = process.argv[i]
  if (a === '--accounts') {
    accountCount = Number(process.argv[++i] || 2)
  } else if (a === '--codex-only') {
    codexOnly = true
  } else if (a === '--usage-relay') {
    usageRelay = true
  } else if (a === '--auto-switch-off') {
    autoSwitchOff = true
  } else if (a === '--auto-continue-off') {
    autoContinueOff = true
  } else if (a === '--native-chat-on') {
    nativeChatOn = true
  } else if (a === '--standin-claude') {
    standinClaude = true
  } else if (a === '--wrap-ps') {
    wrapPs = true
  } else {
    positional.push(a)
  }
}

const [runDirArg, portArg, codexBinArg, claudeBinArg] = positional
if (!runDirArg || !portArg) {
  console.error('Usage: node prepare-run.mjs <runDir> <mockPort> [codexBin] [claudeBin] [--accounts 2|3] [--codex-only]')
  process.exit(2)
}

const isWin = process.platform === 'win32'
const runDir = resolve(runDirArg)
const mockPort = Number(portArg)
const codexBin = codexBinArg
  ? resolve(codexBinArg)
  : isWin
    ? ''
    : ''
const claudeBin = claudeBinArg
  ? resolve(claudeBinArg)
  : isWin
    ? ''
    : ''


const homeDir = join(runDir, 'home')
const userData = join(runDir, 'userData')
const repoDir = join(runDir, 'repo')
const binDir = join(runDir, 'bin')
const wsDir = join(runDir, 'workspaces')
const tmpDir = join(runDir, 'tmp')

mkdirSync(runDir, { recursive: true })
const realRunDir = realpathSync(runDir)
const sep = process.platform === 'win32' ? '\\' : '/'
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
  if (realD !== realRunDir && !realD.startsWith(`${realRunDir}${sep}`)) {
    throw new Error(`Refusing to write outside runDir: ${d} -> ${realD}`)
  }
}

if (codexBin && existsSync(codexBin)) {
  if (isWin) {
    copyFileSync(codexBin, join(binDir, basename(codexBin)))
  } else {
    symlinkSync(codexBin, join(binDir, 'codex'))
  }
}

if (!codexOnly && !isWin && claudeBin && existsSync(claudeBin)) {
  const claudeRealDir = join(binDir, '.claude-real')
  mkdirSync(claudeRealDir, { recursive: true })
  const claudeRealLink = join(claudeRealDir, 'claude')
  symlinkSync(claudeBin, claudeRealLink)
  const claudeWrapper = join(binDir, 'claude')
  writeFileSync(
    claudeWrapper,
    `#!/usr/bin/env bash
case "$CLAUDE_CONFIG_DIR" in *qa-claude-b*) tag=b ;; *) tag=a ;; esac
export CLAUDE_CODE_OAUTH_TOKEN="sk-ant-oat01-qa-fake-oauth-$tag"
export ANTHROPIC_BASE_URL="http://127.0.0.1:${mockPort}"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export DISABLE_AUTOUPDATER=1
exec -a claude "${claudeRealLink}" "$@"
`
  )
  chmodSync(claudeWrapper, 0o755)
}

writeFileSync(
  join(repoDir, 'README.md'),
  '# QA Synthetic Repo\n\nSample workspace.\n'
)
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: repoDir })
execFileSync('git', ['config', 'user.email', 'qa-test@example.invalid'], { cwd: repoDir })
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

const codexConfigToml = `model = "gpt-5.4"
model_provider = "mock"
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
writeFileSync(join(homeDir, '.codex', 'config.toml'), codexConfigToml)

const nowMs = Date.now()
const codexDefs = [
  { id: 'fake-acct-a', email: 'fake-a@example.invalid', provId: 'acct_fake_a', label: 'Fake A' },
  { id: 'fake-acct-b', email: 'fake-b@example.invalid', provId: 'acct_fake_b', label: 'Fake B' },
  { id: 'fake-acct-c', email: 'fake-c@example.invalid', provId: 'acct_fake_c', label: 'Fake C' }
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
    createdAt: nowMs - 120_000 + i,
    updatedAt: nowMs - 120_000 + i,
    lastAuthenticatedAt: nowMs - 120_000 + i
  }
})

const claudeBaseSettings = {
  skipDangerousModePermissionPrompt: true
}
writeFileSync(join(homeDir, '.claude', 'settings.json'), JSON.stringify(claudeBaseSettings, null, 2))
writeFileSync(
  join(homeDir, '.claude.json'),
  JSON.stringify(
    {
      hasCompletedOnboarding: true,
      bypassPermissionsModeAccepted: true,
      projects: {
        [repoDir]: {
          allowedTools: [],
          hasTrustDialogAccepted: true,
          hasCompletedProjectOnboarding: true
        }
      }
    },
    null,
    2
  )
)

const claudeDefs = codexOnly
  ? []
  : [
      { tag: 'a', id: 'qa-claude-a', email: 'qa-a@example.invalid', label: 'Fake Claude A' },
      { tag: 'b', id: 'qa-claude-b', email: 'qa-b@example.invalid', label: 'Fake Claude B' },
      { tag: 'c', id: 'qa-claude-c', email: 'qa-c@example.invalid', label: 'Fake Claude C' }
    ].slice(0, accountCount)

const claudeManagedAccounts = claudeDefs.map(({ tag, id, email, label }, i) => {
  const profileHome = join(userData, 'claude-profiles', id, 'home')
  mkdirSync(profileHome, { recursive: true, mode: 0o700 })
  const hexTag = Buffer.from(`qa-${tag}`).toString('hex').padStart(12, '0').slice(-12)
  const accountUuid = `00000000-0000-4000-8000-${hexTag}`
  const orgUuid = `00000000-0000-4000-9000-${hexTag}`
  writeFileSync(
    join(profileHome, '.credentials.json'),
    JSON.stringify(
      {
        claudeAiOauth: {
          accessToken: `sk-ant-oat01-qa-fake-oauth-${tag}`,
          refreshToken: `sk-ant-ort01-qa-fake-refresh-${tag}`,
          expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
          scopes: ['user:inference', 'user:profile', 'user:sessions:claude_code'],
          subscriptionType: 'max',
          rateLimitTier: 'default_claude_max_20x'
        }
      },
      null,
      2
    ),
    { mode: 0o600 }
  )
  writeFileSync(
    join(profileHome, '.claude.json'),
    JSON.stringify(
      {
        oauthAccount: {
          accountUuid,
          emailAddress: email,
          organizationUuid: orgUuid,
          organizationName: `QA ${tag.toUpperCase()}`,
          organizationRole: 'admin',
          billingType: 'stripe_subscription',
          displayName: label
        },
        hasCompletedOnboarding: true,
        bypassPermissionsModeAccepted: true,
        projects: {
          [repoDir]: {
            allowedTools: [],
            hasTrustDialogAccepted: true,
            hasCompletedProjectOnboarding: true
          }
        }
      },
      null,
      2
    )
  )
  writeFileSync(join(profileHome, 'settings.json'), JSON.stringify(claudeBaseSettings, null, 2))
  return {
    id,
    email,
    displayName: label,
    managedAuthPath: '',
    managedAuthRuntime: 'host',
    authMethod: 'subscription-oauth',
    organizationUuid: orgUuid,
    organizationName: `QA ${tag.toUpperCase()}`,
    createdAt: nowMs - 120_000 + i,
    updatedAt: nowMs - 120_000 + i,
    lastAuthenticatedAt: nowMs - 120_000 + i
  }
})

const settings = {
  statusBarUsageMode:"verbose",
  workspaceDir: wsDir,
  agentStatusHooksEnabled: true,
  claudeOAuthUsageEnabled: usageRelay,
  codexShareHistoryAcrossAccounts: true,
  automaticAccountSwitching: !autoSwitchOff,
  nativeChatAutoContinueAfterUsageLimit: !autoContinueOff,
  nativeChatAutoContinueAfterUsageLimitDefaultedOn: true,
  nativeChatInheritShellEnvironment: false,
  nativeChatProviders: { claude: nativeChatOn, codex: nativeChatOn },
  ...(standinClaude ? { agentCmdOverrides: { claude: join(binDir, 'claude') } } : {}),
  telemetry: {
    optedIn: false,
    installId: '00000000-0000-4000-8000-000000000000',
    existedBeforeTelemetryRelease: false
  },
  automaticAccountSwitchFloors: { antigravity: nowMs - 60000,
    codex: nowMs - 60_000,
    claude: nowMs - 60_000
  },
  codexManagedAccounts,
  activeCodexManagedAccountId: 'fake-acct-a',
  activeCodexManagedAccountIdsByRuntime: { host: 'fake-acct-a', wsl: {} },
  ...(claudeManagedAccounts.length > 0
    ? {
        claudeManagedAccounts,
        activeClaudeManagedAccountId: 'qa-claude-a',
        activeClaudeManagedAccountIdsByRuntime: { host: 'qa-claude-a', wsl: {} }
      }
    : {}),
  providerAccountOrder: {
    codex: codexManagedAccounts.map((a) => a.id),
    ...(claudeManagedAccounts.length > 0
      ? { claude: claudeManagedAccounts.map((a) => a.id) }
      : {})
  }
}

const orcaData = {
  settings,
  onboarding: { flowVersion: 4, closedAt: 1, outcome: 'completed', lastCompletedStep: 5 },
  ui: { contextualToursAutoEligible: false, usagePercentageDisplayChangeNoticeDismissed: true }
}

writeFileSync(join(userData, 'orca-data.json'), JSON.stringify(orcaData, null, 2))
writeFileSync(join(userData, 'settings.json'), JSON.stringify(settings, null, 2))

console.log(
  JSON.stringify(
    {
      runDir,
      homeDir,
      userData,
      repoDir,
      binDir,
      tmpDir,
      mockPort,
      accountCount,
      codexBin,
      claudeBin
    },
    null,
    2
  )
)
