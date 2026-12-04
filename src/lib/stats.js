import { supabase } from './supabase.js'
import { fetchIngredients, stockLevel } from './inventory.js'
import { fetchItemStatus } from './movements.js'
import { fetchOpenList, suggestedItems, fetchRecentlyBoughtIds } from './shopping.js'

// Home dashboard counts: low stock, out of stock, pending approvals, and the
// shopping list card. Low and out are counted the same way as the Inventory
// row colours (yellow / light red), so the two screens agree — an empty item
// is "out", not also "low".
export async function fetchHomeStats() {
  const [ings, pending, open, status, recentlyBought] = await Promise.all([
    fetchIngredients(),
    supabase.from('approvals').select('id', { count: 'exact', head: true }).eq('status', 'pending'),
    // The shopping card is extra: if its read fails, the rest of Home stays.
    fetchOpenList().catch(() => null),
    fetchItemStatus(),
    fetchRecentlyBoughtIds(),
  ])
  return {
    lowStock: ings.filter((i) => stockLevel(i) === 'low').length,
    outOfStock: ings.filter((i) => stockLevel(i) === 'out').length,
    pending: pending.count ?? 0,
    shopping: open
      ? {
          missing: open.missing,
          toBuy: open.items.filter((i) => !i.bought_at).length,
          bought: open.items.filter((i) => i.bought_at).length,
          suggested: open.missing ? 0 : suggestedItems(ings, status, open.items, recentlyBought).length,
        }
      : null,
  }
}
