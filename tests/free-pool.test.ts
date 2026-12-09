import assert from 'node:assert/strict'

import { beforeEach, test, vi } from 'vitest'

const fetchMock = vi.fn()
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: (...a: unknown[]) => fetchMock(...a) }))
// deno-push.ts 只被当类型引用;为保险起见把它的运行时依赖也挡掉
vi.mock('@/services/deno-push', () => ({}))

const { fetchFreePool, fetchFreeStatus, harvestLabel, serverUrlOf } = await import(
  '@/services/free-pool'
)

const S = {
  pushUrl: 'https://sub.example.com/push',
  pushKey: 'k',
  maxNodes: 100,
  maxDelay: 800,
  minKeep: 10,
  geoipStrict: true,
}

function resp(status: number, body: string) {
  return { ok: status >= 200 && status < 300, status, text: async () => body }
}

beforeEach(() => fetchMock.mockReset())

test('serverUrlOf:从 pushUrl 推出同一台服务器的路径;不合法返回 null', () => {
  assert.equal(serverUrlOf(S.pushUrl, '/free/status'), 'https://sub.example.com/free/status')
  assert.equal(serverUrlOf('', '/free/status'), null)
})

test('fetchFreePool:带密钥请求 /free/pool?format=json,limit 被夹在 1..5000', async () => {
  fetchMock.mockResolvedValue(resp(200, JSON.stringify({ count: 1, nodes: [{ uri: 'vless://x' }] })))
  const p = await fetchFreePool(S, 99999)
  assert.equal(p.count, 1)
  const [url, init] = fetchMock.mock.calls[0]
  assert.equal(url, 'https://sub.example.com/free/pool?format=json&limit=5000')
  assert.equal(init.headers.authorization, 'Bearer k')
})

test('fetchFreeStatus:正常返回解析成对象', async () => {
  const body = { harvest: { state: 'ok', message: 'm' }, pool: { total: 3, creds: 2, byProto: [] }, at: 't' }
  fetchMock.mockResolvedValue(resp(200, JSON.stringify(body)))
  const s = await fetchFreeStatus(S)
  assert.equal(s.harvest.state, 'ok')
  assert.equal(s.pool.total, 3)
})

test('没配地址或密钥:不发请求,直接报错', async () => {
  await assert.rejects(fetchFreeStatus({ ...S, pushKey: '' }), /还没配好/)
  assert.equal(fetchMock.mock.calls.length, 0)
})

test('401 说清是密钥不对;返回 HTML 说清是服务端没更新', async () => {
  fetchMock.mockResolvedValueOnce(resp(401, 'Unauthorized'))
  await assert.rejects(fetchFreeStatus(S), /密钥不对/)
  fetchMock.mockResolvedValueOnce(resp(200, '<!doctype html><html>'))
  await assert.rejects(fetchFreeStatus(S), /还没更新/)
})

test('harvestLabel:四种状态都有中文标签', () => {
  assert.equal(harvestLabel('ok').color, 'success')
  assert.equal(harvestLabel('overdue').color, 'error')
  assert.equal(harvestLabel('never').text, '还没抓过')
})
