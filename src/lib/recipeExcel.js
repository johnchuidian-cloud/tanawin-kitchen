// ---------------------------------------------------------------------------
// RECIPE IMPORT / EXPORT — Excel, owner and staff (not guests). Staff already
// see every cost and price in the app, and the database has no RLS, so the
// file shows them nothing new. Imports add new dishes only, hidden from the
// menu, and the activity log records who imported them.
//
// One layout serves both directions, so an export is also a valid import file
// (a backup that can be read back in):
//
//   Recipe | Category | Size | SRP | Recipe Cost | Ingredient | Measure | Cost
//
// One row per ingredient. A blank Recipe / Category / Size cell continues the
// row above, so a dish's name, SRP and cost only need typing once. A blank
// Size means a single-size dish ("each"). Rows sharing a recipe and size make
// one size tier; the Ingredient rows become the costing grid (cost_lines).
//
// THE ONE HARD RULE: an import never changes a recipe that already exists.
// A name already in Kitchen (ignoring capitals and spacing) is skipped and
// listed. The check runs on the preview AND again right before writing.
//
// The file is untrusted input: size- and row-capped, every text cell trimmed
// and length-capped, every number range-checked, links accepted only as
// http(s). SheetJS is 0.20.3 from cdn.sheetjs.com (the npm-registry `xlsx`
// 0.18.5 has a known file-parsing vulnerability) and is loaded only when
// someone actually imports or exports.
// ---------------------------------------------------------------------------

import { supabase } from './supabase.js'
import { logActivity } from './activity.js'
import { fetchAllRows } from './paginate.js'
import { MEAL_TAGS, shortUnit } from './inventory.js'
import { convert } from './units.js'

const loadXlsx = () => import('xlsx')

export const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_ROWS = 5000
const MAX_NAME = 80
const MAX_CATEGORY = 40
const MAX_SIZE = 30
const MAX_MEASURE = 40
const MAX_NOTES = 5000
const MAX_URL = 500
const MAX_LINKS = 10
const MAX_MONEY = 1_000_000

export const SINGLE_SIZE = 'each'
export const MAIN_SHEET = 'Recipes'
const DETAILS_SHEET = 'Details'
const STOCK_SHEET = 'Stock amounts'
export const COLUMNS = ['Recipe', 'Category', 'Size', 'SRP', 'Recipe Cost', 'Ingredient', 'Measure', 'Cost']

const round2 = (n) => Math.round(Number(n) * 100) / 100

// ---- small text helpers ---------------------------------------------------

// Cell → clean single-line text. Control characters out, spaces collapsed.
function cellText(v) {
  if (v == null) return ''
  return String(v)
    .normalize('NFKC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// Notes keep their line breaks.
function cellNotes(v) {
  if (v == null) return ''
  return String(v)
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ')
    .trim()
}

// How two recipe names are compared: capitals and spacing don't count.
export const nameKey = (s) => cellText(s).toLowerCase()

// "₱1,299.50", "1299.5", "PHP 1 299" → 1299.5. Blank → null. Junk → NaN.
function parseMoney(v) {
  if (v == null || v === '') return null
  if (typeof v === 'number') return v
  const t = cellText(v).replace(/₱|php|p(?=\s*\d)|,|\s/gi, '')
  if (t === '' || t === '-') return null
  return /^-?\d*\.?\d+$/.test(t) ? Number(t) : NaN
}

const moneyOk = (n) => Number.isFinite(n) && n >= 0 && n <= MAX_MONEY
const pesoText = (n) => '₱' + Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 })

// ---- measures ---------------------------------------------------------------

// What people type → the app's own unit names (inventory.js UNITS).
const UNIT_WORDS = {
  g: ['g', 'gm', 'gms', 'gr', 'grs', 'gram', 'grams'],
  kg: ['kg', 'kgs', 'kilo', 'kilos', 'kilogram', 'kilograms'],
  ml: ['ml', 'mls', 'milliliter', 'milliliters', 'millilitre', 'millilitres'],
  L: ['l', 'ltr', 'ltrs', 'liter', 'liters', 'litre', 'litres'],
  pieces: ['pc', 'pcs', 'piece', 'pieces'],
  packs: ['pack', 'packs', 'pk', 'pks', 'pck', 'pkt', 'packet', 'packets'],
  bottle: ['bottle', 'bottles', 'btl'],
  box: ['box', 'boxes'],
  can: ['can', 'cans'],
  carton: ['carton', 'cartons'],
  gallon: ['gallon', 'gallons', 'gal'],
  stick: ['stick', 'sticks'],
  tub: ['tub', 'tubs'],
}
const UNIT_LOOKUP = Object.fromEntries(
  Object.entries(UNIT_WORDS).flatMap(([unit, words]) => words.map((w) => [w, unit]))
)

