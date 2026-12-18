import { supabase } from './supabase.js'
import { fetchAllRows } from './paginate.js'
import { logActivity } from './activity.js'
import { normalize, findExisting, TAGALOG_EN } from './ingredient-match.js'
import { fmtQty, shortUnit } from './inventory.js'

// ---------------------------------------------------------------------------
// SHOPPING LIST (migration 15)
//
// One open list at a time. Low-stock items are only SUGGESTED: nothing is on
// the list until someone adds it. "Done shopping" turns the list into a
// read-only record (the database enforces that) and moves anything not bought
// onto a fresh list.
//
// Ticking an item as bought never changes stock. Stock goes up through
// Purchases and the Finance pull only, so nothing is counted twice.
// ---------------------------------------------------------------------------

const LIST_COLS = 'id, status, created_at, created_by, finished_at, finished_by'
const ITEM_COLS =
  'id, list_id, ingredient_id, name, quantity, unit, note, added_by, added_at, bought_at, bought_by, carried_over'

export const MAX_ITEM_NAME = 60
export const MAX_ITEM_NOTE = 200

// The tables don't exist until migration 15 runs. PostgREST says so with
// PGRST205 ("not in the schema cache"); plain Postgres with 42P01.
const isMissingTable = (error) => error?.code === 'PGRST205' || error?.code === '42P01'

const plain = (error, fallback) => {
  if (error?.code === 'P0001') return error.message // the guard triggers' own words
  if (error?.code === '23514') return 'That entry is too long or the amount isn’t valid.'
  return error?.message || fallback
}

/**
 * The open list and its items. { missing: true } before migration 15, and
 * { list: null, items: [] } when nobody has started a list yet.
 */
export async function fetchOpenList() {
  const { data, error } = await supabase
    .from('shopping_lists')
    .select(LIST_COLS)
    .eq('status', 'open')
    .limit(1)
  if (error) {
    if (isMissingTable(error)) return { missing: true, list: null, items: [] }
    throw error
  }
  const list = data?.[0] ?? null
  if (!list) return { missing: false, list: null, items: [] }
  return { missing: false, list, items: await fetchListItems(list.id) }
}

export async function fetchListItems(listId) {
  // A list is a few dozen lines, but paged anyway: a silent cut at 1000
  // would drop items from a record.
  return fetchAllRows(() =>
    supabase.from('shopping_list_items').select(ITEM_COLS).eq('list_id', listId).order('added_at').order('id')
  )
}

// The open list, starting one if there isn't one. Two phones can race here;
// the database allows only one open list, so the loser just picks up the
// winner's.
async function ensureOpenList(actorId) {
  const current = await fetchOpenList()
  if (current.list) return current.list
  const { data, error } = await supabase
    .from('shopping_lists')
    .insert({ status: 'open', created_by: actorId })
    .select(LIST_COLS)
    .single()
  if (!error) return data
  if (error.code === '23505') {
    const again = await fetchOpenList()
    if (again.list) return again.list
  }
  throw error
}

const cleanText = (s, max) => (s ?? '').trim().replace(/\s+/g, ' ').slice(0, max)
const cleanQty = (q) => {
  if (q === '' || q == null) return null
  const n = Number(q)
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) / 1000 : null
}

export const amountText = (item) =>
  item.quantity == null ? null : `${fmtQty(item.quantity)}${item.unit ? ` ${shortUnit(item.unit)}` : ''}`

/**
 * Put something on the list. `ingredient` links it to a stock item (its name
 * and unit are copied so the record outlives renames); without one it's a
 * hand-typed line that never touches stock.
 */
