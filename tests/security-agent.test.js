import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scanner = fileURLToPath(new URL('../scripts/security-agent.mjs', import.meta.url))
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(),'shelter-security-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const git = (...args) => { const r=spawnSync('git',args,{cwd,encoding:'utf8'}); assert.equal(r.status,0,r.stderr) }
  git('init','-q')
  const write = (p, body) => { mkdirSync(join(cwd,p,'..'),{recursive:true}); writeFileSync(join(cwd,p),body) }
  write('.gitignore','.env\n.env.*\n!.env.example\n')
  write('.env.example','VITE_SUPABASE_URL=your-url\n')
  write('package-lock.json','{}\n')
  git('add','.')
  return {cwd,write,git,scan:()=>spawnSync(process.execPath,[scanner,'--scan-only'],{cwd,encoding:'utf8'})}
}

test('docs and server environment references are not credentials; untracked .env is not scanned',t=>{
  const f=fixture(t)
  f.write('README.md','Use SUPABASE_SERVICE_ROLE_KEY only on the server; service_role is privileged.\n')
  f.write('server/example.mjs','const value = process.env.SUPABASE_SERVICE_ROLE_KEY\n')
  const fake='sk-'+'x'.repeat(35)
  f.write('.env',`OPENAI_API_KEY=${fake}\n`)
  f.git('add','README.md','server/example.mjs')
  const r=f.scan();assert.equal(r.status,0,r.stdout); assert.ok(!r.stdout.includes(fake))
})
test('credential-shaped literal in a tracked mjs file fails without exposing it',t=>{
  const f=fixture(t);const fake='ghp_'+'x'.repeat(36)
  f.write('server.mjs',`const value='${fake}'\n`); f.git('add','server.mjs')
  const r=f.scan();assert.equal(r.status,1);assert.match(r.stdout,/GitHub credential-shaped value/);assert.ok(!r.stdout.includes(fake))
})
test('server-only browser reference and tracked env configuration fail',t=>{
  const f=fixture(t);f.write('src/app.ts','const value = import.meta.env.VITE_'+'OPENAI_API_KEY\n')
  f.write('.env.production','VALUE=placeholder\n');f.git('add','src/app.ts');f.git('add','-f','.env.production')
  const r=f.scan();assert.equal(r.status,1);assert.match(r.stdout,/Non-template environment file is tracked/);assert.match(r.stdout,/public Vite configuration/)
})
test('tracked source symlinks are not followed',t=>{
  const f=fixture(t);f.write('.env','secret test fixture\n');symlinkSync('.env',join(f.cwd,'link.mjs')); f.git('add','link.mjs')
  const r=f.scan();assert.equal(r.status,1);assert.match(r.stdout,/symlink not inspected/);assert.ok(!r.stdout.includes('secret test fixture'))
})
test('scan fails closed without a tracked Git inventory',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'shelter-security-nogit-'));t.after(()=>rmSync(cwd,{recursive:true,force:true}));const r=spawnSync(process.execPath,[scanner,'--scan-only'],{cwd,encoding:'utf8'});assert.equal(r.status,1);assert.match(r.stdout,/inventory unavailable/)
})
