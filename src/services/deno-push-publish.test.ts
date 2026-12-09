/**
 * P-010:publishToPool(POST /pools/{poolId}/publish)。
 *
 * 单独一个文件,因为要 mock @tauri-apps/plugin-http,vi.mock 会作用到整个文件。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const http = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: http.fetch }))

import {
  DEFAULT_SETTINGS,
  makeBatchTag,
  type NodeRow,
  parsePublishResult,
  publishConfirmOf,
  publishToPool,
  PublishError,
  publishUrlOf,
  toPublishNodes,
} from './deno-push'

const SETTINGS = {
  ...DEFAULT_SETTINGS,
  // example 是保留域名,只当占位,不是真实服务地址
  pushUrl: 'https://deno.example/push',
  pushKey: '<PUSH_KEY>',
}

const NODES = [
  { uri: 'vless://u@1.2.3.4:443#a', name: 'a', protocol: 'vless' },
  { uri: 'trojan://p@5.6.7.8:443#b', name: 'b', protocol: 'trojan' },
]

const JSON_CT = 'application/json; charset=utf-8'

function respond(status: number, body: string, contentType = JSON_CT) {
  http.fetch.mockResolvedValueOnce(
    new Response(body, { status, headers: { 'content-type': contentType } }),
  )
}

async function errorOf(p: Promise<unknown>): Promise<PublishError> {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(PublishError)
    return e as PublishError
  }
  throw new Error('应该抛错但没有')
}

const OK_BODY = {
  ok: true,
  poolId: 'paid-primary',
  mode: 'replace',
  received: 5,
  published: 3,
  skipped: 1,
  deduped: 1,
  filtered: 0,
  updatedAt: '2026-12-09T00:00:00.000Z',
}

beforeEach(() => {
  http.fetch.mockReset()
})

describe('publishUrlOf', () => {
  it('从 pushUrl 推出同源地址', () => {
    expect(publishUrlOf('https://deno.example/push', 'paid-primary')).toBe(
      'https://deno.example/pools/paid-primary/publish',
    )
  })

  it('poolId 编码进路径', () => {
    expect(publishUrlOf('https://deno.example/push', 'a b/c?d#e')).toBe(
      'https://deno.example/pools/a%20b%2Fc%3Fd%23e/publish',
    )
  })

  it('poolId 为空或 pushUrl 不合法返回 null', () => {
    expect(publishUrlOf('https://deno.example/push', '')).toBeNull()
    expect(publishUrlOf('not a url', 'paid-primary')).toBeNull()
  })
})

describe('toPublishNodes', () => {
  it('只取能转成链接的行,字段对应 PoolNodeInput', () => {
    const row = (name: string, uri: string): NodeRow => ({
      name,
      proto: 'vless',
      server: 'h',
      port: 443,
      ip: null,
      cc: null,
      delay: 0,
      uri,
    })
    expect(toPublishNodes([row('a', 'vless://x#a'), row('b', '')])).toEqual([
      { uri: 'vless://x#a', name: 'a', protocol: 'vless' },
    ])
  })
})

describe('publishToPool 请求', () => {
  it('replace:地址、方法、鉴权头、body 结构', async () => {
    respond(200, JSON.stringify(OK_BODY))
    await publishToPool(SETTINGS, 'paid-primary', NODES, 'replace', 'spigot-t1')

    expect(http.fetch).toHaveBeenCalledTimes(1)
    const [url, init] = http.fetch.mock.calls[0]
    expect(url).toBe('https://deno.example/pools/paid-primary/publish')
    expect(init.method).toBe('POST')
    expect(init.headers.authorization).toBe('Bearer <PUSH_KEY>')
    expect(init.headers['content-type']).toBe('application/json')
    expect(JSON.parse(init.body)).toEqual({ mode: 'replace', batchTag: 'spigot-t1', nodes: NODES })
  })

  it('append:body 里 mode 是 append', async () => {
    respond(200, JSON.stringify({ ...OK_BODY, mode: 'append' }))
    const r = await publishToPool(SETTINGS, 'paid-primary', NODES, 'append', 'spigot-t2')
    expect(JSON.parse(http.fetch.mock.calls[0][1].body).mode).toBe('append')
    expect(r.mode).toBe('append')
  })

  it('默认 replace,batchTag 自动生成', async () => {
    respond(200, JSON.stringify(OK_BODY))
    await publishToPool(SETTINGS, 'paid-primary', NODES)
    const body = JSON.parse(http.fetch.mock.calls[0][1].body)
    expect(body.mode).toBe('replace')
    expect(body.batchTag).toMatch(/^spigot-\d{4}-\d{2}-\d{2}T/)
  })

  it('poolId 里的特殊字符编码后发出', async () => {
    respond(200, JSON.stringify(OK_BODY))
    await publishToPool(SETTINGS, 'paid/x y', NODES)
    expect(http.fetch.mock.calls[0][0]).toBe('https://deno.example/pools/paid%2Fx%20y/publish')
  })
})

describe('publishToPool 返回计数', () => {
  it('解析 received / published / skipped / deduped / filtered', async () => {
    respond(200, JSON.stringify(OK_BODY))
    const r = await publishToPool(SETTINGS, 'paid-primary', NODES)
    expect(r).toEqual({
      poolId: 'paid-primary',
      mode: 'replace',
      received: 5,
      published: 3,
      skipped: 1,
      deduped: 1,
      filtered: 0,
      updatedAt: '2026-12-09T00:00:00.000Z',
    })
  })

  it('缺字段或不是数字时按 0', () => {
    expect(
      parsePublishResult({ published: '3', filtered: null }, { poolId: 'p', mode: 'append' }),
    ).toEqual({
      poolId: 'p',
      mode: 'append',
      received: 0,
      published: 0,
      skipped: 0,
      deduped: 0,
      filtered: 0,
      updatedAt: '',
    })
  })

  it('200 但不是 JSON → bad_response', async () => {
    respond(200, 'ok', 'text/plain')
    expect((await errorOf(publishToPool(SETTINGS, 'paid-primary', NODES))).code).toBe(
      'bad_response',
    )
  })
})

describe('publishToPool 错误', () => {
  it('400 → bad_request,带服务端 error', async () => {
    respond(400, JSON.stringify({ error: 'mode 只支持 replace 或 append' }))
    const e = await errorOf(publishToPool(SETTINGS, 'paid-primary', NODES))
    expect(e.code).toBe('bad_request')
    expect(e.status).toBe(400)
    expect(e.detail).toBe('mode 只支持 replace 或 append')
  })

  it('401 → unauthorized', async () => {
    respond(401, 'Unauthorized', 'text/plain')
    expect((await errorOf(publishToPool(SETTINGS, 'paid-primary', NODES))).code).toBe(
      'unauthorized',
    )
  })

  it('404 池不存在 → pool_not_found', async () => {
    respond(404, JSON.stringify({ error: '池不存在: nope' }))
    const e = await errorOf(publishToPool(SETTINGS, 'nope', NODES))
    expect(e.code).toBe('pool_not_found')
    expect(e.detail).toBe('池不存在: nope')
  })

  it('404 Not Found(旧服务端没有 publish 路由)→ outdated', async () => {
    respond(404, JSON.stringify({ error: 'Not Found' }))
    expect((await errorOf(publishToPool(SETTINGS, 'paid-primary', NODES))).code).toBe('outdated')
  })

  it('返回 HTML 或 405 → outdated', async () => {
    respond(200, '<!doctype html><p>hi</p>', 'text/html')
    expect((await errorOf(publishToPool(SETTINGS, 'paid-primary', NODES))).code).toBe('outdated')
    respond(405, 'Method Not Allowed', 'text/plain')
    expect((await errorOf(publishToPool(SETTINGS, 'paid-primary', NODES))).code).toBe('outdated')
  })

  it('503 → no_database', async () => {
    respond(503, JSON.stringify({ error: '未配置 DATABASE_URL,pools 没有存储后端' }))
    expect((await errorOf(publishToPool(SETTINGS, 'paid-primary', NODES))).code).toBe(
      'no_database',
    )
  })

  it('500 → http', async () => {
    respond(500, JSON.stringify({ error: '发布池节点失败' }))
    expect((await errorOf(publishToPool(SETTINGS, 'paid-primary', NODES))).code).toBe('http')
  })

  it('连不上 → network', async () => {
    http.fetch.mockRejectedValueOnce(new Error('boom'))
    expect((await errorOf(publishToPool(SETTINGS, 'paid-primary', NODES))).code).toBe('network')
  })

  it('没配置 / 没选池 / 非 https:不发请求', async () => {
    expect(
      (await errorOf(publishToPool({ ...SETTINGS, pushKey: '' }, 'paid-primary', NODES))).code,
    ).toBe('not_configured')
    expect((await errorOf(publishToPool(SETTINGS, '', NODES))).code).toBe('invalid_pool')
    expect(
      (
        await errorOf(
          publishToPool({ ...SETTINGS, pushUrl: 'http://deno.example/push' }, 'paid-primary', NODES),
        )
      ).code,
    ).toBe('insecure')
    expect(http.fetch).not.toHaveBeenCalled()
  })
})

describe('makeBatchTag', () => {
  it('固定格式', () => {
    expect(makeBatchTag(new Date('2026-12-09T01:02:03.000Z'))).toBe(
      'spigot-2026-12-09T01:02:03.000Z',
    )
  })
})

describe('publishConfirmOf', () => {
  const pool = { id: 'paid-primary', name: '付费主池', nodeCount: 42 }

  it('replace 要二次确认,带现有条数(nodeCount)和将发布条数', () => {
    expect(publishConfirmOf('replace', pool, 7)).toEqual({
      name: '付费主池',
      id: 'paid-primary',
      existing: 42,
      count: 7,
    })
  })

  it('append 不确认', () => {
    expect(publishConfirmOf('append', pool, 7)).toBeNull()
  })
})
