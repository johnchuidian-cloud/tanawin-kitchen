import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext.jsx'
import { fetchIngredients, fmtQty, shortUnit, unitLabel, UNITS } from '../lib/inventory.js'
import { fetchItemStatus } from '../lib/movements.js'
import { groupName, categoryIcon, categorySortKey, useCategoryList } from '../lib/categories.js'
import {
  fetchOpenList,
  addShoppingItem,
  updateShoppingItem,
  removeShoppingItem,
  restoreShoppingItem,
  removeShoppingItems,
  restoreShoppingItems,
  setBoughtMany,
  setBought,
  finishList,
  suggestedItems,
  fetchRecentlyBoughtIds,
  RECENTLY_BOUGHT_DAYS,
  matchStock,
  exactStock,
  sameTypedLine,
  amountText,
  MAX_ITEM_NAME,
  MAX_ITEM_NOTE,
} from '../lib/shopping.js'

const BY_HAND = 'Added by hand'

// How much is left vs. the reorder level, for the hint under a suggestion.
function stockHint(ing) {
  const left = Number(ing.quantity) > 0 ? `${fmtQty(ing.quantity)} ${shortUnit(ing.unit)} left` : 'none left'
  const min = Number(ing.min_threshold)
  return min > 0 ? `${left} · reorder below ${fmtQty(min)} ${shortUnit(ing.unit)}` : left
}

/*
 * Module level on purpose, like every form part in this app: declared inside
 * the screen they'd be rebuilt on each render and lose the caret mid-word.
 *
 * The ✏️ button on a line (and adding a new item) opens this edit sheet.
 * Cancel, a tap outside or the Back key closes it with nothing changed.
 */