export async function addShoppingItem({ ingredient, name, quantity, unit, note }, actorId) {
  const finalName = cleanText(ingredient ? ingredient.name : name, MAX_ITEM_NAME)
  if (!finalName) throw new Error('Type what needs buying.')
  const list = await ensureOpenList(actorId)
  const row = {
    list_id: list.id,
    ingredient_id: ingredient?.id ?? null,
    name: finalName,
    quantity: cleanQty(quantity),
    unit: ingredient ? ingredient.unit : cleanText(unit, 20) || null,
    note: cleanText(note, MAX_ITEM_NOTE) || null,
    added_by: actorId,
    carried_over: false,
  }
  const { data, error } = await supabase.from('shopping_list_items').insert(row).select(ITEM_COLS).single()
  if (error) {
    if (error.code === '23505') throw new Error(`${finalName} is already on the list.`)
    throw new Error(plain(error, 'Could not add that. Try again.'))
  }
  await logActivity(`Shopping list — added ${finalName}${amountText(data) ? ` (${amountText(data)})` : ''}`, actorId, {
    type: 'shopping_add',
    list_id: list.id,
  })
  return data
}

/**
 * Change a line. Amount and note always; on a hand-typed line also its name
 * and unit. `ingredient` swaps a line for a different stock item (Onion →
 * Red onion): the name and unit follow the new item, amount and note stay.
 */
export async function updateShoppingItem(item, { quantity, unit, note, name, ingredient }, actorId) {
  const patch = {
    quantity: cleanQty(quantity),
    note: cleanText(note, MAX_ITEM_NOTE) || null,
  }
  if (ingredient && ingredient.id !== item.ingredient_id) {
    patch.ingredient_id = ingredient.id
    patch.name = cleanText(ingredient.name, MAX_ITEM_NAME)
    patch.unit = ingredient.unit ?? null
  } else if (!item.ingredient_id) {
    // A stock item keeps its stock unit; only hand-typed lines choose one.
    patch.unit = cleanText(unit, 20) || null
    if (name !== undefined) {
      patch.name = cleanText(name, MAX_ITEM_NAME)
      if (!patch.name) throw new Error('Type what needs buying.')
    }
  }
  const { data, error } = await supabase
    .from('shopping_list_items')
    .update(patch)
    .eq('id', item.id)
    .select(ITEM_COLS)
    .single()
  if (error) {
    if (error.code === '23505') throw new Error(`${patch.name ?? item.name} is already on the list.`)
    throw new Error(plain(error, 'Could not save. Try again.'))
  }
  const renamed = data.name !== item.name ? `${item.name} → ${data.name}` : item.name
  await logActivity(`Shopping list — changed ${renamed}${amountText(data) ? ` (${amountText(data)})` : ''}`, actorId, {
    type: 'shopping_edit',
    list_id: item.list_id,
  })
  return data
}

export async function removeShoppingItem(item, actorId) {
  const { error } = await supabase.from('shopping_list_items').delete().eq('id', item.id)
  if (error) throw new Error(plain(error, 'Could not remove it. Try again.'))
  await logActivity(`Shopping list — removed ${item.name}`, actorId, { type: 'shopping_remove', list_id: item.list_id })
}

// Undo for Remove: the same line back, same id, who added it and whether it
// was bought. Refused like any other change if the list was finished since.
export async function restoreShoppingItem(item, actorId) {
  const row = {}
  for (const k of ITEM_COLS.split(', ')) if (item[k] != null) row[k] = item[k]
  row.carried_over = !!item.carried_over
  const { data, error } = await supabase.from('shopping_list_items').insert(row).select(ITEM_COLS).single()
  if (error) {
    if (error.code === '23505') throw new Error(`${item.name} is already back on the list.`)
    throw new Error(plain(error, 'Could not put it back. Add it again.'))
  }
  await logActivity(`Shopping list — put back ${item.name}`, actorId, { type: 'shopping_add', list_id: item.list_id })
  return data
}

export async function setBought(item, bought, actorId) {
  const { data, error } = await supabase
    .from('shopping_list_items')
    .update(bought ? { bought_at: new Date().toISOString(), bought_by: actorId } : { bought_at: null, bought_by: null })
    .eq('id', item.id)
    .select(ITEM_COLS)
    .single()
  if (error) throw new Error(plain(error, 'Could not save the tick. Try again.'))
  await logActivity(`Shopping list — ${bought ? 'bought' : 'unticked'} ${item.name}`, actorId, {
    type: 'shopping_tick',
    list_id: item.list_id,
  })
  return data
}

