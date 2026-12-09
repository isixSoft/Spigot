/**
 * free-pool.ts —— 从 nodes-sub 拉免费节点池,以及"定时抓取是否正常"。
 *
 * 只读:不实测、不推送、不改本机配置。实测留到下一版。
 * 地址跟 /switch 一样从 pushUrl 推出来(同一台服务器换个路径),密钥用同一个 PUSH_KEY。
 *
 * 对应 nodes-sub:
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

async function getJson<T>(
  settings: DenoPushSettings,
  path: string,
  notFoundHint: string,
): Promise<T> {
  const url = serverUrlOf(settings.pushUrl, path)
  if (!url || !settings.pushKey) throw new Error('还没配好推送地址和密钥(在设置页里填)')
  const r = await fetch(url, {
    headers: { authorization: `Bearer ${settings.pushKey}` },
    connectTimeout: 20000,
  })
  if (!r.ok) {
    const body = (await r.text()).slice(0, 160)
    if (r.status === 401) throw new Error('HTTP 401:推送密钥不对')
    // 服务端还没部署这个接口时,路由会落到默认网页 —— 不是 404 就是一段 HTML
    if (r.status === 404) throw new Error(`HTTP 404${notFoundHint}`)
    throw new Error(`HTTP ${r.status}: ${body}`)
  }
  const text = await r.text()
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error(`返回的不是 JSON${notFoundHint}: ${text.slice(0, 80)}`)
  }
}

export async function fetchFreePool(
  settings: DenoPushSettings,
  limit = 500,
): Promise<FreePool> {
  const n = Math.min(Math.max(1, Math.floor(limit) || 500), 5000)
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

/** 显示用:状态 -> 中文标签 + 颜色。 */
export function harvestLabel(state: HarvestHealth['state']): {
  text: string
  color: 'success' | 'warning' | 'error' | 'default'
} {
  switch (state) {
    case 'ok':
      return { text: '抓取正常', color: 'success' }
    case 'degraded':
      return { text: '抓取有问题', color: 'warning' }
    case 'overdue':
      return { text: '定时任务可能停了', color: 'error' }
    default:
      return { text: '还没抓过', color: 'default' }
  }
}