function ItemSheet({ item, ingredient, ingredients, suggestions, onListIds, focusAmount, busy, onSave, onClose }) {
  const [quantity, setQuantity] = useState(item.quantity == null ? '' : String(item.quantity))
  const [unit, setUnit] = useState(item.unit ?? '')
  const [note, setNote] = useState(item.note ?? '')
  const [name, setName] = useState(item.name)
  const [swapTo, setSwapTo] = useState(null) // a different stock item
  const [searching, setSearching] = useState(false)
  const [search, setSearch] = useState('')
  const [unitNote, setUnitNote] = useState('')
  const shownIng = swapTo ?? ingredient
  const min = Number(shownIng?.min_threshold)
  const amount = amountText(item)

  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && !busy && onClose()
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  const matches = searching ? matchStock(search, ingredients, suggestions) : []

  return (
    <div className="sheet-backdrop" onClick={() => !busy && onClose()}>
      <div
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-label={item.name}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet-head">
          <span className="n">{item.name}</span>
          {amount ? <span className="shop-amt"> · {amount}</span> : null}
          {item.bought_at ? <span className="sheet-state">✓ bought</span> : null}
        </div>

        <form
            onSubmit={(e) => {
              e.preventDefault()
              onSave({ quantity, unit, note, name: item.ingredient_id ? undefined : name, ingredient: swapTo })
            }}
          >
            <div className="field">
              <label>Item</label>
              {item.ingredient_id ? (
                <>
                  <div className="sheet-item-row">
                    <span className="n">
                      {shownIng?.name ?? item.name}
                      {swapTo ? <span className="shop-tag">changed</span> : null}
                    </span>
                    {searching ? null : (
                      <button type="button" className="mini-btn" disabled={busy} onClick={() => setSearching(true)}>
                        Change item
                      </button>
                    )}
                  </div>
                  {searching ? (
                    <div className="sheet-search">
                      <input
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder="Search stock, e.g. red onion"
                        aria-label="Search stock for a different item"
                        autoComplete="off"
                        autoFocus
                      />
                      {search.trim().length >= 2 ? (
                        <div className="shop-matches" role="list">
                          {matches.map(({ ingredient: ing }) => {
                            const taken = ing.id !== item.ingredient_id && onListIds.has(ing.id)
                            return (
                              <button
                                key={ing.id}
                                type="button"
                                role="listitem"
                                className="shop-match"
                                disabled={busy || taken}
                                onClick={() => {
                                  // 2 kg of onion is not 2 g of garlic: a different
                                  // unit clears the amount rather than carry it over.
                                  if ((ing.unit ?? '') !== (shownIng?.unit ?? '') && quantity !== '') {
                                    setQuantity('')
                                    setUnitNote(`${ing.name} is counted in ${unitLabel(ing)} — type the amount again.`)
                                  } else setUnitNote('')
                                  setSwapTo(ing.id === item.ingredient_id ? null : ing)
                                  setSearching(false)
                                  setSearch('')
                                }}
                              >
                                <span className="n">
                                  {ing.name}
                                  {taken ? <span className="shop-tag on">already on the list</span> : null}
                                </span>
                                <span className="m">{stockHint(ing)}</span>
                              </button>
                            )
                          })}
                          {matches.length ? null : <div className="note">No stock item matches that.</div>}
                        </div>
                      ) : null}
                      <button
                        type="button"
                        className="btn ghost"
                        onClick={() => {
                          setSearching(false)
                          setSearch('')
                        }}
                      >
                        Keep {shownIng?.name ?? item.name}
                      </button>
                    </div>
                  ) : null}
                </>
              ) : (
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={MAX_ITEM_NAME}
                  aria-label="What to buy"
                />
              )}
            </div>
            <div className="field">
              <label>How much to buy (optional)</label>
              <div className={item.ingredient_id ? 'shop-amount' : 'pack-row'}>
                <input
                  type="number"
                  inputMode="decimal"
                  step="any"
                  min="0"
                  value={quantity}
                  onChange={(e) => setQuantity(e.target.value)}
                  placeholder={min > 0 ? `reorder level is ${fmtQty(min)}` : 'e.g. 2'}
                  autoFocus={focusAmount}
                  aria-label={`Amount of ${item.name} to buy`}
                />
                {item.ingredient_id ? (
                  <span className="shop-unit">{shownIng ? unitLabel(shownIng) : shortUnit(item.unit ?? '')}</span>
                ) : (
                  <select value={unit} onChange={(e) => setUnit(e.target.value)} aria-label="Unit">
                    <option value="">no unit</option>
                    {UNITS.map((u) => (
                      <option key={u} value={u}>
                        {u}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              {unitNote ? <div className="note" style={{ marginTop: 6 }}>{unitNote}</div> : null}
              {shownIng ? <div className="note" style={{ marginTop: 6 }}>{stockHint(shownIng)}</div> : null}
            </div>
            <div className="field">
              <label>Note (optional)</label>
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={MAX_ITEM_NOTE}
                placeholder="e.g. the big pack, ask for fresh"
              />
            </div>
            <div className="appr-actions">
              <button className="btn green" type="submit" disabled={busy || searching}>
                {busy ? 'Saving…' : 'Save'}
              </button>
              <button className="btn ghost" type="button" disabled={busy} onClick={onClose}>
                Cancel
              </button>
            </div>
          </form>
      </div>
    </div>
  )
}

export default function Shopping() {
  const navigate = useNavigate()
  const { role, currentUser, users } = useAuth()
  const canEdit = role === 'admin' || role === 'staff'
  useCategoryList()

  const [state, setState] = useState(null) // { missing, list, items }
  const [ingredients, setIngredients] = useState([])
  const [status, setStatus] = useState({})
  const [recentlyBought, setRecentlyBought] = useState(() => new Set())
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [busy, setBusy] = useState(false)
  const [typed, setTyped] = useState('')
  const [sheet, setSheet] = useState(null) // { id, edit } — the line whose menu is open
  const [undo, setUndo] = useState(null) // { text, fn } — the last tick or removal
  const undoTimer = useRef(null)
  const [selecting, setSelecting] = useState(false) // Select mode: tap items to pick several
  const [selected, setSelected] = useState(() => new Set())
  const [confirmRemove, setConfirmRemove] = useState(null) // { items, all } waiting for a yes
  const [finishing, setFinishing] = useState(false)
  const inputRef = useRef(null)

  const load = useCallback(async () => {
    try {
      const [open, ings, st, recent] = await Promise.all([
        fetchOpenList(),
        fetchIngredients(),
        fetchItemStatus(),
        fetchRecentlyBoughtIds(),
      ])
      setState(open)
      setIngredients(ings)
      setStatus(st)
      setRecentlyBought(recent)
    } catch (e) {
      setError(e.message || 'Could not load the shopping list.')
    }
  }, [])

  useEffect(() => {
    load()
    // Another phone may have ticked things while this one was in a pocket.
    const onVisible = () => document.visibilityState === 'visible' && load()
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [load])

  useEffect(() => () => clearTimeout(undoTimer.current), [])

  // One Undo at a time, for a few seconds: a wrong tick or removal is one tap
  // to fix, wherever the line is on the screen.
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

  const items = useMemo(() => state?.items ?? [], [state])
  const ingById = useMemo(() => new Map(ingredients.map((i) => [i.id, i])), [ingredients])
  const nameOf = (id) => users.find((u) => u.id === id)?.name?.split(' ')[0] ?? null
  const suggestions = useMemo(
    () => suggestedItems(ingredients, status, items, recentlyBought).sort((a, b) => a.name.localeCompare(b.name)),
    [ingredients, status, items, recentlyBought]
  )

  const toBuy = items.filter((i) => !i.bought_at)
  const bought = items.filter((i) => i.bought_at)
  const groupOf = (item) => {
    const ing = item.ingredient_id ? ingById.get(item.ingredient_id) : null
    return ing ? groupName(ing) : BY_HAND
  }
  const sortKey = (g) => (g === BY_HAND ? '99999' : categorySortKey(g))
  // Bought lines stay where they are, crossed out, so nothing moves under a
  // finger mid-shop.
  const sorted = [...items].sort(
    (a, b) => sortKey(groupOf(a)).localeCompare(sortKey(groupOf(b))) || a.name.localeCompare(b.name)
  )

  // Every change goes through here, one at a time. On a failure the list is
  // re-read, because the usual cause is another phone having changed it.
  const run = async (fn, done) => {
    setBusy(true)
    setError('')
    setSuccess('')
    try {
      const out = await fn()
      if (done) setSuccess(typeof done === 'function' ? done(out) : done)
      return out
    } catch (e) {
      setError(e.message || 'That didn’t save. Check the connection and try again.')
      await load()
      return undefined
    } finally {
      setBusy(false)
    }
  }

  const replaceItem = (row) => setState((s) => ({ ...s, items: s.items.map((i) => (i.id === row.id ? row : i)) }))

  const add = async (entry) => {
    const row = await run(() => addShoppingItem(entry, currentUser.id))
    if (!row) return
    setTyped('')
    // Re-read so a list started just now (and its id) is picked up properly.
    await load()
    // Straight into the amount, which is the next thing anyone needs to say.
    setSheet({ id: row.id, edit: true })
  }

  const addStock = (ingredient) => {
    const already = items.find((i) => i.ingredient_id === ingredient.id)
    if (already) {
      setTyped('')
      setSheet({ id: already.id, edit: true })
      setSuccess(`${ingredient.name} is already on the list — change the amount here.`)
      return
    }
    add({ ingredient })
  }

  // Enter / the Add button: an exact stock name links to that item; a name
  // already on the list opens it; anything else goes on as typed.
  const submitTyped = (e) => {
    e?.preventDefault()
    const text = typed.trim()
    if (!text) return
    const stock = exactStock(text, ingredients)
    if (stock) return addStock(stock)
    const line = sameTypedLine(text, items)
    if (line) {
      setTyped('')
      setSheet({ id: line.id, edit: true })
      setSuccess(`${line.name} is already on the list — change the amount here.`)
      return
    }
    add({ name: text })
  }

  const matches = canEdit ? matchStock(typed, ingredients, suggestions) : []
  const onListIds = new Set(items.map((i) => i.ingredient_id).filter(Boolean))

  const toggle = async (item) => {
    const row = await run(() => setBought(item, !item.bought_at, currentUser.id))
    if (!row) return
    replaceItem(row)
    setSheet(null)
    showUndo(row.bought_at ? `${row.name} marked bought` : `${row.name} back on the to-buy list`, async () => {
      const back = await run(() => setBought(row, !row.bought_at, currentUser.id))
      if (back) replaceItem(back)
    })
  }

  const save = async (item, fields) => {
    const row = await run(() => updateShoppingItem(item, fields, currentUser.id), (r) => `Saved — ${r.name}.`)
    if (row) {
      replaceItem(row)
      setSheet(null)
    }
  }

  const remove = async (item) => {
    const ok = await run(() => removeShoppingItem(item, currentUser.id).then(() => true))
    if (!ok) return
    setState((s) => ({ ...s, items: s.items.filter((i) => i.id !== item.id) }))
    setSheet(null)
    showUndo(`${item.name} removed`, async () => {
      const back = await run(() => restoreShoppingItem(item, currentUser.id))
      if (back) setState((s) => ({ ...s, items: [...s.items.filter((i) => i.id !== back.id), back] }))
    })
  }

  const finish = async () => {
    const carried = await run(
      () => finishList(state.list, items, currentUser.id),
      (n) =>
        `List saved to the archive.${n ? ` ${n} item${n === 1 ? '' : 's'} not bought moved to the new list.` : ''}`
    )
    setFinishing(false)
    if (carried !== undefined) await load()
  }

  const sheetItem = sheet ? items.find((i) => i.id === sheet.id) ?? null : null
  const closeSheet = useCallback(() => setSheet(null), [])

  // ---- Select mode and Clear the whole list ----
  const picked = items.filter((i) => selected.has(i.id))
  const startSelecting = () => {
    setSheet(null)
    setFinishing(false)
    setUndo(null)
    setSelected(new Set())
    setSelecting(true)
  }
  const stopSelecting = () => {
    setSelecting(false)
    setSelected(new Set())
  }
  const togglePick = (id) =>
    setSelected((cur) => {
      const next = new Set(cur)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const allPicked = items.length > 0 && picked.length === items.length

  // Ticks only the picked lines that aren't bought yet — or, when every
  // picked line is already bought, unticks them. Undo reverses exactly those.
  const tickPicked = async () => {
    const toTick = picked.filter((i) => !i.bought_at)
    const bought = toTick.length > 0
    const targets = bought ? toTick : picked
    const rows = await run(() => setBoughtMany(targets, bought, currentUser.id))
    if (!rows) return
    const byId = new Map(rows.map((r) => [r.id, r]))
    setState((st) => ({ ...st, items: st.items.map((i) => byId.get(i.id) ?? i) }))
    stopSelecting()
    showUndo(`${rows.length} ${rows.length === 1 ? 'item' : 'items'} ${bought ? 'marked bought' : 'back on the to-buy list'}`, async () => {
      const back = await run(() => setBoughtMany(rows, !bought, currentUser.id))
      if (!back) return
      const m = new Map(back.map((r) => [r.id, r]))
      setState((st) => ({ ...st, items: st.items.map((i) => m.get(i.id) ?? i) }))
    })
  }

  const removeMany = async (list) => {
    const ok = await run(() => removeShoppingItems(list, currentUser.id).then(() => true))
    setConfirmRemove(null)
    if (!ok) return
    const gone = new Set(list.map((i) => i.id))
    setState((st) => ({ ...st, items: st.items.filter((i) => !gone.has(i.id)) }))
    stopSelecting()
    showUndo(`${list.length} ${list.length === 1 ? 'item' : 'items'} removed`, async () => {
      const back = await run(() => restoreShoppingItems(list, currentUser.id))
      if (!back) return
      const ids = new Set(back.map((r) => r.id))
      setState((st) => ({ ...st, items: [...st.items.filter((i) => !ids.has(i.id)), ...back] }))
    })
  }

  const renderItem = (item) => {
    const ing = item.ingredient_id ? ingById.get(item.ingredient_id) : null
    const amount = amountText(item)
    const by = nameOf(item.added_by)
    // A button only in Select mode; otherwise plain text (the buttons do the work).
    const InfoTag = selecting ? 'button' : 'div'
    return (
      <div key={item.id}>
        <div className={`shop-row ${item.bought_at ? 'done' : ''} ${selecting && selected.has(item.id) ? 'picked' : ''}`}>
          {selecting ? (
            <input
              type="checkbox"
              className="shop-check pick"
              checked={selected.has(item.id)}
              disabled={busy}
              onChange={() => togglePick(item.id)}
              aria-label={`Select ${item.name}`}
            />
          ) : (
            // Shows the state only — the ✓ button on the right changes it.
            <span
              className={`shop-status ${item.bought_at ? 'on' : ''}`}
              role="img"
              aria-label={item.bought_at ? 'Bought' : 'Not bought yet'}
            >
              {item.bought_at ? '✓' : ''}
            </span>
          )}
          <InfoTag
            className={`shop-info ${selecting ? '' : 'static'}`}
            {...(selecting ? { type: 'button', onClick: () => togglePick(item.id) } : {})}
          >
            <span className="n">
              {item.name}
              {amount ? <span className="shop-amt"> · {amount}</span> : null}
            </span>
            {item.note ? <span className="m">📝 {item.note}</span> : null}
            <span className="m">
              {[
                ing && ing.unit && item.quantity == null ? `in ${unitLabel(ing)}` : null,
                by ? `added by ${by}` : null,
                item.carried_over ? 'from the last list' : null,
                item.bought_at && nameOf(item.bought_by) ? `bought by ${nameOf(item.bought_by)}` : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </InfoTag>
          {canEdit && !selecting ? (
            <div className="shop-btns">
              <button
                type="button"
                className={`icon-btn buy ${item.bought_at ? 'on' : ''}`}
                disabled={busy}
                onClick={() => toggle(item)}
                aria-pressed={!!item.bought_at}
                aria-label={item.bought_at ? `${item.name}: bought — tap to mark not bought` : `Mark ${item.name} bought`}
                title={item.bought_at ? 'Bought — tap to undo' : 'Mark as bought'}
              >
                ✓
              </button>
              <button
                type="button"
                className="icon-btn"
                disabled={busy}
                onClick={() => setSheet({ id: item.id, edit: false })}
                aria-label={`Edit ${item.name}`}
                title="Edit"
              >
                ✏️
              </button>
              <button
                type="button"
                className="icon-btn del"
                disabled={busy}
                onClick={() => remove(item)}
                aria-label={`Remove ${item.name}`}
                title="Remove"
              >
                🗑️
              </button>
            </div>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <>
      <div className="title-row">
        <h2 className="title">🛒 Shopping list</h2>
        <div className="title-actions">
          <button className="mini-btn" onClick={load} disabled={busy} aria-label="Refresh the list">
            ↻
          </button>
          {canEdit && items.length && !selecting ? (
            <button className="mini-btn" onClick={startSelecting} disabled={busy}>
              ☑️ Select
            </button>
          ) : null}
          <button className="mini-btn" onClick={() => navigate('/shopping/archive')}>
            🗄️ Past lists
          </button>
        </div>
      </div>

      {state && !state.missing ? (
        <div className="muted">
          {items.length
            ? `${toBuy.length} to buy · ${bought.length} bought`
            : 'Nothing on the list yet.'}
          {suggestions.length ? ` · ${suggestions.length} suggested` : ''}
        </div>
      ) : null}

      {error ? <div className="error" style={{ marginTop: 12 }}>{error}</div> : null}
      {success ? <div className="success" style={{ marginTop: 12 }}>{success}</div> : null}
      {!state && !error ? <div className="muted" style={{ marginTop: 12 }}>Loading…</div> : null}

      {state?.missing ? (
        <div className="placeholder">
          The shopping list needs a one-time database step first (migration 15).
          {role === 'admin' ? ' The owner runs it once in Supabase, then this screen works.' : ''}
        </div>
      ) : null}

      {state && !state.missing ? (
        <>
          {canEdit ? (
            <form className="card shop-add" onSubmit={submitTyped}>
              <div className="shop-add-row">
                <input
                  ref={inputRef}
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  maxLength={MAX_ITEM_NAME}
                  placeholder="Add something to buy…"
                  aria-label="Add something to buy"
                  autoComplete="off"
                />
                <button className="mini-btn" type="submit" disabled={busy || !typed.trim()}>
                  Add
                </button>
              </div>
              {typed.trim().length >= 2 ? (
                <div className="shop-matches" role="list">
                  {matches.map(({ ingredient, suggested }) => (
                    <button
                      key={ingredient.id}
                      type="button"
                      role="listitem"
                      className="shop-match"
                      disabled={busy}
                      onClick={() => addStock(ingredient)}
                    >
                      <span className="n">
                        {ingredient.name}
                        {suggested ? <span className="shop-tag">suggested</span> : null}
                        {onListIds.has(ingredient.id) ? <span className="shop-tag on">on the list</span> : null}
                      </span>
                      <span className="m">{stockHint(ingredient)}</span>
                    </button>
                  ))}
                  {exactStock(typed, ingredients) ? null : (
                    <button type="button" role="listitem" className="shop-match typed" disabled={busy} onClick={submitTyped}>
                      <span className="n">＋ Add “{typed.trim()}” as typed</span>
                      <span className="m">Not a stock item — won’t change any counts</span>
                    </button>
                  )}
                </div>
              ) : null}
            </form>
          ) : null}

          {items.length ? (
            <div className="card" style={{ marginTop: canEdit ? 0 : 14 }}>
              {selecting ? (
                <div className="select-head">
                  <span>Tap items to select them</span>
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={busy}
                    onClick={() => setSelected(allPicked ? new Set() : new Set(items.map((i) => i.id)))}
                  >
                    {allPicked ? 'Select none' : `Select all (${items.length})`}
                  </button>
                </div>
              ) : null}
              {sorted.map((item, idx) => {
                const g = groupOf(item)
                const starts = idx === 0 || groupOf(sorted[idx - 1]) !== g
                return (
                  <div key={item.id}>
                    {starts ? (
                      <div className="letter-head">
                        {g === BY_HAND ? '📝' : categoryIcon(g)} {g}
                      </div>
                    ) : null}
                    {renderItem(item)}
                  </div>
                )
              })}
              {toBuy.length === 0 ? <div className="note">Everything is ticked. Tap Done shopping to save the list.</div> : null}
            </div>
          ) : null}

          {canEdit && items.length && !selecting ? (
            finishing ? (
              <div className="card">
                <div className="export-title">Done shopping?</div>
                <div className="note" style={{ marginTop: 4 }}>
                  {bought.length} bought{toBuy.length ? ` · ${toBuy.length} not bought` : ''}. The list is saved to Past
                  lists with today’s date and can’t be changed after that.
                  {toBuy.length
                    ? ` The ${toBuy.length} not bought move${toBuy.length === 1 ? 's' : ''} to a new list.`
                    : ''}{' '}
                  Ticking doesn’t change stock — record what you bought in Purchases as usual.
                </div>
                <div className="appr-actions" style={{ marginTop: 10 }}>
                  <button className="btn green" disabled={busy} onClick={finish}>
                    {busy ? 'Saving…' : 'Save the list'}
                  </button>
                  <button className="btn ghost" disabled={busy} onClick={() => setFinishing(false)}>
                    Not yet
                  </button>
                </div>
              </div>
            ) : (
              <>
                <button
                  className="btn green"
                  disabled={busy || bought.length === 0}
                  onClick={() => {
                    setFinishing(true)
                    setSheet(null)
                  }}
                >
                  ✅ Done shopping
                </button>
                {bought.length === 0 ? (
                  <div className="note" style={{ marginTop: 0, marginBottom: 11 }}>
                    Tap ✓ on what you bought, then tap Done shopping.
                  </div>
                ) : null}
                <button
                  className="btn ghost clear-list"
                  disabled={busy}
                  onClick={() => setConfirmRemove({ items, all: true })}
                >
                  🗑️ Clear the whole list
                </button>
              </>
            )
          ) : null}

          {suggestions.length ? (
            <div className="card shop-suggest">
              <div className="export-title">Suggested from low stock · {suggestions.length}</div>
              <div className="muted" style={{ marginBottom: 6 }}>
                Not on the list until someone adds them. Anything ticked as bought in the last{' '}
                {RECENTLY_BOUGHT_DAYS} days isn’t suggested again.
              </div>
              {suggestions.map((ing) => (
                <div key={ing.id} className="shop-row">
                  <span className="shop-info static">
                    <span className="n">{ing.name}</span>
                    <span className="m">{stockHint(ing)}</span>
                  </span>
                  {canEdit ? (
                    <button className="mini-btn" disabled={busy} onClick={() => addStock(ing)} aria-label={`Add ${ing.name} to the list`}>
                      ＋ Add
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}

          {!items.length && !suggestions.length ? (
            <div className="placeholder">
              Nothing to buy right now.{canEdit ? ' Type above to add something.' : ''} Items show up as suggestions
              when they drop to their reorder level.
            </div>
          ) : null}
        </>
      ) : null}

      {sheetItem && canEdit ? (
        <ItemSheet
          key={sheetItem.id}
          item={sheetItem}
          ingredient={sheetItem.ingredient_id ? ingById.get(sheetItem.ingredient_id) : null}
          ingredients={ingredients}
          suggestions={suggestions}
          onListIds={onListIds}
          focusAmount={sheet.edit}
          busy={busy}
          onSave={(fields) => save(sheetItem, fields)}
          onClose={closeSheet}
        />
      ) : null}

      {/* room under the list so the Select bar never hides the last items */}
      {selecting ? <div className="select-spacer" aria-hidden="true" /> : null}

      {selecting ? (
        <div className="select-bar" role="toolbar" aria-label="Selected items">
          <div className="sb-count">
            {picked.length ? `${picked.length} selected` : 'Nothing selected yet'}
          </div>
          <div className="sb-actions">
            <button type="button" className="sb-btn" disabled={busy || !picked.length} onClick={tickPicked}>
              {picked.length && picked.every((i) => i.bought_at) ? '↩️ Not bought' : '✅ Bought'}
            </button>
            <button
              type="button"
              className="sb-btn danger"
              disabled={busy || !picked.length}
              onClick={() => setConfirmRemove({ items: picked, all: allPicked })}
            >
              🗑️ Remove
            </button>
            <button type="button" className="sb-btn plain" disabled={busy} onClick={stopSelecting}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {confirmRemove ? (
        <div className="sheet-backdrop" onClick={() => !busy && setConfirmRemove(null)}>
          <div className="sheet" role="alertdialog" aria-modal="true" aria-label="Remove items" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-head">
              <span className="n">
                {confirmRemove.all
                  ? `Clear the whole list — all ${confirmRemove.items.length} ${confirmRemove.items.length === 1 ? 'item' : 'items'}?`
                  : `Remove ${confirmRemove.items.length} ${confirmRemove.items.length === 1 ? 'item' : 'items'}?`}
              </span>
            </div>
            <div className="note" style={{ marginTop: 0, marginBottom: 12 }}>
              {confirmRemove.items.slice(0, 6).map((i) => i.name).join(', ')}
              {confirmRemove.items.length > 6 ? `, and ${confirmRemove.items.length - 6} more` : ''}.{' '}
              {confirmRemove.all ? 'The list starts again empty. ' : ''}You can undo this for a few seconds afterwards.
              Past lists aren’t touched.
            </div>
            <div className="sheet-actions">
              <button className="btn sheet-remove-solid" disabled={busy} onClick={() => removeMany(confirmRemove.items)}>
                {busy
                  ? 'Removing…'
                  : confirmRemove.all
                    ? `🗑️ Clear all ${confirmRemove.items.length}`
                    : `🗑️ Remove ${confirmRemove.items.length}`}
              </button>
              <button className="btn ghost sheet-cancel" disabled={busy} onClick={() => setConfirmRemove(null)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      ) : null}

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