// "300 g", "1.5kg", "1 1/2 kg", "1/2 pack", "2" → { qty, unit }.
// Anything else ("1 head", "to taste") → null; the text is kept as written.
export function parseMeasure(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? { qty: v, unit: '' } : null
  const t = cellText(v)
  const m = t.match(/^(\d+(?:\.\d+)?(?:\s+\d+\/\d+)?|\d+\/\d+|\.\d+)\s*([a-z.]+)?$/i)
  if (!m) return null
  let qty
  const num = m[1].trim()
  const mixed = num.match(/^(\d+)\s+(\d+)\/(\d+)$/)
  const frac = num.match(/^(\d+)\/(\d+)$/)
  if (mixed) qty = Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3])
  else if (frac) qty = Number(frac[1]) / Number(frac[2])
  else qty = Number(num)
  if (!Number.isFinite(qty) || qty < 0 || qty > 100000) return null
  const word = (m[2] || '').toLowerCase().replace(/\.$/, '')
  if (!word) return { qty: Math.round(qty * 10000) / 10000, unit: '' }
  const unit = UNIT_LOOKUP[word]
  return unit ? { qty: Math.round(qty * 10000) / 10000, unit } : null
}

const fmtQty = (n) => String(Math.round(Number(n) * 10000) / 10000)

// One costing line's measures across the sizes → what the grid stores.
// The grid holds one unit per line, so mixed g/kg (or ml/L) are converted to
// the smaller unit; anything that still can't share a unit keeps its words.
function lineMeasures(texts, parsed) {
  const given = parsed.map((p, i) => (texts[i] ? p : undefined))
  if (!texts.some(Boolean)) return {}
  if (given.some((p, i) => texts[i] && !p)) return { measure: texts.map((t) => t || null) }
  const units = [...new Set(given.filter(Boolean).map((p) => p.unit))]
  let unit = units[0] ?? ''
  if (units.length > 1) {
    const set = new Set(units)
    if ([...set].every((u) => u === 'g' || u === 'kg')) unit = 'g'
    else if ([...set].every((u) => u === 'ml' || u === 'L')) unit = 'ml'
    else return { measure: texts.map((t) => t || null) }
  }
  const qty = given.map((p) => (p ? convert(p.qty, p.unit, unit) : null))
  if (qty.some((q, i) => given[i] && q == null)) return { measure: texts.map((t) => t || null) }
  return unit ? { qty, unit } : { qty }
}

// ---- reading the workbook --------------------------------------------------

const HEADERS = {
  recipe: ['recipe', 'recipe name', 'recipes', 'dish', 'dish name'],
  category: ['category'],
  size: ['size', 'sizes', 'serving', 'servings', 'portion'],
  srp: ['srp', 'price', 'menu price', 'selling price'],
  recipeCost: ['recipe cost', 'total cost', 'dish cost'],
  ingredient: ['ingredient', 'ingredients'],
  measure: ['measure', 'measures', 'amount', 'quantity', 'qty'],
  cost: ['cost', 'cost per ingredient', 'ingredient cost', 'line cost'],
}
const DETAIL_HEADERS = {
  recipe: ['recipe'],
  meal: ['meal', 'mainly served at'],
  servings: ['servings per batch'],
  notes: ['notes'],
  video: ['video'],
  image: ['image', 'photo'],
  links: ['links'],
}

const headerKey = (v) =>
  cellText(v)
    .toLowerCase()
    .replace(/\(.*?\)/g, '')
    .replace(/[:₱*]/g, '')
    .replace(/\s+/g, ' ')
    .trim()

// Find the header row in the first 15 rows: the first that names a Recipe
// column. Returns { at, col: { recipe: 0, … } } or null.
function findHeader(rows, spec) {
  for (let r = 0; r < Math.min(rows.length, 15); r++) {
    const col = {}
    ;(rows[r] ?? []).forEach((cell, c) => {
      const k = headerKey(cell)
      for (const [field, names] of Object.entries(spec)) {
        if (col[field] == null && names.includes(k)) col[field] = c
      }
    })
    if (col.recipe != null) return { at: r, col }
  }
  return null
}

