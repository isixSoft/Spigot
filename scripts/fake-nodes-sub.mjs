#!/usr/bin/env node
/**
 * 本地假 nodes-sub(Issue #64):开发和测试用,不依赖线上服务。
 *
 *   pnpm fake:nodes-sub                     # 默认 127.0.0.1:8787,场景 ok
 *   pnpm fake:nodes-sub -- --port 9000 --scenario overdue
 *
 * 开发版「Deno Push」设置里填启动时打印的推送地址(http://127.0.0.1:<端口>/push)和密钥。
 * Spigot 对带密钥的请求只放行 https 和本机 http(deno-push.ts checkSecureEndpoint),
 * 所以这里只绑 127.0.0.1。
 *
 * 返回格式照 nodes-sub main(2026-12-12)的 routes/push.ts、switch.ts、pools.ts、
 * config.ts、free.ts 和 routes/subscribe.ts。数据全在内存里,重启即清空。
 * 节点都是假的:example 保留域名和 192.0.2.0/24 文档地址,连不通。
 *
 * 场景(--scenario 或环境变量 FAKE_SCENARIO):
 *   ok        免费池抓取正常(默认)
 *   degraded  最近一轮有源失败
 *   overdue   超过 7 小时没有新一轮
 *   never     从没抓过,免费池是空的
 *   nodb      跟没配 DATABASE_URL 一样:/pools、/free/* 返回 503
 *
 * 没有依赖,只用 Node 自带模块。也被 tests/fake-nodes-sub.e2e.test.ts 当模块导入。
 */
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

export const FAKE_HOST = '127.0.0.1'
export const DEFAULT_PORT = 8787
export const DEFAULT_PUSH_KEY = 'fake-dev-push-key'
/** 假访问码。字符集与服务端 auth.ts 一致(大写去 I/O,数字去 0/1)。 */
export const DEFAULT_ACCESS_CODE = 'FAKE2345'
export const SCENARIOS = ['ok', 'degraded', 'overdue', 'never', 'nodb']

const OFF_PREFIX = '#OFF# '
const MARKER_URI_PREFIX = 'vless://00000000-0000-0000-0000-000000000000@127.0.0.1:1'
const CHECK_ROUNDS = 5
const NO_DB_ERROR = '未配置 DATABASE_URL,pools 没有存储后端'
const FREE_NO_DB_ERROR = '未配置 DATABASE_URL,免费池没有存储后端'
const SUB_FORMATS = new Set(['', 'clash', 'v2box', 'shadowrocket', 'singbox', 'surge'])

// ---------------------------------------------------------------- 假数据

const sha256 = (s) => createHash('sha256').update(s).digest('hex')

/** 付费池种子:三条假节点。 */
const PAID_SEED = [
  'vless://11111111-1111-4111-8111-111111111111@192.0.2.10:443?security=tls&sni=a.example.com&type=ws#%E9%A6%99%E6%B8%AF-01',
  'trojan://fake-password@192.0.2.11:443?sni=b.example.com#%E6%97%A5%E6%9C%AC-01',
  'anytls://fake-secret@192.0.2.12:8443?sni=c.example.com#%E7%BE%8E%E5%9B%BD-01',
]

const FREE_SOURCES = ['fake-src-a', 'fake-src-b', 'fake-src-c']

