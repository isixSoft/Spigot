import assert from 'node:assert/strict'

import { beforeEach, test, vi } from 'vitest'

const fetchMock = vi.fn()
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: (...a: unknown[]) => fetchMock(...a) }))
// free-pool.ts 用到 deno-push.ts 的 assertSecureEndpoint(B-2)和 publishToPool(#30),
// 用真实实现;它们发请求也走上面 mock 掉的 plugin-http。

const {
  DEFAULT_FREE_PUBLISH_MODE,
  FREE_PUBLISHED_POOL_ID,
  FreePoolError,
  fetchFreePool,
  fetchFreeStatus,
  freePublishConfirmOf,
  freePublishDisabled,
  harvestLabel,
  publishFreeNodes,
  serverUrlOf,
  shareLinksOf,
  toFreePublishNodes,
} = await import('@/services/free-pool')
const { PublishError } = await import('@/services/deno-push')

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

// ---------------------------------------------------------------- B-2:HTTPS 检查(PR 37 遗留)

// example 是保留域名,只当占位
const HTTP_REMOTE = { ...S, pushUrl: 'http://sub.example.com/push' }

test('B-2:http 远端地址不发请求,报 insecure(/free/status 和 /free/pool)', async () => {
  await rejectsKind(fetchFreeStatus(HTTP_REMOTE), 'insecure')
  await rejectsKind(fetchFreePool(HTTP_REMOTE), 'insecure')
  assert.equal(fetchMock.mock.calls.length, 0)
})

test('B-2:本机 http(localhost / 127.0.0.1)照常发请求', async () => {
  fetchMock.mockResolvedValue(resp(200, JSON.stringify({ count: 0, nodes: [] })))
  await fetchFreePool({ ...S, pushUrl: 'http://localhost:8000/push' })
  await fetchFreePool({ ...S, pushUrl: 'http://127.0.0.1:8000/push' })
  assert.equal(fetchMock.mock.calls.length, 2)
  assert.equal(fetchMock.mock.calls[0][0], 'http://localhost:8000/free/pool?format=json&limit=500')
})

// ---------------------------------------------------------------- 发布到 free-published(#30)

const ROW = {
  uriHash: 'h1',
  uri: 'vless://u@1.2.3.4:443#a',
  proto: 'vless',
  name: 'a',
  server: '1.2.3.4',
  port: 443,
  endpointId: 'e',
  credId: 'c',
  sourceId: 's',
  firstSeen: 't0',
  lastSeen: 't1',
  seenCount: 3,
}
const ROW2 = { ...ROW, uriHash: 'h2', uri: 'trojan://p@5.6.7.8:443#b', proto: 'trojan', name: 'b' }

function jsonResp(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const PUBLISH_OK = {
  ok: true,
  poolId: 'free-published',
  mode: 'append',
  received: 2,
  published: 1,
  skipped: 0,
  deduped: 1,
  filtered: 0,
  updatedAt: 't',
}

test('toFreePublishNodes:只映射 uri / name / protocol(取 proto),去掉没有链接的行', () => {
  const out = toFreePublishNodes([ROW, { ...ROW, uri: '' }, ROW2])
  assert.deepEqual(out, [
    { uri: ROW.uri, name: 'a', protocol: 'vless' },
    { uri: ROW2.uri, name: 'b', protocol: 'trojan' },
  ])
  for (const n of out) assert.deepEqual(Object.keys(n).sort(), ['name', 'protocol', 'uri'])
})

test('publishFreeNodes:默认 append,POST 到 /pools/free-published/publish,body 只带三个字段', async () => {
  assert.equal(DEFAULT_FREE_PUBLISH_MODE, 'append')
  assert.equal(FREE_PUBLISHED_POOL_ID, 'free-published')
  fetchMock.mockResolvedValueOnce(jsonResp(200, PUBLISH_OK))
  const r = await publishFreeNodes(S, [ROW, ROW2])
  assert.equal(r.published, 1)
  assert.equal(r.deduped, 1)
  assert.equal(r.mode, 'append')
  const [url, init] = fetchMock.mock.calls[0]
  assert.equal(url, 'https://sub.example.com/pools/free-published/publish')
  assert.equal(init.method, 'POST')
  assert.equal(init.headers.authorization, 'Bearer k')
  const body = JSON.parse(init.body)
  assert.equal(body.mode, 'append')
  assert.deepEqual(body.nodes, [
    { uri: ROW.uri, name: 'a', protocol: 'vless' },
    { uri: ROW2.uri, name: 'b', protocol: 'trojan' },
  ])
})

test('publishFreeNodes:可选 replace', async () => {
  fetchMock.mockResolvedValueOnce(jsonResp(200, { ...PUBLISH_OK, mode: 'replace' }))
  const r = await publishFreeNodes(S, [ROW], 'replace')
  assert.equal(r.mode, 'replace')
  assert.equal(JSON.parse(fetchMock.mock.calls[0][1].body).mode, 'replace')
})

test('publishFreeNodes:http 远端地址不发请求,报 PublishError insecure', async () => {
  await assert.rejects(
    publishFreeNodes(HTTP_REMOTE, [ROW]),
    (e: unknown) => e instanceof PublishError && e.code === 'insecure',
  )
  assert.equal(fetchMock.mock.calls.length, 0)
})

test('publishFreeNodes:服务端错误按 P-010 分类(401)', async () => {
  fetchMock.mockResolvedValueOnce(jsonResp(401, { error: 'unauthorized' }))
  await assert.rejects(
    publishFreeNodes(S, [ROW]),
    (e: unknown) => e instanceof PublishError && e.code === 'unauthorized',
  )
})

test('freePublishDisabled:没选中节点或正在发布时禁用', () => {
  assert.equal(freePublishDisabled(0, false), true)
  assert.equal(freePublishDisabled(3, true), true)
  assert.equal(freePublishDisabled(3, false), false)
  // 勾选了但都没有链接 → 映射后 0 条,同样禁用
  assert.equal(freePublishDisabled(toFreePublishNodes([{ ...ROW, uri: '' }]).length, false), true)
})

test('freePublishConfirmOf:replace 要确认,append 不确认', () => {
  assert.deepEqual(freePublishConfirmOf('replace', 5), { id: 'free-published', count: 5 })
  assert.equal(freePublishConfirmOf('append', 5), null)
})
