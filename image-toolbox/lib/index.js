import { defineTool } from '@deepseek-ai/dsh-tools'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, isAbsolute, resolve } from 'node:path'
import { homedir } from 'node:os'

export const name = 'image-toolbox'

/**
 * 服务端生图：没有任何客户端 UI，配置走 profile，Key 也可以放本地文件。
 * 只依赖宿主 tools 服务 + Node 自带的 fetch。
 * 2026-11-27：加「参考图（图生图）」「六段式参数」「DRAW-SPEC 外观前缀」三件。
 */
export const inject = ['tools']

const DEFAULTS = {
  baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
  model: 'doubao-seedream-5-0-flash-260915',
  outputDir: join(homedir(), 'Videos', 'img'),
  size: '1024x1024',
  keyFile: join(homedir(), '.dsh', 'ark.key'),
  // 只写长相的一段文字（不写性格），出图时自动当前缀；留空 = 不读
  specFile: join(homedir(), '.dsh', 'im', 'persona', 'art', 'DRAW-SPEC.md'),
}

/** Key 的优先级：配置 > 环境变量 > 本地文件。 */
export function resolveKey(config, env = process.env) {
  const fromConfig = String(config?.apiKey ?? '').trim()
  if (fromConfig !== '') return fromConfig
  const fromEnv = String(env.ARK_API_KEY ?? env.ARK_APIKEY ?? '').trim()
  if (fromEnv !== '') return fromEnv
  const file = String(config?.keyFile ?? DEFAULTS.keyFile)
  try {
    if (existsSync(file)) {
      const text = readFileSync(file, 'utf8').trim()
      if (text !== '') return text
    }
  } catch {
    /* ignore */
  }
  return ''
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function safeExtFromUrl(url, fallback = 'png') {
  const m = /\.(png|jpe?g|webp)(?:\?|$)/i.exec(String(url))
  if (!m) return fallback
  return m[1].toLowerCase().replace('jpeg', 'jpg')
}

const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }
const MAX_REFS = 4
const MAX_REF_BYTES = 4 * 1024 * 1024
const MAX_REFS_TOTAL = 12 * 1024 * 1024

/** 读「外观描述」文件：去掉 markdown 标题行，只留正文（≤1200 字）。 */
export function readAppearanceSpec(file) {
  try {
    const f = String(file ?? '').trim()
    if (f === '' || !existsSync(f)) return ''
    const text = readFileSync(f, 'utf8')
    const body = text
      .split('\n')
      .filter((line) => {
        const t = line.trim()
        return t !== '' && !t.startsWith('#') && !t.startsWith('>')
      })
      .join('\n')
      .replace(/\*\*/g, '')
      .trim()
    return body.slice(0, 1200)
  } catch {
    return ''
  }
}

/** 把「外观前缀 + 画面 + 六段式」拼成最终 prompt。 */
export function buildPrompt({ prompt, appearance, situation, expression, pose, shot, light }) {
  const parts = []
  if (appearance) parts.push(appearance)
  const body = String(prompt ?? '').trim()
  if (body) parts.push(body)
  const six = [
    ['情境', situation],
    ['神态', expression],
    ['动作', pose],
    ['镜头', shot],
    ['光线', light],
  ]
    .filter(([, v]) => String(v ?? '').trim() !== '')
    .map(([k, v]) => k + '：' + String(v).trim())
  if (six.length > 0) parts.push(six.join(' ／ '))
  return parts.join('\n')
}

/**
 * 参考图路径解析（2026-11-28 修）：
 * 绝对路径直接用；相对路径依次试 进程 cwd → 会话工作区（DRAW-SPEC 的上两级）→ 主目录。
 * 全找不到就把「试过哪些位置」写进报错，别再只丢一句 ENOENT。
 */
