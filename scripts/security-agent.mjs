#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { basename, extname, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = process.cwd()
const sourceExtensions = new Set(['.js','.jsx','.ts','.tsx','.mjs','.cjs','.mts','.cts','.json','.md','.css','.html','.sql','.py','.yml','.yaml','.toml','.sh','.txt','.xml','.ini','.conf','.properties','.pem','.key'])
const findings = []
const add = (level, file, message) => findings.push({ level, file, message })
const display = value => value.replace(/[\u0000-\u001f\u007f]/g, '?')
const lineAt = (text, index) => text.slice(0, index).split('\n').length
const reportMatch = (level, file, text, pattern, label) => {
  for (const match of text.matchAll(pattern)) add(level, `${file}:${lineAt(text, match.index)}`, label)
}

// Only inspect version-controlled files. Never read untracked local credentials,
// ignored artifacts, or symbolic links. No matching text is emitted.
function trackedFiles() {
  const result = spawnSync('git', ['ls-files', '-z', '--cached'], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (result.error || result.status !== 0) {
    add('error', 'git', 'Tracked-file inventory unavailable; source scan incomplete.')
    return []
  }
  return [...new Set(result.stdout.split('\0').filter(Boolean))]
}

function envTemplate(name) { return /^\.env\.(example|sample|template)$/i.test(name) }
function isRelevant(file) {
  const name = basename(file)
  return sourceExtensions.has(extname(name).toLowerCase()) || /^\.env(?:\.|$)/i.test(name) || ['.npmrc','.pypirc','.gitignore','Dockerfile','Makefile'].includes(name)
}
function trackedText(file) {
  const full = resolve(root, file)
  if (!full.startsWith(root + sep)) { add('error', file, 'Unsafe tracked path; not read.'); return null }
  try {
    // Reject symlink components as well as the final file.
    let cursor = root
    for (const part of relative(root, full).split(sep)) {
      cursor = join(cursor, part)
      const meta = lstatSync(cursor)
      if (meta.isSymbolicLink()) { add('error', file, 'Tracked source symlink not inspected; review required.'); return null }
    }
    const meta = lstatSync(full)
    if (!meta.isFile() || meta.size > 4 * 1024 * 1024) { add('error', file, 'Tracked source is not a small regular file; scan incomplete.'); return null }
    const contents = readFileSync(full, 'utf8')
    if (contents.includes('\0')) { add('error', file, 'Binary content in tracked source; scan incomplete.'); return null }
    return contents
  } catch { add('error', file, 'Tracked source could not be read; scan incomplete.'); return null }
}
function scanFile(file, text) {
  const name = basename(file)
  if (/^\.env(?:\.|$)/i.test(name) && !envTemplate(name)) {
    add('error', file, 'Non-template environment file is tracked; remove it from version control and review exposure privately.')
  }
  if (/\.(pem|key)$/i.test(name)) add('warn', file, 'Tracked key/certificate file; confirm it contains public material only.')
  const patterns = [
    [/-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/g, 'Private key marker'],
    [/\b(?:ghp_|gho_|ghu_|ghs_|ghr_)[A-Za-z0-9]{30,255}\b/g, 'GitHub credential-shaped value'],
    [/\bgithub_pat_[A-Za-z0-9_]{30,255}\b/g, 'GitHub credential-shaped value'],
    [/\b(?:sk_live_|rk_live_)[A-Za-z0-9]{16,255}\b/g, 'Live payment credential-shaped value'],
    [/\bsb_secret_[A-Za-z0-9_-]{16,255}\b/g, 'Supabase secret credential-shaped value'],
    [/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{24,255}\b/g, 'API credential-shaped value'],
    [/\b(?:AGENT_API_KEY|OPENAI_API_KEY|SUPABASE_SERVICE_ROLE_KEY|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET|x-agent-key)\s*['"]?\s*[:=]\s*['"][^'"\r\n]{8,}['"]/gi, 'Credential-like literal assignment; review privately'],
  ]
  for (const [pattern,label] of patterns) reportMatch('error', file, text, pattern, label)
  // Legacy Supabase signed JWTs: identify the service-role claim without logging JWTs.
  for (const match of text.matchAll(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g)) {
    try {
      const claims = JSON.parse(Buffer.from(match[0].split('.')[1], 'base64url').toString('utf8'))
      if (claims.role === 'service_role') add('error', `${file}:${lineAt(text,match.index)}`, 'Service-role credential-shaped value')
    } catch { /* malformed/non-JWT values are not classified by this rule */ }
  }
  if (/^src\//.test(file)) {
    // Browser imports of server credentials are suspicious even without a literal.
    reportMatch('error', file, text, /\b(?:SUPABASE_SERVICE_ROLE_KEY|OPENAI_API_KEY|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET)\b/g, 'Server-only credential reference in browser source')
    for (const [pattern,label] of [[/dangerouslySetInnerHTML/g,'Raw HTML rendering requires review'],[/\binnerHTML\s*=/g,'Direct HTML assignment requires review'],[/\beval\s*\(|new Function\s*\(/g,'Dynamic code execution requires review'],[/localStorage\.(?:setItem|getItem)/g,'Browser storage access requires review']]) reportMatch('warn', file, text, pattern,label)
  }
  if (!/\.(md|txt)$/i.test(file)) reportMatch('error', file, text, /\bVITE_[A-Z0-9_]*(?:SERVICE_ROLE|SECRET|PRIVATE_KEY|OPENAI_API_KEY|STRIPE_API_KEY)[A-Z0-9_]*\b/g, 'Potential server-only credential exposed through public Vite configuration')
  if (/^supabase\/functions\//.test(file) && /\.[cm]?[jt]sx?$/.test(file)) {
    if (/["']Access-Control-Allow-Origin["']\s*:\s*["']\*["']/i.test(text)) add('warn',file,'Wildcard CORS requires review.')
    if (!/authorization/i.test(text)) add('warn',file,'No local authorization reference; confirm shared or intentional public boundary.')
  }
}
function run(label, command, args) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', timeout: 5 * 60 * 1000, maxBuffer: 16 * 1024 * 1024, shell: false })
  if (result.error || result.status !== 0) add('error',label,'Check failed or could not complete; inspect privately. Raw subprocess output suppressed.')
  else console.log(`${label}: passed`)
}
function audit() {
  const result = spawnSync('npm', ['audit','--audit-level=high','--json'], { cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 })
  let counts
  try { counts = JSON.parse(result.stdout).metadata.vulnerabilities } catch { /* invalid audit response */ }
  if (result.error || !counts || !Number.isFinite(counts.high) || !Number.isFinite(counts.critical)) {
    add('error','npm audit','Dependency audit unavailable; no pass may be inferred.'); return
  }
  if (result.status !== 0 || counts.high > 0 || counts.critical > 0) add('error','npm audit',`Audit requires review: ${counts.high} high, ${counts.critical} critical findings (or nonzero exit).`)
  else console.log('npm audit: no high or critical dependency findings reported')
}

const files = trackedFiles()
if (!files.includes('package-lock.json')) add('error','package-lock.json','No tracked lockfile; dependency audit not reproducible.')
if (!files.includes('.gitignore')) add('error','.gitignore','No tracked ignore file; verify local credentials are excluded.')
else {
  const ignored = spawnSync('git',['check-ignore','--','.env','.env.local','.env.production'],{cwd:root,encoding:'utf8'})
  const values = new Set((ignored.stdout || '').split(/\r?\n/))
  if (['.env','.env.local','.env.production'].some(name=>!values.has(name) && !files.includes(name))) add('error','.gitignore','Credential environment file ignore coverage is incomplete.')
}
if (!files.some(file => basename(file) === '.env.example')) add('warn','.env.example','No tracked environment example; document nonsecret settings.')
for (const file of files) if (isRelevant(file)) {
  const text = trackedText(file)
  if (text !== null) scanFile(file,text)
}

// The static pass runs before installation/execution in CI; the full command
// also runs the existing build/typecheck, regression suite, and dependency audit.
if (!process.argv.includes('--scan-only')) {
  if (!existsSync(join(root,'node_modules'))) add('error','dependencies','Dependencies are not installed; build and tests cannot pass.')
  else {
    run('Build and typecheck','npm',['run','build'])
    run('Regression tests','npm',['test'])
  }
  audit()
}
for (const finding of findings) console.log(`[${finding.level.toUpperCase()}] ${display(finding.file)}: ${finding.message}`)
const errors = findings.filter(f=>f.level==='error').length
const warnings = findings.filter(f=>f.level==='warn').length
console.log(`Security check: ${errors} error(s), ${warnings} warning(s).`)
process.exitCode = errors ? 1 : 0
