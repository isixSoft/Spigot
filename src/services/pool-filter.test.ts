/**
 * P-012:本地过滤规则匹配,与 nodes-sub 服务端语义一致。
 *
 * 前半部分的用例逐条抄自 nodes-sub `pool_filter_test.ts`
 * (分支 claude/41-pool-filter-patch,提交 1e7448f),只把 Deno.test/assert 换成 vitest 写法,
 * 输入和期望值一字未改。validatePoolFilterPatch 是服务端请求体校验,客户端只移植了上限
 * (见下面 checkRulesLimits 的用例),所以那两条没抄。
 */
import { describe, expect, it } from 'vitest'

import {
  checkRulesLimits,
  draftAfterSave,
  draftOf,
  isDraftDirty,
  nextDraft,
  rulesOfDraft,
  filterItemsByUrlRules,
  filterUrisByUrlRules,
  hasActiveUrlFilterRules,
  matchUrlFilterPattern,
  MAX_FILTER_RULE_LENGTH,
  MAX_FILTER_RULES,
  normalizeFilterRules,
  normalizeUri,
  normalizeUrlFilterRules,
  previewFilter,
  rulesFromText,
  rulesToText,
  sameRules,
  shouldKeepUriByUrlFilter,
} from './pool-filter'

describe('nodes-sub pool_filter_test.ts(1e7448f)', () => {
  it('normalizeFilterRules: trims, drops blanks/non-strings, preserves order', () => {
    expect(normalizeFilterRules(['  *example.com*  ', '', '   ', 123, null, 'ss://*'])).toEqual([
      '*example.com*',
      'ss://*',
    ])
    expect(normalizeFilterRules(undefined)).toEqual([])
    expect(normalizeFilterRules('ss://*')).toEqual([])
  })

  it('normalizeUrlFilterRules/hasActive: default off when no active rules', () => {
    expect(normalizeUrlFilterRules(undefined)).toEqual({ filterInclude: [], filterExclude: [] })
    expect(
      normalizeUrlFilterRules({ filterInclude: ['', '  '], filterExclude: [null as unknown as string] }),
    ).toEqual({ filterInclude: [], filterExclude: [] })
    expect(hasActiveUrlFilterRules(undefined)).toBe(false)
    expect(hasActiveUrlFilterRules({ filterInclude: [], filterExclude: [] })).toBe(false)
    expect(hasActiveUrlFilterRules({ filterInclude: ['  '] })).toBe(false)
    expect(hasActiveUrlFilterRules({ filterExclude: ['ss://*'] })).toBe(true)
  })

  it('matchUrlFilterPattern: substring when no wildcard, case-insensitive, matches full URI', () => {
    expect(matchUrlFilterPattern('vless://a@example.com:443?x=1#Name', 'EXAMPLE.COM')).toBe(true)
    expect(matchUrlFilterPattern('vless://a@example.com:443', 'vless://')).toBe(true)
    expect(matchUrlFilterPattern('vless://a@example.com:443', 'trojan://')).toBe(false)
    expect(matchUrlFilterPattern('vless://a@example.com:443', '   ')).toBe(false)
  })

  it('matchUrlFilterPattern: * wildcard zero+ chars', () => {
    expect(matchUrlFilterPattern('ss://abc@example.com:80#x', 'ss://*')).toBe(true)
    expect(matchUrlFilterPattern('vless://a@bad-host.example:443/path', '*bad-host.example*')).toBe(true)
    expect(matchUrlFilterPattern('vless://a@example.com:443', '*')).toBe(true)
    expect(matchUrlFilterPattern('vless://a@example.com:443', 'VLESS://*EXAMPLE.COM*')).toBe(true)
    expect(matchUrlFilterPattern('vless://a@example.com:443', 'ss://*')).toBe(false)
    expect(matchUrlFilterPattern('https://example.com/a/b', 'https://example.com/*/b')).toBe(true)
    expect(matchUrlFilterPattern('https://example.com/a/b', 'https://example.com/*/c')).toBe(false)
  })

  it('shouldKeepUriByUrlFilter: default off when no rules', () => {
    const uri = 'vless://uuid@host:443?type=ws#node'
    expect(shouldKeepUriByUrlFilter(uri, undefined)).toBe(true)
    expect(shouldKeepUriByUrlFilter(uri, {})).toBe(true)
    expect(shouldKeepUriByUrlFilter(uri, { filterInclude: [], filterExclude: [] })).toBe(true)
    expect(shouldKeepUriByUrlFilter(uri, { filterInclude: ['', ' '], filterExclude: [''] })).toBe(true)
  })

  it('shouldKeepUriByUrlFilter: exclude-only', () => {
    const rules = { filterExclude: ['ss://*'] }
    expect(shouldKeepUriByUrlFilter('ss://abc@1.2.3.4:80#s', rules)).toBe(false)
    expect(shouldKeepUriByUrlFilter('vless://abc@1.2.3.4:443#v', rules)).toBe(true)
  })

  it('shouldKeepUriByUrlFilter: include-only', () => {
    const rules = { filterInclude: ['*example.com*'] }
    expect(shouldKeepUriByUrlFilter('vless://a@sub.example.com:443#ok', rules)).toBe(true)
    expect(shouldKeepUriByUrlFilter('vless://a@other.net:443#no', rules)).toBe(false)
  })

  it('shouldKeepUriByUrlFilter: include + exclude (exclude wins after include)', () => {
    const rules = { filterInclude: ['*example.com*'], filterExclude: ['*bad-host.example.com*'] }
    expect(shouldKeepUriByUrlFilter('vless://a@good.example.com:443#ok', rules)).toBe(true)
    expect(shouldKeepUriByUrlFilter('vless://a@bad-host.example.com:443#no', rules)).toBe(false)
    expect(shouldKeepUriByUrlFilter('vless://a@other.net:443#no', rules)).toBe(false)
  })

  it('filterUrisByUrlRules: returns kept/removed counts; no-op when inactive', () => {
    const uris = ['vless://a@ok.com:443#a', 'ss://bad@x:80#b', 'trojan://c@ok.com:443#c']
    const inactive = filterUrisByUrlRules(uris, { filterInclude: [], filterExclude: [] })
    expect(inactive.kept).toEqual(uris)
    expect(inactive.removed).toEqual([])
    expect(inactive.active).toBe(false)
    expect(inactive.received).toBe(3)

    const active = filterUrisByUrlRules(uris, {
      filterInclude: ['*ok.com*'],
      filterExclude: ['trojan://*'],
    })
    expect(active.kept).toEqual(['vless://a@ok.com:443#a'])
    expect(active.removed).toEqual(['ss://bad@x:80#b', 'trojan://c@ok.com:443#c'])
    expect(active.keptCount).toBe(1)
    expect(active.removedCount).toBe(2)
    expect(active.active).toBe(true)
  })

  it('filterItemsByUrlRules: generic extractor works', () => {
    const items = [
      { uri: 'ss://a#1', id: 1 },
      { uri: 'vless://b#2', id: 2 },
    ]
    const r = filterItemsByUrlRules(items, { filterExclude: ['ss://*'] }, (x) => x.uri)
    expect(r.kept.map((x) => x.id)).toEqual([2])
    expect(r.removed.map((x) => x.id)).toEqual([1])
  })
})

