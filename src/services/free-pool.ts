/**
 * free-pool.ts —— 从 nodes-sub 拉免费节点池,以及"定时抓取是否正常"。
 *
 * 查看只读:不实测、不改本机配置。实测留到下一版。
 * 发布(#30):勾选的节点经 deno-push.ts 的 publishToPool 发布到 free-published 池。
 * 地址跟 /switch 一样从 pushUrl 推出来(同一台服务器换个路径),密钥用同一个 PUSH_KEY;
 * 带密钥的请求发出前先过 assertSecureEndpoint(B-2:https,本机 http 例外),不过关不发。
 *
 * 客户端规格见 docs/FREE_POOL.md。对应 nodes-sub:
 *   GET /free/pool?format=json   routes/free.ts handleFreePool
 *   GET /free/status             routes/free.ts handleFreeStatus(新接口)
 */

import { fetch } from '@tauri-apps/plugin-http'

import {
  assertSecureEndpoint,
  type DenoPushSettings,
  InsecureEndpointError,
  publishToPool,
  type PublishMode,
  type PublishNode,
  type PublishResult,
} from './deno-push'

/** /free/pool?format=json 的一行。字段跟 nodes-sub free/store.ts 的 toRow 对齐。 */
export interface FreePoolRow {
  uriHash: string
  uri: string
  proto: string
  name: string
  server: string
  port: number
  endpointId: string
  credId: string
  sourceId: string
  firstSeen: string
  lastSeen: string
  seenCount: number
}

export interface FreePool {
  count: number
  nodes: FreePoolRow[]
}

export interface HarvestRow {
  ts: string
  source: string
  ok: boolean
  parsed: number
  kept: number
  err: string
}

/** 跟 nodes-sub free/health.ts 的 HarvestHealth 对齐。 */
export interface HarvestHealth {
  state: 'ok' | 'degraded' | 'overdue' | 'never'
  message: string
  lastRunAt: string | null
  hoursSinceLastRun: number | null
  intervalHours: number
  overdueAfterHours: number
  lastRound: HarvestRow[]
  sourcesOk: number
  sourcesFailed: number
  keptLastRound: number
  missingSources: string[]
}

export interface FreeStatus {
  harvest: HarvestHealth
  pool: {
    total: number
    creds: number
    byProto: Array<{ proto: string; n: number }>
  }
  at: string
}

/** 从 pushUrl 推出同一台服务器上的另一个路径。pushUrl 不合法返回 null。 */
export function serverUrlOf(pushUrl: string, path: string): string | null {
  try {
    return new URL(path, pushUrl).toString()
  } catch {
    return null
  }
}

/**
 * 出错的种类。页面按 kind 翻译成人话(中英文),message 只用于日志和排查。
 *
 *   noConfig     还没在设置页填推送地址 / 密钥,根本没发请求
 *   insecure     推送地址不是 https(本机 http 除外,B-2),根本没发请求
 *   unauthorized 401:密钥不对
 *   notDeployed  404 或返回的不是 JSON(多半是一段 HTML):服务端还没部署这个接口
 *   noStorage    503:服务端没配 DATABASE_URL,免费池没有存储后端
 *   network      请求没发出去 / 没收到回应(断网、域名解析失败、超时、证书问题)
 *   http         其它 HTTP 错误
 */
export type FreePoolErrorKind =
  | 'noConfig'
  | 'insecure'
  | 'unauthorized'
  | 'notDeployed'
  | 'noStorage'
  | 'network'
  | 'http'

export class FreePoolError extends Error {
  readonly kind: FreePoolErrorKind
  /** 附加信息:HTTP 状态码、服务端返回的前一小段、底层异常文字。只用于展示"详情"。 */
  readonly detail: string

  constructor(kind: FreePoolErrorKind, message: string, detail = '') {
    super(message)
    this.name = 'FreePoolError'
    this.kind = kind
    this.detail = detail
  }
}

