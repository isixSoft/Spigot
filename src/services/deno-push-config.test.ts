/**
 * P-009c(Issue #28):用访问码换配置(POST <服务地址>/config)。
 *
 * 单独一个文件,因为要 mock @tauri-apps/plugin-http 和 plugin-fs(vi.mock 作用于整个文件)。
 * 重点:访问码不写进任何本地存储,错误 message 里不出现访问码和 pushKey。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const http = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: http.fetch }))

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('tauri-plugin-mihomo-api', () => ({
  delayProxyByName: vi.fn(),
  getProxies: vi.fn(),
}))

const fs = vi.hoisted(() => ({
  files: new Map<string, string>(),
  writeTextFile: vi.fn(),
}))
vi.mock('@tauri-apps/plugin-fs', () => ({
  BaseDirectory: { AppData: 1 },
  exists: vi.fn(async (p: string) => fs.files.has(p)),
  mkdir: vi.fn(async () => {}),
  readTextFile: vi.fn(async (p: string) => {
    const v = fs.files.get(p)
    if (v === undefined) throw new Error('not found')
    return v
  }),
  writeTextFile: fs.writeTextFile,
}))

import {
  ACCESS_CODE_RE,
  applyConfigByCode,
  checkAccessCode,
  ConfigCodeError,
  configUrlOf,
  DEFAULT_SETTINGS,
  fetchConfigByCode,
  mapConfigResponse,
  normalizeAccessCode,
  serviceUrlOf,
} from './deno-push'

// example 是保留域名,只当占位;码和密钥都是假的
const SERVICE = 'https://deno.example'
const CODE = 'ABCD2345'
const KEY = 'fake-push-key-xyz'
const OK_BODY = {
  pushUrl: 'https://deno.example/push',
  pushKey: KEY,
  maxNodes: 50,
  maxDelay: 600,
  minKeep: 5,
  geoipStrict: false,
}

function respond(status: number, body: string, contentType = 'application/json') {
  http.fetch.mockResolvedValueOnce(
    new Response(body, { status, headers: { 'content-type': contentType } }),
  )
}

/** 抓住 fetchConfigByCode 抛出的 ConfigCodeError */
async function failure(p: Promise<unknown>): Promise<ConfigCodeError> {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigCodeError)
    return e as ConfigCodeError
  }
  throw new Error('expected ConfigCodeError')
}

beforeEach(() => {
  http.fetch.mockReset()
  fs.files.clear()
  fs.writeTextFile.mockReset()
  fs.writeTextFile.mockImplementation(async (p: string, v: string) => {
    fs.files.set(p, v)
  })
})

describe('访问码格式校验', () => {
  it('字符集与服务端 CHARS 一致:没有 I、O、0、1', () => {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    for (const c of chars) expect(ACCESS_CODE_RE.test(c.repeat(8))).toBe(true)
    for (const c of 'IO01') expect(ACCESS_CODE_RE.test(c.repeat(8))).toBe(false)
  })

  it('小写转大写', () => {
    expect(checkAccessCode('abcd2345')).toBe('ABCD2345')
    expect(checkAccessCode('AbCd2345')).toBe('ABCD2345')
  })

  it('去掉首尾和中间的空白', () => {
    expect(checkAccessCode('  ABCD2345\n')).toBe('ABCD2345')
    expect(checkAccessCode('ABCD 2345')).toBe('ABCD2345')
    expect(checkAccessCode('\tab cd 23 45 ')).toBe('ABCD2345')
    expect(normalizeAccessCode(' ab cd ')).toBe('ABCD')
  })

  it('长度不是 8 位不通过', () => {
    expect(checkAccessCode('')).toBeNull()
    expect(checkAccessCode('   ')).toBeNull()
    expect(checkAccessCode('ABCD234')).toBeNull()
    expect(checkAccessCode('ABCD23456')).toBeNull()
  })

  it('含非法字符不通过(I、O、0、1、符号、全角)', () => {
    expect(checkAccessCode('ABCD234I')).toBeNull()
    expect(checkAccessCode('ABCD234O')).toBeNull()
    expect(checkAccessCode('ABCD2340')).toBeNull()
    expect(checkAccessCode('ABCD2341')).toBeNull()
    expect(checkAccessCode('ABCD-234')).toBeNull()
    expect(checkAccessCode('ABCD234Ａ')).toBeNull()
  })

  it('格式不对时不发请求', async () => {
    const e = await failure(fetchConfigByCode(SERVICE, 'ABCD2340'))
    expect(e.code).toBe('invalid_code')
    expect(http.fetch).not.toHaveBeenCalled()
  })
})

