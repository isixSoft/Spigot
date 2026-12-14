/**
 * 端到端:Spigot 的真客户端代码走真 HTTP 打本地假 nodes-sub(Issue #64)。
 *
 * 只 mock 掉 @tauri-apps/plugin-http 的 fetch,换成 Node 自带的 fetch(去掉它不认识的
 * connectTimeout),请求真的发到 scripts/fake-nodes-sub.mjs 起的 127.0.0.1 随机端口。
 * 假服务的返回格式照 nodes-sub main;这里验证客户端和它能对上。
 */
import assert from 'node:assert/strict'

import { afterEach, beforeEach, describe, test, vi } from 'vitest'

vi.mock('@tauri-apps/plugin-http', () => ({
  fetch: (url: string, init: Record<string, unknown> = {}) => {
    const { connectTimeout: _ignored, ...rest } = init
    return fetch(url, rest as RequestInit)
  },
}))

const fake = await import('../scripts/fake-nodes-sub.mjs')
const {
  DEFAULT_SETTINGS,
  fetchConfigByCode,
  fetchPools,
  fetchRemotePool,
  getServiceState,
  publishToPool,
  PoolsError,
  pushRows,
  setServiceState,
} = await import('@/services/deno-push')
const { fetchFreePool, fetchFreeStatus, FreePoolError, publishFreeNodes } = await import(
  '@/services/free-pool'
)
const { savePoolFilter } = await import('@/services/pool-filter-api')

type Fake = Awaited<ReturnType<typeof fake.startFakeNodesSub>>
let srv: Fake

async function start(scenario = 'ok') {
  srv = await fake.startFakeNodesSub({ port: 0, scenario })
  return { ...DEFAULT_SETTINGS, pushUrl: srv.pushUrl, pushKey: srv.state.pushKey, minKeep: 2 }
}

afterEach(async () => {
  await srv?.close()
})

describe('发布版默认不指向假服务', () => {
  test('DEFAULT_SETTINGS 的推送地址为空,不含本机地址', () => {
    assert.equal(DEFAULT_SETTINGS.pushUrl, '')
    assert.doesNotMatch(JSON.stringify(DEFAULT_SETTINGS), /localhost|127\.0\.0\.1/)
  })

  test('假服务只绑 127.0.0.1', async () => {
    await start()
    const addr = srv.server.address()
    assert.ok(addr && typeof addr === 'object')
    assert.equal(addr.address, '127.0.0.1')
  })
})

describe('/push 与 /switch', () => {
  let settings: Awaited<ReturnType<typeof start>>
  beforeEach(async () => {
    settings = await start()
  })

  test('fetchRemotePool 读到种子节点', async () => {
    const pool = await fetchRemotePool(settings)
    assert.equal(pool.count, 3)
    assert.equal(pool.nodes.length, 3)
    assert.ok(pool.nodes.every((n) => !n.disabled))
  })

  test('pushRows 推上去,再读回来一致(末尾是时间戳节点)', async () => {
    const rows = ['vless', 'trojan', 'vless'].map((proto, i) => ({
      name: `n${i}`,
      proto,
      server: `192.0.2.${20 + i}`,
      port: 443,
      ip: `192.0.2.${20 + i}`,
      cc: 'HK',
      delay: 100,
      uri: `${proto}://fake-${i}@192.0.2.${20 + i}:443#n${i}`,
    }))
    const report = await pushRows(settings, rows)
    assert.equal(report.ok, true, report.message)
    const back = await fetchRemotePool(settings)
    const uris = back.nodes.map((n) => n.uri)
    for (const r of rows) assert.ok(uris.includes(r.uri), `缺 ${r.uri}`)
    assert.match(uris[uris.length - 1], /@127\.0\.0\.1:1/)
  })

  test('服务开关 GET / POST', async () => {
    assert.equal((await getServiceState(settings)).up, true)
    assert.equal((await setServiceState(settings, false)).up, false)
    assert.equal((await getServiceState(settings)).up, false)
  })

  test('密钥不对 → 401', async () => {
    await assert.rejects(fetchRemotePool({ ...settings, pushKey: 'wrong' }), /HTTP 401/)
  })
})

