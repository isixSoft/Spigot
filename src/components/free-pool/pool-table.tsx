/**
 * pool-table.tsx —— 免费池页的节点表(只读,带勾选框给"复制选中")。
 *
 * 做法跟 deno-push/node-table.tsx 一样:@tanstack/react-virtual 虚拟化 + 单行不用 MUI +
 * CSS 变量配色 + 行 memo。免费池动辄几千条,整张表直接渲染会明显卡;虚拟化之后
 * DOM 里始终只有可视区那几十行。
 *
 * 这一版**不做节点实测**,所以没有"通/不通、延迟"这些列 —— 只展示服务端给的字段。
 */

import { useTheme } from '@mui/material/styles'
import { useVirtualizer } from '@tanstack/react-virtual'
import { memo, useCallback, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import type { FreePoolRow } from '@/services/free-pool'

const ROW_H = 32

/** 表头和数据行必须用同一个值,否则列会对不齐。 */
const GRID = '36px minmax(160px,2fr) 72px minmax(160px,1.6fr) minmax(90px,1fr) 72px 150px'
const MIN_W = 820

const VIEWPORT_H = 'clamp(240px, calc(100vh - 420px), 900px)'

const HEAD_STYLE: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: GRID,
  alignItems: 'center',
  gap: 8,
  padding: '0 10px',
  height: 34,
  fontSize: 12,
  fontWeight: 600,
  color: 'var(--fp-muted)',
  borderBottom: '1px solid var(--fp-border)',
  background: 'var(--fp-bg)',
}

const ROW_STYLE: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: GRID,
  alignItems: 'center',
  gap: 8,
  padding: '0 10px',
  height: ROW_H,
  fontSize: 12.5,
  borderBottom: '1px solid var(--fp-border)',
  boxSizing: 'border-box',
}

const ELLIPSIS: React.CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}
const MONO: React.CSSProperties = { ...ELLIPSIS, fontFamily: 'monospace', fontSize: 11.5 }
const NUM: React.CSSProperties = { textAlign: 'right', fontVariantNumeric: 'tabular-nums' }
const MUTED: React.CSSProperties = { opacity: 0.5 }
const CHECK: React.CSSProperties = { width: 14, height: 14, margin: 0, cursor: 'pointer' }
const OUTER: React.CSSProperties = { overflowX: 'auto' }
const SCROLLER: React.CSSProperties = {
  height: VIEWPORT_H,
  overflowY: 'auto',
  overflowAnchor: 'none',
}
const BADGE: React.CSSProperties = {
  display: 'inline-block',
  padding: '1px 6px',
  borderRadius: 5,
  border: '1px solid var(--fp-border)',
  fontSize: 11,
  lineHeight: 1.5,
}

/** 服务端给的是 Postgres 时间字符串;解析不了就原样显示。 */
function formatTime(s: string): string {
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? s : d.toLocaleString()
}

interface RowProps {
  row: FreePoolRow
  checked: boolean
  noName: string
  /** 必须是稳定引用,否则行 memo 白加 */
  onToggle: (uriHash: string) => void
}

const Row = memo(function Row({ row, checked, noName, onToggle }: RowProps) {
  const endpoint = `${row.server}:${row.port}`
  const lastSeen = formatTime(row.lastSeen)
  return (
    <div style={ROW_STYLE} className="fp-row">
      <input
        type="checkbox"
        style={CHECK}
        checked={checked}
        onChange={() => onToggle(row.uriHash)}
      />
      <div style={ELLIPSIS} title={row.name || noName}>
        {row.name || <span style={MUTED}>{noName}</span>}
      </div>
      <div>
        <span style={BADGE}>{row.proto}</span>
      </div>
      <div style={MONO} title={endpoint}>
        {endpoint}
      </div>
      <div style={ELLIPSIS} title={row.sourceId}>
        {row.sourceId}
      </div>
      <div style={NUM}>{row.seenCount}</div>
      <div style={ELLIPSIS} title={lastSeen}>
        {lastSeen}
      </div>
    </div>
  )
})

interface Props {
  rows: FreePoolRow[]
  chosen: Set<string>
  onToggle: (uriHash: string) => void
}

export default function FreePoolTable({ rows, chosen, onToggle }: Props) {
  const { t } = useTranslation()
  const theme = useTheme()
  const parentRef = useRef<HTMLDivElement>(null)

  // 用 uriHash 当 key,不用下标 —— 筛完之后同一个下标是另一条节点了,
  // 拿下标当 key 会让 React 复用错行的 DOM(勾选框会串)。
  const getItemKey = useCallback((i: number) => rows[i]?.uriHash ?? i, [rows])

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_H,
    overscan: 8,
    getItemKey,
  })

  const vars = useMemo(
    () =>
      ({
        '--fp-border': theme.palette.divider,
        '--fp-muted': theme.palette.text.secondary,
        '--fp-bg': theme.palette.background.paper,
        '--fp-hover': theme.palette.action.hover,
        minWidth: MIN_W,
      }) as React.CSSProperties,
    [theme],
  )

  const noName = t('layout.freePool.noName')
  const items = virtualizer.getVirtualItems()

  return (
    <div style={OUTER}>
      <style>{`.fp-row:hover{background:var(--fp-hover)}`}</style>
      <div style={vars}>
        <div style={HEAD_STYLE}>
          <span />
          <span>{t('layout.freePool.columns.name')}</span>
          <span>{t('layout.freePool.columns.proto')}</span>
          <span>{t('layout.freePool.columns.server')}</span>
          <span>{t('layout.freePool.columns.source')}</span>
          <span style={NUM}>{t('layout.freePool.columns.seenCount')}</span>
          <span>{t('layout.freePool.columns.lastSeen')}</span>
        </div>
        <div ref={parentRef} style={SCROLLER}>
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {items.map((vi) => {
              const r = rows[vi.index]
              return (
                <div
                  key={vi.key}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${vi.start}px)`,
                  }}
                >
                  <Row
                    row={r}
                    checked={chosen.has(r.uriHash)}
                    noName={noName}
                    onToggle={onToggle}
                  />
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}
