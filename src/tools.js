import { Schema } from '@luckylillia-dev/plugin-sdk'
import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

// Tools for the Harness plugin's AI (`ctx.tools`, optional): what a video or audio file is, what a video shows (a few
// frames as pictures: models cannot watch video), and converting audio. Inputs are http(s) addresses, which chat
// messages give for their media, or files in harness's workspace; nothing else on disk is reachable.
//
// Reads are free, except that only owners may point them at the bot's own network (loopback, LAN): anyone else
// waits for an owner's approval. Writing a converted file into the workspace asks for approval from anyone but owners.

export const name = 'ffmpeg-harness-tools'
export const inject = ['tools', 'ffmpeg']

const MAX_DOWNLOAD = 200 * 1024 * 1024
const DOWNLOAD_TIMEOUT = 60_000
const MAX_FRAMES = 8
const FRAME_SIZE = 640
const FORMATS = ['mp3', 'amr', 'wma', 'm4a', 'spx', 'ogg', 'wav', 'flac', 'silk']

const ok = (content, details) => ({ content, details })
const fail = content => ({ content, isError: true })
const errorText = error => error instanceof Error ? error.message : String(error)
const isOwner = session => session?.byOwner === true
const isUrl = source => /^https?:\/\//i.test(source.trim())

const seconds = value => {
  if (!Number.isFinite(value) || value <= 0) return '未知'
  const whole = Math.round(value)
  const m = Math.floor(whole / 60)
  const s = whole % 60
  return m ? `${m} 分 ${s} 秒` : `${value < 10 ? value.toFixed(1) : whole} 秒`
}
const bytes = value => value >= 1 << 20 ? `${(value / (1 << 20)).toFixed(1)} MB` : `${Math.ceil(value / 1024)} KB`

/** Loopback, private, link-local and unique-local addresses: the bot's own machine and network */
export function isPrivateAddress(address) {
  const v4 = address.startsWith('::ffff:') ? address.slice(7) : address
  if (isIP(v4) === 4) {
    const [a, b] = v4.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
  }
  const v6 = address.toLowerCase()
  return v6 === '::' || v6 === '::1' || v6.startsWith('fe80:') || v6.startsWith('fc') || v6.startsWith('fd')
}

/** Whether an address leads into the bot's own network */
async function isPrivateUrl(source) {
  let host
  try {
    host = new URL(source.trim()).hostname.replace(/^\[|\]$/g, '')
  } catch {
    return true
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  if (isIP(host)) return isPrivateAddress(host)
  try {
    const addresses = await lookup(host, { all: true })
    return addresses.some(({ address }) => isPrivateAddress(address))
  } catch {
    return false
  }
}

const within = (root, target) => {
  const inside = path.relative(root, target)
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) throw new Error('只能使用 harness 开发区里的文件')
  return inside.split(path.sep).join('/')
}

/** A file of the session's workspace, refusing anything outside it, through links too */
async function workspaceFile(session, relative) {
  if (!session?.workspace) throw new Error('只能用 http(s) 地址，或 harness 开发区里的文件')
  const root = await realpath(session.workspace)
  const real = await realpath(path.resolve(root, relative.trim()))
  return { real, display: within(root, real) }
}

/** Where to write a new file of the workspace: its folder is made, after the path is checked */
async function workspaceTarget(session, relative) {
  const root = await realpath(session.workspace)
  const resolved = path.resolve(root, relative.trim())
  within(root, resolved)
  await mkdir(path.dirname(resolved), { recursive: true })
  const real = path.join(await realpath(path.dirname(resolved)), path.basename(resolved))
  return { real, display: within(root, real) }
}

