-- ============================================================
-- TANAWIN KITCHEN — delete (hide) past shopping lists
--
-- "Delete" on a past list hides it: it leaves Past lists for everyone, but
-- the row and its items stay, so the owner can restore it from "Deleted
-- lists". Nothing is erased. Kitchen has no per-person sign-in at the
-- database (RLS off, anon key), so the owner-only Delete button is the only
-- gate; keeping the record is what makes a wrong or hostile delete
-- reversible.
--
-- No trigger change: shopping_guard_list (migration 15) already allows an
-- update to a finished list that leaves status, created_at and finished_at
-- alone, and still refuses DELETE and any change to its items.
--
-- Safe to re-run. Run once in the Supabase SQL Editor (EXPENSES project).
-- ============================================================

alter table shopping_lists add column if not exists hidden_at timestamptz;
alter table shopping_lists add column if not exists hidden_by uuid references kitchen_users(id) on delete set null;

-- Only finished lists can be hidden; the open list never disappears.
alter table shopping_lists drop constraint if exists shopping_lists_hidden_check;
alter table shopping_lists add constraint shopping_lists_hidden_check
  check (hidden_at is null or status = 'done');