export function findRefPath(raw, specFile) {
  const text = String(raw ?? '').trim()
  if (text === '') throw new Error('参考图路径是空的')
  if (isAbsolute(text)) {
    if (!existsSync(text)) throw new Error('参考图不存在：' + text)
    return text
  }
  const tried = []
  const roots = [process.cwd()]
  try {
    if (specFile) roots.push(resolve(dirname(specFile), '..', '..'))
  } catch {
    /* ignore */
  }
  roots.push(homedir())
  for (const root of roots) {
    const candidate = resolve(root, text)
    tried.push(candidate)
    if (existsSync(candidate)) return candidate
  }
  throw new Error(
    '参考图找不到：' + text + '\n试过这些位置：\n- ' + tried.join('\n- ') +
      '\n（相对路径按「会话工作区」写最稳，或者直接传绝对路径）',
  )
}

/** 本地图片 → data URL（Seedream 的 image 入参认这个）。 */
function toDataUrl(path) {
  const st = statSync(path)
  if (st.size > MAX_REF_BYTES) throw new Error(`参考图太大（>${MAX_REF_BYTES / 1024 / 1024}MB）：${path}`)
  const ext = (/\.([a-z0-9]+)$/i.exec(path)?.[1] ?? '').toLowerCase()
  const mime = MIME[ext] ?? 'image/jpeg'
  return { dataUrl: 'data:' + mime + ';base64,' + readFileSync(path).toString('base64'), bytes: st.size }
}

