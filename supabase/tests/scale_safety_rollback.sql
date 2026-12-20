-- Rollback for 20261220130000_scale_safety_nets.sql (Batch S4).
-- Removes S4 RPCs/triggers/constraints/indexes and unwraps
-- save_cashier_profile. The frontend keeps working throughout (badge
-- falls back to the full list; lock UI degrades to generic errors).
-- Catalog RPC ordering tiebreak is left in place (harmless improvement).

drop function if exists public.count_open_orders(uuid, uuid, text);
drop function if exists public.get_terminal_pin_lock_status(uuid, text);
drop function if exists public.unlock_cashier_terminal_pin_lock(uuid, uuid);

-- Unwrap staff PIN saving.
do $$
begin
  if to_regprocedure('public.save_cashier_profile_s4_base(uuid,uuid,text,text,text,boolean,uuid[])') is not null then
    drop function if exists public.save_cashier_profile(uuid, uuid, text, text, text, boolean, uuid[]);
    alter function public.save_cashier_profile_s4_base(uuid, uuid, text, text, text, boolean, uuid[])
      rename to save_cashier_profile;
    revoke all on function public.save_cashier_profile(uuid, uuid, text, text, text, boolean, uuid[]) from public;
    grant execute on function public.save_cashier_profile(uuid, uuid, text, text, text, boolean, uuid[]) to authenticated;
  end if;
end;
$$;

-- Restore the pre-S4 provisioning trigger body (20260921000000).
create or replace function app.hash_platform_client_cashier_pin()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.cashier_pin is not null and btrim(new.cashier_pin) <> '' then
    if length(btrim(new.cashier_pin)) < 4 then
      raise exception 'Cashier PIN must have at least four characters';
    end if;
    new.cashier_pin_hash := extensions.crypt(new.cashier_pin, extensions.gen_salt('bf', 10));
  end if;
  new.cashier_pin := null;
  if new.cashier_pin_hash is null then
    raise exception 'A cashier PIN is required when provisioning a client';
  end if;
  return new;
end;
$$;
revoke execute on function app.hash_platform_client_cashier_pin() from public;

drop function if exists app.assert_strong_pin(text);
drop function if exists app.is_weak_pin(text);

drop trigger if exists assert_variant_derived_price on public.product_variants;
drop trigger if exists assert_variant_derived_price on public.products;
drop function if exists app.assert_variant_derived_price();

alter table public.products drop constraint if exists products_stock_nonnegative;
alter table public.products drop constraint if exists products_low_stock_threshold_nonnegative;
alter table public.product_variants drop constraint if exists product_variants_stock_nonnegative;
alter table public.stock_items drop constraint if exists stock_items_quantity_nonnegative;
alter table public.inventory_movements drop constraint if exists inventory_movements_quantity_after_nonnegative;
alter table public.transactions drop constraint if exists transactions_money_nonnegative;
alter table public.transaction_items drop constraint if exists transaction_items_money_nonnegative;
alter table public.payments drop constraint if exists payments_amount_nonnegative;

-- list_cashier_terminal_devices: restore the pre-S4 return shape
-- (20261003000000 body, without lock columns).
drop function if exists public.list_cashier_terminal_devices(uuid);
create function public.list_cashier_terminal_devices(target_store_id uuid)
returns table (
  id uuid, store_id uuid, label text, branch_id uuid, branch_name text,
  is_active boolean, created_at timestamptz, last_used_at timestamptz,
  revoked_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Terminal management access denied';
  end if;
  return query
  select
    device_row.id, device_row.store_id, device_row.label,
    device_row.branch_id, branch_row.name, device_row.is_active,
    device_row.created_at, device_row.last_used_at, device_row.revoked_at
  from public.cashier_terminal_devices device_row
  join public.branches branch_row on branch_row.id = device_row.branch_id
  where device_row.store_id = target_store_id
  order by device_row.is_active desc,
    coalesce(device_row.last_used_at, device_row.created_at) desc, device_row.id;
end;
$$;
revoke all on function public.list_cashier_terminal_devices(uuid) from public;
grant execute on function public.list_cashier_terminal_devices(uuid) to authenticated;

drop index if exists public.idx_transaction_items_transaction;
drop index if exists public.idx_transaction_items_store_product;
drop index if exists public.idx_payments_transaction;
drop index if exists public.idx_product_variants_product;
drop index if exists public.idx_inventory_movements_product_created;
drop index if exists public.idx_products_store_active_created;