describe('补充:正则特殊字符按字面匹配', () => {
  it('规则里的 . ? + ( 不当正则', () => {
    expect(matchUrlFilterPattern('vless://a@exampleXcom:443', '*example.com*')).toBe(false)
    expect(matchUrlFilterPattern('vless://a@h:443?type=ws', '*?type=ws')).toBe(true)
    expect(matchUrlFilterPattern('vless://a@h:443?typeXws', '*?type=ws')).toBe(false)
    expect(matchUrlFilterPattern('ss://a(b)@h', 'ss://a(b)*')).toBe(true)
  })
})

describe('编辑框文本 ↔ 规则', () => {
  it('每行一条,trim、丢空行、保序、不去重,兼容 \\r\\n', () => {
    expect(rulesFromText('  ss://*  \r\n\n *bad* \n   \nss://*')).toEqual(['ss://*', '*bad*', 'ss://*'])
    expect(rulesFromText('')).toEqual([])
  })

  it('规则 → 文本', () => {
    expect(rulesToText(['a', ' b ', ''])).toBe('a\nb')
    expect(rulesToText(undefined)).toBe('')
  })

  it('sameRules 按规范化后比较', () => {
    expect(sameRules({ filterInclude: [' a '], filterExclude: [] }, { filterInclude: ['a', ''] })).toBe(true)
    expect(sameRules({ filterInclude: ['a'] }, { filterExclude: ['a'] })).toBe(false)
    expect(sameRules({ filterInclude: ['a', 'b'] }, { filterInclude: ['b', 'a'] })).toBe(false)
  })
})

describe('checkRulesLimits(服务端 POOL_MVP_SPEC 4.2 上限)', () => {
  it('上限值同服务端', () => {
    expect(MAX_FILTER_RULES).toBe(100)
    expect(MAX_FILTER_RULE_LENGTH).toBe(200)
  })

  it('刚好到上限不报错', () => {
    const rules = {
      filterInclude: Array.from({ length: 100 }, (_, i) => `r${i}`),
      filterExclude: ['x'.repeat(200)],
    }
    expect(checkRulesLimits(rules)).toBeNull()
  })

  it('超过 100 条', () => {
    expect(
      checkRulesLimits({ filterInclude: [], filterExclude: Array.from({ length: 101 }, () => 'a') }),
    ).toEqual({ kind: 'too_many', field: 'filterExclude', max: 100 })
  })

  it('单条超过 200 字符,指出是第几条', () => {
    expect(checkRulesLimits({ filterInclude: ['ok', 'y'.repeat(201)], filterExclude: [] })).toEqual({
      kind: 'too_long',
      field: 'filterInclude',
      line: 2,
      max: 200,
    })
  })
})