function sheetRows(XLSX, ws) {
  return XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: true })
}

// Which sheet holds the recipes: one called "Recipes", else the first sheet
// with a Recipe column (so Lexi's own workbook works whatever it's called).
function pickMainSheet(XLSX, wb) {
  const named = wb.SheetNames.find((n) => n.trim().toLowerCase() === MAIN_SHEET.toLowerCase())
  const order = named ? [named] : wb.SheetNames.filter((n) => ![DETAILS_SHEET, STOCK_SHEET, 'Example', 'How to fill'].includes(n))
  for (const name of order) {
    const rows = sheetRows(XLSX, wb.Sheets[name])
    const header = findHeader(rows, HEADERS)
    if (header) return { name, rows, header }
  }
  return null
}

/**
 * Read a workbook File and check it against Kitchen's current recipes.
 * Nothing is written. Returns:
 *   { sheet, ready: [recipe], skipped: [{ name, existing }],
 *     problems: [{ name, row, errors }], fileErrors: [string] }
 */
export async function readRecipeFile(file, existingRecipes) {
  if (file.size > MAX_FILE_BYTES) {
    return fail(`That file is ${(file.size / 1024 / 1024).toFixed(1)} MB. The limit is 2 MB — save just the recipe sheet and try again.`)
  }
  const XLSX = await loadXlsx()
  let wb
  try {
    wb = XLSX.read(await file.arrayBuffer(), { type: 'array', cellFormula: false, cellHTML: false })
  } catch {
    return fail('That file could not be opened. Save it as an Excel workbook (.xlsx) and try again.')
  }
  const main = pickMainSheet(XLSX, wb)
  if (!main) {
    return fail(`No "Recipe" column found. The first row should have the headings: ${COLUMNS.join(', ')}.`)
  }
  if (main.rows.length - main.header.at > MAX_ROWS) {
    return fail(`That sheet has more than ${MAX_ROWS.toLocaleString()} rows. Split it into smaller files.`)
  }
  const missing = ['srp', 'ingredient', 'cost'].filter((f) => main.header.col[f] == null)
  const parsed = parseRows(main.rows, main.header)
  const details = readDetails(XLSX, wb)

  const existing = new Map((existingRecipes ?? []).map((r) => [nameKey(r.name), r.name]))
  const ready = []
  const skipped = []
  const problems = []
  for (const rec of parsed.recipes) {
    if (existing.has(rec.key)) {
      skipped.push({ name: rec.name, existing: existing.get(rec.key) })
      continue
    }
    const built = buildRecipe(rec, details.get(rec.key))
    if (built.errors.length) problems.push({ name: rec.name, row: rec.firstRow, errors: built.errors })
    else ready.push(built)
  }
  const fileErrors = [...parsed.fileErrors]
  if (missing.length) {
    const label = { srp: 'SRP', ingredient: 'Ingredient', cost: 'Cost' }
    fileErrors.unshift(
      `No ${missing.map((m) => label[m]).join(' / ')} column found — those values will be blank. ` +
        `Check the headings match the template.`
    )
  }
  return { sheet: main.name, ready, skipped, problems, fileErrors }
}

function fail(message) {
  return { sheet: null, ready: [], skipped: [], problems: [], fileErrors: [message] }
}

