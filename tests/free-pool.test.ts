import assert from 'node:assert/strict'

import { beforeEach, test, vi } from 'vitest'

const fetchMock = vi.fn()
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: (...a: unknown[]) => fetchMock(...a) }))
// deno-push.ts 只被当类型引用;为保险起见把它的运行时依赖也挡掉
vi.mock('@/services/deno-push', () => ({}))

const { FreePoolError, fetchFreePool, fetchFreeStatus, harvestLabel, serverUrlOf, shareLinksOf } =
  await import(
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

test('harvestLabel:四种状态映射到文案 key 和颜色', () => {
  assert.deepEqual(harvestLabel('ok'), { key: 'ok', color: 'success' })
  assert.deepEqual(harvestLabel('degraded'), { key: 'degraded', color: 'warning' })
  assert.deepEqual(harvestLabel('overdue'), { key: 'overdue', color: 'error' })
  assert.deepEqual(harvestLabel('never'), { key: 'never', color: 'default' })
})

/** 断言抛出的是某种 FreePoolError —— 页面靠 kind 选中英文提示。 */
async function rejectsKind(p: Promise<unknown>, kind: string) {
  await assert.rejects(p, (e: unknown) => e instanceof FreePoolError && e.kind === kind)
}

test('错误分类:没配密钥 / 401 / 404 / HTML / 503 / 网络失败 / 其它', async () => {
  await rejectsKind(fetchFreePool({ ...S, pushUrl: '' }), 'noConfig')
  fetchMock.mockResolvedValueOnce(resp(401, 'Unauthorized'))
  await rejectsKind(fetchFreePool(S), 'unauthorized')
  fetchMock.mockResolvedValueOnce(resp(404, 'Not Found'))
  await rejectsKind(fetchFreeStatus(S), 'notDeployed')
  fetchMock.mockResolvedValueOnce(resp(200, '<!doctype html><html>'))
  await rejectsKind(fetchFreeStatus(S), 'notDeployed')
  fetchMock.mockResolvedValueOnce(resp(503, '{"error":"未配置 DATABASE_URL"}'))
  await rejectsKind(fetchFreePool(S), 'noStorage')
  fetchMock.mockRejectedValueOnce(new Error('error sending request'))
  await rejectsKind(fetchFreeStatus(S), 'network')
  fetchMock.mockResolvedValueOnce(resp(500, 'boom'))
  await rejectsKind(fetchFreeStatus(S), 'http')
})

test('fetchFreePool:limit 下限夹到 1,非法值回落 500', async () => {
  fetchMock.mockResolvedValue(resp(200, JSON.stringify({ count: 0, nodes: [] })))
  await fetchFreePool(S, -5)
  await fetchFreePool(S, Number.NaN)
  assert.match(fetchMock.mock.calls[0][0], /limit=1$/)
  assert.match(fetchMock.mock.calls[1][0], /limit=500$/)
})

test('shareLinksOf:每行一条分享链接,空列表是空串', () => {
  assert.equal(shareLinksOf([{ uri: 'vless://a' }, { uri: 'trojan://b' }]), 'vless://a\ntrojan://b')
  assert.equal(shareLinksOf([]), '')
})
