// AGENT-SPEC M2 T5:合成 fixture 的离线解析测试。不联网、不读任何真实抓取地址。
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_SETTINGS,
  nameOfUri,
  type NodeRow,
  pickForPush,
  SUPPORTED,
} from './deno-push'
import b64Body from './fixtures/github-nodes/synthetic-list.b64.txt?raw'
import plainList from './fixtures/github-nodes/synthetic-list.txt?raw'
import { parseNodeList, schemeOf } from './node-list'

const allLines = plainList.split(/\r?\n/)
const parsed = parseNodeList(plainList)

describe('parseNodeList(合成 fixture)', () => {
  it('fixture 解析出非零条 URI,条数和顺序都是确定的', () => {
    expect(parsed.length).toBeGreaterThan(0)
    expect(parsed).toHaveLength(7)
    expect(parsed.map(schemeOf)).toEqual([
      'vless', 'trojan', 'anytls', 'vmess', 'ss', 'vless', 'trojan',
    ])
  })

  it('只收支持的协议;注释、空行、不支持的协议、非链接行都跳过', () => {
    for (const u of parsed) {
      expect(SUPPORTED as readonly string[]).toContain(schemeOf(u))
      expect(u).toBe(u.trim())
      expect(u.startsWith('#')).toBe(false)
    }
    // fixture 里确实有这几类行,不然上面的断言等于没测
    expect(allLines.some((l) => l.trim().startsWith('#'))).toBe(true)
    expect(allLines.some((l) => l.trim() === '' && l !== '')).toBe(true)
    for (const s of ['hysteria2', 'ssr', 'tuic']) {
      expect(allLines.some((l) => schemeOf(l) === s)).toBe(true)
      expect(parsed.some((u) => schemeOf(u) === s)).toBe(false)
    }
    expect(parsed).not.toContain('这一行不是链接')
  })

  it('ssr:// 不会因为以 ss 开头被当成 ss', () => {
    expect(parseNodeList('ssr://abc\nss://YWVzOng@192.0.2.1:1#x')).toEqual([
      'ss://YWVzOng@192.0.2.1:1#x',
    ])
  })

  it('整段 base64 的订阅体(CRLF、76 列折行)解码后与明文结果一致', () => {
    expect(b64Body.includes('://')).toBe(false)
    expect(parseNodeList(b64Body)).toEqual(parsed)
  })

  it('url-safe、缺 padding 的 base64 也能解', () => {
    const text = 'vless://00000000-0000-4000-8000-000000000009@node9.example.com:443#%E7%BE%8E?'
    const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(text)))
    const urlSafe = b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    expect(parseNodeList(urlSafe)).toEqual([text])
  })

  it('空输入、只有注释、解不开的 base64 → 空数组', () => {
    expect(parseNodeList('')).toEqual([])
    expect(parseNodeList('# only comment\n\n')).toEqual([])
    expect(parseNodeList('@@@not base64@@@')).toEqual([])
    expect(parseNodeList('////')).toEqual([])
  })
})

describe('nameOfUri(合成 fixture)', () => {
  it('对 fixture 的每一行都不抛错', () => {
    for (const line of allLines) {
      expect(() => nameOfUri(line)).not.toThrow()
    }
  })

  it('解析出来的每条链接名字都是确定的;没 # 和空片段返回空串', () => {
    expect(parsed.map(nameOfUri)).toEqual([
      'US-Example-01',
      '🇺🇸 美国 02',
      'JP-Example-03',
      '', // vmess:没有 # 名字
      '', // ss:# 后面是空的
      'SG-Example-06',
      'US-100%-bad', // 不成对的 % 解不开,退回原样
    ])
  })
})

describe('pickForPush(合成 cc/delay)', () => {
  // 下标对应 parsed 的顺序。cc / delay 是编的,只为覆盖各个分支。
  const synthetic: { cc: string | null; delay: number }[] = [
    { cc: 'US', delay: 300 }, // vless US-Example-01 → 选中
    { cc: null, delay: 200 }, // trojan 🇺🇸 美国 02 → 查不到;严格不要,非严格按名字要
    { cc: 'JP', delay: 100 }, // anytls JP → 不是美国
    { cc: 'US', delay: 0 }, // vmess → 美国但没测过延迟
    { cc: 'US', delay: 900 }, // ss → 美国但超过 maxDelay 800
    { cc: 'US', delay: 150 }, // vless SG-Example-06 → GeoIP 说美国就算美国
    { cc: 'DE', delay: 50 }, // trojan US-100%-bad → 名字像美国、GeoIP 不是 → mislabeled
  ]
  const rows: NodeRow[] = parsed.map((uri, i) => ({
    name: nameOfUri(uri) || `node-${i}`,
    proto: schemeOf(uri),
    server: `node${i}.example.com`,
    port: 443,
    ip: synthetic[i].cc === null ? null : `192.0.2.${i + 1}`,
    cc: synthetic[i].cc,
    delay: synthetic[i].delay,
    uri,
  }))

  it('合成行数和 fixture 解析条数一致', () => {
    expect(rows).toHaveLength(synthetic.length)
  })

  it('严格模式(默认)下计数确定,跑两次结果一样', () => {
    const a = pickForPush(rows, DEFAULT_SETTINGS)
    const b = pickForPush(rows, DEFAULT_SETTINGS)
    expect(b).toEqual(a)
    expect(a.picked.map((r) => r.name)).toEqual(['SG-Example-06', 'US-Example-01'])
    expect({ us: a.us, alive: a.alive, mislabeled: a.mislabeled, unverified: a.unverified })
      .toEqual({ us: 4, alive: 2, mislabeled: 1, unverified: 1 })
  })

  it('非严格模式下查不到 GeoIP 的按名字补进来,计数同样确定', () => {
    const s = { ...DEFAULT_SETTINGS, geoipStrict: false }
    const a = pickForPush(rows, s)
    expect(pickForPush(rows, s)).toEqual(a)
    expect(a.picked.map((r) => r.name)).toEqual(['SG-Example-06', '🇺🇸 美国 02', 'US-Example-01'])
    expect({ us: a.us, alive: a.alive, mislabeled: a.mislabeled, unverified: a.unverified })
      .toEqual({ us: 5, alive: 3, mislabeled: 1, unverified: 1 })
  })
})
