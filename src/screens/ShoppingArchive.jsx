import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useAuth } from '../context/AuthContext.jsx'
import { fetchArchive, fetchList, amountText } from '../lib/shopping.js'

const fmtDate = (iso) =>
  iso
    ? new Date(iso).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
    : '—'
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '')

/**
 * Finished shopping lists, newest first — a read-only record. /shopping/archive
 * lists them; /shopping/archive/:id shows one. The database refuses any change
 * to a finished list, so there's nothing here to edit or delete.
 */
export default function ShoppingArchive() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { users } = useAuth()
  const nameOf = (uid) => users.find((u) => u.id === uid)?.name ?? null

  const [lists, setLists] = useState(null)
  const [detail, setDetail] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    setError('')
    if (id) {
      setDetail(null)
      fetchList(id)
        .then((d) => active && setDetail(d ?? { notFound: true }))
        .catch((e) => active && setError(e.message || 'Could not load that list.'))
    } else {
      fetchArchive()
        .then((d) => active && setLists(d))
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

  if (id) {
    const list = detail?.list
    const items = detail?.items ?? []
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
    return (
      <>
        <div className="title-row">
          <h2 className="title">{list ? fmtDate(list.finished_at) : 'Past list'}</h2>
          <button className="mini-btn" onClick={() => navigate('/shopping/archive')}>
            ← Past lists
          </button>
        </div>
        {error ? <div className="error" style={{ marginTop: 12 }}>{error}</div> : null}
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
          </>
        ) : null}
      </>
    )
  }

  return (
    <>
      <div className="title-row">
        <h2 className="title">🗄️ Past lists</h2>
        <button className="mini-btn" onClick={() => navigate('/shopping')}>
          🛒 Current list
        </button>
      </div>
      <div className="muted">Every finished shopping list, newest first. They’re kept as a record and can’t be changed.</div>
      {error ? <div className="error" style={{ marginTop: 12 }}>{error}</div> : null}
      {!lists && !error ? <div className="muted" style={{ marginTop: 12 }}>Loading…</div> : null}
      {lists && !lists.length ? (
        <div className="placeholder">No finished lists yet. They show up here after someone taps Done shopping.</div>
      ) : null}
      {lists?.length ? (
        <div className="card" style={{ marginTop: 14 }}>
          {lists.map((l) => (
            <button key={l.id} className="row cat-row" onClick={() => navigate(`/shopping/archive/${l.id}`)}>
              <span className="cat-ico" aria-hidden="true">🧾</span>
              <span className="info">
                <span className="n">{fmtDate(l.finished_at)}</span>
                <span className="m">
                  {l.bought} bought{l.notBought ? ` · ${l.notBought} not bought` : ''}
                  {nameOf(l.finished_by) ? ` · finished by ${nameOf(l.finished_by)}` : ''}
                </span>
              </span>
              <span className="cat-chev" aria-hidden="true">›</span>
            </button>
          ))}
        </div>
      ) : null}
    </>
  )
}
