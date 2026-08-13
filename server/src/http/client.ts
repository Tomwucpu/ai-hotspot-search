import { request } from 'undici'
import { setTimeout as sleep } from 'node:timers/promises'
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib'

/** UA 池。全部是近期真实浏览器 UA；固定单一 UA 是最容易被指纹识别的做法。 */
const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
]

export function pickUserAgent(): string {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)]!
}

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

export interface FetchOptions {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  /** 重试次数（不含首次）。只对可重试错误生效。 */
  retries?: number
  /** 请求前随机抖动区间，模拟人类节奏；实时查询路径建议设 0。 */
  jitterMs?: [number, number]
  signal?: AbortSignal
  /** 同一 Provider 内保持的 cookie 串 */
  cookie?: string
}

const cookieJars = new Map<string, Map<string, string>>()

function cookieHeader(jar: Map<string, string>): string {
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
}

function updateCookies(jar: Map<string, string>, header: string | string[] | undefined): void {
  const lines = Array.isArray(header) ? header : header ? [header] : []
  for (const line of lines) {
    const first = line.split(';', 1)[0]?.trim()
    if (!first) continue
    const at = first.indexOf('=')
    if (at <= 0) continue
    const name = first.slice(0, at).trim()
    const value = first.slice(at + 1).trim()
    if (!value) jar.delete(name)
    else jar.set(name, value)
  }
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])

/**
 * undici 的 request() **不会自动解压**（fetch() 才会）。
 * 声明了 accept-encoding 就必须自己解，否则拿到的是压缩字节流，
 * JSON.parse 会报 "Unexpected token" —— 掘金就是这么挂的。
 */
function decompress(buf: Buffer, encoding: string | string[] | undefined): string {
  const enc = (Array.isArray(encoding) ? encoding[0] : encoding)?.toLowerCase().trim()
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return gunzipSync(buf).toString('utf8')
    if (enc === 'deflate') return inflateSync(buf).toString('utf8')
    if (enc === 'br') return brotliDecompressSync(buf).toString('utf8')
  } catch {
    // 解压失败就按原样返回，让上层的解析错误暴露出来，而不是在这里吞掉
  }
  return buf.toString('utf8')
}

export interface HttpResponse {
  status: number
  body: string
  headers: Record<string, string | string[] | undefined>
}

/**
 * 统一出口。所有 Provider 必须走这里，才能保证 UA 轮换、超时、退避一致。
 * 注意：限流与熔断不在这一层，在 pipeline 里按源判定 —— 因为一次 Provider
 * 调用可能发多个 HTTP 请求，配额应该按「一次抓取」计，不是按 HTTP 请求计。
 */
export async function fetchText(url: string, opts: FetchOptions = {}): Promise<HttpResponse> {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 12_000,
    retries = 2,
    jitterMs,
    signal,
    cookie,
  } = opts

  const jar = cookieJars.get(new URL(url).origin) ?? new Map<string, string>()
  cookieJars.set(new URL(url).origin, jar)

  if (jitterMs) {
    const [lo, hi] = jitterMs
    await sleep(lo + Math.random() * (hi - lo))
  }

  let lastError: unknown
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new HttpError('aborted', undefined, false)

    // 每次重试换一个 UA —— 若上次因指纹被拒，换一个还有机会
    const reqHeaders: Record<string, string> = {
      'user-agent': pickUserAgent(),
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'accept-encoding': 'gzip, deflate, br',
      ...headers,
    }
    const storedCookie = cookieHeader(jar)
    if (storedCookie || cookie) reqHeaders.cookie = [storedCookie, cookie].filter(Boolean).join('; ')

    const ctrl = new AbortController()
    const onAbort = () => ctrl.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)

    try {
      // undici v7 的 request 不再支持 maxRedirections，也不自动跟随，手动处理。
      // arXiv 的 http → https 就是个 301，不跟随会拿到空响应体。
      let target = url
      let res!: Awaited<ReturnType<typeof request>>
      for (let hop = 0; ; hop++) {
        res = await request(target, { method, headers: reqHeaders, body, signal: ctrl.signal })
        const loc = res.headers.location
        const isRedirect = res.statusCode >= 300 && res.statusCode < 400 && loc
        if (!isRedirect || hop >= 3) break
        await res.body.dump()
        target = new URL(Array.isArray(loc) ? loc[0]! : loc, target).toString()
      }

      const text = decompress(
        Buffer.from(await res.body.arrayBuffer()),
        res.headers['content-encoding'],
      )
      updateCookies(jar, res.headers['set-cookie'])

      if (RETRYABLE_STATUS.has(res.statusCode)) {
        throw new HttpError(`HTTP ${res.statusCode}`, res.statusCode, true)
      }
      if (res.statusCode >= 400) {
        throw new HttpError(`HTTP ${res.statusCode}`, res.statusCode, false)
      }
      return {
        status: res.statusCode,
        body: text,
        headers: res.headers as Record<string, string | string[] | undefined>,
      }
    } catch (e) {
      lastError = e
      const retryable =
        e instanceof HttpError ? e.retryable : !signal?.aborted // 超时/网络错误可重试
      if (!retryable || attempt === retries) break
      // 指数退避 + 抖动，避免多个源同时重试形成尖峰
      await sleep(500 * 2 ** attempt + Math.random() * 300)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  if (lastError instanceof HttpError) throw lastError
  throw new HttpError(
    lastError instanceof Error ? lastError.message : String(lastError),
    undefined,
    false,
  )
}

export async function fetchJson<T>(url: string, opts: FetchOptions = {}): Promise<T> {
  const res = await fetchText(url, {
    ...opts,
    headers: { accept: 'application/json, text/plain, */*', ...opts.headers },
  })
  try {
    return JSON.parse(res.body) as T
  } catch {
    throw new HttpError(`响应不是合法 JSON（前 200 字符：${res.body.slice(0, 200)}）`)
  }
}
