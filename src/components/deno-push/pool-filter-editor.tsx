/**
 * pool-filter-editor.tsx — Deno Push 页上的「过滤规则」卡片(P-012,Issue #31)。
 *
 * 编辑池卡片里选中的池的 filterInclude / filterExclude(每行一条),保存走
 * `PATCH /pools/{poolId}`(services/pool-filter-api.ts 的 savePoolFilter,走 authedFetch)。
 * 同时按规则在本地预览「发布到池」将要发送的节点里会保留 / 会被过滤多少条
 * (services/pool-filter.ts,与 nodes-sub pool_filter.ts 语义一致)。
 *
 * 保存失败不丢用户输入:编辑框内容不动,只显示错误。切换池才换成那个池的规则;
 * 池列表刷新时,有未保存修改就不覆盖。客户端约定见 docs/AGENT-SPEC.md P-012。
 */

import { FilterAltRounded, SaveRounded, UndoRounded } from '@mui/icons-material'
import {
  Box,
  Button,
  Card,
  CircularProgress,
  TextField,
  Typography,
} from '@mui/material'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  type DenoPushSettings,
  type PoolView,
  type PublishNode,
} from '@/services/deno-push'
import {
  draftAfterSave,
  draftOf,
  type FilterDraft,
  type FilterPreview,
  isDraftDirty,
  nextDraft,
  previewFilter,
  rulesOfDraft,
} from '@/services/pool-filter'
import { PoolFilterError, savePoolFilter } from '@/services/pool-filter-api'

interface Props {
  settings: DenoPushSettings
  /** 池卡片里选中的池;列表没拉到时是 null */
  pool: PoolView | null
  /** 「发布到池」将要发送的节点(toPublishNodes 之后),用于预览 */
  nodes: PublishNode[]
  /** 页面上别的操作进行中时禁用保存 */
  disabled?: boolean
  /** 保存成功后调用(页面用它刷新池列表) */
  onSaved?: () => void
}

const P = 'layout.components.denoPushFilter'

