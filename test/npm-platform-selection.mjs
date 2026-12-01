import { platformPackages } from '../native/platform.cjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'

// A local, anonymous registry serving the actual packed children: no CNB upload or credentials needed.
const root = path.resolve(import.meta.dirname, '..')
const output = path.resolve(process.argv[2] || path.join(root, 'output/distribution'))
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
assert.equal(pkg.llbot?.native, undefined, 'No custom native package metadata is needed')
const records = JSON.parse(readFileSync(path.join(output, 'platform-packages.json'), 'utf8'))
const scratch = mkdtempSync(path.join(tmpdir(), 'npm-platform-test-'))
let base, selected
const downloads = []
const server = createServer((request, response) => {
  const pathname = decodeURIComponent(new URL(request.url, base).pathname).slice(1)
  const record = records.find(record => record.name === pathname || record.filename === pathname)
  if (!record) { response.writeHead(404); response.end(); return }
  if (pathname === record.filename) {
    downloads.push(record.name)
    response.end(readFileSync(path.join(output, record.filename)))
    return
  }
  const key = Object.keys(platformPackages(pkg)).find(key => platformPackages(pkg)[key].package === record.name)
  const [os, cpu, libc] = key.split('-')
  const version = { name: record.name, version: record.version, os: [os], cpu: [cpu], ...(libc ? { libc: [libc] } : {}),
    dist: { tarball: base + record.filename, integrity: record.integrity } }
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify({ name: record.name, 'dist-tags': { latest: record.version }, versions: { [record.version]: version } }))
})
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}/`
  for (const key of Object.keys(platformPackages(pkg))) {
    const directory = path.join(scratch, key)
    mkdirSync(directory)
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'platform-selection-test', version: '1.0.0', private: true, optionalDependencies: pkg.optionalDependencies }))
    const userconfig = path.join(directory, 'npmrc')
    const globalconfig = path.join(directory, 'global-npmrc')
    writeFileSync(userconfig, ''); writeFileSync(globalconfig, '')
    const [os, cpu, libc] = key.split('-')
    selected = platformPackages(pkg)[key].package
    downloads.length = 0
    const cli = process.env.npm_execpath || (process.platform === 'win32' ? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : undefined)
    const args = ['install', '--ignore-scripts', '--audit=false', '--fund=false', '--registry=' + base,
      '--userconfig=' + userconfig, '--globalconfig=' + globalconfig, '--cache=' + path.join(directory, 'cache'), '--os=' + os, '--cpu=' + cpu,
      ...(libc ? ['--libc=' + libc] : [])]
    await new Promise((resolve, reject) => {
      const child = spawn(cli ? process.execPath : 'npm', cli ? [cli, ...args] : args, { cwd: directory, timeout: 120_000, env: { ...process.env, NPM_CONFIG_REGISTRY: base } })
      let log = ''
      child.stdout.on('data', data => { log += data }); child.stderr.on('data', data => { log += data })
      child.on('error', reject)
      child.on('exit', code => code === 0 ? resolve() : reject(new Error(log)))
    })
    assert.deepEqual(downloads, [selected], `${key}: npm must download exactly its matching package`)
    for (const record of records) assert.equal(existsSync(path.join(directory, 'node_modules', record.name, 'package.json')), record.name === selected)
    console.log(`npm selected only ${selected}`)
  }
} finally {
  await new Promise(resolve => server.close(resolve))
  assert.equal(path.dirname(scratch), path.resolve(tmpdir()))
  rmSync(scratch, { recursive: true, force: true })
}
