import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

// The Harness tools of the plugin, on the real engine: `node test/tools.mjs [--host BOT_CHECKOUT]`
const root = path.resolve(import.meta.dirname, '..')
let host = path.resolve(root, '../../LuckyLillia.Bot')
if (process.argv[2] === '--host' && process.argv[3]) host = path.resolve(process.argv[3])

const hostRequire = createRequire(path.join(host, 'package.json'))
const sdkUrl = pathToFileURL(hostRequire.resolve('@luckylillia-dev/plugin-sdk')).href
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@luckylillia-dev/plugin-sdk') return { url: sdkUrl, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const workspace = mkdtempSync(path.join(tmpdir(), 'lucky-lillia-ffmpeg-tools-'))
const outside = mkdtempSync(path.join(tmpdir(), 'lucky-lillia-ffmpeg-outside-'))
const owner = { session: { chat: 'ntqq:1/2', workspace, byOwner: true } }
const guest = { session: { chat: 'ntqq:1/2', workspace, byOwner: false } }
let context
let server

async function waitFor(check, description) {
  const deadline = Date.now() + 5000
  while (!check()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for ' + description)
    await delay(5)
  }
}

try {
  if (!existsSync(path.join(root, 'lib/tools.js'))) execFileSync(process.execPath, [path.join(root, 'scripts/build.mjs')], { stdio: 'inherit' })
  const { Context, Service } = await import(sdkUrl)
  const plugin = await import(pathToFileURL(path.join(root, 'lib/index.js')).href)
  const { frameTimes, isPrivateAddress } = await import(pathToFileURL(path.join(root, 'lib/tools.js')).href)

  assert.deepEqual(frameTimes(8, 4), [1, 3, 5, 7])
  assert.deepEqual(frameTimes(0, 4), [0])
  for (const address of ['127.0.0.1', '10.1.2.3', '192.168.2.102', '172.20.0.1', '169.254.1.1', '::1', 'fd00::1', '::ffff:127.0.0.1']) {
    assert.ok(isPrivateAddress(address), address)
  }
  for (const address of ['1.1.1.1', '172.32.0.1', '2606:4700::1111']) assert.ok(!isPrivateAddress(address), address)

  const tools = new Map()
  class FakeTools extends Service {
    constructor(ctx) { super(ctx, 'tools') }
    register(tool) {
      assert.ok(!tools.has(tool.name), 'duplicate ' + tool.name)
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    }
  }
  context = new Context()
  await context.plugin(plugin)
  await waitFor(() => context.ffmpeg, 'ffmpeg service')
  assert.equal(tools.size, 0, 'no tools without harness')
  const fork = context.plugin(FakeTools)
  await waitFor(() => tools.size === 3, 'tools')
  assert.deepEqual([...tools.keys()].sort(), ['audio_convert', 'media_info', 'video_frames'])

  const run = async (name, args, call = owner) => {
    const tool = tools.get(name)
    return tool.execute(tool.parameters(args), call)
  }
  const approval = async (name, args, call) => {
    const tool = tools.get(name)
    return tool.policy === 'ask' && !!tool.needsApproval && await tool.needsApproval(tool.parameters(args), call)
  }

  copyFileSync(path.join(root, 'engine/fixtures/av1.mp4'), path.join(workspace, 'clip.mp4'))
  copyFileSync(path.join(root, 'engine/fixtures/av1.mp4'), path.join(outside, 'secret.mp4'))

  const info = await run('media_info', { source: 'clip.mp4' })
  assert.ok(!info.isError, info.content)
  assert.match(info.content, /clip\.mp4：格式 .+，时长 .+，分辨率 \d+×\d+/)

  const frames = await run('video_frames', { source: 'clip.mp4', count: 3 })
  assert.ok(!frames.isError, JSON.stringify(frames.content).slice(0, 300))
  const images = frames.content.filter(part => part.type === 'image')
  assert.equal(images.length, 3, JSON.stringify(frames.content.filter(part => part.type === 'text')))
  for (const image of images) assert.match(image.url, /^data:image\/png;base64,iVBOR/)
  const late = await run('video_frames', { source: 'clip.mp4', times: [99999] })
  assert.ok(late.isError && late.content.includes('超出了视频长度'), late.content)

  // nothing outside the workspace
  const escaped = await run('media_info', { source: path.join(outside, 'secret.mp4') })
  assert.ok(escaped.isError, 'absolute path outside the workspace')
  assert.ok((await run('media_info', { source: '../' + path.basename(outside) + '/secret.mp4' })).isError, 'relative escape')

  // addresses: downloaded first; into the bot's own network only for owners
  server = createServer((request, response) => {
    if (request.url !== '/clip.mp4') return response.writeHead(404).end()
    response.writeHead(200, { 'content-type': 'video/mp4' }).end(readFileSync(path.join(root, 'engine/fixtures/av1.mp4')))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const local = `http://127.0.0.1:${server.address().port}/clip.mp4`
  assert.equal(await approval('media_info', { source: local }, owner), false)
  assert.equal(await approval('video_frames', { source: local }, guest), true)
  assert.equal(await approval('video_frames', { source: 'http://1.1.1.1/a.mp4' }, guest), false)
  assert.equal(await approval('video_frames', { source: 'clip.mp4' }, guest), false)
  const remote = await run('media_info', { source: local })
  assert.ok(!remote.isError, remote.content)
  assert.ok(remote.content.startsWith(local))
  assert.ok((await run('media_info', { source: local.replace('clip', 'missing') })).content.includes('HTTP 404'))

  // audio: written into the workspace, with approval for anyone but owners
  const pcm = Buffer.alloc(16000 * 2)
  for (let i = 0; i < 16000; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 8) * 8000), i * 2)
  await context.ffmpeg.encodeAudio(pcm, path.join(workspace, 'tone.wav'), { sampleRate: 16000, channels: 1, format: 'wav' })
  assert.equal(await approval('audio_convert', { source: 'tone.wav', format: 'mp3' }, owner), false)
  assert.equal(await approval('audio_convert', { source: 'tone.wav', format: 'mp3' }, guest), true)
  const converted = await run('audio_convert', { source: 'tone.wav', format: 'silk', output: 'out/tone.silk' })
  assert.ok(!converted.isError, converted.content)
  assert.match(converted.content, /开发区 out\/tone\.silk/)
  assert.equal((await context.ffmpeg.probe(path.join(workspace, 'out/tone.silk'))).format, 'silk')
  const named = await run('audio_convert', { source: 'tone.wav', format: 'mp3' })
  assert.match(named.content, /开发区 media\/audio-\d+\.mp3/)
  const escape = await run('audio_convert', { source: 'tone.wav', format: 'mp3', output: '../escape-dir/x.mp3' })
  assert.ok(escape.isError, 'output outside the workspace')
  assert.ok(!existsSync(path.join(path.dirname(workspace), 'escape-dir')), 'no folder made outside the workspace')

  fork.dispose()
  await waitFor(() => tools.size === 0, 'tools removed with harness')
  console.log('FFmpeg Harness tools: registration, frames, info, downloads, approval and workspace limits verified.')
} finally {
  server?.close()
  await context?.dispose?.()
  hooks.deregister()
  rmSync(workspace, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
  mkdirSync(tmpdir(), { recursive: true })
}
