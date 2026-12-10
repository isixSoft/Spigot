/**
 * 节点列表(GitHub raw / gist 上常见的那种分享链接清单)的纯解析助手。
 *
 * AGENT-SPEC M2 T5:只做离线解析,不发任何请求。要抓哪些地址由 owner 在 scripts/ 下的
 * 配置里给出(BUG-M2-001 未关之前没有这份配置),这里不认识、也不内置任何抓取地址。
 */
import { SUPPORTED } from './deno-push'

const SUPPORTED_SET: ReadonlySet<string> = new Set(SUPPORTED)

/** 分享链接的协议名(`://` 前面那段,转小写)。不是 `xxx://` 形式的返回空串。 */
export function schemeOf(line: string): string {
  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(line)
  return m ? m[1].toLowerCase() : ''
}

/** 整段只有 base64 字符(允许折行和空白),而且没有 `://` —— 当成 base64 订阅体。 */
function looksBase64Body(text: string): boolean {
  if (text.includes('://')) return false
  const compact = text.replace(/\s+/g, '')
  return compact.length > 0 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)
}

/** base64(含 url-safe 写法、缺 padding、折行)→ UTF-8 文本。解不开返回 null。 */
function decodeBase64Body(text: string): string | null {
  let b64 = text.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
  b64 += '='.repeat((4 - (b64.length % 4)) % 4)
  try {
    const bin = atob(b64)
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/**
 * 把节点列表文本解析成分享链接数组(保持原顺序,不去重)。
 *
 * - 按行切分(`\n` / `\r\n`),每行去掉首尾空白;
 * - 空行、`#` 开头的注释行跳过;
 * - 只收 deno-push.ts 里 SUPPORTED 列出的协议(vless/anytls/trojan/vmess/ss),
 *   其余协议(hysteria2、ssr、tuic…)和不是链接的行跳过;
 * - 整段是 base64 的订阅体先解码再按上面处理。
 */
export function parseNodeList(text: string): string[] {
  let body = text
  if (looksBase64Body(body)) {
    const decoded = decodeBase64Body(body)
    if (decoded === null) return []
    body = decoded
  }
  const out: string[] = []
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (SUPPORTED_SET.has(schemeOf(line))) out.push(line)
  }
  return out
}
