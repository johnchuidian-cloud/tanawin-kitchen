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
 */
function ItemEditor({ item, ingredient, busy, onSave, onRemove, onCancel }) {
  const [quantity, setQuantity] = useState(item.quantity == null ? '' : String(item.quantity))
  const [unit, setUnit] = useState(item.unit ?? '')
  const [note, setNote] = useState(item.note ?? '')
  const min = Number(ingredient?.min_threshold)
  return (
    <form
      className="edit-panel"
      onSubmit={(e) => {
        e.preventDefault()
        onSave({ quantity, unit, note })
      }}
    >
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
            autoFocus
            aria-label={`Amount of ${item.name} to buy`}
          />
          {item.ingredient_id ? (
            <span className="shop-unit">{ingredient ? unitLabel(ingredient) : shortUnit(item.unit ?? '')}</span>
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
        {ingredient ? <div className="note" style={{ marginTop: 6 }}>{stockHint(ingredient)}</div> : null}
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
        <button className="btn green" type="submit" disabled={busy}>
          {busy ? 'Saving…' : 'Save'}
        </button>
        <button className="btn ghost" type="button" disabled={busy} onClick={onCancel}>
          Close
        </button>
      </div>
      <button className="btn ghost" type="button" disabled={busy} onClick={onRemove}>
        Remove from list
      </button>
    </form>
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
  const [editingId, setEditingId] = useState(null)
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
  const sorted = [...toBuy].sort(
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
    setEditingId(row.id)
  }

  const addStock = (ingredient) => {
    const already = items.find((i) => i.ingredient_id === ingredient.id)
    if (already) {
      setTyped('')
      setEditingId(already.id)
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
      setEditingId(line.id)
      setSuccess(`${line.name} is already on the list — change the amount here.`)
      return
    }
    add({ name: text })
  }

  const matches = canEdit ? matchStock(typed, ingredients, suggestions) : []
  const onListIds = new Set(items.map((i) => i.ingredient_id).filter(Boolean))

  const toggle = async (item) => {
    const row = await run(() => setBought(item, !item.bought_at, currentUser.id))
    if (row) replaceItem(row)
  }

  const save = async (item, fields) => {
    const row = await run(() => updateShoppingItem(item, fields, currentUser.id), `Saved — ${item.name}.`)
    if (row) {
      replaceItem(row)
      setEditingId(null)
    }
  }

  const remove = async (item) => {
    const ok = await run(() => removeShoppingItem(item, currentUser.id).then(() => true), `${item.name} removed.`)
    if (ok) {
      setState((s) => ({ ...s, items: s.items.filter((i) => i.id !== item.id) }))
      setEditingId(null)
    }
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

  const renderItem = (item) => {
    const ing = item.ingredient_id ? ingById.get(item.ingredient_id) : null
    const amount = amountText(item)
    const by = nameOf(item.added_by)
    const editing = editingId === item.id
    return (
      <div key={item.id}>
        <div className={`shop-row ${item.bought_at ? 'done' : ''}`}>
          <input
            type="checkbox"
            className="shop-check"
            checked={!!item.bought_at}
            disabled={!canEdit || busy}
            onChange={() => toggle(item)}
            aria-label={`${item.name} bought`}
          />
          <button
            type="button"
            className="shop-info"
            disabled={!canEdit}
            onClick={() => setEditingId(editing ? null : item.id)}
            aria-expanded={editing}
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
          </button>
        </div>
        {editing && canEdit ? (
          <ItemEditor
            key={item.id}
            item={item}
            ingredient={ing}
            busy={busy}
            onSave={(fields) => save(item, fields)}
            onRemove={() => remove(item)}
            onCancel={() => setEditingId(null)}
          />
        ) : null}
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
              {bought.length ? (
                <>
                  <div className="letter-head">✅ Bought · {bought.length}</div>
                  {[...bought].sort((a, b) => a.name.localeCompare(b.name)).map(renderItem)}
                </>
              ) : null}
            </div>
          ) : null}

          {canEdit && items.length ? (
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
                    setEditingId(null)
                  }}
                >
                  ✅ Done shopping
                </button>
                {bought.length === 0 ? (
                  <div className="note" style={{ marginTop: 0, marginBottom: 11 }}>
                    Tick what you bought, then tap Done shopping.
                  </div>
                ) : null}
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
    </>
  )
}