// ---- several at once (Select mode, Clear the whole list) ----------------------

const nameList = (items) =>
  items.slice(0, 8).map((i) => i.name).join(', ') + (items.length > 8 ? `, and ${items.length - 8} more` : '')

export async function removeShoppingItems(items, actorId) {
  if (!items.length) return
  const { error } = await supabase.from('shopping_list_items').delete().in('id', items.map((i) => i.id))
  if (error) throw new Error(plain(error, 'Could not remove them. Try again.'))
  await logActivity(`Shopping list — removed ${items.length}: ${nameList(items)}`, actorId, {
    type: 'shopping_remove',
    list_id: items[0].list_id,
    count: items.length,
  })
}

// Undo for a removal of several: the same lines back, as they were.
export async function restoreShoppingItems(items, actorId) {
  if (!items.length) return []
  const rows = items.map((item) => {
    const row = {}
    for (const k of ITEM_COLS.split(', ')) if (item[k] != null) row[k] = item[k]
    row.carried_over = !!item.carried_over
    return row
  })
  const { data, error } = await supabase.from('shopping_list_items').insert(rows).select(ITEM_COLS)
  if (error) {
    if (error.code === '23505') throw new Error('Some of those are already back on the list. Refresh to see it.')
    throw new Error(plain(error, 'Could not put them back. Add them again.'))
  }
  await logActivity(`Shopping list — put back ${items.length}: ${nameList(items)}`, actorId, {
    type: 'shopping_add',
    list_id: items[0].list_id,
    count: items.length,
  })
  return data ?? []
}

export async function setBoughtMany(items, bought, actorId) {
  if (!items.length) return []
  const { data, error } = await supabase
    .from('shopping_list_items')
    .update(bought ? { bought_at: new Date().toISOString(), bought_by: actorId } : { bought_at: null, bought_by: null })
    .in('id', items.map((i) => i.id))
    .select(ITEM_COLS)
  if (error) throw new Error(plain(error, 'Could not save the ticks. Try again.'))
  await logActivity(`Shopping list — ${bought ? 'bought' : 'unticked'} ${items.length}: ${nameList(items)}`, actorId, {
    type: 'shopping_tick',
    list_id: items[0].list_id,
    count: items.length,
  })
  return data ?? []
}

/**
 * "Done shopping": close the list as a record, then start the next one with
 * whatever wasn't bought. Returns how many were carried over.
 */
export async function finishList(list, items, actorId) {
  const { data, error } = await supabase
    .from('shopping_lists')
    .update({ status: 'done', finished_at: new Date().toISOString(), finished_by: actorId })
    .eq('id', list.id)
    .eq('status', 'open') // someone else may have just finished it
    .select('id')
  if (error) throw new Error(plain(error, 'Could not finish the list. Try again.'))
  if (!data?.length) throw new Error('This list was already finished on another phone. It’s in the archive.')

  const bought = items.filter((i) => i.bought_at).length
  const leftover = items.filter((i) => !i.bought_at)
  if (leftover.length) {
    const next = await ensureOpenList(actorId)
    const { error: e2 } = await supabase.from('shopping_list_items').insert(
      leftover.map((i) => ({
        list_id: next.id,
        ingredient_id: i.ingredient_id,
        name: i.name,
        quantity: i.quantity,
        unit: i.unit,
        note: i.note,
        added_by: i.added_by,
        carried_over: true,
      }))
    )
    // The finished list is already saved; say plainly what didn't carry over.
    if (e2) throw new Error(`The list was saved to the archive, but the ${leftover.length} unbought item(s) didn’t move to the new list: ${plain(e2, 'try adding them again')}.`)
  }
  await logActivity(
    `Shopping list finished — ${bought} bought${leftover.length ? `, ${leftover.length} moved to the next list` : ''}`,
    actorId,
    { type: 'shopping_finish', list_id: list.id }
  )
  return leftover.length
}

