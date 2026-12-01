import assert from 'node:assert/strict'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
const require = createRequire(import.meta.url)
export const { platformPackages } = require('../native/platform.cjs')
const hash = file => 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64')
export const registry = 'https://registry.npmjs.org/'

function npm(args, cwd) {
  // npm.cmd cannot be execFile'd on Windows. Invoke its JS entry without a shell.
  const cli = process.env.npm_execpath || (process.platform === 'win32'
    ? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : undefined)
  const result = spawnSync(cli ? process.execPath : 'npm', cli ? [cli, ...args] : args,
    { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: process.env })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`npm ${args[0]} failed: ${result.stderr}`)
  return result.stdout
}

export function stagePlatformPackages() {
  const pkg = json(path.join(root, 'package.json'))
  const source = path.join(root, existsSync(path.join(root, 'native/production')) ? 'native/production' : 'native')
  const nt = existsSync(path.join(source, 'manifest.json'))
  const destination = path.join(root, 'output/platform-packages')
  // Recreate only this fixed generated directory; reject links before copying or deleting.
  mkdirSync(path.dirname(destination), { recursive: true })
  if (existsSync(destination)) {
    assert.equal(require('node:fs').realpathSync(destination), destination)
    rmSync(destination, { recursive: true, force: true })
  }
  for (const [key, target] of Object.entries(platformPackages(pkg))) {
    assert.equal(target.package, pkg.name + '-' + key)
    assert.equal(pkg.optionalDependencies[target.package], pkg.version)
    assert.match(target.directory, /^[a-z0-9-]+$/)
    const directory = path.join(destination, key)
    const native = path.join(directory, 'native')
    mkdirSync(native, { recursive: true })
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (entry.name === 'platform.cjs' || entry.name === 'manifest.json') continue
      if (entry.isFile() || entry.name === target.directory || entry.name === 'licenses') {
        cpSync(path.join(source, entry.name), path.join(native, entry.name), { recursive: true })
      }
    }
    if (nt) {
      const manifest = json(path.join(source, 'manifest.json'))
      manifest.targets = { [target.directory]: manifest.targets[target.directory] }
      manifest.files = Object.fromEntries(Object.entries(manifest.files).filter(([file]) => !file.includes('/') || file.startsWith(target.directory + '/')))
      write(path.join(native, 'manifest.json'), manifest)
    }
    const [os, cpu, libc] = key.split('-')
    const child = { name: target.package, version: pkg.version, description: `${pkg.name} native binaries for ${key}`,
      license: pkg.license, repository: pkg.repository, engines: pkg.engines,
      os: [os], cpu: [cpu], ...(libc ? { libc: [libc] } : {}),
      exports: { './package.json': './package.json' }, files: ['native', 'LICENSE'],
      publishConfig: { registry, access: 'public' } }
    write(path.join(directory, 'package.json'), child)
    if (existsSync(path.join(root, 'LICENSE'))) cpSync(path.join(root, 'LICENSE'), path.join(directory, 'LICENSE'))
    const loader = require(path.join(native, 'loader.cjs'))
    loader.inspectBundle(native, { target: target.directory, allTargets: nt })
  }
  return destination
}