describe('服务地址', () => {
  it('/config 与服务地址同源', () => {
    expect(configUrlOf('https://deno.example')).toBe('https://deno.example/config')
    expect(configUrlOf('https://deno.example/push')).toBe('https://deno.example/config')
    expect(configUrlOf(' https://deno.example:8443/ ')).toBe('https://deno.example:8443/config')
    expect(configUrlOf('')).toBeNull()
    expect(configUrlOf('deno.example')).toBeNull()
  })

  it('默认服务地址取推送地址的 origin', () => {
    expect(serviceUrlOf('https://deno.example/push')).toBe('https://deno.example')
    expect(serviceUrlOf('')).toBe('')
  })

  it('不是 https 不发请求(响应里有 pushKey)', async () => {
    const e = await failure(fetchConfigByCode('http://deno.example', CODE))
    expect(e.code).toBe('insecure')
    expect(http.fetch).not.toHaveBeenCalled()
  })

  it('不是合法网址不发请求', async () => {
    const e = await failure(fetchConfigByCode('not a url', CODE))
    expect(e.code).toBe('invalid_url')
    expect(http.fetch).not.toHaveBeenCalled()
  })

  it('本机 http 放行', async () => {
    respond(200, JSON.stringify({ ...OK_BODY, pushUrl: 'http://localhost:8000/push' }))
    const cfg = await fetchConfigByCode('http://localhost:8000', CODE)
    expect(cfg.pushUrl).toBe('http://localhost:8000/push')
    expect(http.fetch.mock.calls[0][0]).toBe('http://localhost:8000/config')
  })
})

describe('请求', () => {
  it('POST JSON,body 只有规范化后的 code,不带 Authorization,不跟随重定向', async () => {
    respond(200, JSON.stringify(OK_BODY))
    await fetchConfigByCode(SERVICE, ' abcd 2345 ')
    expect(http.fetch).toHaveBeenCalledTimes(1)
    const [url, init] = http.fetch.mock.calls[0]
    expect(url).toBe('https://deno.example/config')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ code: 'ABCD2345' })
    expect(init.headers['content-type']).toBe('application/json')
    const headerNames = Object.keys(init.headers).map((k) => k.toLowerCase())
    expect(headerNames).not.toContain('authorization')
    expect(init.maxRedirections).toBe(0)
  })
})

describe('成功时字段映射', () => {
  it('6 个字段原样映射', async () => {
    respond(200, JSON.stringify(OK_BODY))
    expect(await fetchConfigByCode(SERVICE, CODE)).toEqual(OK_BODY)
  })

  it('旧表透传的字符串数字也能用;不合法的数字/布尔保留原值', () => {
    const base = { ...DEFAULT_SETTINGS, maxNodes: 77, minKeep: 3, geoipStrict: true }
    const cfg = mapConfigResponse(
      { ...OK_BODY, maxNodes: 'abc', maxDelay: '900', minKeep: 0, geoipStrict: 'false' },
      base,
    )
    expect(cfg.maxNodes).toBe(77)
    expect(cfg.maxDelay).toBe(900)
    expect(cfg.minKeep).toBe(3)
    expect(cfg.geoipStrict).toBe(true)
  })

  it('缺 pushUrl 或 pushKey 算返回不对', async () => {
    respond(200, JSON.stringify({ ...OK_BODY, pushKey: '' }))
    expect((await failure(fetchConfigByCode(SERVICE, CODE))).code).toBe('bad_response')
    respond(200, JSON.stringify({ ...OK_BODY, pushUrl: undefined }))
    expect((await failure(fetchConfigByCode(SERVICE, CODE))).code).toBe('bad_response')
  })

  it('返回的推送地址不是 https 不接受', async () => {
    respond(200, JSON.stringify({ ...OK_BODY, pushUrl: 'http://deno.example/push' }))
    expect((await failure(fetchConfigByCode(SERVICE, CODE))).code).toBe('bad_response')
  })

  it('200 但不是 JSON 算返回不对', async () => {
    respond(200, 'ok', 'text/plain')
    expect((await failure(fetchConfigByCode(SERVICE, CODE))).code).toBe('bad_response')
  })
})

