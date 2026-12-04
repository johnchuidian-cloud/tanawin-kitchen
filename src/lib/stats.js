import { supabase } from './supabase.js'
import { fetchIngredients, stockLevel } from './inventory.js'
import { fetchOpenList } from './shopping.js'

// Home dashboard counts: low stock, out of stock, pending approvals, and the
// Shopping list tile's badge. Low and out are counted the same way as the
// Inventory row colours (yellow / light red), so the two screens agree — an
// empty item is "out", not also "low".
export async function fetchHomeStats() {
  const [ings, pending, open] = await Promise.all([
    fetchIngredients(),
    supabase.from('approvals').select('id', { count: 'exact', head: true }).eq('status', 'pending'),
    // The badge is extra: before migration 15, or if the read fails, the tile
    // just shows no number.
    fetchOpenList().catch(() => null),
  ])
  return {
    lowStock: ings.filter((i) => stockLevel(i) === 'low').length,
    outOfStock: ings.filter((i) => stockLevel(i) === 'out').length,
    pending: pending.count ?? 0,
    shoppingToBuy: open && !open.missing ? open.items.filter((i) => !i.bought_at).length : 0,
  }
}
