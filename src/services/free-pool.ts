/**
 * free-pool.ts —— 从 nodes-sub 拉免费节点池,以及"定时抓取是否正常"。
 *
 * 只读:不实测、不推送、不改本机配置。实测留到下一版。
 * 地址跟 /switch 一样从 pushUrl 推出来(同一台服务器换个路径),密钥用同一个 PUSH_KEY。
 *
 * 客户端规格见 docs/FREE_POOL.md。对应 nodes-sub:
 *   GET /free/pool?format=json   routes/free.ts handleFreePool
 *   GET /free/status             routes/free.ts handleFreeStatus(新接口)
 */

import { fetch } from '@tauri-apps/plugin-http'

import type { DenoPushSettings } from './deno-push'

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
 *   unauthorized 401:密钥不对
 *   notDeployed  404 或返回的不是 JSON(多半是一段 HTML):服务端还没部署这个接口
 *   noStorage    503:服务端没配 DATABASE_URL,免费池没有存储后端
 *   network      请求没发出去 / 没收到回应(断网、域名解析失败、超时、证书问题)
 *   http         其它 HTTP 错误
 */
export type FreePoolErrorKind =
  | 'noConfig'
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
