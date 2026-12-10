/**
 * P-012:savePoolFilter(PATCH /pools/{poolId})。
 *
 * 单独一个文件,因为要 mock @tauri-apps/plugin-http,vi.mock 会作用到整个文件。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const http = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: http.fetch }))

import { DEFAULT_SETTINGS } from './deno-push'
import {
  parsePoolFilterResult,
  PoolFilterError,
  poolFilterPatchBody,
  poolFilterUrlOf,
  savePoolFilter,
} from './pool-filter-api'

const SETTINGS = {
  ...DEFAULT_SETTINGS,
  // example 是保留域名,只当占位,不是真实服务地址
  pushUrl: 'https://deno.example/push',
  pushKey: '<PUSH_KEY>',
}

const JSON_CT = 'application/json; charset=utf-8'

const POOL = {
  id: 'paid-primary',
  name: 'Paid Primary',
  kind: 'paid',
  role: 'primary',
  priority: 10,
  enabled: true,
  subscribeEnabled: true,
  publishMode: 'manual',
  filterInclude: [],
  filterExclude: ['ss://*'],
  nodeCount: 3,
  updatedAt: '2026-12-09T00:00:00.000Z',
}

function respond(status: number, body: string, contentType = JSON_CT) {
  http.fetch.mockResolvedValueOnce(
    new Response(body, { status, headers: { 'content-type': contentType } }),
  )
}

async function errorOf(p: Promise<unknown>): Promise<PoolFilterError> {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(PoolFilterError)
    return e as PoolFilterError
  }
  throw new Error('应该抛错但没有')
}

beforeEach(() => {
  http.fetch.mockReset()
})

describe('poolFilterUrlOf', () => {
  it('从 pushUrl 推出同源地址,poolId 编码进路径', () => {
    expect(poolFilterUrlOf('https://deno.example/push', 'paid-primary')).toBe(
      'https://deno.example/pools/paid-primary',
    )
    expect(poolFilterUrlOf('https://deno.example/push', 'a b/c?d#e')).toBe(
      'https://deno.example/pools/a%20b%2Fc%3Fd%23e',
    )
  })

  it('poolId 为空或 pushUrl 不合法返回 null', () => {
    expect(poolFilterUrlOf('https://deno.example/push', '')).toBeNull()
    expect(poolFilterUrlOf('not a url', 'paid-primary')).toBeNull()
  })
})

describe('PATCH 请求体', () => {
  it('两个字段都给,规范化(trim、丢空白、保序、不去重)', () => {
    expect(
      poolFilterPatchBody({ filterInclude: [' a ', '', 'b', 'a'], filterExclude: undefined }),
    ).toEqual({ filterInclude: ['a', 'b', 'a'], filterExclude: [] })
  })

  it('地址、方法、鉴权头、body', async () => {
    respond(200, JSON.stringify({ ok: true, pool: POOL }))
    const pool = await savePoolFilter(SETTINGS, 'paid-primary', {
      filterInclude: [],
      filterExclude: ['  ss://*  ', ''],
    })
    expect(http.fetch).toHaveBeenCalledTimes(1)
    const [url, init] = http.fetch.mock.calls[0]
    expect(url).toBe('https://deno.example/pools/paid-primary')
    expect(init.method).toBe('PATCH')
    expect(init.headers.authorization).toBe('Bearer <PUSH_KEY>')
    expect(init.headers['content-type']).toBe('application/json')
    expect(JSON.parse(init.body)).toEqual({ filterInclude: [], filterExclude: ['ss://*'] })
    expect(pool).toEqual(POOL)
  })

  it('清空两侧 = 发两个空数组(关闭过滤)', async () => {
    respond(200, JSON.stringify({ ok: true, pool: { ...POOL, filterExclude: [] } }))
    await savePoolFilter(SETTINGS, 'paid-primary', { filterInclude: [], filterExclude: [] })
    expect(JSON.parse(http.fetch.mock.calls[0][1].body)).toEqual({
      filterInclude: [],
      filterExclude: [],
    })
  })
})

describe('返回体解析', () => {
  it('缺 pool 或规则数组 → bad_response', () => {
    expect(() => parsePoolFilterResult({ ok: true })).toThrow(PoolFilterError)
    expect(() => parsePoolFilterResult({ ok: true, pool: { ...POOL, filterInclude: null } })).toThrow(
      PoolFilterError,
    )
    expect(() => parsePoolFilterResult(null)).toThrow(PoolFilterError)
  })

  it('200 但不是 JSON → bad_response', async () => {
    respond(200, 'ok', 'text/plain')
    expect((await errorOf(savePoolFilter(SETTINGS, 'paid-primary', {}))).code).toBe('bad_response')
  })
})

describe('失败分类', () => {
  it('400 → bad_request,带服务端 error', async () => {
    respond(400, JSON.stringify({ error: 'filterExclude[0] 过长(单条最多 200 字符)' }))
    const e = await errorOf(savePoolFilter(SETTINGS, 'paid-primary', { filterExclude: ['a'] }))
    expect(e.code).toBe('bad_request')
    expect(e.detail).toBe('filterExclude[0] 过长(单条最多 200 字符)')
  })

  it('401 → unauthorized', async () => {
    respond(401, 'Unauthorized', 'text/plain')
    expect((await errorOf(savePoolFilter(SETTINGS, 'paid-primary', {}))).code).toBe('unauthorized')
  })

  it('404 池不存在 → pool_not_found', async () => {
    respond(404, JSON.stringify({ error: '池不存在: nope' }))
    expect((await errorOf(savePoolFilter(SETTINGS, 'nope', {}))).code).toBe('pool_not_found')
  })

  it('404 Not Found(旧服务端没有 PATCH 路由)→ outdated', async () => {
    respond(404, JSON.stringify({ error: 'Not Found' }))
    expect((await errorOf(savePoolFilter(SETTINGS, 'paid-primary', {}))).code).toBe('outdated')
  })

  it('405 或返回 HTML → outdated', async () => {
    respond(405, 'Method Not Allowed', 'text/plain')
    expect((await errorOf(savePoolFilter(SETTINGS, 'paid-primary', {}))).code).toBe('outdated')
    respond(200, '<!doctype html><html></html>', 'text/html')
    expect((await errorOf(savePoolFilter(SETTINGS, 'paid-primary', {}))).code).toBe('outdated')
  })

  it('503 → no_database', async () => {
    respond(503, JSON.stringify({ error: '未配置 DATABASE_URL' }))
    expect((await errorOf(savePoolFilter(SETTINGS, 'paid-primary', {}))).code).toBe('no_database')
  })

  it('500 → http', async () => {
    respond(500, JSON.stringify({ error: '修改池过滤规则失败' }))
    expect((await errorOf(savePoolFilter(SETTINGS, 'paid-primary', {}))).code).toBe('http')
  })

  it('连不上 → network', async () => {
    http.fetch.mockRejectedValueOnce(new Error('connect timeout'))
    expect((await errorOf(savePoolFilter(SETTINGS, 'paid-primary', {}))).code).toBe('network')
  })
})

describe('不发请求的情况', () => {
  it('没配置 / 没选池 / 非 https', async () => {
    expect(
      (await errorOf(savePoolFilter({ ...SETTINGS, pushKey: '' }, 'paid-primary', {}))).code,
    ).toBe('not_configured')
    expect((await errorOf(savePoolFilter(SETTINGS, '', {}))).code).toBe('invalid_pool')
    expect(
      (
        await errorOf(
          savePoolFilter({ ...SETTINGS, pushUrl: 'http://deno.example/push' }, 'paid-primary', {}),
        )
      ).code,
    ).toBe('insecure')
    expect(http.fetch).not.toHaveBeenCalled()
  })

  it('超过上限:本地拦下,带具体原因', async () => {
    const tooMany = await errorOf(
      savePoolFilter(SETTINGS, 'paid-primary', {
        filterInclude: Array.from({ length: 101 }, (_, i) => `r${i}`),
      }),
    )
    expect(tooMany.code).toBe('invalid_rules')
    expect(tooMany.problem).toEqual({ kind: 'too_many', field: 'filterInclude', max: 100 })

    const tooLong = await errorOf(
      savePoolFilter(SETTINGS, 'paid-primary', { filterExclude: ['x'.repeat(201)] }),
    )
    expect(tooLong.code).toBe('invalid_rules')
    expect(tooLong.problem).toMatchObject({ kind: 'too_long', field: 'filterExclude', line: 1 })
    expect(http.fetch).not.toHaveBeenCalled()
  })
})
