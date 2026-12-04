import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext.jsx'
import { fetchHomeStats } from '../lib/stats.js'

// Log Waste used to be the second tile. It's barely used right now, so it
// lives under More → Waste log, and Categories took its place (2026-11-13).
const ACTIONS = [
  { ico: '📋', name: 'Count Stock', desc: 'Log current quantities', to: '/count' },
  { ico: '🗂️', name: 'Categories', desc: 'Stock by type', to: '/categories' },
  { ico: '🍳', name: 'Recipes', desc: 'Prep & cost', to: '/recipes' },
  { ico: '🧾', name: 'Purchases', desc: 'Restock log', to: '/purchases' },
  { ico: '🚚', name: 'Suppliers', desc: 'Vendors & prices', to: '/suppliers' },
  { ico: '✅', name: 'Approvals', desc: 'Awaiting sign-off', to: '/approvals', badgeKey: 'pending' },
]

export default function Home() {
  const navigate = useNavigate()
  const { currentUser } = useAuth()
  const firstName = currentUser?.name?.split(' ')[0] ?? 'there'
  const [stats, setStats] = useState(null)

  useEffect(() => {
    let active = true
    fetchHomeStats()
      .then((s) => active && setStats(s))
      .catch(() => {}) // dashboard counts are non-critical; leave as "…" on failure
    return () => {
      active = false
    }
  }, [])

  const show = (v) => (stats ? v : '…')

  const cards = [
    { key: 'low', num: show(stats?.lowStock), lbl: 'Low Stock', to: '/inventory' },
    // Was "Waste · wk", which sat at 0 while waste isn't being logged. Out of
    // stock matches the light-red rows in Inventory.
    { key: 'out', num: show(stats?.outOfStock), lbl: 'Out of stock', to: '/inventory' },
    { key: 'pend', num: show(stats?.pending), lbl: 'Pending', to: '/approvals' },
  ]

  return (
    <>
      <h2 className="title">Good morning, {firstName}</h2>
      <div className="muted">Here's what needs attention today.</div>

      {/* The shopping list, first thing on the screen: the paper list on the
          fridge was winning because it was the easiest thing to reach. Hidden
          until migration 15, except for the owner, who gets told why. */}
      {stats?.shopping && (!stats.shopping.missing || currentUser?.role === 'admin') ? (
        <button className="shop-card" onClick={() => navigate('/shopping')}>
          <span className="shop-card-ico" aria-hidden="true">🛒</span>
          <span className="shop-card-text">
            <span className="shop-card-title">Shopping list</span>
            <span className="shop-card-sub">
              {stats.shopping.missing
                ? 'Needs one database step (migration 15)'
                : [
                    stats.shopping.toBuy ? `${stats.shopping.toBuy} to buy` : 'Nothing on the list',
                    stats.shopping.bought ? `${stats.shopping.bought} bought` : null,
                    stats.shopping.suggested ? `${stats.shopping.suggested} suggested` : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
            </span>
          </span>
          <span className="shop-card-chev" aria-hidden="true">›</span>
        </button>
      ) : null}

      <div className="stats">
        {cards.map((s) => (
          <button key={s.key} className={`stat ${s.key}`} onClick={() => navigate(s.to)}>
            <div className="num">{s.num}</div>
            <div className="lbl">{s.lbl}</div>
          </button>
        ))}
      </div>

      <div className="section-label">Quick actions</div>
      <div className="grid">
        {ACTIONS.map((a) => {
          const badge = a.badgeKey && stats?.[a.badgeKey] ? stats[a.badgeKey] : null
          return (
            <button key={a.name} className="action" onClick={() => navigate(a.to)}>
              {badge ? <span className="badge">{badge}</span> : null}
              <div className="ico">{a.ico}</div>
              <div className="name">{a.name}</div>
              <div className="desc">{a.desc}</div>
            </button>
          )
        })}
      </div>
    </>
  )
}
