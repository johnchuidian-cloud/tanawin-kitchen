import { useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useAuth } from '../context/AuthContext.jsx'
import { fetchArchive, fetchList, amountText, hideLists, restoreLists } from '../lib/shopping.js'

const fmtDate = (iso) =>
  iso
    ? new Date(iso).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
    : '—'
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '')
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`
const byNewest = (a, b) => (a.finished_at < b.finished_at ? 1 : a.finished_at > b.finished_at ? -1 : 0)

/*
 * "Delete" here hides a finished list (migration 16): it leaves Past lists for
 * everyone and shows under "Deleted lists" for the owner, who can restore it.
 * The record and its items are never erased, and nobody can change them.
 * Owner only — and since Kitchen has no per-person sign-in at the database,
 * that button rule is the only gate, which is why nothing is ever erased.
 */
function ConfirmDelete({ lists, busy, onYes, onNo }) {
  return (
    <div className="sheet-backdrop" onClick={() => !busy && onNo()}>
      <div className="sheet" role="alertdialog" aria-modal="true" aria-label="Delete past lists" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <span className="n">
            {lists.length === 1 ? `Delete the list from ${fmtDate(lists[0].finished_at)}?` : `Delete ${lists.length} past lists?`}
          </span>
        </div>
        <div className="note" style={{ marginTop: 0, marginBottom: 12 }}>
          {lists.length > 1
            ? `${lists.slice(0, 5).map((l) => fmtDate(l.finished_at)).join(', ')}${lists.length > 5 ? `, and ${lists.length - 5} more` : ''}. `
            : ''}
          {lists.length === 1 ? 'It leaves' : 'They leave'} Past lists for everyone. You can restore{' '}
          {lists.length === 1 ? 'it' : 'them'} from <strong>Deleted lists</strong> at the bottom of Past lists.
        </div>
        <div className="sheet-actions">
          <button className="btn sheet-remove-solid" disabled={busy} onClick={onYes}>
            {busy ? 'Deleting…' : lists.length === 1 ? '🗑️ Delete this list' : `🗑️ Delete ${lists.length} lists`}
          </button>
          <button className="btn ghost sheet-cancel" disabled={busy} onClick={onNo}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * Finished shopping lists, newest first. /shopping/archive lists them;
 * /shopping/archive/:id shows one. Items on a finished list can't be changed.
 */
export default function ShoppingArchive() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { users, role, currentUser } = useAuth()
  const isOwner = role === 'admin'
  const nameOf = (uid) => users.find((u) => u.id === uid)?.name ?? null

  const [data, setData] = useState(null) // { lists, hidden, canHide }
  const [detail, setDetail] = useState(null)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [busy, setBusy] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState(() => new Set())
  const [confirm, setConfirm] = useState(null) // lists waiting for a yes
  const [undo, setUndo] = useState(null)
  const undoTimer = useRef(null)

  useEffect(() => () => clearTimeout(undoTimer.current), [])

  useEffect(() => {
    let active = true
    setError('')
    setSuccess('')
    setConfirm(null)
    if (id) {
      setDetail(null)
      fetchList(id)
        .then((d) => active && setDetail(d ?? { notFound: true }))
        .catch((e) => active && setError(e.message || 'Could not load that list.'))
    } else {
      fetchArchive()
        .then((d) => active && setData(d))
        .catch((e) =>
          active &&
          setError(
            e?.code === 'PGRST205' || e?.code === '42P01'
              ? 'Past lists need the one-time database step (migration 15) first.'
              : e.message || 'Could not load past lists.'
          )
        )
    }
    return () => {
      active = false
    }
  }, [id])

  const run = async (fn) => {
    setBusy(true)
    setError('')
    setSuccess('')
    try {
      return await fn()
    } catch (e) {
      setError(e.message || 'That didn’t save. Check the connection and try again.')
      return undefined
    } finally {
      setBusy(false)
    }
  }

  // Move lists between Past lists and Deleted lists without a reload. The
  // counts come from the rows already on screen; the update returns the rest.
  const applyHidden = (rows) => {
    const byId = new Map(rows.map((r) => [r.id, r]))
    setData((d) => {
      const all = [...d.lists, ...d.hidden].map((l) => (byId.has(l.id) ? { ...l, ...byId.get(l.id) } : l))
      return {
        ...d,
        lists: all.filter((l) => !l.hidden_at).sort(byNewest),
        hidden: all.filter((l) => l.hidden_at).sort((a, b) => (a.hidden_at < b.hidden_at ? 1 : -1)),
      }
    })
  }

  const showUndo = (text, fn) => {
    clearTimeout(undoTimer.current)
    setUndo({ text, fn })
    undoTimer.current = setTimeout(() => setUndo(null), 6000)
  }
  const doUndo = async () => {
    const u = undo
    clearTimeout(undoTimer.current)
    setUndo(null)
    if (u) await u.fn()
  }

  // ---------------------------------------------------------------- one list
  if (id) {
    const list = detail?.list
    const items = detail?.items ?? []
    const canDelete = isOwner && detail?.canHide && list?.status === 'done'
    const got = items.filter((i) => i.bought_at).sort((a, b) => a.name.localeCompare(b.name))
    const missed = items.filter((i) => !i.bought_at).sort((a, b) => a.name.localeCompare(b.name))
    const line = (i) => (
      <div key={i.id} className={`shop-row ${i.bought_at ? 'done' : ''}`}>
        <span className="shop-info static">
          <span className="n">
            {i.name}
            {amountText(i) ? <span className="shop-amt"> · {amountText(i)}</span> : null}
          </span>
          {i.note ? <span className="m">📝 {i.note}</span> : null}
          <span className="m">
            {[
              nameOf(i.added_by) ? `added by ${nameOf(i.added_by)}` : null,
              i.carried_over ? 'carried over' : null,
              !i.ingredient_id ? 'typed by hand' : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </span>
      </div>
    )
    const deleteThis = async () => {
      const rows = await run(() => hideLists([list], currentUser.id))
      setConfirm(null)
      if (rows?.[0]) setDetail((d) => ({ ...d, list: { ...d.list, ...rows[0] } }))
    }
    const restoreThis = async () => {
      const rows = await run(() => restoreLists([list], currentUser.id))
      if (rows?.[0]) {
        setDetail((d) => ({ ...d, list: { ...d.list, ...rows[0] } }))
        setSuccess('Restored — it’s back in Past lists.')
      }
    }
    return (
      <>
        <div className="title-row">
          <h2 className="title">{list ? fmtDate(list.finished_at) : 'Past list'}</h2>
          <button className="mini-btn" onClick={() => navigate('/shopping/archive')}>
            ← Past lists
          </button>
        </div>
        {error ? <div className="error" style={{ marginTop: 12 }}>{error}</div> : null}
        {success ? <div className="success" style={{ marginTop: 12 }}>{success}</div> : null}
        {!detail && !error ? <div className="muted">Loading…</div> : null}
        {detail?.notFound ? <div className="placeholder">That list doesn’t exist.</div> : null}
        {list && list.status !== 'done' ? (
          <div className="placeholder">
            This list is still open.{' '}
            <button className="mini-btn" onClick={() => navigate('/shopping')}>
              Open the shopping list
            </button>
          </div>
        ) : null}
        {list && list.status === 'done' ? (
          <>
            <div className="muted">
              Finished {fmtTime(list.finished_at)}
              {nameOf(list.finished_by) ? ` by ${nameOf(list.finished_by)}` : ''}
              {list.created_at ? ` · started ${fmtDate(list.created_at)}` : ''}
              {nameOf(list.created_by) ? ` by ${nameOf(list.created_by)}` : ''}
            </div>
            {list.hidden_at ? (
              <div className="card deleted-banner">
                <div>
                  🗑️ Deleted {fmtDate(list.hidden_at)}
                  {nameOf(list.hidden_by) ? ` by ${nameOf(list.hidden_by)}` : ''} — hidden from Past lists.
                </div>
                {canDelete ? (
                  <button className="mini-btn" disabled={busy} onClick={restoreThis}>
                    {busy ? 'Restoring…' : '↩️ Restore'}
                  </button>
                ) : null}
              </div>
            ) : null}
            <div className="card" style={{ marginTop: 14 }}>
              <div className="letter-head">✅ Bought · {got.length}</div>
              {got.length ? got.map(line) : <div className="note">Nothing was ticked as bought.</div>}
              {missed.length ? (
                <>
                  <div className="letter-head">⏭️ Not bought · {missed.length}</div>
                  <div className="note" style={{ marginTop: 6 }}>These moved to the next list.</div>
                  {missed.map(line)}
                </>
              ) : null}
            </div>
            {canDelete && !list.hidden_at ? (
              <button className="btn ghost clear-list" disabled={busy} onClick={() => setConfirm([list])}>
                🗑️ Delete this list
              </button>
            ) : null}
          </>
        ) : null}
        {confirm ? <ConfirmDelete lists={confirm} busy={busy} onYes={deleteThis} onNo={() => setConfirm(null)} /> : null}
      </>
    )
  }

  // ---------------------------------------------------------------- all lists
  const lists = data?.lists ?? []
  const hidden = data?.hidden ?? []
  const canDelete = isOwner && !!data?.canHide
  const picked = lists.filter((l) => selected.has(l.id))
  const allPicked = lists.length > 0 && picked.length === lists.length
  const stopSelecting = () => {
    setSelecting(false)
    setSelected(new Set())
  }
  const togglePick = (lid) =>
    setSelected((cur) => {
      const next = new Set(cur)
      if (next.has(lid)) next.delete(lid)
      else next.add(lid)
      return next
    })

  const deletePicked = async () => {
    const targets = confirm
    const rows = await run(() => hideLists(targets, currentUser.id))
    setConfirm(null)
    if (!rows) return
    applyHidden(rows)
    stopSelecting()
    showUndo(`${plural(rows.length, 'list', 'lists')} deleted`, async () => {
      const back = await run(() => restoreLists(rows, currentUser.id))
      if (back) applyHidden(back)
    })
  }
  const restoreOne = async (l) => {
    const rows = await run(() => restoreLists([l], currentUser.id))
    if (rows) {
      applyHidden(rows)
      setSuccess(`Restored — the list from ${fmtDate(l.finished_at)} is back.`)
    }
  }

  return (
    <>
      <div className="title-row">
        <h2 className="title">🗄️ Past lists</h2>
        <div className="title-actions">
          {canDelete && lists.length && !selecting ? (
            <button
              className="mini-btn"
              disabled={busy}
              onClick={() => {
                setUndo(null)
                setSelected(new Set())
                setSelecting(true)
              }}
            >
              ☑️ Select
            </button>
          ) : null}
          <button className="mini-btn" onClick={() => navigate('/shopping')}>
            🛒 Current list
          </button>
        </div>
      </div>
      <div className="muted">
        Every finished shopping list, newest first. They’re kept as a record and can’t be changed.
        {canDelete ? ' You can delete ones you don’t need — they can be restored from Deleted lists.' : ''}
      </div>
      {error ? <div className="error" style={{ marginTop: 12 }}>{error}</div> : null}
      {success ? <div className="success" style={{ marginTop: 12 }}>{success}</div> : null}
      {!data && !error ? <div className="muted" style={{ marginTop: 12 }}>Loading…</div> : null}
      {data && !lists.length ? (
        <div className="placeholder">
          {hidden.length
            ? 'No past lists showing. Deleted ones are below.'
            : 'No finished lists yet. They show up here after someone taps Done shopping.'}
        </div>
      ) : null}
      {lists.length ? (
        <div className="card" style={{ marginTop: 14 }}>
          {selecting ? (
            <div className="select-head">
              <span>Tap lists to select them</span>
              <button
                type="button"
                className="mini-btn"
                disabled={busy}
                onClick={() => setSelected(allPicked ? new Set() : new Set(lists.map((l) => l.id)))}
              >
                {allPicked ? 'Select none' : `Select all (${lists.length})`}
              </button>
            </div>
          ) : null}
          {lists.map((l) => (
            <button
              key={l.id}
              className={`row cat-row ${selecting && selected.has(l.id) ? 'picked' : ''}`}
              onClick={() => (selecting ? togglePick(l.id) : navigate(`/shopping/archive/${l.id}`))}
              aria-pressed={selecting ? selected.has(l.id) : undefined}
            >
              {selecting ? (
                <span className={`pick-box ${selected.has(l.id) ? 'on' : ''}`} aria-hidden="true">
                  {selected.has(l.id) ? '✓' : ''}
                </span>
              ) : (
                <span className="cat-ico" aria-hidden="true">🧾</span>
              )}
              <span className="info">
                <span className="n">{fmtDate(l.finished_at)}</span>
                <span className="m">
                  {l.bought} bought{l.notBought ? ` · ${l.notBought} not bought` : ''}
                  {nameOf(l.finished_by) ? ` · finished by ${nameOf(l.finished_by)}` : ''}
                </span>
              </span>
              {selecting ? null : <span className="cat-chev" aria-hidden="true">›</span>}
            </button>
          ))}
        </div>
      ) : null}

      {canDelete && hidden.length && !selecting ? (
        <details className="card deleted-lists">
          <summary>🗑️ Deleted lists · {hidden.length}</summary>
          <div className="muted" style={{ margin: '4px 0 6px' }}>
            Only you see these. Restore puts a list back in Past lists for everyone.
          </div>
          {hidden.map((l) => (
            <div key={l.id} className="shop-row">
              <button type="button" className="shop-info" onClick={() => navigate(`/shopping/archive/${l.id}`)}>
                <span className="n">{fmtDate(l.finished_at)}</span>
                <span className="m">
                  {l.bought} bought · deleted {fmtDate(l.hidden_at)}
                  {nameOf(l.hidden_by) ? ` by ${nameOf(l.hidden_by)}` : ''}
                </span>
              </button>
              <button className="mini-btn" disabled={busy} onClick={() => restoreOne(l)}>
                ↩️ Restore
              </button>
            </div>
          ))}
        </details>
      ) : null}

      {selecting ? <div className="select-spacer" aria-hidden="true" /> : null}
      {selecting ? (
        <div className="select-bar" role="toolbar" aria-label="Selected lists">
          <div className="sb-count">{picked.length ? `${picked.length} selected` : 'Nothing selected yet'}</div>
          <div className="sb-actions two">
            <button
              type="button"
              className="sb-btn danger"
              disabled={busy || !picked.length}
              onClick={() => setConfirm(picked)}
            >
              🗑️ Delete
            </button>
            <button type="button" className="sb-btn plain" disabled={busy} onClick={stopSelecting}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {confirm ? <ConfirmDelete lists={confirm} busy={busy} onYes={deletePicked} onNo={() => setConfirm(null)} /> : null}

      {undo && !selecting ? (
        <div className="undo-bar" role="status">
          <span className="ub-text">{undo.text}</span>
          <button type="button" className="ub-undo" disabled={busy} onClick={doUndo}>
            Undo
          </button>
        </div>
      ) : null}
    </>
  )
}