describe('失败的提示', () => {
  const cases: Array<[number, string, string, string]> = [
    [401, '{"error":"unauthorized"}', 'application/json', 'unauthorized'],
    [429, '{"error":"too many requests"}', 'application/json', 'rate_limited'],
    [503, '{"error":"unavailable"}', 'application/json', 'unavailable'],
    [400, '{"error":"bad request"}', 'application/json', 'http'],
    [500, 'oops', 'text/plain', 'http'],
    [404, 'Not Found', 'text/plain', 'outdated'],
    [405, '', 'text/plain', 'outdated'],
    [302, '', 'text/plain', 'http'],
  ]
  for (const [status, body, ct, code] of cases) {
    it(`HTTP ${status} → ${code}`, async () => {
      respond(status, body, ct)
      const e = await failure(fetchConfigByCode(SERVICE, CODE))
      expect(e.code).toBe(code)
      expect(e.status).toBe(status)
    })
  }

  it('返回 HTML(服务端没有 /config,落到默认网页)→ outdated', async () => {
    respond(200, '<!doctype html><title>home</title>', 'text/html; charset=utf-8')
    expect((await failure(fetchConfigByCode(SERVICE, CODE))).code).toBe('outdated')
    respond(200, '  <html></html>', 'application/octet-stream')
    expect((await failure(fetchConfigByCode(SERVICE, CODE))).code).toBe('outdated')
  })

  it('连不上 → network', async () => {
    http.fetch.mockRejectedValueOnce(new Error(`connect failed ${CODE}`))
    const e = await failure(fetchConfigByCode(SERVICE, CODE))
    expect(e.code).toBe('network')
  })

  it('任何失败的 message 里都没有访问码和 pushKey', async () => {
    const bodies: Array<[number, string, string]> = [
      [401, '{"error":"unauthorized"}', 'application/json'],
      [500, `${CODE} ${KEY}`, 'text/plain'],
      [404, `<html>${CODE} ${KEY}</html>`, 'text/html'],
      [200, JSON.stringify({ ...OK_BODY, pushUrl: 'http://x.example/push' }), 'application/json'],
      [200, `not json ${KEY}`, 'text/plain'],
    ]
    for (const [status, body, ct] of bodies) {
      respond(status, body, ct)
      const e = await failure(fetchConfigByCode(SERVICE, CODE))
      expect(e.message).not.toContain(CODE)
      expect(e.message).not.toContain(KEY)
    }
    http.fetch.mockRejectedValueOnce(new Error(`connect failed ${CODE}`))
    const net = await failure(fetchConfigByCode(SERVICE, CODE))
    expect(net.message).not.toContain(CODE)
    const bad = await failure(fetchConfigByCode(SERVICE, 'ABCD2340'))
    expect(bad.message).not.toContain('ABCD2340')
  })
})

describe('applyConfigByCode:保存', () => {
  const FILE = 'spigot/settings.json'

  it('合并进现有设置并保存,poolId 等其它字段不动', async () => {
    fs.files.set(FILE, JSON.stringify({ ...DEFAULT_SETTINGS, poolId: 'free-a' }))
    respond(200, JSON.stringify(OK_BODY))
    const next = await applyConfigByCode(SERVICE, CODE)
    expect(next).toEqual({ ...DEFAULT_SETTINGS, ...OK_BODY, poolId: 'free-a' })
    expect(JSON.parse(fs.files.get(FILE)!)).toEqual(next)
  })

  it('访问码不写入任何本地存储', async () => {
    const lower = 'abcd2345'
    respond(200, JSON.stringify(OK_BODY))
    const next = await applyConfigByCode(SERVICE, ` ${lower} `)
    expect(fs.writeTextFile).toHaveBeenCalledTimes(1)
    // 保存的对象里没有 code 字段,任何写入内容里都没有访问码(大小写都查)
    expect(Object.keys(next)).not.toContain('code')
    for (const [, content] of fs.writeTextFile.mock.calls) {
      const text = String(content)
      expect(text).not.toContain(CODE)
      expect(text).not.toContain(lower)
      expect(Object.keys(JSON.parse(text))).not.toContain('code')
    }
    expect(fs.files.size).toBe(1)
  })

  it('失败时不写设置文件', async () => {
    fs.files.set(FILE, JSON.stringify(DEFAULT_SETTINGS))
    respond(401, '{"error":"unauthorized"}')
    await failure(applyConfigByCode(SERVICE, CODE))
    expect(fs.writeTextFile).not.toHaveBeenCalled()
  })
})
