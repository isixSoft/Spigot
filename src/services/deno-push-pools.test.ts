/**
 * P-009a:fetchPools / resolvePoolId / savePoolId。
 *
 * 单独一个文件,因为这里要 mock @tauri-apps/plugin-http 和 plugin-fs,
 * vi.mock 会作用到整个文件,不想影响 deno-push.test.ts 里的纯函数测试。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const http = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: http.fetch }))

const files = vi.hoisted(() => new Map<string, string>())
vi.mock('@tauri-apps/plugin-fs', () => ({
  BaseDirectory: { AppData: 1 },
  exists: vi.fn(async (p: string) => files.has(p)),
  mkdir: vi.fn(async () => {}),
  readTextFile: vi.fn(async (p: string) => {
    const v = files.get(p)
    if (v === undefined) throw new Error('not found')
    return v
  }),
  writeTextFile: vi.fn(async (p: string, v: string) => {
    files.set(p, v)
  }),
}))

import {
  DEFAULT_POOL_ID,
  DEFAULT_SETTINGS,
  fetchPools,
  loadSettings,
  PoolsError,
  type PoolView,
  poolsUrlOf,
  resolvePoolId,
  savePoolId,
  saveSettings,
} from './deno-push'

const SETTINGS = {
  ...DEFAULT_SETTINGS,
  // example 是保留域名,只当占位,不是真实服务地址
  pushUrl: 'https://deno.example/push',
  pushKey: '<PUSH_KEY>',
}

function pool(id: string, extra: Partial<PoolView> = {}): PoolView {
  return {
    id,
    name: id,
    kind: 'paid',
    role: 'primary',
    priority: 100,
    enabled: true,
    subscribeEnabled: true,
    publishMode: 'replace',
    filterInclude: [],
    filterExclude: [],
    nodeCount: 0,
    updatedAt: '2026-12-09T00:00:00.000Z',
    ...extra,
  }
}

function respond(status: number, body: string, contentType: string) {
  http.fetch.mockResolvedValueOnce(
    new Response(body, { status, headers: { 'content-type': contentType } }),
  )
}

const JSON_CT = 'application/json; charset=utf-8'

async function errorOf(p: Promise<unknown>): Promise<PoolsError> {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(PoolsError)
    return e as PoolsError
  }
  throw new Error('应该抛错但没有')
}

beforeEach(() => {
  http.fetch.mockReset()
  files.clear()
})

describe('poolsUrlOf', () => {
  it('从 pushUrl 推出同源的 /pools,丢掉 /push 路径和查询串', () => {
    expect(poolsUrlOf('https://a.example/push')).toBe('https://a.example/pools')
    expect(poolsUrlOf('https://a.example:8443/push?x=1')).toBe(
      'https://a.example:8443/pools',
    )
    expect(poolsUrlOf('')).toBeNull()
    expect(poolsUrlOf('not a url')).toBeNull()
  })
})

describe('fetchPools', () => {
  it('GET /pools,带 Bearer 鉴权头,解析 pools 数组', async () => {
    const pools = [
      pool('paid-primary', { nodeCount: 12 }),
      pool('free-a', { role: 'free' }),
    ]
    respond(200, JSON.stringify({ pools }), JSON_CT)

    const got = await fetchPools(SETTINGS)

    expect(got).toEqual(pools)
    expect(http.fetch).toHaveBeenCalledTimes(1)
    const [url, init] = http.fetch.mock.calls[0]
    expect(url).toBe('https://deno.example/pools')
    expect(init.method ?? 'GET').toBe('GET')
    expect(init.headers.authorization).toBe('Bearer <PUSH_KEY>')
  })

  it('没配地址或密钥:不发请求,报 not_configured', async () => {
    const e = await errorOf(fetchPools({ ...SETTINGS, pushKey: '' }))
    expect(e.code).toBe('not_configured')
    const e2 = await errorOf(fetchPools({ ...SETTINGS, pushUrl: '' }))
    expect(e2.code).toBe('not_configured')
    expect(http.fetch).not.toHaveBeenCalled()
  })

  it('401 → unauthorized', async () => {
    respond(401, 'Unauthorized', 'text/plain;charset=UTF-8')
    const e = await errorOf(fetchPools(SETTINGS))
    expect(e.code).toBe('unauthorized')
    expect(e.status).toBe(401)
  })

  it('503(服务端没配 DATABASE_URL)→ no_database', async () => {
    respond(
      503,
      JSON.stringify({ error: '未配置 DATABASE_URL,pools 没有存储后端' }),
      JSON_CT,
    )
    const e = await errorOf(fetchPools(SETTINGS))
    expect(e.code).toBe('no_database')
    expect(e.status).toBe(503)
  })

  it('返回 HTML(旧服务端落到了首页)→ outdated「服务端没更新」', async () => {
    respond(
      200,
      '<!doctype html><html><body>hi</body></html>',
      'text/html; charset=utf-8',
    )
    const e = await errorOf(fetchPools(SETTINGS))
    expect(e.code).toBe('outdated')
  })

  it('HTML 但 content-type 没标对,也认得出来', async () => {
    respond(200, '  <html></html>', 'text/plain')
    expect((await errorOf(fetchPools(SETTINGS))).code).toBe('outdated')
  })

  it('404 / 不是 JSON / 没有 pools 数组 → outdated', async () => {
    respond(404, 'Not Found', 'text/plain')
    expect((await errorOf(fetchPools(SETTINGS))).code).toBe('outdated')
    respond(200, 'ok', 'text/plain')
    expect((await errorOf(fetchPools(SETTINGS))).code).toBe('outdated')
    respond(200, JSON.stringify({ up: true }), JSON_CT)
    expect((await errorOf(fetchPools(SETTINGS))).code).toBe('outdated')
  })

  it('其它 HTTP 错误 → http;连不上 → network', async () => {
    respond(500, JSON.stringify({ error: '读取池列表失败' }), JSON_CT)
    const e = await errorOf(fetchPools(SETTINGS))
    expect(e.code).toBe('http')
    expect(e.status).toBe(500)

    http.fetch.mockRejectedValueOnce(new Error('connection refused'))
    expect((await errorOf(fetchPools(SETTINGS))).code).toBe('network')
  })
})

describe('resolvePoolId', () => {
  const pools = [pool('free-a'), pool(DEFAULT_POOL_ID), pool('paid-backup')]

  it('记住的池还在就用它', () => {
    expect(resolvePoolId(pools, 'paid-backup')).toBe('paid-backup')
  })

  it('记住的池不在了 / 没有记忆 → 回到 paid-primary', () => {
    expect(resolvePoolId(pools, 'gone')).toBe(DEFAULT_POOL_ID)
    expect(resolvePoolId(pools, undefined)).toBe(DEFAULT_POOL_ID)
    expect(resolvePoolId(pools, '')).toBe(DEFAULT_POOL_ID)
  })

  it('连 paid-primary 都没有就选第一个;空列表返回默认 id', () => {
    expect(resolvePoolId([pool('x'), pool('y')], 'gone')).toBe('x')
    expect(resolvePoolId([], 'gone')).toBe(DEFAULT_POOL_ID)
  })
})

describe('poolId 记忆', () => {
  it('默认是 paid-primary;老设置文件没有 poolId 也补上', async () => {
    expect(DEFAULT_SETTINGS.poolId).toBe(DEFAULT_POOL_ID)
    files.set(
      'spigot/settings.json',
      JSON.stringify({ pushUrl: 'x', pushKey: 'y' }),
    )
    expect((await loadSettings()).poolId).toBe(DEFAULT_POOL_ID)
  })

  it('savePoolId 写进设置文件,下次 loadSettings 读回来(刷新后保留)', async () => {
    await savePoolId('paid-backup')
    expect((await loadSettings()).poolId).toBe('paid-backup')
  })

  it('savePoolId 只改 poolId,不拿旧值盖掉别处改过的地址和密钥', async () => {
    await saveSettings({ ...SETTINGS, pushUrl: 'https://new.example/push' })
    await savePoolId('free-a')
    const s = await loadSettings()
    expect(s.poolId).toBe('free-a')
    expect(s.pushUrl).toBe('https://new.example/push')
    expect(s.pushKey).toBe('<PUSH_KEY>')
  })
})