// Rows → recipes, following the blank-continues-above rule.
function parseRows(rows, { at, col }) {
  const recipes = new Map()
  const fileErrors = []
  let cur = null
  let curSize = null
  const get = (row, f) => (col[f] == null ? null : row[col[f]])

  for (let i = at + 1; i < rows.length; i++) {
    const row = rows[i] ?? []
    const rowNo = i + 1 // as Excel numbers it
    if (row.every((c) => cellText(c) === '')) continue

    const recipeName = cellText(get(row, 'recipe'))
    if (recipeName) {
      const key = nameKey(recipeName)
      if (!recipes.has(key)) {
        recipes.set(key, {
          key,
          name: recipeName,
          firstRow: rowNo,
          category: '',
          sizes: new Map(),
          errors: [],
          warnings: [],
        })
      }
      if (cur !== recipes.get(key)) curSize = null
      cur = recipes.get(key)
      if (recipeName.length > MAX_NAME) cur.errors.push(`Row ${rowNo}: the name is over ${MAX_NAME} characters.`)
    } else if (!cur) {
      fileErrors.push(`Row ${rowNo} has no recipe name, and there's no recipe above it — skipped.`)
      continue
    }

    const category = cellText(get(row, 'category'))
    if (category) {
      if (category.length > MAX_CATEGORY) cur.errors.push(`Row ${rowNo}: the category is over ${MAX_CATEGORY} characters.`)
      else if (!cur.category) cur.category = category
      else if (nameKey(category) !== nameKey(cur.category)) {
        cur.errors.push(`Row ${rowNo}: category "${category}" — this recipe already has "${cur.category}".`)
      }
    }

    const sizeText = cellText(get(row, 'size'))
    if (sizeText) {
      if (sizeText.length > MAX_SIZE) {
        cur.errors.push(`Row ${rowNo}: the size is over ${MAX_SIZE} characters.`)
        continue
      }
      curSize = sizeText
    } else if (curSize == null) {
      curSize = SINGLE_SIZE
    }
    const sizeKey = nameKey(curSize)
    if (!cur.sizes.has(sizeKey)) cur.sizes.set(sizeKey, { label: curSize, srp: null, recipeCost: null, lines: [] })
    const size = cur.sizes.get(sizeKey)

    for (const [field, label] of [['srp', 'SRP'], ['recipeCost', 'Recipe Cost']]) {
      const raw = get(row, field)
      const n = parseMoney(raw)
      if (n == null) continue
      if (!moneyOk(n)) {
        cur.errors.push(`Row ${rowNo}: ${label} "${cellText(raw)}" isn't a valid amount.`)
      } else if (size[field] != null && round2(size[field]) !== round2(n)) {
        cur.errors.push(`Row ${rowNo}: two different ${label}s for ${size.label} (${pesoText(size[field])} and ${pesoText(n)}).`)
      } else {
        size[field] = n
      }
    }

    const ingredient = cellText(get(row, 'ingredient'))
    const measureRaw = get(row, 'measure')
    const measureText = cellText(measureRaw)
    const costRaw = get(row, 'cost')
    const cost = parseMoney(costRaw)
    if (!ingredient) {
      if (measureText || cost != null) {
        cur.errors.push(`Row ${rowNo}: there's a measure or cost but no ingredient name.`)
      }
      continue
    }
    if (ingredient.length > MAX_NAME) {
      cur.errors.push(`Row ${rowNo}: ingredient name is over ${MAX_NAME} characters.`)
      continue
    }
    if (measureText.length > MAX_MEASURE) {
      cur.errors.push(`Row ${rowNo}: the measure for ${ingredient} is over ${MAX_MEASURE} characters.`)
      continue
    }
    if (cost != null && !moneyOk(cost)) {
      cur.errors.push(`Row ${rowNo}: the cost of ${ingredient} ("${cellText(costRaw)}") isn't a valid amount.`)
      continue
    }
    if (cost == null) cur.warnings.push(`${ingredient} (${size.label}) has no cost — counted as ₱0.`)
    size.lines.push({
      name: ingredient,
      measureText,
      measure: measureText ? parseMeasure(measureRaw) : null,
      cost: cost ?? 0,
    })
  }
  return { recipes: [...recipes.values()], fileErrors }
}