// ---- Past lists (migration 16 adds Delete = hide) ----------------------------
//
// "Delete" hides a finished list: it leaves Past lists for everyone and shows
// under "Deleted lists" for the owner, who can restore it. The record and its
// items are never erased (migration 15's triggers refuse that anyway).

const ARCHIVE_COLS = `${LIST_COLS}, hidden_at, hidden_by`
// Before migration 16 the two columns don't exist: PostgREST answers 42703
// (or PGRST204 for a write). The archive still loads, just without Delete.
const noHideColumns = (error) => error?.code === '42703' || error?.code === 'PGRST204'

const doneLists = (cols) => () =>
  supabase
    .from('shopping_lists')
    .select(cols)
    .eq('status', 'done')
    .order('finished_at', { ascending: false })
    .order('id')

/**
 * Finished lists, newest first, each with its bought / not-bought counts.
 * { lists, hidden, canHide } — hidden is [] and canHide false before
 * migration 16.
 */
export async function fetchArchive() {
  let canHide = true
  let lists
  try {
    lists = await fetchAllRows(doneLists(ARCHIVE_COLS))
  } catch (error) {
    if (!noHideColumns(error)) throw error
    canHide = false
    lists = await fetchAllRows(doneLists(LIST_COLS))
  }
  if (!lists.length) return { lists: [], hidden: [], canHide }
  const ids = lists.map((l) => l.id)
  // Two light columns per line, in chunks so the URL stays short.
  const lines = []
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100)
    lines.push(
      ...(await fetchAllRows(() =>
        supabase.from('shopping_list_items').select('id, list_id, bought_at').in('list_id', chunk).order('id')
      ))
    )
  }
  const counted = lists.map((l) => {
    const mine = lines.filter((x) => x.list_id === l.id)
    const bought = mine.filter((x) => x.bought_at).length
    return { ...l, bought, notBought: mine.length - bought }
  })
  return {
    lists: counted.filter((l) => !l.hidden_at),
    hidden: counted.filter((l) => l.hidden_at).sort((a, b) => (a.hidden_at < b.hidden_at ? 1 : -1)),
    canHide,
  }
}

export async function fetchList(listId) {
  let canHide = true
  let res = await supabase.from('shopping_lists').select(ARCHIVE_COLS).eq('id', listId).limit(1)
  if (res.error && noHideColumns(res.error)) {
    canHide = false
    res = await supabase.from('shopping_lists').select(LIST_COLS).eq('id', listId).limit(1)
  }
  if (res.error) throw res.error
  const list = res.data?.[0]
  if (!list) return null
  return { list, items: await fetchListItems(listId), canHide }
}