/** The input as a local file: downloaded to a temporary one for an address, removed by `cleanup` */
async function localInput(session, source) {
  if (!isUrl(source)) {
    const { real, display } = await workspaceFile(session, source)
    return { file: real, label: display, cleanup: async () => {} }
  }
  const response = await fetch(source.trim(), { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT), redirect: 'follow' })
  if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`)
  const length = Number(response.headers.get('content-length'))
  if (length > MAX_DOWNLOAD) throw new Error(`文件太大（${bytes(length)}），最多 ${bytes(MAX_DOWNLOAD)}`)
  const data = Buffer.from(await response.arrayBuffer())
  if (data.length > MAX_DOWNLOAD) throw new Error(`文件太大（${bytes(data.length)}），最多 ${bytes(MAX_DOWNLOAD)}`)
  const file = path.join(tmpdir(), `ffmpeg-tool-${randomUUID()}`)
  await writeFile(file, data)
  return { file, label: source.trim(), cleanup: () => rm(file, { force: true }) }
}

/** Approval for anyone but owners when the source is an address into the bot's own network */
const privateSourceNeedsApproval = async ({ source }, { session }) =>
  !isOwner(session) && typeof source === 'string' && isUrl(source) && await isPrivateUrl(source)

const sourceParam = Schema.string().required().min(1)
  .description('媒体地址：http(s) 网址（聊天记录里 [视频: …] / [语音: …] 的地址），或 harness 开发区里的文件路径')

/** Evenly spread moments, each in the middle of its share of the video */
export function frameTimes(duration, count) {
  if (!Number.isFinite(duration) || duration <= 0) return [0]
  return Array.from({ length: count }, (_, i) => Math.round(((i + 0.5) * duration / count) * 100) / 100)
}

/** @param {import('@luckylillia-dev/plugin-sdk').Context} ctx */
export function apply(ctx) {
  const tools = ctx.get('tools')
  const logger = ctx.logger('ffmpeg')

  const register = tool => {
    const execute = tool.execute
    tool.execute = async (args, call) => {
      try {
        return await execute(args, call)
      } catch (error) {
        logger.warn(`${tool.name} 失败：${errorText(error)}`)
        return fail(`${tool.name} 失败：${errorText(error)}`)
      }
    }
    try {
      ctx.effect(() => tools.register(tool))
    } catch (error) {
      logger.warn(`AI 工具 ${tool.name} 未注册：${errorText(error)}`)
    }
  }

  register({
    name: 'media_info',
    description: '查看一个视频或音频文件的信息：时长、格式、分辨率、大小。',
    parameters: Schema.object({ source: sourceParam }),
    readonly: true,
    policy: 'ask',
    timeout: 90_000,
    needsApproval: privateSourceNeedsApproval,
    async execute({ source }, { session }) {
      const input = await localInput(session, source)
      try {
        const info = await ctx.ffmpeg.probe(input.file)
        const size = info.size || (await stat(input.file)).size
        const picture = info.width && info.height ? `，分辨率 ${info.width}×${info.height}` : '，没有画面'
        return ok(`${input.label}：格式 ${info.format || '未知'}，时长 ${seconds(info.duration)}${picture}，大小 ${bytes(size)}`, info)
      } finally {
        await input.cleanup()
      }
    },
  })

  register({
    name: 'video_frames',
    description: '从视频里截几帧画面给你看（你不能直接看视频）。默认在整段视频里均匀截 4 帧；'
      + 'times 可指定截取的秒数。看完再根据画面描述或回答视频内容。',
    parameters: Schema.object({
      source: sourceParam,
      count: Schema.natural().min(1).max(MAX_FRAMES).default(4).description(`均匀截几帧，最多 ${MAX_FRAMES}`),
      times: Schema.array(Schema.number().min(0)).max(MAX_FRAMES).description('指定截取的时间点（秒）；给了就不按 count 均匀截'),
    }),
    readonly: true,
    policy: 'ask',
    timeout: 120_000,
    needsApproval: privateSourceNeedsApproval,
    async execute({ source, count = 4, times }, { session }) {
      const input = await localInput(session, source)
      try {
        const info = await ctx.ffmpeg.probe(input.file)
        if (!info.width || !info.height) return fail(`${input.label} 没有视频画面`)
        const moments = times?.length
          ? times.filter(time => !(info.duration > 0) || time <= info.duration)
          : frameTimes(info.duration, count)
        if (!moments.length) return fail(`指定的时间点都超出了视频长度（${seconds(info.duration)}）`)
        const content = [{
          type: 'text',
          text: `${input.label}：时长 ${seconds(info.duration)}，分辨率 ${info.width}×${info.height}，截了 ${moments.length} 帧`,
        }]
        const frame = time => ctx.ffmpeg.thumbnail(input.file, { maxWidth: FRAME_SIZE, maxHeight: FRAME_SIZE, time })
        for (const time of moments) {
          let at = time
          let png
          try {
            png = await frame(at)
          } catch (error) {
            // The container's duration may run past its last frame: try a little earlier once
            at = Math.max(0, Math.round((time - Math.max(0.5, time * 0.1)) * 100) / 100)
            png = await frame(at).catch(() => undefined)
            if (!png) {
              content.push({ type: 'text', text: `第 ${time} 秒截取失败：${errorText(error)}` })
              continue
            }
          }
          content.push({ type: 'text', text: `第 ${at} 秒：` })
          content.push({ type: 'image', url: `data:image/png;base64,${Buffer.from(png).toString('base64')}` })
        }
        return ok(content, { source: input.label, duration: info.duration, times: moments })
      } finally {
        await input.cleanup()
      }
    },
  })

  register({
    name: 'audio_convert',
    description: `把一段音频转换成别的格式（${FORMATS.join('、')}；silk 是 QQ 语音的格式），`
      + '结果存进 harness 开发区，返回文件路径。',
    parameters: Schema.object({
      source: sourceParam,
      format: Schema.union(FORMATS).required().description('目标格式'),
      output: Schema.string().description('保存到开发区的路径，如 media/voice.mp3；省略则放在 media/ 下自动命名'),
    }),
    policy: 'ask',
    timeout: 180_000,
    needsApproval: async (args, call) => !isOwner(call.session) || await privateSourceNeedsApproval(args, call),
    preview: ({ source, format, output }) => `把 ${source} 转成 ${format}，存到开发区 ${output || `media/*.${format}`}`,
    async execute({ source, format, output }, { session }) {
      const relative = output?.trim() || `media/audio-${Date.now()}.${format}`
      if (!session?.workspace) return fail('当前会话没有 harness 开发区')
      const target = await workspaceTarget(session, relative)
      const input = await localInput(session, source)
      try {
        await ctx.ffmpeg.transcodeAudio(input.file, target.real, { format })
      } finally {
        await input.cleanup()
      }
      const info = await stat(target.real)
      return ok(`已转换为 ${format}：开发区 ${target.display}（${bytes(info.size)}）`, { path: target.display, format })
    },
  })
}