// One parsed recipe → the row that would be inserted, plus checks.
function buildRecipe(rec, detail) {
  const errors = [...rec.errors]
  const warnings = [...rec.warnings]
  const sizes = [...rec.sizes.values()]
  if (sizes.length > 1 && rec.sizes.has(SINGLE_SIZE)) {
    errors.push(`Some rows have a Size and some don't — fill in the Size on every row of this recipe.`)
  }

  // Costing lines across sizes. The same ingredient listed twice in one size
  // stays as two lines (nothing is merged away), with a warning.
  const lines = []
  const seen = new Map() // `${key}#${n}` → line
  sizes.forEach((size, ti) => {
    const countInSize = new Map()
    for (const l of size.lines) {
      const k = nameKey(l.name)
      const n = countInSize.get(k) ?? 0
      countInSize.set(k, n + 1)
      if (n === 1) warnings.push(`${l.name} is listed more than once for ${size.label} — both lines kept.`)
      const id = `${k}#${n}`
      if (!seen.has(id)) {
        const line = { name: l.name, costs: sizes.map(() => 0), texts: sizes.map(() => ''), parsed: sizes.map(() => null) }
        seen.set(id, line)
        lines.push(line)
      }
      const line = seen.get(id)
      line.costs[ti] = round2(l.cost)
      line.texts[ti] = l.measureText
      line.parsed[ti] = l.measure
    }
  })
  const cost_lines = lines.map((l) => ({ name: l.name, costs: l.costs, ...lineMeasures(l.texts, l.parsed) }))
  const unreadMeasures = cost_lines.filter((l) => l.measure).map((l) => l.name)
  if (unreadMeasures.length) {
    warnings.push(`Measures kept as written (not a number + unit the app knows): ${unreadMeasures.join(', ')}.`)
  }

  const tiers = sizes.map((s, ti) => {
    const sum = round2(cost_lines.reduce((t, l) => t + (l.costs[ti] || 0), 0))
    let cost = s.recipeCost
    if (cost_lines.length) {
      if (s.recipeCost != null && Math.abs(sum - s.recipeCost) > 0.01) {
        warnings.push(
          `${s.label}: the ingredients add up to ${pesoText(sum)}, but Recipe Cost says ${pesoText(s.recipeCost)} — ${pesoText(sum)} will be saved.`
        )
      }
      cost = sum
    }
    return { label: s.label, price: s.srp == null ? null : round2(s.srp), cost: cost == null ? null : round2(cost) }
  })
  if (tiers.every((t) => t.price == null)) warnings.push('No SRP — it will show as not priced.')

  let category = rec.category
  if (!category) {
    category = 'Uncategorised'
    warnings.push('No category — filed under Uncategorised.')
  }

  return {
    key: rec.key,
    name: rec.name,
    firstRow: rec.firstRow,
    errors,
    warnings: [...warnings, ...(detail?.warnings ?? [])],
    row: {
      name: rec.name,
      category,
      pax_tier: detail?.pax_tier ?? 1,
      meal_tag: detail?.meal_tag ?? null,
      is_available: false,
      tiers,
      cost_lines,
      prep_instructions: detail?.prep_instructions ?? null,
      video_url: detail?.video_url ?? null,
      image_url: detail?.image_url ?? null,
      links: detail?.links ?? [],
    },
  }
}

const httpUrl = (s) => {
  if (!s || s.length > MAX_URL) return null
  try {
    const u = new URL(s)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null
  } catch {
    return null
  }
}

// The export's "Details" sheet (notes, video, image, links, meal, servings),
// so a backup brings those back too. Optional; bad values are dropped with a
// warning rather than blocking the recipe.
function readDetails(XLSX, wb) {
  const out = new Map()
  const name = wb.SheetNames.find((n) => n.trim().toLowerCase() === DETAILS_SHEET.toLowerCase())
  if (!name) return out
  const rows = sheetRows(XLSX, wb.Sheets[name])
  const header = findHeader(rows, DETAIL_HEADERS)
  if (!header) return out
  const { at, col } = header
  const get = (row, f) => (col[f] == null ? null : row[col[f]])
  const mealByLabel = new Map(MEAL_TAGS.flatMap((m) => [[m.key, m.key], [nameKey(m.label), m.key]]))
  for (let i = at + 1; i < Math.min(rows.length, at + 1 + MAX_ROWS); i++) {
    const row = rows[i] ?? []
    const key = nameKey(get(row, 'recipe'))
    if (!key || out.has(key)) continue
    const d = { warnings: [] }
    const meal = nameKey(get(row, 'meal'))
    if (meal) {
      if (mealByLabel.has(meal)) d.meal_tag = mealByLabel.get(meal)
      else d.warnings.push(`Meal "${cellText(get(row, 'meal'))}" not recognised — left blank.`)
    }
    const pax = Number(get(row, 'servings'))
    if (Number.isInteger(pax) && pax >= 1 && pax <= 100) d.pax_tier = pax
    const notes = cellNotes(get(row, 'notes'))
    if (notes) d.prep_instructions = notes.slice(0, MAX_NOTES)
    for (const [field, target] of [['video', 'video_url'], ['image', 'image_url']]) {
      const raw = cellText(get(row, field))
      if (!raw) continue
      const url = httpUrl(raw)
      if (url) d[target] = url
      else d.warnings.push(`The ${field} link isn't a web address — left out.`)
    }
    const linkText = cellNotes(get(row, 'links'))
    if (linkText) {
      const all = linkText.split(/\n+/).map((s) => s.trim()).filter(Boolean)
      const good = all.map(httpUrl).filter(Boolean).slice(0, MAX_LINKS)
      if (good.length < all.length) d.warnings.push('Some links weren\'t web addresses — left out.')
      d.links = good
    }
    out.set(key, d)
  }
  return out
}

