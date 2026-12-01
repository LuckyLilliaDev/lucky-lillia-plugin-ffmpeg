import { platformPackages } from '../native/platform.cjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const output = path.resolve(process.argv[2] || path.join(root, 'output/distribution'))
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
assert.equal(pkg.llbot?.native, undefined, 'No custom native package metadata is needed')
const records = JSON.parse(readFileSync(path.join(output, 'platform-packages.json'), 'utf8'))
const main = pkg.name.replace(/^@/, '').replace('/', '-') + '-' + pkg.version + '.tgz'
const scratch = mkdtempSync(path.join(tmpdir(), 'split-native-test-'))
const require = createRequire(import.meta.url)
try {
  execFileSync('tar', ['-xzf', path.join(output, main), '-C', scratch])
  const installed = path.join(scratch, 'package')
  const selector = require(path.join(installed, 'native/platform.cjs'))
  const nt = existsSync(path.join(installed, 'native/production'))
  const bundled = path.join(installed, nt ? 'native/production' : 'native')
  const current = selector.platformKey()
  assert.throws(() => selector.resolveNativeRoot(installed, bundled), /缺少/)
  for (const [key, target] of Object.entries(platformPackages(pkg))) {
    const record = records.find(record => record.name === target.package)
    assert.ok(record)
    const parent = path.join(installed, 'node_modules', path.dirname(target.package))
    mkdirSync(parent, { recursive: true })
    const unpack = mkdtempSync(path.join(scratch, 'child-'))
    execFileSync('tar', ['-xzf', path.join(output, record.filename), '-C', unpack])
    const child = path.join(installed, 'node_modules', target.package)
    require('node:fs').renameSync(path.join(unpack, 'package'), child)
    const [platform, arch, libc] = key.split('-')
    const runtime = { platform, arch, report: { getReport: () => ({ header: libc === 'glibc' ? { glibcVersionRuntime: '2.31' } : {}, sharedObjects: libc === 'musl' ? ['/lib/ld-musl-x86_64.so.1'] : [] }) } }
    const native = selector.resolveNativeRoot(installed, bundled, runtime)
    assert.equal(native, path.join(child, 'native'))
    const loader = require(path.join(native, 'loader.cjs'))
    loader.inspectBundle(native, { target: target.directory })
    if (key === current) {
      const addon = loader.loadNative(native)
      if (nt) assert.equal(typeof addon.NativeQQ, 'function')
      else {
        assert.ok(addon.version()); assert.ok(addon.silkVersion())
        const audio = path.join(scratch, 'probe.wav')
        await addon.encodeAudio(Buffer.alloc(48000 * 2), audio, { sampleRate: 48000, channels: 1, format: 'wav' })
        assert.ok(await addon.probe(audio))
      }
    }
    const manifestPath = path.join(child, 'package.json')
    const original = readFileSync(manifestPath, 'utf8')
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(original), version: '0.0.0' }))
    assert.throws(() => selector.resolveNativeRoot(installed, bundled, runtime), /缺少或不匹配/)
    writeFileSync(manifestPath, original)
  }
  assert.throws(() => selector.platformKey({ platform: 'linux', arch: 'x64' }), /libc/)
  console.log(`${pkg.name}: ${records.length} packaged targets verified; ${current} native addon loaded successfully`)
} finally {
  assert.equal(path.dirname(scratch), path.resolve(tmpdir()))
  rmSync(scratch, { recursive: true, force: true })
}