function makeFreeRows(now) {
  const protos = ['vless', 'trojan', 'ss', 'vmess']
  const rows = []
  for (let i = 0; i < 24; i++) {
    const proto = protos[i % protos.length]
    const server = `192.0.2.${100 + i}`
    const port = 443 + (i % 3)
    const name = `free-${proto}-${String(i + 1).padStart(2, '0')}`
    const uri =
      proto === 'ss'
        ? `ss://${Buffer.from(`aes-256-gcm:fake-pass-${i}`).toString('base64')}@${server}:${port}#${name}`
        : proto === 'vmess'
          ? `vmess://${Buffer.from(JSON.stringify({ v: '2', ps: name, add: server, port, id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, net: 'ws', tls: 'tls' })).toString('base64')}`
          : `${proto}://${proto === 'trojan' ? `fake-pass-${i}` : `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`}@${server}:${port}?security=tls#${name}`
    const lastSeen = new Date(now - (i % 5) * 3600_000).toISOString()
    rows.push({
      uriHash: sha256(uri),
      uri,
      proto,
      name,
      server,
      port,
      endpointId: sha256(`${server}:${port}`).slice(0, 16),
      credId: sha256(`cred-${i % 8}`).slice(0, 16),
      sourceId: FREE_SOURCES[i % FREE_SOURCES.length],
      firstSeen: new Date(now - 7 * 86400_000).toISOString(),
      lastSeen,
      seenCount: 1 + (i % 6),
    })
  }
  return rows
}

function makeHarvest(scenario, now) {
  const intervalHours = 6
  const overdueAfterHours = 7
  if (scenario === 'never') {
    return {
      state: 'never',
      message: '还没有任何一轮抓取记录',
      lastRunAt: null,
      hoursSinceLastRun: null,
      intervalHours,
      overdueAfterHours,
      lastRound: [],
      sourcesOk: 0,
      sourcesFailed: 0,
      keptLastRound: 0,
      missingSources: [...FREE_SOURCES],
    }
  }
  const hoursAgo = scenario === 'overdue' ? 9.5 : 1.2
  const ts = new Date(now - hoursAgo * 3600_000).toISOString()
  const lastRound = FREE_SOURCES.map((source, i) => {
    const failed = scenario === 'degraded' && i === 1
    return {
      ts,
      source,
      ok: !failed,
      parsed: failed ? 0 : 40 + i * 5,
      kept: failed ? 0 : 8 + i,
      err: failed ? 'HTTP 503(假的源错误)' : '',
    }
  })
  const sourcesFailed = lastRound.filter((r) => !r.ok).length
  const state = scenario === 'overdue' ? 'overdue' : sourcesFailed > 0 ? 'degraded' : 'ok'
  const message =
    state === 'overdue'
      ? `已经 ${hoursAgo} 小时没有新一轮(定时每 ${intervalHours} 小时)`
      : state === 'degraded'
        ? `最近一轮 ${sourcesFailed} 个源失败`
        : '定时抓取正常'
  return {
    state,
    message,
    lastRunAt: ts,
    hoursSinceLastRun: hoursAgo,
    intervalHours,
    overdueAfterHours,
    lastRound,
    sourcesOk: lastRound.length - sourcesFailed,
    sourcesFailed,
    keptLastRound: lastRound.reduce((n, r) => n + r.kept, 0),
    missingSources: [],
  }
}

function protocolOf(uri) {
  const m = /^([a-z0-9]+):\/\//i.exec(uri)
  return m ? m[1].toLowerCase() : ''
}

function nameOf(uri) {
  const h = uri.indexOf('#')
  if (h < 0) return ''
  try {
    return decodeURIComponent(uri.slice(h + 1))
  } catch {
    return uri.slice(h + 1)
  }
}