// ---- writing ------------------------------------------------------------------

const RECIPE_COLS = 'id, name'

/**
 * Insert the checked recipes. Names are checked against the database AGAIN
 * here — someone may have added one of them since the preview — and any that
 * now exist are left out, never overwritten. One insert for the lot, so a
 * failure saves nothing rather than half the file.
 */
export async function importRecipes(ready, actorId) {
  const current = await fetchAllRows(() => supabase.from('recipes').select(RECIPE_COLS).order('id'))
  const taken = new Set(current.map((r) => nameKey(r.name)))
  const fresh = ready.filter((r) => !taken.has(r.key))
  const nowSkipped = ready.filter((r) => taken.has(r.key)).map((r) => r.name)
  if (!fresh.length) return { added: [], nowSkipped }

  const { data, error } = await supabase
    .from('recipes')
    .insert(fresh.map((r) => r.row))
    .select(RECIPE_COLS)
  if (error) throw error
  const names = (data ?? []).map((r) => r.name)
  await logActivity(
    `Recipes imported from Excel — ${names.length}: ${names.slice(0, 12).join(', ')}${names.length > 12 ? ', …' : ''}`,
    actorId,
    { type: 'recipe_import', count: names.length, names }
  )
  return { added: data ?? [], nowSkipped }
}

// ---- export ---------------------------------------------------------------------

function download(XLSX, wb, filename) {
  XLSX.writeFile(wb, filename, { compression: true })
}

function sheetFrom(XLSX, rows, widths) {
  const ws = XLSX.utils.aoa_to_sheet(rows)
  ws['!cols'] = widths.map((wch) => ({ wch }))
  return ws
}

const MAIN_WIDTHS = [30, 16, 12, 10, 12, 26, 14, 10]

// A cost line's measure for one size, as text: "300 g", or the words kept
// from an import ("1 head").
function measureText(l, ti) {
  if (l.qty?.[ti] != null) return `${fmtQty(l.qty[ti])} ${l.unit ? shortUnit(l.unit) : ''}`.trim()
  return l.measure?.[ti] ?? ''
}

const dateStamp = () => {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** Every recipe → tanawin-recipes-YYYY-MM-DD.xlsx (import layout + details). */
export async function exportRecipes() {
  const [XLSX, recipes, qtyLines] = await Promise.all([
    loadXlsx(),
    fetchAllRows(() =>
      supabase
        .from('recipes')
        .select(
          'id, name, category, pax_tier, tiers, cost_lines, prep_instructions, is_available, meal_tag, video_url, image_url, links'
        )
        .order('name')
        .order('id')
    ),
    fetchAllRows(() =>
      supabase
        .from('recipe_ingredients')
        .select('id, recipe_id, quantity, unit, ingredient:ingredients(name)')
        .order('id')
    ),
  ])
  recipes.sort((a, b) => (a.category ?? '').localeCompare(b.category ?? '') || a.name.localeCompare(b.name))

  const main = [COLUMNS]
  for (const r of recipes) {
    const tiers = r.tiers?.length ? r.tiers : [{ label: SINGLE_SIZE }]
    const lines = r.cost_lines ?? []
    tiers.forEach((t, ti) => {
      const head = [r.name, r.category ?? '', t.label ?? SINGLE_SIZE]
      const used = lines.filter(
        (l) => Number(l.costs?.[ti] ?? 0) !== 0 || l.qty?.[ti] != null || l.measure?.[ti]
      )
      if (!used.length) {
        main.push([...head, t.price ?? null, t.cost ?? null, null, null, null])
        return
      }
      used.forEach((l, i) => {
        main.push([
          ...head,
          i === 0 ? t.price ?? null : null,
          i === 0 ? t.cost ?? null : null,
          l.name,
          measureText(l, ti) || null,
          Number(l.costs?.[ti] ?? 0),
        ])
      })
    })
  }

  const mealLabel = Object.fromEntries(MEAL_TAGS.map((m) => [m.key, m.label]))
  const details = [['Recipe', 'Category', 'On menu', 'Meal', 'Servings per batch', 'Notes', 'Video', 'Image', 'Links']]
  for (const r of recipes) {
    details.push([
      r.name,
      r.category ?? '',
      r.is_available ? 'Yes' : 'No',
      r.meal_tag ? mealLabel[r.meal_tag] ?? r.meal_tag : '',
      r.pax_tier ?? 1,
      r.prep_instructions ?? '',
      r.video_url ?? '',
      r.image_url ?? '',
      (r.links ?? []).join('\n'),
    ])
  }

  const byId = new Map(recipes.map((r) => [r.id, r.name]))
  const stock = [['Recipe', 'Stock item', 'Quantity', 'Unit']]
  qtyLines
    .filter((l) => byId.has(l.recipe_id))
    .sort((a, b) => byId.get(a.recipe_id).localeCompare(byId.get(b.recipe_id)))
    .forEach((l) => stock.push([byId.get(l.recipe_id), l.ingredient?.name ?? '', Number(l.quantity), l.unit ?? '']))

  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, sheetFrom(XLSX, main, MAIN_WIDTHS), MAIN_SHEET)
  XLSX.utils.book_append_sheet(wb, sheetFrom(XLSX, details, [30, 16, 9, 16, 10, 50, 30, 30, 40]), DETAILS_SHEET)
  if (stock.length > 1) {
    XLSX.utils.book_append_sheet(wb, sheetFrom(XLSX, stock, [30, 26, 10, 8]), STOCK_SHEET)
  }
  download(XLSX, wb, `tanawin-recipes-${dateStamp()}.xlsx`)
  return { recipes: recipes.length }
}