export async function generateViaArk({ apiKey, baseUrl, model, prompt, size, watermark, images }) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}/images/generations`
  const body = {
    model,
    prompt,
    size,
    response_format: 'url',
    ...(Array.isArray(images) && images.length > 0 ? { image: images } : {}),
    ...(watermark === undefined ? {} : { watermark: Boolean(watermark) }),
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) {
    // 不把 key 带进错误信息
    throw new Error(`火山方舟 HTTP ${res.status}: ${text.slice(0, 300)}`)
  }
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`返回不是 JSON：${text.slice(0, 200)}`)
  }
  const items = Array.isArray(json?.data) ? json.data : []
  if (items.length === 0) throw new Error(`没拿到图片数据：${text.slice(0, 300)}`)
  return items
}

export function apply(ctx, config = {}) {
  const baseUrl = String(config?.baseUrl ?? DEFAULTS.baseUrl)
  const model = String(config?.model ?? DEFAULTS.model)
  const outputDir = String(config?.outputDir ?? DEFAULTS.outputDir)
  const defaultSize = String(config?.size ?? DEFAULTS.size)
  const specFile = config?.specFile === undefined ? DEFAULTS.specFile : String(config.specFile ?? '')

  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: 'image_generate',
          description: [
            '生成图片（服务端直连火山方舟 / 豆包 Seedream），出图后落盘并返回本地路径。',
            '参数：prompt（必填）、size（如 1024x1024 / 2048x2048）、count（1-4，逐张生成）、',
            'model（可选，默认配置值）、saveDir（可选，默认 <用户主目录>/Videos/img）。',
            '⭐ 参考图：references 传 1-4 个本地图片路径（图生图，用来锁角色长相——不传就是纯文生图）。',
            '⭐ 六段式：situation/expression/pose/shot/light 五个字段会拼成「情境：… ／ 神态：… ／ …」，比一段散文稳。',
            '⭐ 外观前缀：默认读 persona/art/DRAW-SPEC.md 的「长相描述」当前缀（noSpec=true 可关）。',
            '没有配置 Key 时会返回明确错误；不出图时不会扣费。',
          ].join(''),
          parameters: {
            prompt: { type: 'string', description: '画面描述（中文或英文都行）', required: true },
            references: {
              type: 'array',
              items: { type: 'string' },
              description: '参考图：1-4 个本地图片路径（绝对或相对 cwd）。用来让模型认脸认衣，图生图',
            },
            situation: { type: 'string', description: '六段式·情境：在家休息 / 深夜书房 / 出门散步 …' },
            expression: { type: 'string', description: '六段式·神态：困倦 / 害羞 / 开心 / 委屈 …' },
            pose: { type: 'string', description: '六段式·动作：抱碗 / 抱膝坐 / 托腮 / 伸懒腰 …' },
            shot: { type: 'string', description: '六段式·镜头：自拍 / 近景 / 全身 / 俯视 …' },
            light: { type: 'string', description: '六段式·光线：台灯暖光 / 午后阳光 / 夜晚屏幕光 …' },
            size: { type: 'string', description: '分辨率，如 1024x1024、1440x1920、2048x2048' },
            count: { type: 'number', description: '生成几张（1-4，默认 1；每张单独计费）' },
            model: { type: 'string', description: '模型 ID，默认用配置里的（doubao-seedream-*）' },
            saveDir: { type: 'string', description: '保存目录，默认 <用户主目录>/Videos/img' },
            noSpec: { type: 'boolean', description: 'true = 这次不带 DRAW-SPEC 外观前缀（默认带）' },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                model: { type: 'string', required: true },
                count: { type: 'integer', required: true },
                dir: { type: 'string', required: true },
                files: { type: 'array', items: { type: 'string' }, required: true },
                refs: { type: 'integer' },
                text: { type: 'string', required: true },
              },
            },
            render(_args, value) {
              return [{ type: 'text', text: value.text }]
            },
          },
          async execute(args) {
            const apiKey = resolveKey(config)
            if (apiKey === '') {
              throw new Error(
                '没有 API Key：把火山方舟的 Key 写进 <用户主目录>/.dsh/ark.key（一行），' +
                  '或在 profile 的 image-toolbox 配置里填 apiKey。',
              )
            }
            const rawPrompt = String(args?.prompt ?? '').trim()
            if (rawPrompt === '') throw new Error('prompt 不能为空。')
            const dir = String(args?.saveDir ?? outputDir)
            mkdirSync(dir, { recursive: true })
            const usedModel = String(args?.model ?? model)
            const size = String(args?.size ?? defaultSize)
            const count = Math.max(1, Math.min(4, Math.floor(Number(args?.count ?? 1) || 1)))

            // 外观前缀（只写长相的那段）
            const appearance = args?.noSpec ? '' : readAppearanceSpec(specFile)
            const prompt = buildPrompt({
              prompt: rawPrompt,
              appearance,
              situation: args?.situation,
              expression: args?.expression,
              pose: args?.pose,
              shot: args?.shot,
              light: args?.light,
            })

            // 参考图 → data URL
            const refList = Array.isArray(args?.references)
              ? args.references.map((v) => String(v ?? '').trim()).filter(Boolean)
              : []
            if (refList.length > MAX_REFS) throw new Error(`参考图最多 ${MAX_REFS} 张，收到 ${refList.length} 张。`)
            const images = []
            let totalBytes = 0
            for (const ref of refList) {
              const one = toDataUrl(findRefPath(ref, specFile))
              totalBytes += one.bytes
              if (totalBytes > MAX_REFS_TOTAL) throw new Error('参考图总大小超过 12MB，压一下再传。')
              images.push(one.dataUrl)
            }

            const files = []
            for (let i = 0; i < count; i += 1) {
              const items = await generateViaArk({ apiKey, baseUrl, model: usedModel, prompt, size, images })
              for (const item of items) {
                let buf
                if (typeof item?.b64_json === 'string' && item.b64_json !== '') {
                  buf = Buffer.from(item.b64_json, 'base64')
                } else if (typeof item?.url === 'string' && item.url !== '') {
                  const img = await fetch(item.url)
                  if (!img.ok) throw new Error(`下载图片失败 HTTP ${img.status}`)
                  buf = Buffer.from(await img.arrayBuffer())
                } else {
                  throw new Error('返回里没有 url / b64_json')
                }
                const ext = safeExtFromUrl(item?.url, 'png')
                const file = join(dir, `img-${stamp()}-${files.length + 1}.${ext}`)
                writeFileSync(file, buf)
                files.push(file)
              }
            }
            const 提示 = images.length > 0 ? `（带 ${images.length} 张参考图）` : ''
            return {
              model: usedModel,
              count: files.length,
              dir,
              files,
              refs: images.length,
              text:
                `已生成 ${files.length} 张${提示}（模型 ${usedModel}，${size}）：\n` +
                files.map((f) => `- ${f}`).join('\n'),
            }
          },
        }),
      ),
    'image-toolbox: image_generate tool',
  )
}
