/**
 * #57 免费池「实测一轮」状态机:成功、空池、取消、探针错误码、上报错误(FreeVerifyError kind)。
 * 依赖全部用假实现;测试数据只用合成节点(example.com、假 UUID)。
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }))

import { FreePoolError } from './free-pool'
import {
  FreeVerifyError,
  type VerifyCandidate,
  type VerifyResult,
  type VerifySummary,
} from './free-verify'
import {
  canCancel,
  isRunning,
  medianOf,
  runVerifyRound,
  tallyResults,
  type VerifyRoundDeps,
  type VerifyRoundState,
  verifyErrorOf,
} from './free-verify-round'

const UUID = '00000000-0000-4000-8000-000000000000'
const hash = (i: number) => i.toString(16).padEnd(64, '0')
const row = (i: number) => ({
  uriHash: hash(i),
  uri: `vless://${UUID}@node${i}.example.com:443?security=tls&sni=example.com#n${i}`,
})
const badRow = (i: number) => ({ uriHash: hash(i), uri: 'nope://x' })

function okSummary(n: number): VerifySummary {
  return { batches: 1, rounds: [7], received: n, saved: n - 1, skipped: 1 }
}

function fakeDeps(over: Partial<VerifyRoundDeps> = {}): VerifyRoundDeps {
  return {
    fetchPool: vi.fn(async () => ({
      nodes: [row(1), row(2), row(3), badRow(4)] as never,
    })),
    verify: vi.fn(async (cs: readonly VerifyCandidate[]) =>
      cs.map(
        (c, i): VerifyResult =>
          i === 2
            ? { uriHash: c.uriHash, ok: false, err: 'timeout' }
            : { uriHash: c.uriHash, ok: true, latencyMs: 100 * (i + 1) },
      ),
    ),
    post: vi.fn(async (rs: readonly VerifyResult[]) => okSummary(rs.length)),
    stop: vi.fn(async () => {}),
    ...over,
  }
}

function track() {
  const phases: string[] = []
  return { phases, on: (s: VerifyRoundState) => phases.push(s.phase) }
}

describe('medianOf / tallyResults', () => {
  it('奇偶个数和空数组', () => {
    expect(medianOf([])).toBeNull()
    expect(medianOf([300, 100, 200])).toBe(200)
    expect(medianOf([100, 201, 300, 401])).toBe(251)
  })
  it('只统计 ok 的延迟', () => {
    expect(
      tallyResults([
        { uriHash: hash(1), ok: true, latencyMs: 50 },
        { uriHash: hash(2), ok: true, latencyMs: null },
        { uriHash: hash(3), ok: false, err: 'timeout' },
      ]),
    ).toEqual({ ok: 2, failed: 1, medianMs: 50 })
  })
  it('isRunning / canCancel', () => {
    expect(isRunning('probing')).toBe(true)
    expect(isRunning('done')).toBe(false)
    expect(canCancel('reporting')).toBe(false)
    expect(canCancel('fetching')).toBe(true)
  })
})

describe('runVerifyRound', () => {
  it('成功:fetching → probing → reporting → done,汇总正确', async () => {
    const deps = fakeDeps()
    const t = track()
    const s = await runVerifyRound(deps, t.on)
    expect(t.phases).toEqual(['fetching', 'probing', 'reporting', 'done'])
    expect(s.phase).toBe('done')
    expect(s.error).toBeUndefined()
    expect(s.summary).toEqual({
      total: 4,
      parsed: 3,
      skipped: 1,
      ok: 2,
      failed: 1,
      medianMs: 150,
      rounds: [7],
      saved: 2,
      serverSkipped: 1,
    })
    // 送去测的节点名已换成 checkName
    const cs = vi.mocked(deps.verify).mock.calls[0][0]
    expect(cs.map((c) => c.proxy.name)).toEqual([
      'chk-100000000000',
      'chk-200000000000',
      'chk-300000000000',
    ])
    expect(deps.stop).not.toHaveBeenCalled()
  })

  it('空池:不调探针、不上报,直接 done', async () => {
    const deps = fakeDeps({ fetchPool: vi.fn(async () => ({ nodes: [] })) })
    const t = track()
    const s = await runVerifyRound(deps, t.on)
    expect(t.phases).toEqual(['fetching', 'done'])
    expect(s.summary.total).toBe(0)
    expect(deps.verify).not.toHaveBeenCalled()
    expect(deps.post).not.toHaveBeenCalled()
  })

  it('全部解析不了:计 skipped,不调探针', async () => {
    const deps = fakeDeps({
      fetchPool: vi.fn(async () => ({
        nodes: [badRow(1), badRow(2)] as never,
      })),
    })
    const s = await runVerifyRound(deps)
    expect(s.phase).toBe('done')
    expect(s.summary).toMatchObject({ total: 2, parsed: 0, skipped: 2 })
    expect(deps.verify).not.toHaveBeenCalled()
  })

  it('拉池失败:error,FreePoolError kind 映射到已有文案', async () => {
    const deps = fakeDeps({
      fetchPool: vi.fn(async () => {
        throw new FreePoolError('unauthorized', 'x', 'HTTP 401')
      }),
    })
    const s = await runVerifyRound(deps)
    expect(s.phase).toBe('error')
    expect(s.error).toEqual({
      stage: 'fetch',
      key: 'layout.freePool.errors.unauthorized',
      detail: 'HTTP 401',
    })
  })

  it('探针中取消:调用 stop,探针 PROBE_CANCELLED → cancelled,不上报', async () => {
    const ac = new AbortController()
    let rejectProbe: (e: unknown) => void = () => {}
    const deps = fakeDeps({
      verify: vi.fn(
        () =>
          new Promise<VerifyResult[]>((_, rej) => {
            rejectProbe = rej
          }),
      ),
      stop: vi.fn(async () =>
        rejectProbe({ code: 'PROBE_CANCELLED', detail: '' }),
      ),
    })
    const t = track()
    const p = runVerifyRound(deps, t.on, ac.signal)
    await vi.waitFor(() => expect(t.phases).toContain('probing'))
    ac.abort()
    const s = await p
    expect(deps.stop).toHaveBeenCalledTimes(1)
    expect(s.phase).toBe('cancelled')
    expect(s.error).toBeUndefined()
    expect(deps.post).not.toHaveBeenCalled()
    expect(t.phases).toEqual(['fetching', 'probing', 'cancelled'])
  })

  it('拉池中取消:等请求回来后 cancelled,不调探针', async () => {
    const ac = new AbortController()
    let resolvePool: (v: { nodes: never }) => void = () => {}
    const deps = fakeDeps({
      fetchPool: vi.fn(
        () =>
          new Promise<{ nodes: never }>((res) => {
            resolvePool = res
          }),
      ),
    })
    const p = runVerifyRound(deps, undefined, ac.signal)
    ac.abort()
    resolvePool({ nodes: [row(1)] as never })
    const s = await p
    expect(s.phase).toBe('cancelled')
    expect(deps.verify).not.toHaveBeenCalled()
  })

  it('已取消的 signal:什么都不做', async () => {
    const ac = new AbortController()
    ac.abort()
    const deps = fakeDeps()
    const s = await runVerifyRound(deps, undefined, ac.signal)
    expect(s.phase).toBe('cancelled')
    expect(deps.fetchPool).not.toHaveBeenCalled()
  })

  it('没有取消却收到 PROBE_CANCELLED(例如应用退出):也算 cancelled', async () => {
    const deps = fakeDeps({
      verify: vi.fn(async () => {
        throw { code: 'PROBE_CANCELLED', detail: '' }
      }),
    })
    expect((await runVerifyRound(deps)).phase).toBe('cancelled')
  })

  it.each([
    'PROBE_INVALID_INPUT',
    'PROBE_BUSY',
    'PROBE_SETUP_FAILED',
    'PROBE_SPAWN_FAILED',
    'PROBE_NOT_READY',
  ])('探针错误码 %s → error,key 对应', async (code) => {
    const deps = fakeDeps({
      verify: vi.fn(async () => {
        throw { code, detail: 'd' }
      }),
    })
    const s = await runVerifyRound(deps)
    expect(s.phase).toBe('error')
    expect(s.error).toEqual({
      stage: 'probe',
      key: `layout.freePool.verify.errors.probe.${code}`,
      detail: 'd',
    })
    expect(s.summary.parsed).toBe(3)
    expect(deps.post).not.toHaveBeenCalled()
  })

  it('探针抛出非 CommandFailure:probe.unknown', async () => {
    const deps = fakeDeps({
      verify: vi.fn(async () => {
        throw new Error('boom')
      }),
    })
    const s = await runVerifyRound(deps)
    expect(s.error?.key).toBe('layout.freePool.verify.errors.probe.unknown')
    expect(s.error?.detail).toContain('boom')
  })

  it.each([
    'noConfig',
    'insecure',
    'network',
    'unauthorized',
    'badRequest',
    'noStorage',
    'notDeployed',
    'http',
  ] as const)('上报失败 %s → error,保留探针汇总和已成功批次', async (kind) => {
    const deps = fakeDeps({
      post: vi.fn(async () => {
        throw new FreeVerifyError(kind, 'm', 'det', 1, {
          batches: 1,
          rounds: [5],
          received: 10000,
          saved: 9999,
          skipped: 1,
        })
      }),
    })
    const t = track()
    const s = await runVerifyRound(deps, t.on)
    expect(t.phases).toEqual(['fetching', 'probing', 'reporting', 'error'])
    expect(s.error).toEqual({
      stage: 'report',
      key: `layout.freePool.verify.errors.report.${kind}`,
      detail: 'det',
    })
    expect(s.summary).toMatchObject({
      ok: 2,
      failed: 1,
      medianMs: 150,
      rounds: [5],
      saved: 9999,
    })
  })

  it('上报阶段取消:不调 stop,照常 done', async () => {
    const ac = new AbortController()
    const deps = fakeDeps({
      post: vi.fn(async (rs: readonly VerifyResult[]) => {
        ac.abort()
        return okSummary(rs.length)
      }),
    })
    const s = await runVerifyRound(deps, undefined, ac.signal)
    expect(s.phase).toBe('done')
    expect(deps.stop).not.toHaveBeenCalled()
  })
})

describe('verifyErrorOf', () => {
  it('其它异常落到 unknown', () => {
    expect(verifyErrorOf('fetch', new Error('x'))).toEqual({
      stage: 'fetch',
      key: 'layout.freePool.verify.errors.unknown',
      detail: 'Error: x',
    })
  })
})