// ---- template ---------------------------------------------------------------------

const EXAMPLE = [
  ['Garlic Shrimp', 'Seafood', 'for 2', 650, 205, 'Shrimp', '300 g', 150],
  ['', '', '', '', '', 'Garlic', '1 head', 15],
  ['', '', '', '', '', 'Butter', '50 g', 25],
  ['', '', '', '', '', 'Gas', '', 15],
  ['Garlic Shrimp', 'Seafood', 'for 6', 1450, 455, 'Shrimp', '700 g', 350],
  ['', '', '', '', '', 'Garlic', '2 heads', 30],
  ['', '', '', '', '', 'Butter', '100 g', 50],
  ['', '', '', '', '', 'Gas', '', 25],
  ['Banana Crepe', 'Crepes', '', 149, 38, 'Crepe batter', '1 pc', 16],
  ['', '', '', '', '', 'Banana', '1 pc', 12],
  ['', '', '', '', '', 'Chocolate syrup', '20 ml', 10],
]

const HOW_TO = [
  ['How to fill in the recipe sheet'],
  [''],
  ['Type your recipes on the "Recipes" sheet. The "Example" sheet shows a filled-in one — it is never imported.'],
  [''],
  ['One row per ingredient.'],
  ['Recipe — the dish name. Leave it blank on the next rows to keep adding to the same dish.'],
  ['Category — e.g. Seafood, Chicken, Crepes. Only needed on the first row of each dish.'],
  ['Size — e.g. "for 2", "for 6". Leave blank for dishes that come in one size.'],
  ['SRP — the menu price for that size, in pesos. Only needed on the first row of each size.'],
  ['Recipe Cost — the total cost for that size. The app also adds up the ingredient costs and warns you if they differ.'],
  ['Ingredient — what goes in, including gas or other overheads if you cost them.'],
  ['Measure — how much, e.g. "300 g", "1.5 kg", "2 pcs", "1 head".'],
  ['Cost — what that ingredient costs for this size, in pesos.'],
  [''],
  ['Recipes that already exist in Kitchen are never changed — they are skipped and listed.'],
  ['To change an existing recipe, edit it in the app.'],
  ['New recipes arrive marked "not on menu".'],
]

/** A blank workbook in the import layout, with an example and instructions. */
export async function downloadTemplate() {
  const XLSX = await loadXlsx()
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, sheetFrom(XLSX, [COLUMNS], MAIN_WIDTHS), MAIN_SHEET)
  XLSX.utils.book_append_sheet(wb, sheetFrom(XLSX, [COLUMNS, ...EXAMPLE], MAIN_WIDTHS), 'Example')
  XLSX.utils.book_append_sheet(wb, sheetFrom(XLSX, HOW_TO, [110]), 'How to fill')
  download(XLSX, wb, 'tanawin-recipe-template.xlsx')
}
