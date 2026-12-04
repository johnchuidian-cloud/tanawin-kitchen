-- ============================================================
-- TANAWIN KITCHEN — shopping list (+ archive of finished lists)
--
-- shopping_lists        One row per list. Only one can be OPEN at a time
--                       (a unique index enforces it, so two phones can't
--                       each start their own). "Done shopping" marks it done
--                       and it becomes a read-only record.
-- shopping_list_items   What's on a list. Each row keeps its own copy of the
--                       name and unit, so an archived list still reads right
--                       after the stock item is renamed, retired or deleted.
--                       ingredient_id is empty for things typed by hand
--                       (dish soap, ice) that aren't tracked as stock.
--
-- Ticking an item as bought does NOT change stock. Stock still goes up only
-- through Purchases and the Finance pull, so nothing is counted twice.
--
-- Finished lists are protected by triggers: their items can't be added,
-- changed or deleted, and the list itself can't be reopened or deleted. The
-- only changes allowed are the ones Postgres makes on its own when a stock
-- item or a staff member is deleted (the link is cleared, the record stays).
--
-- Same access model as every other Kitchen table: RLS off, reached with the
-- anon key, until Kitchen moves to Supabase Auth.
--
-- Safe to re-run. Run once in the Supabase SQL Editor (EXPENSES project).
-- ============================================================

create table if not exists shopping_lists (
  id          uuid primary key default gen_random_uuid(),
  status      text not null default 'open' check (status in ('open', 'done')),
  created_at  timestamptz not null default now(),
  created_by  uuid references kitchen_users(id) on delete set null,
  finished_at timestamptz,
  finished_by uuid references kitchen_users(id) on delete set null,
  constraint shopping_lists_finished_check check ((status = 'done') = (finished_at is not null))
);

create unique index if not exists shopping_lists_one_open on shopping_lists ((true)) where status = 'open';
create index if not exists shopping_lists_finished_idx on shopping_lists (finished_at desc);

create table if not exists shopping_list_items (
  id            uuid primary key default gen_random_uuid(),
  list_id       uuid not null references shopping_lists(id) on delete cascade,
  ingredient_id uuid references ingredients(id) on delete set null,
  name          text not null check (char_length(btrim(name)) between 1 and 60),
  quantity      numeric check (quantity is null or (quantity > 0 and quantity < 100000)),
  unit          text check (unit is null or char_length(unit) <= 20),
  note          text check (note is null or char_length(note) <= 200),
  added_by      uuid references kitchen_users(id) on delete set null,
  added_at      timestamptz not null default now(),
  bought_at     timestamptz,
  bought_by     uuid references kitchen_users(id) on delete set null,
  carried_over  boolean not null default false
);

create index if not exists shopping_list_items_list_idx on shopping_list_items (list_id);
-- "Bought in the last 3 days" (those aren't suggested again).
create index if not exists shopping_list_items_bought_idx on shopping_list_items (bought_at) where ingredient_id is not null;
-- A stock item appears once per list.
create unique index if not exists shopping_list_items_one_per_stock
  on shopping_list_items (list_id, ingredient_id) where ingredient_id is not null;

alter table shopping_lists      disable row level security;
alter table shopping_list_items disable row level security;

-- ---- finished lists are read-only ----

create or replace function shopping_guard_list() returns trigger
language plpgsql as $$
begin
  if old.status = 'done' then
    if tg_op = 'DELETE' then
      raise exception 'A finished shopping list is a record and can''t be deleted.';
    end if;
    if (new.status, new.created_at, new.finished_at) is distinct from (old.status, old.created_at, old.finished_at) then
      raise exception 'A finished shopping list can''t be changed.';
    end if;
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

create or replace function shopping_guard_item() returns trigger
language plpgsql as $$
declare
  list_status text;
begin
  select status into list_status from shopping_lists
  where id = case when tg_op = 'INSERT' then new.list_id else old.list_id end;
  -- The parent list itself is being deleted (only possible while open).
  if list_status is null then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if list_status = 'done' then
    if tg_op = 'INSERT' then
      raise exception 'That shopping list is finished. Add the item to the current list.';
    elsif tg_op = 'DELETE' then
      raise exception 'Items on a finished shopping list can''t be removed.';
    elsif (new.list_id, new.name, new.quantity, new.unit, new.note, new.bought_at, new.carried_over)
          is distinct from (old.list_id, old.name, old.quantity, old.unit, old.note, old.bought_at, old.carried_over) then
      raise exception 'Items on a finished shopping list can''t be changed.';
    end if;
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists shopping_lists_guard on shopping_lists;
create trigger shopping_lists_guard before update or delete on shopping_lists
  for each row execute function shopping_guard_list();

drop trigger if exists shopping_list_items_guard on shopping_list_items;
create trigger shopping_list_items_guard before insert or update or delete on shopping_list_items
  for each row execute function shopping_guard_item();

-- Trigger functions aren't meant to be called directly. Supabase grants
-- EXECUTE to these roles by name, so revoke by name (a PUBLIC revoke alone
-- leaves them standing). Triggers still fire: the privilege is only checked
-- when a trigger is created, not each time it runs.
revoke execute on function shopping_guard_list() from public, anon, authenticated;
revoke execute on function shopping_guard_item() from public, anon, authenticated;