describe('/pools', () => {
  let settings: Awaited<ReturnType<typeof start>>
  beforeEach(async () => {
    settings = await start()
  })

  test('fetchPools 列出两个池', async () => {
    const pools = await fetchPools(settings)
    assert.deepEqual(
      pools.map((p) => p.id),
      ['paid-primary', 'free-published'],
    )
  })

  test('savePoolFilter 改规则后,发布按规则过滤', async () => {
    const pool = await savePoolFilter(settings, 'free-published', {
      filterInclude: [],
      filterExclude: ['*bad-host*'],
    })
    assert.deepEqual(pool.filterExclude, ['*bad-host*'])
    const res = await publishToPool(
      settings,
      'free-published',
      [
        { uri: 'vless://a@ok.example.com:443#a', name: 'a', protocol: 'vless' },
        { uri: 'vless://a@bad-host.example.com:443#b', name: 'b', protocol: 'vless' },
      ],
      'append',
    )
    assert.equal(res.published, 1)
    assert.equal(res.filtered, 1)
    const after = await fetchPools(settings)
    assert.equal(after.find((p) => p.id === 'free-published')?.nodeCount, 1)
  })

  test('没配数据库(nodb 场景)→ 503', async () => {
    await srv.close()
    const s = await start('nodb')
    await assert.rejects(fetchPools(s), (e: unknown) => e instanceof PoolsError)
  })
})

describe('/config 访问码', () => {
  test('对的码换到本机推送地址和密钥;错的码被拒', async () => {
    await start()
    const cfg = await fetchConfigByCode(srv.baseUrl, ' fake 2345 ')
    assert.equal(cfg.pushUrl, srv.pushUrl)
    assert.equal(cfg.pushKey, srv.state.pushKey)
    await assert.rejects(fetchConfigByCode(srv.baseUrl, 'ABCD2345'))
  })
})

describe('/free/*', () => {
  test('免费池列表、状态、发布到 free-published', async () => {
    const settings = await start()
    const pool = await fetchFreePool(settings, 10)
    assert.equal(pool.count, 10)
    assert.ok(pool.nodes.every((n) => /^[0-9a-f]{64}$/.test(n.uriHash)))
    const status = await fetchFreeStatus(settings)
    assert.equal(status.harvest.state, 'ok')
    assert.equal(status.pool.total, 24)
    const res = await publishFreeNodes(settings, pool.nodes.slice(0, 3))
    assert.equal(res.published, 3)
  })

  test.each(['degraded', 'overdue', 'never'] as const)('场景 %s 的健康状态', async (scenario) => {
    const settings = await start(scenario)
    assert.equal((await fetchFreeStatus(settings)).harvest.state, scenario)
  })

  test('没配数据库 → noStorage;密钥不对 → unauthorized', async () => {
    const settings = await start('nodb')
    await assert.rejects(
      fetchFreeStatus(settings),
      (e: unknown) => e instanceof FreePoolError && e.kind === 'noStorage',
    )
    await assert.rejects(
      fetchFreePool({ ...settings, pushKey: 'wrong' }),
      (e: unknown) => e instanceof FreePoolError && e.kind === 'unauthorized',
    )
  })
})

describe('/free/verify 与订阅(下一版要用,先把假服务本身测住)', () => {
  test('上报一轮后,/free/pool json 带上实测字段,/free/status 有这一轮', async () => {
    const settings = await start()
    const pool = await fetchFreePool(settings, 2)
    const auth = { authorization: `Bearer ${settings.pushKey}`, 'content-type': 'application/json' }
    const r = await fetch(`${srv.baseUrl}/free/verify`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        results: [
          { uriHash: pool.nodes[0].uriHash, ok: true, latencyMs: 120 },
          { uriHash: pool.nodes[1].uriHash, ok: false, latencyMs: null },
        ],
      }),
    })
    assert.equal(r.status, 200)
    assert.equal((await r.json()).saved, 2)
    const again = (await (
      await fetch(`${srv.baseUrl}/free/pool?format=json&limit=2`, { headers: auth })
    ).json()) as { nodes: Array<{ lastOk: boolean | null; lastLatencyMs: number | null }> }
    assert.deepEqual(
      again.nodes.map((n) => [n.lastOk, n.lastLatencyMs]),
      [
        [true, 120],
        [false, null],
      ],
    )
    const st = (await (await fetch(`${srv.baseUrl}/free/status`, { headers: auth })).json()) as {
      checks: { latestRound: number; rounds: Array<{ total: number; ok: number; passRate: number }> }
    }
    assert.equal(st.checks.latestRound, 1)
    assert.deepEqual(
      [st.checks.rounds[0].total, st.checks.rounds[0].ok, st.checks.rounds[0].passRate],
      [2, 1, 0.5],
    )
    const bad = await fetch(`${srv.baseUrl}/free/verify`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ results: [{ uriHash: 'xyz', ok: true }] }),
    })
    assert.equal(bad.status, 400)
  })

  test('订阅 /l/dev/dev 是 base64,末尾是时间戳节点;设备不对 404', async () => {
    await start()
    const r = await fetch(`${srv.baseUrl}/l/dev/dev/clash`)
    assert.equal(r.status, 200)
    const lines = Buffer.from(await r.text(), 'base64').toString('utf8').trim().split('\n')
    assert.equal(lines.length, 4)
    assert.match(lines[lines.length - 1], /@127\.0\.0\.1:1/)
    assert.equal((await fetch(`${srv.baseUrl}/l/dev/nope`)).status, 404)
  })
})