const listDate = (l) =>
  l.finished_at
    ? new Date(l.finished_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
    : 'undated'
const listNames = (lists) =>
  lists.slice(0, 8).map(listDate).join(', ') + (lists.length > 8 ? `, and ${lists.length - 8} more` : '')

/** Delete (hide) finished lists. Returns the rows that changed. */
export async function hideLists(lists, actorId) {
  if (!lists.length) return []
  const { data, error } = await supabase
    .from('shopping_lists')
    .update({ hidden_at: new Date().toISOString(), hidden_by: actorId })
    .in('id', lists.map((l) => l.id))
    .eq('status', 'done')
    .select(ARCHIVE_COLS)
  if (error) {
    if (noHideColumns(error)) throw new Error('Deleting past lists needs the one-time database step (migration 16) first.')
    throw new Error(plain(error, 'Could not delete. Try again.'))
  }
  await logActivity(`Past shopping lists deleted — ${lists.length}: ${listNames(lists)}`, actorId, {
    type: 'shopping_list_hide',
    list_ids: lists.map((l) => l.id),
  })
  return data ?? []
}

/** Bring deleted lists back into Past lists. */
export async function restoreLists(lists, actorId) {
  if (!lists.length) return []
  const { data, error } = await supabase
    .from('shopping_lists')
    .update({ hidden_at: null, hidden_by: null })
    .in('id', lists.map((l) => l.id))
    .select(ARCHIVE_COLS)
  if (error) throw new Error(plain(error, 'Could not restore. Try again.'))
  await logActivity(`Past shopping lists restored — ${lists.length}: ${listNames(lists)}`, actorId, {
    type: 'shopping_list_restore',
    list_ids: lists.map((l) => l.id),
  })
  return data ?? []
}

// ---------------------------------------------------------------------------
// Suggestions and matching
// ---------------------------------------------------------------------------

// How long a stock item ticked as bought stays out of the suggestions.
// Ticking doesn't add stock, so without this a just-bought item would be
// suggested again the moment the list is finished, until the purchase is
// recorded.
export const RECENTLY_BOUGHT_DAYS = 3

/** Ids of stock items ticked as bought in the last few days, on any list. */
export async function fetchRecentlyBoughtIds() {
  const since = new Date(Date.now() - RECENTLY_BOUGHT_DAYS * 86400000).toISOString()
  try {
    const rows = await fetchAllRows(() =>
      supabase
        .from('shopping_list_items')
        .select('id, ingredient_id')
        .gte('bought_at', since)
        .not('ingredient_id', 'is', null)
        .order('id')
    )
    return new Set(rows.map((r) => r.ingredient_id))
  } catch {
    return new Set() // before migration 15, or a failed read: no exclusions
  }
}

/**
 * Stock items worth suggesting: not archived, not already on the list, not
 * just bought, and either at or below a reorder level someone set, or down
 * to nothing after being counted or restocked at least once. Items that were
 * added and never counted would otherwise flood the list with zeros that
 * mean nothing.
 */
export function suggestedItems(ingredients, status, listItems, recentlyBought = new Set()) {
  const onList = new Set(listItems.filter((i) => i.ingredient_id).map((i) => i.ingredient_id))
  return ingredients.filter((i) => {
    if (i.archived_at || onList.has(i.id) || recentlyBought.has(i.id)) return false
    const qty = Number(i.quantity)
    const min = Number(i.min_threshold)
    if (min > 0 && qty <= min) return true
    const seen = status?.[i.id]
    return !(qty > 0) && !!(seen?.count || seen?.purchase)
  })
}

const keys = (i) => [i.name, ...(i.aliases ?? [])].map(normalize).filter(Boolean)

/**
 * What to offer under the typing box, best first: the suggestions that match,
 * then any other stock item that matches (by name, other names, the Tagalog
 * word for it, or a near-miss spelling). Each entry: { ingredient, suggested }.
 */
export function matchStock(typed, ingredients, suggestions, limit = 6) {
  const n = normalize(typed)
  if (n.length < 2) return []
  const english = TAGALOG_EN[n] ? normalize(TAGALOG_EN[n]) : null
  const fuzzy = findExisting(typed, ingredients)?.match ?? null
  const suggestedIds = new Set(suggestions.map((s) => s.id))
  const scored = []
  for (const i of ingredients) {
    if (i.archived_at) continue
    const k = keys(i)
    let score = 0
    if (k.some((x) => x === n)) score = 4
    else if (k.some((x) => x.startsWith(n))) score = 3
    else if (k.some((x) => x.includes(n)) || (english && k.some((x) => x.includes(english)))) score = 2
    else if (fuzzy?.id === i.id) score = 1
    if (!score) continue
    const suggested = suggestedIds.has(i.id)
    scored.push({ ingredient: i, suggested, score: score + (suggested ? 10 : 0) })
  }
  return scored
    .sort((a, b) => b.score - a.score || a.ingredient.name.localeCompare(b.ingredient.name))
    .slice(0, limit)
}

// The stock item a typed name means exactly (its name or a saved other name),
// so "onion" typed and submitted links to Onion instead of a loose line.
export function exactStock(typed, ingredients) {
  const n = normalize(typed)
  if (!n) return null
  return ingredients.find((i) => !i.archived_at && keys(i).includes(n)) ?? null
}

// A hand-typed line already on the list with the same name.
export const sameTypedLine = (typed, listItems) =>
  listItems.find((i) => normalize(i.name) === normalize(typed)) ?? null
