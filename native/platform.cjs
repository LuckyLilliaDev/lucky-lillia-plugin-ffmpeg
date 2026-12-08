'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { targets } = require('./loader.cjs')

// Translate the engine's directory names to npm platform package suffixes.
function platformPackages(pkg) {
  return Object.fromEntries(targets.map(directory => {
    const parts = directory.split('-')
    const key = parts[0] === 'win' ? 'win32-' + parts[1]
      : parts[0] === 'macos' ? 'darwin-' + parts[1]
      : parts[0] === 'android' ? 'android-' + parts[1]
      : `linux-${parts[2]}-${parts[1]}`
    return [key, { package: pkg.name + '-' + key, directory }]
  }).filter(([, target]) => Object.hasOwn(pkg.optionalDependencies || {}, target.package)))
}

function platformKey(runtime = process) {
  let key = `${runtime.platform}-${runtime.arch}`
  if (runtime.platform === 'linux') {
    const report = runtime.report?.getReport()
    if (report?.header?.glibcVersionRuntime) key += '-glibc'
    else if (report?.sharedObjects?.some(file => /(?:ld|libc)[-.]musl/.test(file)) || /ld-musl/.test(runtime.execPath || '')) key += '-musl'
    else throw new Error('Cannot detect Linux libc for the native package')
  }
  return key
}

/** Source checkouts keep their complete native bundle; installed plugins resolve one exact platform dependency. */
function resolveNativeRoot(pluginRoot, bundledRoot, runtime = process) {
  const pkg = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'))
  const key = platformKey(runtime)
  const target = platformPackages(pkg)[key]
  if (!target) throw new Error(`${pkg.name}: unsupported native platform ${key}`)
  if (fs.existsSync(path.join(bundledRoot, target.directory, 'build.json'))) return bundledRoot
  const expected = pkg.optionalDependencies?.[target.package]
  if (expected !== pkg.version) throw new Error(`${pkg.name}: native dependency version mismatch`)
  try {
    const require = createRequire(path.join(pluginRoot, 'package.json'))
    const manifestPath = require.resolve(target.package + '/package.json')
    // Read the current file, not require's cache, when upgrading a loaded plugin.
    const installed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    if (installed.name !== target.package || installed.version !== expected) throw new Error('installed version does not match')
    return path.join(path.dirname(manifestPath), 'native')
  } catch (error) {
    throw new Error(`缺少或不匹配的原生平台包 ${target.package}@${expected}，请重新安装插件并启用 optionalDependencies。`, { cause: error })
  }
}

module.exports = { platformKey, platformPackages, resolveNativeRoot }