const PoolFilterEditor = ({ settings, pool, nodes, disabled, onSaved }: Props) => {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<FilterDraft | null>(() => (pool ? draftOf(pool) : null))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<PoolFilterError | null>(null)
  const [savedNote, setSavedNote] = useState(false)

  // 池变了就在渲染时调整(React 推荐的「随 props 调整 state」写法,不用 effect):
  // 换池 → 换成那个池的规则并清掉提示;同一个池刷新了 → 没有未保存修改时才跟上服务端。
  const [prevPool, setPrevPool] = useState(pool)
  if (pool !== prevPool) {
    setPrevPool(pool)
    if (pool && pool.id !== draft?.poolId) {
      setError(null)
      setSavedNote(false)
    }
    setDraft(nextDraft(draft, pool))
  }
  // 池列表重新加载时 pool 暂时是 null,draft 保留(不丢输入)但不显示
  const shown = pool && draft && draft.poolId === pool.id ? draft : null

  const editing = useMemo(() => (shown ? rulesOfDraft(shown) : null), [shown])
  const dirty = !!shown && isDraftDirty(shown)

  const savedPreview = useMemo(
    () => (pool ? previewFilter(nodes, pool) : null),
    [nodes, pool],
  )
  const draftPreview = useMemo(
    () => (dirty && editing ? previewFilter(nodes, editing) : null),
    [dirty, editing, nodes],
  )

  const errorText = (err: PoolFilterError) => {
    const detail = err.detail || err.message
    switch (err.code) {
      case 'invalid_rules': {
        const p = err.problem
        if (!p) return t(`${P}.errors.http`, { detail })
        const field = t(`${P}.${p.field === 'filterInclude' ? 'include' : 'exclude'}`)
        return p.kind === 'too_many'
          ? t(`${P}.errors.too_many`, { field, max: p.max })
          : t(`${P}.errors.too_long`, { field, line: p.line, max: p.max })
      }
      case 'not_configured':
      case 'invalid_pool':
      case 'insecure':
      case 'unauthorized':
      case 'outdated':
      case 'no_database':
      case 'bad_response':
        return t(`${P}.errors.${err.code}`)
      case 'bad_request':
        return t(`${P}.errors.bad_request`, { detail })
      case 'pool_not_found':
        return t(`${P}.errors.pool_not_found`, { id: pool?.id ?? '' })
      case 'network':
        return t(`${P}.errors.network`, { detail })
      default:
        return t(`${P}.errors.http`, { detail })
    }
  }

  const save = async () => {
    if (busy || !shown || !editing) return
    const poolId = shown.poolId
    setBusy(true)
    setError(null)
    setSavedNote(false)
    try {
      const saved = await savePoolFilter(settings, poolId, editing)
      // 保存期间用户可能切了池,只在还是同一个池时回填
      setDraft((cur) => draftAfterSave(cur, poolId, saved))
      setSavedNote(true)
      onSaved?.()
    } catch (e) {
      // 不动 draft(draftAfterSave 对失败原样返回):保存失败不丢用户输入
      setError(e instanceof PoolFilterError ? e : new PoolFilterError('network', String(e)))
    } finally {
      setBusy(false)
    }
  }

  const revert = () => {
    if (!pool) return
    setDraft(draftOf(pool))
    setError(null)
  }

  const previewLine = (label: string, p: FilterPreview) =>
    p.active
      ? t(`${P}.preview`, { label, total: nodes.length, kept: p.kept, filtered: p.filtered })
      : t(`${P}.previewOff`, { label, total: nodes.length })

  return (
    <Card sx={{ p: 2, mb: 1.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
        <FilterAltRounded fontSize="small" color="action" />
        <Typography sx={{ fontWeight: 700 }}>{t(`${P}.title`)}</Typography>
        <Typography variant="body2" color="text.secondary">
          {pool ? t(`${P}.target`, { name: pool.name, id: pool.id }) : t(`${P}.noPool`)}
        </Typography>
        <Box sx={{ flex: 1 }} />
        {shown && (
          <>
            <Button
              variant="text"
              disabled={busy || !dirty}
              startIcon={<UndoRounded />}
              onClick={revert}
            >
              {t(`${P}.revert`)}
            </Button>
            <Button
              variant="contained"
              disabled={busy || !!disabled || !dirty}
              startIcon={
                busy ? <CircularProgress size={16} color="inherit" /> : <SaveRounded />
              }
              onClick={() => void save()}
            >
              {t(`${P}.save`)}
            </Button>
          </>
        )}
      </Box>

      {shown && (
        <>
          <Box sx={{ display: 'flex', gap: 1.5, mt: 1.5, flexWrap: 'wrap' }}>
            <TextField
              label={t(`${P}.include`)}
              placeholder={t(`${P}.includePlaceholder`)}
              multiline
              minRows={3}
              maxRows={10}
              sx={{ flex: 1, minWidth: 240 }}
              value={shown.include}
              onChange={(e) => {
                const v = e.target.value
                setDraft((cur) => (cur ? { ...cur, include: v } : cur))
              }}
              slotProps={{ htmlInput: { spellCheck: false, style: { fontFamily: 'monospace' } } }}
            />
            <TextField
              label={t(`${P}.exclude`)}
              placeholder={t(`${P}.excludePlaceholder`)}
              multiline
              minRows={3}
              maxRows={10}
              sx={{ flex: 1, minWidth: 240 }}
              value={shown.exclude}
              onChange={(e) => {
                const v = e.target.value
                setDraft((cur) => (cur ? { ...cur, exclude: v } : cur))
              }}
              slotProps={{ htmlInput: { spellCheck: false, style: { fontFamily: 'monospace' } } }}
            />
          </Box>
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ display: 'block', mt: 1 }}
          >
            {t(`${P}.hint`)}
          </Typography>

          <Box
            sx={{ mt: 1.5, p: 1.5, bgcolor: 'action.hover', borderRadius: 1, fontSize: 13 }}
          >
            {savedPreview && <div>{previewLine(t(`${P}.savedRules`), savedPreview)}</div>}
            {draftPreview && <div>{previewLine(t(`${P}.unsavedRules`), draftPreview)}</div>}
          </Box>
        </>
      )}

      {savedNote && !error && (
        <Typography variant="body2" color="success.main" sx={{ mt: 1 }}>
          {t(`${P}.saved`)}
        </Typography>
      )}

      {error && (
        <Box sx={{ mt: 1.5, p: 1.5, bgcolor: 'action.hover', borderRadius: 1 }}>
          <Typography variant="body2" color="error">
            {errorText(error)}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {t(`${P}.keptInput`)}
          </Typography>
        </Box>
      )}
    </Card>
  )
}

export default PoolFilterEditor