export function verifyPlatforms(output, pkg = json(path.join(root, 'package.json'))) {
  const records = json(path.join(output, 'platform-packages.json'))
  assert.deepEqual(records.map(r => r.name).sort(), Object.values(platformPackages(pkg)).map(t => t.package).sort())
  for (const record of records) {
    assert.equal(record.version, pkg.version)
    assert.equal(record.filename, record.name.replace(/^@/, '').replace('/', '-') + '-' + pkg.version + '.tgz')
    const file = path.join(output, record.filename)
    assert.equal(hash(file), record.integrity)
    assert.ok(readFileSync(file).length < 100_000_000, 'Platform package must be smaller than 100 MB')
    const scratch = mkdtempSync(path.join(tmpdir(), 'native-package-check-'))
    try {
      const entries = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).trim().split(/\r?\n/)
      assert.ok(entries.every(entry => entry.startsWith('package/') && !entry.includes('\\') && !entry.split('/').includes('..')))
      execFileSync('tar', ['-xzf', file, '-C', scratch])
      const packed = path.join(scratch, 'package')
      const child = json(path.join(packed, 'package.json'))
      const [key, target] = Object.entries(platformPackages(pkg)).find(([, t]) => t.package === record.name)
      const [os, cpu, libc] = key.split('-')
      assert.equal(child.name, record.name)
      assert.equal(child.version, pkg.version)
      assert.deepEqual(child.os, [os]); assert.deepEqual(child.cpu, [cpu]); assert.deepEqual(child.libc, libc ? [libc] : undefined)
      assert.equal(child.publishConfig.registry, registry)
      const native = path.join(packed, 'native')
      const dirs = readdirSync(native, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name !== 'licenses').map(entry => entry.name)
      assert.deepEqual(dirs, [target.directory])
      require(path.join(native, 'loader.cjs')).inspectBundle(native, { target: target.directory, allTargets: existsSync(path.join(native, 'manifest.json')) })
    } finally {
      assert.equal(path.dirname(scratch), path.resolve(tmpdir()))
      rmSync(scratch, { recursive: true, force: true })
    }
  }
  return records
}

