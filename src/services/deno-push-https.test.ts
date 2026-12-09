/**
 * B-2(Issue #27):带 PUSH_KEY 的请求只发到 https。
 *
 * 单独一个文件,因为要 mock @tauri-apps/plugin-http(vi.mock 作用于整个文件)。
 * 每个「被拒」的用例都断言 mock 的 fetch **一次都没被调用** —— 检查必须在发请求之前。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const http = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: http.fetch }))

const core = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: core.invoke }))

vi.mock('@tauri-apps/plugin-fs', () => ({
  BaseDirectory: { AppData: 1 },
  exists: vi.fn(async () => false),
  mkdir: vi.fn(async () => {}),
  readTextFile: vi.fn(async () => {
    throw new Error('not found')
  }),
  writeTextFile: vi.fn(async () => {}),
}))

import {
  assertSecureEndpoint,
  checkSecureEndpoint,
  DEFAULT_SETTINGS,
  fetchPools,
  fetchRemotePool,
  getServiceState,
  InsecureEndpointError,
  type NodeRow,
  PoolsError,
  pushRows,
  pushToDeno,
  pushUrlForSave,
  setServiceState,
} from './deno-push'

// example 是保留域名,只当占位,不是真实服务地址
const HTTPS = 'https://deno.example/push'
const HTTP_REMOTE = 'http://deno.example/push'
const KEY = '<PUSH_KEY>'

const settingsAt = (pushUrl: string) => ({ ...DEFAULT_SETTINGS, pushUrl, pushKey: KEY })

function rows(n: number): NodeRow[] {
  return Array.from({ length: n }, (_, i) => ({
    name: `n${i}`,
    proto: 'vless',
    server: `s${i}.example`,
    port: 443,
    ip: null,
    cc: 'US',
    delay: 100,
    uri: `vless://id@s${i}.example:443#n${i}`,
  }))
}

beforeEach(() => {
  http.fetch.mockReset()
  core.invoke.mockReset()
})

describe('checkSecureEndpoint / assertSecureEndpoint', () => {
  it('https 通过', () => {
    expect(checkSecureEndpoint('https://deno.example/push')).toBeNull()
    expect(checkSecureEndpoint('https://deno.example:8443/push?x=1')).toBeNull()
    expect(checkSecureEndpoint('HTTPS://DENO.EXAMPLE/push')).toBeNull()
    expect(() => assertSecureEndpoint(HTTPS)).not.toThrow()
  })

  it('本机回环的 http 通过:localhost / 127.0.0.1 / [::1]', () => {
    expect(checkSecureEndpoint('http://localhost:8000/push')).toBeNull()
    expect(checkSecureEndpoint('http://LOCALHOST/push')).toBeNull()
    expect(checkSecureEndpoint('http://127.0.0.1:8000/push')).toBeNull()
    expect(checkSecureEndpoint('http://[::1]:8000/push')).toBeNull()
  })

  it('http 远端地址被拒(insecure)', () => {
    expect(checkSecureEndpoint(HTTP_REMOTE)).toBe('insecure')
    expect(checkSecureEndpoint('http://192.168.1.2/push')).toBe('insecure')
    // 只认这三个主机名,不是"看起来像本机"就放行
    expect(checkSecureEndpoint('http://localhost.example/push')).toBe('insecure')
    expect(checkSecureEndpoint('http://127.0.0.1.example/push')).toBe('insecure')
    expect(checkSecureEndpoint('http://127.0.0.2/push')).toBe('insecure')
    expect(checkSecureEndpoint('ftp://deno.example/push')).toBe('insecure')
    expect(() => assertSecureEndpoint(HTTP_REMOTE)).toThrow(InsecureEndpointError)
  })

  it('非法 URL 被拒(invalid)', () => {
    expect(checkSecureEndpoint('')).toBe('invalid')
    expect(checkSecureEndpoint('not a url')).toBe('invalid')
    expect(checkSecureEndpoint('deno.example/push')).toBe('invalid')
    try {
      assertSecureEndpoint('not a url')
      throw new Error('应该抛错但没有')
    } catch (e) {
      expect(e).toBeInstanceOf(InsecureEndpointError)
      expect((e as InsecureEndpointError).reason).toBe('invalid')
    }
  })
})

describe('带 PUSH_KEY 的调用点:http 远端地址被拒且不发请求', () => {
  it('pushRows(POST /push)', async () => {
    const r = await pushRows(settingsAt(HTTP_REMOTE), rows(20))
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/https/)
    expect(http.fetch).not.toHaveBeenCalled()
  })

  it('pushRows:非法 URL 也不发请求', async () => {
    const r = await pushRows(settingsAt('not a url'), rows(20))
    expect(r.ok).toBe(false)
    expect(http.fetch).not.toHaveBeenCalled()
  })

  it('pushToDeno:地址不过关时连节点都不扫,也不发请求', async () => {
    const r = await pushToDeno(settingsAt(HTTP_REMOTE))
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/https/)
    expect(core.invoke).not.toHaveBeenCalled()
    expect(http.fetch).not.toHaveBeenCalled()
  })

  it('fetchRemotePool(GET /push)', async () => {
    await expect(fetchRemotePool(settingsAt(HTTP_REMOTE))).rejects.toBeInstanceOf(
      InsecureEndpointError,
    )
    expect(http.fetch).not.toHaveBeenCalled()
  })

  it('getServiceState(GET /switch)', async () => {
    await expect(getServiceState(settingsAt(HTTP_REMOTE))).rejects.toBeInstanceOf(
      InsecureEndpointError,
    )
    expect(http.fetch).not.toHaveBeenCalled()
  })

  it('setServiceState(POST /switch)', async () => {
    await expect(setServiceState(settingsAt(HTTP_REMOTE), false)).rejects.toBeInstanceOf(
      InsecureEndpointError,
    )
    expect(http.fetch).not.toHaveBeenCalled()
  })

  it('fetchPools(GET /pools)抛 PoolsError(insecure)', async () => {
    const err = await fetchPools(settingsAt(HTTP_REMOTE)).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PoolsError)
    expect((err as PoolsError).code).toBe('insecure')
    expect(http.fetch).not.toHaveBeenCalled()
  })
})

describe('带 PUSH_KEY 的调用点:https 和本机 http 照常发请求,带 Bearer 头', () => {
  const ok = (body: string) =>
    http.fetch.mockResolvedValueOnce(
      new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
    )

  it('pushRows 发到 https,头里带 Bearer 和 content-type', async () => {
    ok('ok')
    const r = await pushRows(settingsAt(HTTPS), rows(20))
    expect(r.ok).toBe(true)
    expect(http.fetch).toHaveBeenCalledTimes(1)
    const [url, init] = http.fetch.mock.calls[0]
    expect(url).toBe(HTTPS)
    expect(init.method).toBe('POST')
    expect(init.headers.authorization).toBe(`Bearer ${KEY}`)
    expect(init.headers['content-type']).toBe('text/plain; charset=utf-8')
  })

  it('fetchRemotePool 发到 http://localhost', async () => {
    ok('{"updatedAt":0,"count":0,"nodes":[]}')
    await fetchRemotePool(settingsAt('http://localhost:8000/push'))
    const [url, init] = http.fetch.mock.calls[0]
    expect(url).toBe('http://localhost:8000/push?format=json')
    expect(init.headers.authorization).toBe(`Bearer ${KEY}`)
  })

  it('getServiceState 发到 http://127.0.0.1', async () => {
    ok('{"up":true,"changedAt":0}')
    await getServiceState(settingsAt('http://127.0.0.1:8000/push'))
    expect(http.fetch.mock.calls[0][0]).toBe('http://127.0.0.1:8000/switch')
  })

  it('setServiceState 发到 http://[::1]', async () => {
    ok('{"up":false,"changedAt":0}')
    await setServiceState(settingsAt('http://[::1]:8000/push'), false)
    const [url, init] = http.fetch.mock.calls[0]
    expect(url).toBe('http://[::1]:8000/switch')
    expect(init.headers.authorization).toBe(`Bearer ${KEY}`)
    expect(init.headers['content-type']).toBe('application/json')
    expect(init.body).toBe('{"up":false}')
  })

  it('fetchPools 发到 https', async () => {
    ok('{"pools":[]}')
    await expect(fetchPools(settingsAt(HTTPS))).resolves.toEqual([])
    expect(http.fetch.mock.calls[0][0]).toBe('https://deno.example/pools')
  })
})

describe('pushUrlForSave(设置页保存推送地址)', () => {
  const LAST = 'https://old.example/push'

  it('https 和本机 http:存输入(去掉首尾空白)', () => {
    expect(pushUrlForSave(`  ${HTTPS} `, LAST)).toEqual({ pushUrl: HTTPS, problem: null })
    expect(pushUrlForSave('http://localhost:8000/push', LAST)).toEqual({
      pushUrl: 'http://localhost:8000/push',
      problem: null,
    })
  })

  it('http 远端地址:给出 insecure,不存输入,保留上一次的地址', () => {
    expect(pushUrlForSave(HTTP_REMOTE, LAST)).toEqual({ pushUrl: LAST, problem: 'insecure' })
  })

  it('非法 URL:给出 invalid,保留上一次的地址', () => {
    expect(pushUrlForSave('deno.example/push', LAST)).toEqual({
      pushUrl: LAST,
      problem: 'invalid',
    })
  })

  it('清空:存空串,不算错', () => {
    expect(pushUrlForSave('   ', LAST)).toEqual({ pushUrl: '', problem: null })
  })
})