/** 照 push_pool.ts legacyRawToLines:明文行直接用,否则先 base64 解码。 */
function legacyRawToLines(raw) {
  let text = raw.trim()
  if (!text) return []
  if (!/^(#OFF# )?[a-z0-9]+:\/\//im.test(text)) {
    try {
      text = Buffer.from(text, 'base64').toString('utf8')
    } catch {
      return []
    }
  }
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
}

/** 照 nodes-sub pool_filter.ts:不分大小写;不含 * 按子串,含 * 时 * 匹配任意字符并整串匹配。 */
function ruleMatches(rule, uri) {
  const u = uri.toLowerCase()
  const r = rule.toLowerCase()
  if (!r.includes('*')) return u.includes(r)
  const re = new RegExp('^' + r.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
  return re.test(u)
}

function keptByFilter(pool, uri) {
  const inc = pool.filterInclude ?? []
  const exc = pool.filterExclude ?? []
  return (inc.length === 0 || inc.some((r) => ruleMatches(r, uri))) && !exc.some((r) => ruleMatches(r, uri))
}

function poolNode(uri, i, source, batchTag) {
  return {
    uriHash: sha256(uri),
    uri,
    name: nameOf(uri),
    protocol: protocolOf(uri),
    enabled: true,
    source,
    batchTag,
    meta: {},
    sortOrder: i,
    updatedAt: new Date().toISOString(),
  }
}

// ---------------------------------------------------------------- 状态

/**
 * 新建一份内存状态。opts:pushKey、accessCode、scenario、now(毫秒,测试用)。
 * 返回的对象可以直接改(测试里用来造数据)。
 */
export function createFakeState(opts = {}) {
  const now = opts.now ?? Date.now()
  const scenario = SCENARIOS.includes(opts.scenario) ? opts.scenario : 'ok'
  const pushRaw = PAID_SEED.join('\n')
  const paidNodes = PAID_SEED.map((u, i) => poolNode(u, i, 'seed', 'seed'))
  const t = new Date(now).toISOString()
  return {
    pushKey: opts.pushKey ?? DEFAULT_PUSH_KEY,
    accessCode: opts.accessCode ?? DEFAULT_ACCESS_CODE,
    scenario,
    pushRaw,
    pushUpdatedAt: now,
    service: { up: true, changedAt: 0 },
    pools: new Map([
      [
        'paid-primary',
        {
          pool: { id: 'paid-primary', name: '付费主力', kind: 'paid', role: 'primary', priority: 10, enabled: true, subscribeEnabled: true, publishMode: 'replace', filterInclude: [], filterExclude: [], updatedAt: t },
          nodes: paidNodes,
        },
      ],
      [
        'free-published',
        {
          pool: { id: 'free-published', name: '免费精选', kind: 'free', role: 'published', priority: 100, enabled: true, subscribeEnabled: true, publishMode: 'append', filterInclude: [], filterExclude: [], updatedAt: t },
          nodes: [],
        },
      ],
    ]),
    freeRows: scenario === 'never' ? [] : makeFreeRows(now),
    harvest: makeHarvest(scenario, now),
    checks: [], // { round, ts, uriHash, ok, latencyMs }
    checkRound: 0,
    devices: new Map([['dev', 'dev']]), // 订阅 /l/{user}/{id}
  }
}

// ---------------------------------------------------------------- 路由

function send(res, status, body, headers = {}) {
  const isText = typeof body === 'string' || body == null
  res.writeHead(status, {
    'content-type': isText ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    ...headers,
  })
  res.end(isText ? (body ?? '') : JSON.stringify(body, null, 2))
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

function authed(req, state) {
  const token = String(req.headers.authorization ?? '')
    .replace(/^Bearer\s+/i, '')
    .trim()
  return !!state.pushKey && token === state.pushKey
}

function poolView(entry) {
  return { ...entry.pool, nodeCount: entry.nodes.length }
}

/** 订阅用:付费池在前、按 priority 合并去重,末尾一个时间戳节点。 */
function subscribeLines(state) {
  const seen = new Set()
  const out = []
  const entries = [...state.pools.values()]
    .filter((e) => e.pool.enabled && e.pool.subscribeEnabled)
    .sort((a, b) => a.pool.priority - b.pool.priority || a.pool.id.localeCompare(b.pool.id))
  for (const e of entries) {
    for (const n of e.nodes) {
      if (!n.enabled || seen.has(n.uriHash)) continue
      seen.add(n.uriHash)
      out.push(n.uri)
    }
  }
  const lines = out.length
    ? out
    : legacyRawToLines(state.pushRaw).filter((l) => !l.startsWith(OFF_PREFIX))
  const stamp = new Date(state.pushUpdatedAt).toISOString().slice(0, 16).replace('T', ' ')
  return [...lines.slice(0, 99), `${MARKER_URI_PREFIX}?type=tcp#${encodeURIComponent(`更新于 ${stamp}(假服务)`)}`]
}

export async function handle(req, res, state) {
  const url = new URL(req.url ?? '/', `http://${FAKE_HOST}`)
  const path = url.pathname
  const parts = path.split('/').filter(Boolean)
  const nodb = state.scenario === 'nodb'

  // ---- /l/{user}/{id}[/{tag}] 订阅(设备链接,不用 PUSH_KEY)----
  if (parts[0] === 'l' && parts.length >= 3 && parts.length <= 4) {
    if (!state.service.up || state.devices.get(parts[1]) !== parts[2]) return send(res, 404, 'Not Found')
    const tag = (parts[3] ?? '').toLowerCase()
    if (!SUB_FORMATS.has(tag)) return send(res, 404, 'Unknown client tag')
    const text = subscribeLines(state).join('\n') + '\n'
    return send(res, 200, Buffer.from(text).toString('base64'))
  }

  // ---- /config:访问码换配置(不用 PUSH_KEY)----
  if (path === '/config') {
    if (req.method !== 'POST') return send(res, 405, '', { allow: 'POST' })
    let body
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      return send(res, 400, { error: 'bad request' })
    }
    const code = typeof body?.code === 'string' ? body.code.trim().toUpperCase() : ''
    if (!code) return send(res, 400, { error: 'bad request' })
    if (code !== state.accessCode) return send(res, 401, { error: 'unauthorized' })
    const addr = req.socket.address()
    return send(res, 200, {
      pushUrl: `http://${FAKE_HOST}:${addr.port}/push`,
      pushKey: state.pushKey,
      maxNodes: 100,
      maxDelay: 800,
      minKeep: 10,
      geoipStrict: true,
    })
  }

  const needsKey =
    path === '/push' || path === '/switch' || path === '/pools' || path.startsWith('/pools/') || path.startsWith('/free/')
  if (!needsKey) return send(res, 404, '<!doctype html><title>Not Found</title>', { 'content-type': 'text/html; charset=utf-8' })
  if (!authed(req, state)) return send(res, 401, 'Unauthorized')

  // ---- /push ----
  if (path === '/push') {
    if (req.method === 'GET') {
      const lines = legacyRawToLines(state.pushRaw)
      const format = url.searchParams.get('format') ?? 'uris'
      if (format === 'json') {
        return send(res, 200, {
          updatedAt: state.pushUpdatedAt,
          count: lines.filter((l) => !l.startsWith(OFF_PREFIX)).length,
          nodes: lines.map((l) =>
            l.startsWith(OFF_PREFIX)
              ? { uri: l.slice(OFF_PREFIX.length), disabled: true }
              : { uri: l, disabled: false },
          ),
        })
      }
      const text = lines.join('\n') + (lines.length ? '\n' : '')
      return send(res, 200, format === 'base64' ? Buffer.from(text).toString('base64') : text)
    }
    if (req.method !== 'POST') return send(res, 405, 'Method Not Allowed')
    const body = (await readBody(req)).trim()
    if (!body) return send(res, 400, 'Empty body')
    const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    if (lines.length === 0) return send(res, 400, 'No nodes')
    state.pushRaw = body
    state.pushUpdatedAt = Date.now()
    // 跟真服务一样镜像到 paid-primary(覆盖式)
    const paid = state.pools.get('paid-primary')
    if (paid) {
      paid.nodes = legacyRawToLines(body)
        .filter((l) => !l.startsWith(OFF_PREFIX))
        .map((u, i) => poolNode(u, i, 'push', ''))
      paid.pool.updatedAt = new Date().toISOString()
    }
    return send(res, 200, { ok: true, count: lines.length, at: new Date().toISOString() })
  }

  // ---- /switch ----
  if (path === '/switch') {
    if (req.method === 'GET') return send(res, 200, state.service)
    if (req.method !== 'POST') return send(res, 405, 'Method Not Allowed')
    let up
    try {
      up = JSON.parse(await readBody(req))?.up
    } catch {
      return send(res, 400, { error: 'body 不是 JSON' })
    }
    if (typeof up !== 'boolean') return send(res, 400, { error: 'up 必须是 true 或 false(布尔值,不是字符串)' })
    state.service = { up, changedAt: Date.now() }
    return send(res, 200, state.service)
  }

  // ---- /pools ----
  if (parts[0] === 'pools') {
    if (parts.length === 1) {
      if (req.method !== 'GET') return send(res, 405, 'Method Not Allowed')
      if (nodb) return send(res, 503, { error: NO_DB_ERROR })
      return send(res, 200, { pools: [...state.pools.values()].map(poolView) })
    }
    let poolId
    try {
      poolId = decodeURIComponent(parts[1])
    } catch {
      return send(res, 400, { error: 'poolId 不是合法的 URL 编码' })
    }
    const entry = state.pools.get(poolId)
    if (parts.length === 3 && parts[2] === 'publish') {
      if (req.method !== 'POST') return send(res, 405, 'Method Not Allowed')
      if (nodb) return send(res, 503, { error: NO_DB_ERROR })
      let b
      try {
        b = JSON.parse(await readBody(req))
      } catch {
        return send(res, 400, { error: '请求体必须是合法 JSON' })
      }
      if (!b || typeof b !== 'object' || Array.isArray(b)) return send(res, 400, { error: '请求体必须是 JSON 对象' })
      const mode = b.mode == null || b.mode === '' ? 'replace' : b.mode
      if (mode !== 'replace' && mode !== 'append') return send(res, 400, { error: 'mode 只支持 replace 或 append' })
      if (!Array.isArray(b.nodes)) return send(res, 400, { error: 'nodes 必须是数组' })
      if (!entry) return send(res, 404, { error: `池不存在: ${poolId}` })
      const batchTag = typeof b.batchTag === 'string' ? b.batchTag.trim().slice(0, 200) : ''
      const base = mode === 'replace' ? [] : [...entry.nodes]
      const seen = new Set(base.map((n) => n.uriHash))
      let skipped = 0
      let deduped = 0
      let published = 0
      let filtered = 0
      for (const n of b.nodes) {
        const uri = typeof n?.uri === 'string' ? n.uri.trim() : ''
        if (!protocolOf(uri)) {
          skipped++
          continue
        }
        if (!keptByFilter(entry.pool, uri)) {
          filtered++
          continue
        }
        const node = poolNode(uri, base.length, 'spigot', batchTag)
        if (typeof n.name === 'string' && n.name) node.name = n.name
        if (seen.has(node.uriHash)) {
          deduped++
          continue
        }
        seen.add(node.uriHash)
        base.push(node)
        published++
      }
      entry.nodes = base
      entry.pool.updatedAt = new Date().toISOString()
      return send(res, 200, {
        ok: true,
        poolId,
        mode,
        received: b.nodes.length,
        published,
        skipped,
        deduped,
        filtered,
        updatedAt: entry.pool.updatedAt,
      })
    }
    if (parts.length === 2 && req.method === 'GET') {
      if (nodb) return send(res, 503, { error: NO_DB_ERROR })
      if (!entry) return send(res, 404, { error: `池不存在: ${poolId}` })
      return send(res, 200, { pool: poolView(entry), count: entry.nodes.length, nodes: entry.nodes })
    }
    if (parts.length === 2) {
      if (req.method !== 'PATCH') return send(res, 405, 'Method Not Allowed', { allow: 'PATCH' })
      if (nodb) return send(res, 503, { error: NO_DB_ERROR })
      let b
      try {
        b = JSON.parse(await readBody(req))
      } catch {
        return send(res, 400, { error: '请求体必须是合法 JSON' })
      }
      const ok = (v) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string'))
      if (!b || typeof b !== 'object' || !ok(b.filterInclude) || !ok(b.filterExclude)) {
        return send(res, 400, { error: 'filterInclude / filterExclude 必须是字符串数组' })
      }
      if (!entry) return send(res, 404, { error: `池不存在: ${poolId}` })
      if (b.filterInclude) entry.pool.filterInclude = b.filterInclude
      if (b.filterExclude) entry.pool.filterExclude = b.filterExclude
      entry.pool.updatedAt = new Date().toISOString()
      return send(res, 200, { ok: true, pool: poolView(entry) })
    }
    return send(res, 404, { error: 'Not Found' })
  }

  // ---- /free/* ----
  if (path === '/free/pool') {
    if (nodb) return send(res, 503, { error: FREE_NO_DB_ERROR })
    const limit = Math.min(Math.max(1, Number(url.searchParams.get('limit')) || 500), 5000)
    const rows = state.freeRows.slice(0, limit)
    const format = url.searchParams.get('format') ?? 'uris'
    if (format === 'json') {
      // 实测字段照 nodes-sub PR 62(#61)的 free/checks.ts aggregateChecks / attachChecks
      const withChecks = rows.map((r) => {
        const byRound = new Map()
        for (const c of state.checks) if (c.uriHash === r.uriHash && !byRound.has(c.round)) byRound.set(c.round, c)
        if (!byRound.size) return { ...r, lastOk: null, lastLatencyMs: null, okRounds: 0, checkedRounds: 0 }
        const all = [...byRound.values()]
        const last = all.reduce((a, b) => (b.round > a.round ? b : a))
        return {
          ...r,
          lastOk: last.ok,
          lastLatencyMs: last.ok && last.latencyMs != null ? last.latencyMs : null,
          okRounds: all.filter((c) => c.ok).length,
          checkedRounds: all.length,
        }
      })
      return send(res, 200, { count: rows.length, nodes: withChecks })
    }
    const text = rows.map((r) => r.uri).join('\n') + (rows.length ? '\n' : '')
    return send(res, 200, format === 'base64' ? Buffer.from(text).toString('base64') : text)
  }
  if (path === '/free/status') {
    if (req.method !== 'GET') return send(res, 405, 'Method Not Allowed')
    if (nodb) return send(res, 503, { error: FREE_NO_DB_ERROR })
    const byProto = new Map()
    for (const r of state.freeRows) byProto.set(r.proto, (byProto.get(r.proto) ?? 0) + 1)
    const rounds = [...new Set(state.checks.map((c) => c.round))].sort((a, b) => b - a)
    return send(res, 200, {
      harvest: state.harvest,
      pool: {
        total: state.freeRows.length,
        creds: new Set(state.freeRows.map((r) => r.credId)).size,
        byProto: [...byProto].map(([proto, n]) => ({ proto, n })),
      },
      // 照 nodes-sub PR 62 的 checksStatus:最近的轮在前,最多 keepRounds 轮
      checks: {
        keepRounds: CHECK_ROUNDS,
        latestRound: rounds[0] ?? 0,
        rounds: rounds.slice(0, CHECK_ROUNDS).map((round) => {
          const rs = state.checks.filter((c) => c.round === round)
          const okMs = rs.filter((c) => c.ok && c.latencyMs != null).map((c) => c.latencyMs).sort((a, b) => a - b)
          const ok = rs.filter((c) => c.ok).length
          return {
            round,
            ts: rs[0]?.ts ?? new Date().toISOString(),
            total: rs.length,
            ok,
            passRate: rs.length > 0 ? Math.round((ok / rs.length) * 1000) / 1000 : null,
            medianMs: okMs.length ? okMs[Math.floor((okMs.length - 1) / 2)] : null,
          }
        }),
      },
      at: new Date().toISOString(),
    })
  }
  if (path === '/free/verify') {
    if (req.method !== 'POST') return send(res, 405, 'Method Not Allowed')
    let body
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      return send(res, 400, { error: '请求体不是合法 JSON' })
    }
    const raw = body?.results
    if (!Array.isArray(raw)) return send(res, 400, { error: '缺少 results 数组' })
    if (raw.length === 0) return send(res, 400, { error: 'results 是空的,没什么可存的' })
    if (raw.length > 10000) return send(res, 400, { error: `一次最多 10000 条,收到 ${raw.length}` })
    for (const [i, o] of raw.entries()) {
      const h = typeof o?.uriHash === 'string' ? o.uriHash.trim() : ''
      if (!/^[0-9a-f]{64}$/.test(h)) return send(res, 400, { error: `第 ${i} 条的 uriHash 不是 64 位十六进制:${JSON.stringify(o?.uriHash)}` })
      if (typeof o.ok !== 'boolean') return send(res, 400, { error: `第 ${i} 条的 ok 必须是 true/false,收到 ${JSON.stringify(o.ok)}` })
      const ms = o.latencyMs
      if (ms != null && (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0)) {
        return send(res, 400, { error: `第 ${i} 条的 latencyMs 不是非负数字:${JSON.stringify(ms)}` })
      }
    }
    if (nodb) return send(res, 503, { error: FREE_NO_DB_ERROR })
    const round = ++state.checkRound
    const ts = new Date().toISOString()
    const known = new Set(state.freeRows.map((r) => r.uriHash))
    let saved = 0
    for (const o of raw) {
      if (!known.has(o.uriHash)) continue
      state.checks.push({ round, ts, uriHash: o.uriHash, ok: o.ok, latencyMs: typeof o.latencyMs === 'number' ? o.latencyMs : null })
      saved++
    }
    const keepFrom = round - CHECK_ROUNDS + 1
    const before = new Set(state.checks.map((c) => c.round)).size
    state.checks = state.checks.filter((c) => c.round >= keepFrom)
    const prunedRounds = before - new Set(state.checks.map((c) => c.round)).size
    return send(res, 200, { ok: true, round, received: raw.length, saved, skipped: raw.length - saved, prunedRounds, keepRounds: CHECK_ROUNDS })
  }

  return send(res, 404, { error: 'Not Found' })
}

/**
 * 启动假服务。只绑 127.0.0.1;port 传 0 用随机端口(测试用)。
 * 返回 { server, state, port, pushUrl, close }。
 */
export async function startFakeNodesSub(opts = {}) {
  const state = createFakeState(opts)
  const server = createServer((req, res) => {
    handle(req, res, state).catch((e) => send(res, 500, { error: String(e) }))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port ?? DEFAULT_PORT, FAKE_HOST, resolve)
  })
  const port = server.address().port
  return {
    server,
    state,
    port,
    baseUrl: `http://${FAKE_HOST}:${port}`,
    pushUrl: `http://${FAKE_HOST}:${port}/push`,
    close: () => new Promise((r) => server.close(() => r())),
  }
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--port') out.port = Number(argv[++i])
    else if (a === '--scenario') out.scenario = argv[++i]
    else if (a === '--key') out.pushKey = argv[++i]
  }
  return out
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = parseArgs(process.argv.slice(2))
  const scenario = args.scenario ?? process.env.FAKE_SCENARIO ?? 'ok'
  if (!SCENARIOS.includes(scenario)) {
    console.error(`未知场景 ${scenario},可选:${SCENARIOS.join(' / ')}`)
    process.exit(2)
  }
  const fake = await startFakeNodesSub({ ...args, scenario })
  console.log(`假 nodes-sub 已启动(场景 ${scenario},数据在内存里,Ctrl+C 退出)`)
  console.log(`  推送地址  ${fake.pushUrl}`)
  console.log(`  推送密钥  ${fake.state.pushKey}`)
  console.log(`  访问码    ${fake.state.accessCode}(服务地址填 ${fake.baseUrl})`)
  console.log(`  订阅      ${fake.baseUrl}/l/dev/dev[/clash]`)
}