export function verifyMain(output, pkg = json(path.join(root, 'package.json'))) {
  assert.equal(pkg.publishConfig?.registry, registry)
  const [record] = json(path.join(output, 'pack.json'))
  assert.equal(record.name, pkg.name)
  assert.equal(record.version, pkg.version)
  assert.equal(record.filename, pkg.name.replace(/^@/, '').replace('/', '-') + '-' + pkg.version + '.tgz')
  const file = path.join(output, record.filename)
  assert.equal(hash(file), record.integrity)
  assert.ok(readFileSync(file).length < 100_000_000)
  const entries = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).trim().split(/\r?\n/).filter(entry => !entry.endsWith('/'))
  assert.deepEqual(entries.map(entry => entry.replace(/^package\//, '')).sort(), record.files.map(entry => entry.path).sort())
  assert.ok(entries.every(entry => entry.startsWith('package/') && !entry.includes('\\') && !entry.split('/').includes('..')))
  assert.ok(!entries.some(entry => /\.(?:node|dll|so|dylib)$/.test(entry)), 'Main package must not contain native binaries')
  assert.deepEqual(JSON.parse(execFileSync('tar', ['-xOf', file, 'package/package.json'], { encoding: 'utf8' })), pkg)
  assert.ok(entries.includes('package/native/platform.cjs'))
  const required = [pkg.main, pkg.types].filter(Boolean)
  const visit = value => { if (typeof value === 'string') required.push(value); else for (const item of Object.values(value)) visit(item) }
  if (pkg.exports) visit(pkg.exports)
  for (const entry of required) assert.ok(entries.includes('package/' + entry.replace(/^\.\//, '')), 'Missing entrypoint ' + entry)
  return record
}

async function published(record, download = false) {
  const response = await fetch(registry + encodeURIComponent(record.name), { signal: AbortSignal.timeout(30_000), headers: { 'cache-control': 'no-cache' } })
  if (response.status === 404) return false
  assert.ok(response.ok, `npm metadata HTTP ${response.status}`)
  const document = await response.json()
  assert.equal(document.name, record.name)
  const version = document.versions?.[record.version]
  if (!version) return false
  assert.equal(version.dist?.integrity, record.integrity, `${record.name}: existing publication differs from checked archive`)
  if (download) {
    assert.equal(new URL(version.dist.tarball).protocol, 'https:')
    const response = await fetch(version.dist.tarball, { signal: AbortSignal.timeout(120_000) })
    assert.ok(response.ok && response.body, `Public archive HTTP ${response.status}`)
    const digest = createHash('sha512')
    let bytes = 0
    for await (const chunk of response.body) {
      bytes += chunk.length
      assert.ok(bytes < 100_000_000, 'Public archive exceeds package size limit')
      digest.update(chunk)
    }
    assert.equal('sha512-' + digest.digest('base64'), record.integrity, 'Public archive integrity mismatch')
  }
  return true
}

async function main() {
  const [command, arg] = process.argv.slice(2)
  const output = path.resolve(arg || 'output/distribution')
  if (command === 'stage') return stagePlatformPackages()
  if (command === 'pack') {
    const staged = stagePlatformPackages()
    mkdirSync(output, { recursive: true })
    const records = []
    for (const key of Object.keys(platformPackages(json(path.join(root, 'package.json'))))) {
      const [pack] = JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', output], path.join(staged, key)))
      records.push({ name: pack.name, version: pack.version, filename: pack.filename, integrity: pack.integrity })
      console.log(`${pack.name}: ${(pack.size / 1024 / 1024).toFixed(2)} MiB`)
    }
    write(path.join(output, 'platform-packages.json'), records)
  } else assert.ok(['verify', 'publish', 'published', 'publish-main'].includes(command), 'Expected stage|pack|verify|publish|published|publish-main')
  let original
  if (command === 'published') {
    // Verification-only runs may check an older CI artifact after main has advanced.
    const [record] = json(path.join(output, 'pack.json'))
    assert.equal(record.filename, path.basename(record.filename))
    assert.match(record.filename, /^luckylillia-dev-plugin-[a-z0-9.-]+\.tgz$/)
    const file = path.join(output, record.filename)
    assert.equal(hash(file), record.integrity)
    original = JSON.parse(execFileSync('tar', ['-xOf', file, 'package/package.json'], { encoding: 'utf8' }))
  }
  const records = verifyPlatforms(output, original)
  const mainRecord = verifyMain(output, original)
  if (command === 'pack') write(path.join(output, 'github-source.json'), { name: mainRecord.name, version: mainRecord.version,
    github: { tag: 'v' + mainRecord.version, asset: mainRecord.filename, integrity: mainRecord.integrity } })
  if (command === 'verify' && process.env.GITHUB_OUTPUT) {
    assert.equal(process.env.GITHUB_REF_NAME, 'v' + mainRecord.version)
    appendFileSync(process.env.GITHUB_OUTPUT, `tarball=${path.join(output, mainRecord.filename)}\nrelease_tag=v${mainRecord.version}\n`)
  }
  if (command === 'publish-main') {
    if (process.env.GITHUB_REF_TYPE === 'tag') assert.equal(process.env.GITHUB_REF_NAME, 'v' + mainRecord.version)
    for (const record of records) assert.ok(await published(record), `${record.name} must be public before publishing the main package`)
    records.splice(0, records.length, mainRecord)
  }
  if (['publish', 'published', 'publish-main'].includes(command)) {
    for (const record of records) {
      if (!(await published(record))) {
        assert.notEqual(command, 'published', `${record.name} is not public`)
        npm(['publish', path.join(output, record.filename), '--ignore-scripts', '--provenance', '--registry=' + registry,
          '--tag', record.version.includes('-') ? 'next' : 'latest', '--access', 'public'], root)
        let ready = false
        // A successful upload may still be under npm's publish-time review. Do not publish the main package until its dependencies are public.
        for (let attempt = 0; attempt < 60; attempt++) {
          if (await published(record)) { ready = true; break }
          if (attempt % 6 === 0) console.log(`Waiting for npm to make ${record.name}@${record.version} publicly installable`)
          await new Promise(resolve => setTimeout(resolve, 5000))
        }
        assert.ok(ready, `${record.name}: uploaded but not public yet; rerun the same artifact`)
      }
      assert.ok(await published(record, true), `${record.name} is not public`)
      console.log(`Verified public platform package ${record.name}@${record.version}`)
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