describe('previewFilter(口径同服务端 applyUrlFilterToPoolNodeInputs)', () => {
  const nodes = [
    { uri: 'vless://a@ok.com:443#a' },
    { uri: 'ss://bad@x:80#b' },
    { uri: 'trojan://c@ok.com:443#c' },
  ]

  it('没有规则:全部保留,不生效', () => {
    expect(previewFilter(nodes, { filterInclude: [], filterExclude: [] })).toEqual({
      active: false,
      kept: 3,
      filtered: 0,
    })
    expect(previewFilter(nodes, undefined)).toEqual({ active: false, kept: 3, filtered: 0 })
  })

  it('只有排除规则', () => {
    expect(previewFilter(nodes, { filterExclude: ['ss://*'] })).toEqual({
      active: true,
      kept: 2,
      filtered: 1,
    })
  })

  it('include + exclude', () => {
    expect(
      previewFilter(nodes, { filterInclude: ['*ok.com*'], filterExclude: ['trojan://*'] }),
    ).toEqual({ active: true, kept: 1, filtered: 2 })
  })

  it('空 uri(去掉 # 后为空)不算被过滤,留给服务端计 skipped', () => {
    const withBlank = [...nodes, { uri: '   ' }, { uri: '#only-name' }, {}]
    expect(previewFilter(withBlank, { filterInclude: ['*ok.com*'] })).toEqual({
      active: true,
      kept: 5,
      filtered: 1,
    })
  })

  it('normalizeUri 同服务端:trim 并去掉 # 之后', () => {
    expect(normalizeUri('  ss://a@h:1#name ')).toBe('ss://a@h:1')
    expect(normalizeUri('#x')).toBe('')
  })

  it('匹配的是完整 URI(含 # 后的名字),与服务端一致', () => {
    expect(previewFilter([{ uri: 'vless://a@h:443#HK-01' }], { filterExclude: ['hk-'] })).toEqual({
      active: true,
      kept: 0,
      filtered: 1,
    })
  })
})

describe('编辑框状态:保存失败不丢输入、刷新不覆盖未保存修改', () => {
  const A = { id: 'paid-primary', filterInclude: [], filterExclude: ['ss://*'] }
  const B = { id: 'free-published', filterInclude: ['*ok*'], filterExclude: [] }

  it('draftOf:每行一条', () => {
    const d = draftOf(A)
    expect(d).toMatchObject({ poolId: 'paid-primary', include: '', exclude: 'ss://*' })
    expect(isDraftDirty(d)).toBe(false)
  })

  it('改了编辑框才算未保存;只加空行/空格不算', () => {
    const d = draftOf(A)
    expect(isDraftDirty({ ...d, exclude: '  ss://*  \n\n' })).toBe(false)
    expect(isDraftDirty({ ...d, exclude: 'ss://*\ntrojan://*' })).toBe(true)
    expect(rulesOfDraft({ ...d, exclude: 'ss://*\ntrojan://*' })).toEqual({
      filterInclude: [],
      filterExclude: ['ss://*', 'trojan://*'],
    })
  })

  it('保存失败(saved = null):原样返回,输入不丢', () => {
    const edited = { ...draftOf(A), exclude: 'ss://*\n*bad*' }
    expect(draftAfterSave(edited, 'paid-primary', null)).toBe(edited)
  })

  it('保存成功:用服务端返回的规则回填', () => {
    const edited = { ...draftOf(A), exclude: ' ss://* \n*bad*' }
    const saved = { ...A, filterExclude: ['ss://*', '*bad*'] }
    const next = draftAfterSave(edited, 'paid-primary', saved)
    expect(next).toMatchObject({ exclude: 'ss://*\n*bad*' })
    expect(isDraftDirty(next!)).toBe(false)
  })

  it('保存期间切到了别的池:不动当前编辑框', () => {
    const onB = draftOf(B)
    expect(draftAfterSave(onB, 'paid-primary', A)).toBe(onB)
  })

  it('池列表重新加载(pool 暂时为 null):保留输入', () => {
    const edited = { ...draftOf(A), exclude: 'x' }
    expect(nextDraft(edited, null)).toBe(edited)
  })

  it('换池:换成那个池的规则', () => {
    const edited = { ...draftOf(A), exclude: 'x' }
    expect(nextDraft(edited, B)).toEqual(draftOf(B))
  })

  it('同一个池刷新、规则没变:保持输入', () => {
    const edited = { ...draftOf(A), exclude: 'x' }
    expect(nextDraft(edited, { ...A })).toBe(edited)
  })

  it('同一个池刷新、规则变了:没修改就跟上,有修改就只更新 base', () => {
    const changed = { ...A, filterExclude: ['trojan://*'] }
    expect(nextDraft(draftOf(A), changed)).toEqual(draftOf(changed))

    const edited = { ...draftOf(A), exclude: 'x' }
    const next = nextDraft(edited, changed)!
    expect(next.exclude).toBe('x')
    expect(next.base).toEqual({ filterInclude: [], filterExclude: ['trojan://*'] })
  })
})