async function getJson<T>(
  settings: DenoPushSettings,
  path: string,
  notFoundHint: string,
): Promise<T> {
  const url = serverUrlOf(settings.pushUrl, path)
  if (!url || !settings.pushKey) {
    throw new FreePoolError('noConfig', '还没配好推送地址和密钥(在设置页里填)')
  }
  // B-2:密钥只发往 https(本机 http 例外)。deno-push.ts 的 authedFetch 没有导出,
  // 这里用它同一份检查 assertSecureEndpoint,不过关就不发请求。
  try {
    assertSecureEndpoint(url)
  } catch (e) {
    if (e instanceof InsecureEndpointError) {
      throw new FreePoolError('insecure', e.message, e.message)
    }
    throw e
  }
  let r: Awaited<ReturnType<typeof fetch>>
  try {
    r = await fetch(url, {
      headers: { authorization: `Bearer ${settings.pushKey}` },
      connectTimeout: 20000,
    })
  } catch (e) {
    throw new FreePoolError('network', `连不上服务器: ${String(e)}`, String(e))
  }
  if (!r.ok) {
    const body = (await r.text().catch(() => '')).slice(0, 160)
    if (r.status === 401) throw new FreePoolError('unauthorized', 'HTTP 401:推送密钥不对')
    // 服务端还没部署这个接口时,路由会落到默认网页 —— 不是 404 就是一段 HTML
    if (r.status === 404) {
      throw new FreePoolError('notDeployed', `HTTP 404${notFoundHint}`, 'HTTP 404')
    }
    if (r.status === 503) {
      throw new FreePoolError('noStorage', `HTTP 503: ${body}`, `HTTP 503: ${body}`)
    }
    throw new FreePoolError('http', `HTTP ${r.status}: ${body}`, `HTTP ${r.status}: ${body}`)
  }
  const text = await r.text()
  try {
    return JSON.parse(text) as T
  } catch {
    throw new FreePoolError(
      'notDeployed',
      `返回的不是 JSON${notFoundHint}: ${text.slice(0, 80)}`,
      text.slice(0, 80),
    )
  }
}

/** 页面一次拉多少条。服务端上限就是 5000;表格是虚拟化的,几千条也不卡。 */
export const POOL_FETCH_LIMIT = 5000

export async function fetchFreePool(
  settings: DenoPushSettings,
  limit = 500,
): Promise<FreePool> {
  const n = Math.min(Math.max(1, Math.floor(limit) || 500), POOL_FETCH_LIMIT)
  return await getJson<FreePool>(
    settings,
    `/free/pool?format=json&limit=${n}`,
    '(服务端可能没有免费池)',
  )
}

export async function fetchFreeStatus(settings: DenoPushSettings): Promise<FreeStatus> {
  return await getJson<FreeStatus>(
    settings,
    '/free/status',
    '(服务端还没更新到带 /free/status 的版本)',
  )
}

/** 显示用:状态 -> 文案 key(layout.json 的 freePool.health.*)+ 颜色。 */
export function harvestLabel(state: HarvestHealth['state']): {
  key: 'ok' | 'degraded' | 'overdue' | 'never'
  color: 'success' | 'warning' | 'error' | 'default'
} {
  switch (state) {
    case 'ok':
      return { key: 'ok', color: 'success' }
    case 'degraded':
      return { key: 'degraded', color: 'warning' }
    case 'overdue':
      return { key: 'overdue', color: 'error' }
    default:
      return { key: 'never', color: 'default' }
  }
}

/** 复制用:把若干行的分享链接拼成每行一条(跟 /free/pool 默认的 uris 格式一致)。 */
export function shareLinksOf(rows: readonly Pick<FreePoolRow, 'uri'>[]): string {
  return rows.map((r) => r.uri).join('\n')
}

// ---------------------------------------------------------------- 发布到 free-published(#30)
//
// 规格见 docs/FREE_POOL.md「发布到 free-published」。接口、鉴权、HTTPS 检查、错误分类全部复用
// P-010 的 publishToPool(docs/AGENT-SPEC.md P-010),这里只定池 id、默认模式和字段映射。

/** 免费节点发布的目标池,固定。 */
export const FREE_PUBLISHED_POOL_ID = 'free-published'

/** 免费池发布默认追加:免费节点来来去去,整池替换要用户明确选。 */
export const DEFAULT_FREE_PUBLISH_MODE: PublishMode = 'append'

/** 免费池的行 → 发布用的节点:只发 uri / name / protocol,uri 为空的去掉。 */
export function toFreePublishNodes(
  rows: readonly Pick<FreePoolRow, 'uri' | 'name' | 'proto'>[],
): PublishNode[] {
  return rows
    .filter((r) => !!r.uri)
    .map((r) => ({ uri: r.uri, name: r.name, protocol: r.proto }))
}

/**
 * 把勾选的免费节点发布到 free-published。失败抛 deno-push.ts 的 PublishError。
 * 不改本地列表,调用方也不该因此刷新免费池。
 */
export async function publishFreeNodes(
  settings: DenoPushSettings,
  rows: readonly Pick<FreePoolRow, 'uri' | 'name' | 'proto'>[],
  mode: PublishMode = DEFAULT_FREE_PUBLISH_MODE,
): Promise<PublishResult> {
  return await publishToPool(settings, FREE_PUBLISHED_POOL_ID, toFreePublishNodes(rows), mode)
}

/** 发布按钮是否禁用:没有可发布的节点(没勾选或勾选的都没有链接)或正在发布。 */
export function freePublishDisabled(nodeCount: number, busy: boolean): boolean {
  return busy || nodeCount <= 0
}

/** replace 要二次确认(返回确认框参数);append 不确认,返回 null。 */
export function freePublishConfirmOf(
  mode: PublishMode,
  count: number,
): { id: string; count: number } | null {
  return mode === 'replace' ? { id: FREE_PUBLISHED_POOL_ID, count } : null
}
