-- Batch B (2026-12-23 senior IT audit, money F4-F8 + F10): high-money fixes.
--
-- F4 offline repricing: a queued sale is no longer permanently poisoned
-- when price / tax / pack / wholesale-gate / retire changed while the
-- terminal was offline. Policy (never silent): the queued snapshot price
-- is honoured when the sale time is a trustworthy queued snapshot
-- (createdAt within [now-7d, now+15m], the clock-clamp window) and the
-- stated price is within 30% (or 100 Ks) of the price the catalog
-- resolves now; stated tax is honoured when its implied rate is 0-20%
-- of the taxable base. Every honoured variance is flagged in
-- transactions.metadata (priceVariance / taxVariance /
-- wholesaleGateVariance) and one pos_audit_log row
-- (offline_price_variance) for owner review. Outside the band the sale
-- stops with a clear manager-review error (dead-letter in the Offline
-- panel: retry after fixing the cause, or discard with confirmation) --
-- money is never silently changed in either direction.
--
-- F5 held orders: save_open_order resolves prices exactly like Sell
-- (customer override > variant wholesale > product wholesale > variant
-- absolute > product + delta; pack price for pack lines), persists
-- unitType/packSize/packLabel per line and customer_id + price_tier on
-- the order, so wholesale/pack/variant/customer carts hold, resume and
-- check out at the same prices.
--
-- F10 held double-checkout: claim_open_order leases a held order to the
-- resuming terminal for 15 minutes (shown in the held list; the
-- checkout re-save by another terminal is blocked before payment with a
-- clear message). If two terminals still both take cash offline, the
-- second checkout syncs as a normal sale flagged duplicateHeldCheckout
-- (+ audit + order event) instead of dead-lettering after cash.
--
-- F6 FEFO: expired lots are depleted only when the product actually
-- needed the manager override; when fresh + untracked stock covers the
-- sale, expired lots stay for write-off.
--
-- F7 stock sums: variant stock is a partition of product stock and
-- branch sums derive the globals. save_product_variant opening/count
-- stock, variant inventory movements, variant branch transfers and
-- pack-return extra restock now move every level with a movement.
-- branch_variant_inventory gains a >= 0 check. Existing drift is NOT
-- silently rewritten: get_stock_reconciliation previews it and the
-- owner-invoked reconcile_stock_derivation repairs derivation
-- (branch truth -> globals; variant partition -> branch product),
-- audit-logged.
--
-- F8 Reports/Finances parity: get_report_totals returns the same
-- revenue (subtotal - discount) and COGS (sum line_cost) formulas as
-- get_financial_profit_loss, uncapped, so Reports headline totals match
-- Finances for the same period/branch. The client detail ledger stays
-- capped (5,000 lines / 180 days) and the UI now says so explicitly.
--
-- Order safety: independent of Batch A (20261223000000). This migration
-- touches different functions/columns than Batch A, so it may be applied
-- before or after it; both must be applied before pilot. Frontend is
-- tolerant pre-migration: claim/report-totals/reconciliation RPCs are
-- optional (missing RPC = old behaviour), held trade prices fail loudly
-- with the cart kept (as today), and no payload shape breaks old RPCs.
-- Re-running is a no-op redefinition. No data is deleted.
-- Preflight/test/rollback: supabase/tests/batch_b_money_*.sql

-- ------------------------------------------------------------ drift guards
do $$
declare
  spec record;
  function_body text;
begin
  for spec in
    select * from (values
      ('public.record_offline_transaction_base(jsonb,text)', 'variant_wholesale_price'),
      ('public.record_offline_transaction_branch_unscoped(jsonb,text)', 'expiry_overridden'),
      ('public.save_open_order(uuid,uuid,integer,jsonb,text)', 'payload_rounding_adjustment'),
      ('public.list_open_orders(uuid,uuid,text,boolean)', 'owner_access'),
      ('public.cancel_open_order(uuid,uuid,integer,text,text,text)', 'cancellation_reason'),
      ('public.record_offline_transaction(jsonb,text)', 'canonical_order_items'),
      ('public.save_product_variant(uuid,uuid,uuid,uuid,text,text,text,numeric,numeric,numeric,boolean)', 'previous_branch_stock'),
      ('public.record_inventory_movement_branch_unscoped(jsonb)', 'mapped_type'),
      ('app.restock_pack_return()', 'extra_quantity')
    ) as t(signature, marker)
  loop
    if to_regprocedure(spec.signature) is null then
      raise exception 'Batch B aborted: % is missing. Apply earlier migrations first.', spec.signature;
    end if;
    select pg_get_functiondef(to_regprocedure(spec.signature)) into function_body;
    if position('Batch B (2026-12-23 audit' in function_body) = 0
      and position(spec.marker in function_body) = 0 then
      raise exception 'Batch B aborted: % has drifted from the repository definition. Reconcile by hand instead of overwriting.', spec.signature;
    end if;
  end loop;
  if to_regprocedure('public.transfer_branch_inventory(uuid,uuid,uuid,uuid,numeric,text)') is null
    and to_regprocedure('public.transfer_branch_inventory(uuid,uuid,uuid,uuid,numeric,text,uuid)') is null then
    raise exception 'Batch B aborted: transfer_branch_inventory is missing. Apply earlier migrations first.';
  end if;
end;
$$;

-- ------------------------------------------------------------ schema
alter table public.open_orders
  add column if not exists customer_id uuid references public.customers(id) on delete set null,
  add column if not exists price_tier text not null default 'retail',
  add column if not exists claimed_by_device_id uuid,
  add column if not exists claimed_by_member_id uuid references public.store_members(id) on delete set null,
  add column if not exists claimed_by_name text,
  add column if not exists claim_expires_at timestamptz;
alter table public.open_orders drop constraint if exists open_orders_price_tier_check;
alter table public.open_orders add constraint open_orders_price_tier_check
  check (price_tier in ('retail', 'wholesale'));

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'branch_variant_inventory_quantity_nonnegative'
      and conrelid = 'public.branch_variant_inventory'::regclass
  ) then
    alter table public.branch_variant_inventory
      add constraint branch_variant_inventory_quantity_nonnegative
      check (quantity >= 0) not valid;
  end if;
  begin
    alter table public.branch_variant_inventory
      validate constraint branch_variant_inventory_quantity_nonnegative;
  exception when others then
    raise notice 'Batch B: branch_variant_inventory quantity check left NOT VALID: %. New writes are still guarded; find the negative rows with the preflight and reconcile, do not delete them.', sqlerrm;
  end;
end;
$$;

-- ------------------------------------------------- F5/F10 held orders
drop function if exists public.list_open_orders(uuid, uuid, text, boolean);
create or replace function public.list_open_orders(
  target_store_id uuid,
  target_branch_id uuid default null,
  terminal_token text default null,
  include_history boolean default false
)
returns table (
  id uuid, local_id text, store_id uuid, branch_id uuid, branch_name text, order_number text,
  customer_name text, table_reference text, customer_reference text,
  assigned_to_member_id uuid, status text, version integer, items jsonb,
  subtotal numeric, discount numeric, tax numeric, total numeric, notes text,
  transaction_id uuid, created_at timestamptz, updated_at timestamptz,
  cancelled_at timestamptz, cancelled_by_name text, cancellation_reason text,
  customer_id uuid, price_tier text,
  claimed_by_member_id uuid, claimed_by_name text, claim_expires_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
-- Batch B (2026-12-23 audit F4-F8, F10).
declare terminal_identity record; resolved_branch_id uuid; owner_access boolean := false;
begin
  if target_store_id is null or not app.store_has_module(target_store_id, 'open_orders') then
    raise exception 'Open orders are not enabled for this shop';
  end if;
  if auth.uid() is not null and app.can_manage_store_staff(target_store_id) then
    owner_access := true;
    if target_branch_id is not null and not exists (
      select 1 from public.branches branch where branch.id = target_branch_id and branch.store_id = target_store_id
    ) then raise exception 'Order branch does not belong to this shop'; end if;
    resolved_branch_id := target_branch_id;
  else
    select * into terminal_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
    if terminal_identity.device_id is null then raise exception 'A registered shop terminal is required'; end if;
    resolved_branch_id := terminal_identity.branch_id;
    if target_branch_id is not null and target_branch_id <> resolved_branch_id then
      raise exception 'This terminal cannot access another branch';
    end if;
  end if;
  return query
  select order_row.id, order_row.local_id, order_row.store_id, order_row.branch_id, branch.name, order_row.order_number,
    order_row.customer_name, order_row.table_reference, order_row.customer_reference,
    order_row.assigned_to_member_id, order_row.status, order_row.version,
    case when owner_access then order_row.items else (
      select coalesce(jsonb_agg(line.value - 'unitCost' order by line.ordinality), '[]'::jsonb)
      from jsonb_array_elements(order_row.items) with ordinality as line(value, ordinality)
    ) end,
    order_row.subtotal, order_row.discount, order_row.tax, order_row.total, order_row.notes,
    order_row.transaction_id, order_row.created_at, order_row.updated_at,
    order_row.cancelled_at,
    coalesce(cancelled_member.name, case when order_row.cancelled_by_user_id is not null then 'Shop owner' end),
    order_row.cancellation_reason,
    order_row.customer_id, coalesce(order_row.price_tier, 'retail'),
    order_row.claimed_by_member_id, order_row.claimed_by_name,
    order_row.claim_expires_at
  from public.open_orders order_row
  join public.branches branch on branch.id = order_row.branch_id
  left join public.store_members cancelled_member
    on cancelled_member.id = order_row.cancelled_by_member_id and cancelled_member.store_id = order_row.store_id
  where order_row.store_id = target_store_id
    and ((owner_access and (resolved_branch_id is null or order_row.branch_id = resolved_branch_id))
      or (not owner_access and order_row.branch_id = resolved_branch_id))
    and ((include_history and order_row.status in ('completed', 'cancelled'))
      or (not include_history and order_row.status in ('open', 'held', 'preparing', 'ready')))
  order by order_row.updated_at desc
  limit case when include_history then 100 else 500 end;
end;
$$;
revoke all on function public.list_open_orders(uuid, uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.list_open_orders(uuid, uuid, text, boolean) to anon, authenticated;

-- ------------------------------------------------- F10 held-order claim
create or replace function public.claim_open_order(
  target_store_id uuid,
  target_order_id uuid,
  terminal_token text default null
)
returns table (claimed_by_name text, claim_expires_at timestamptz, version integer)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
-- Batch B (2026-12-23 audit F4-F8, F10).
declare
  order_row public.open_orders%rowtype;
  terminal_identity record;
  owner_access boolean := false;
  claim_device_id uuid;
  claim_member_id uuid;
  claim_name text;
  claim_branch_id uuid;
begin
  if target_store_id is null or target_order_id is null
    or not app.store_has_module(target_store_id, 'open_orders') then
    raise exception 'Open orders are not enabled for this shop';
  end if;
  if auth.uid() is not null and app.can_manage_store_staff(target_store_id) then
    owner_access := true;
    claim_name := 'Shop owner';
  else
    select * into terminal_identity
    from app.cashier_terminal_identity(target_store_id, terminal_token);
    if terminal_identity.device_id is null then
      raise exception 'A registered shop terminal is required';
    end if;
    claim_device_id := terminal_identity.device_id;
    claim_member_id := terminal_identity.member_id;
    claim_name := terminal_identity.member_name;
    claim_branch_id := terminal_identity.branch_id;
  end if;

  select * into order_row from public.open_orders
  where id = target_order_id and store_id = target_store_id
  for update;
  if order_row.id is null then
    raise exception 'Open order was not found for this shop';
  end if;
  if not owner_access and order_row.branch_id <> claim_branch_id then
    raise exception 'This terminal cannot check out an order from another branch';
  end if;
  if order_row.status in ('completed', 'cancelled') then
    raise exception 'This order was already completed or cancelled on another device';
  end if;
  if order_row.claim_expires_at is not null
    and order_row.claim_expires_at > now()
    and not (
      (claim_device_id is not null
        and order_row.claimed_by_device_id is not distinct from claim_device_id)
      or (owner_access and order_row.claimed_by_device_id is null)
    ) then
    raise exception 'This held order is in use on another terminal (%). Wait for it to finish, or ask a manager to check.',
      coalesce(order_row.claimed_by_name, 'another cashier');
  end if;

  update public.open_orders
  set claimed_by_device_id = claim_device_id,
      claimed_by_member_id = claim_member_id,
      claimed_by_name = claim_name,
      claim_expires_at = now() + interval '15 minutes'
  where id = target_order_id and store_id = target_store_id
  returning claimed_by_name, claim_expires_at, version
  into claimed_by_name, claim_expires_at, version;
  perform app.log_pos_audit(
    target_store_id, order_row.branch_id, 'open_order_claimed',
    'open_order', order_row.id, order_row.order_number, null,
    jsonb_build_object('claimedByName', claim_name,
      'claimedByMemberId', claim_member_id));
  return next;
end;
$$;
revoke all on function public.claim_open_order(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.claim_open_order(uuid, uuid, text) to anon, authenticated;

create or replace function public.save_open_order(
  target_store_id uuid,
  target_order_id uuid,
  expected_version integer,
  order_payload jsonb,
  terminal_token text default null
)
returns table (id uuid, order_number text, version integer, status text)
language plpgsql
security definer
set search_path = public
as $$
-- Batch B (2026-12-23 audit F4-F8, F10).
#variable_conflict use_column
-- Hotfix 20261219000001: the OUT parameters (id, order_number, version,
-- status) share names with open_orders columns, so the unqualified column
-- references in the INSERT/UPDATE ... RETURNING clauses below (and
-- version = version + 1 / where id = ... in the UPDATE) raised
-- ERROR 42702 column reference "id" is ambiguous at runtime and held
-- orders could not be saved. This bug predates whole-kyat rounding: it
-- was present verbatim in the original definition in
-- 20261212000000_add_branch_scoped_open_orders.sql and was carried over
-- unchanged by 20261219000000. The OUT parameters are never read as
-- variables in this body (saved_id/saved_number/saved_version/saved_status
-- are used instead), so resolving name conflicts in favour of columns
-- changes nothing else. Body is otherwise identical to 20261219000000.
declare
  terminal_identity record;
  owner_access boolean := false;
  resolved_branch_id uuid;
  member_id_value uuid;
  member_role_value text;
  requested_member_id uuid;
  order_row public.open_orders%rowtype;
  local_id_value text;
  item_value jsonb;
  normalized_items jsonb := '[]'::jsonb;
  audit_items jsonb := '[]'::jsonb;
  previous_audit_items jsonb := '[]'::jsonb;
  normalized_item jsonb;
  product_row public.products%rowtype;
  variant_row public.product_variants%rowtype;
  item_product_id uuid;
  item_variant_id uuid;
  item_qty numeric;
  expected_price numeric;
  calculated_subtotal numeric := 0;
  payload_subtotal numeric;
  payload_discount numeric;
  payload_tax numeric;
  payload_total numeric;
  payload_rounding_adjustment numeric;
  requested_status text;
  saved_id uuid;
  saved_number text;
  saved_version integer;
  saved_status text;
  -- Batch B F5/F10: same pricing rules as Sell + claim guard.
  payload_price_tier text;
  payload_customer_id uuid;
  customer_override_price numeric;
  wholesale_allowed boolean := false;
  saver_device_id uuid;
begin
  if target_store_id is null or not app.store_has_module(target_store_id, 'open_orders') then
    raise exception 'Open orders are not enabled for this shop';
  end if;
  if order_payload is null or pg_column_size(order_payload) > 65536
    or jsonb_typeof(order_payload -> 'items') <> 'array'
    or jsonb_array_length(order_payload -> 'items') not between 1 and 100 then
    raise exception 'Order details are invalid or too large';
  end if;
  local_id_value := nullif(btrim(order_payload ->> 'localId'), '');
  if local_id_value is null or length(local_id_value) > 100 then raise exception 'Order local id is invalid'; end if;

  if auth.uid() is not null and app.can_manage_store_staff(target_store_id) then
    owner_access := true;
    if coalesce(order_payload ->> 'branchId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Choose an active branch in this shop';
    end if;
    resolved_branch_id := (order_payload ->> 'branchId')::uuid;
    if not exists (
      select 1 from public.branches branch where branch.id = resolved_branch_id and branch.store_id = target_store_id and branch.is_active
    ) then raise exception 'Choose an active branch in this shop'; end if;
  else
    select * into terminal_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
    if terminal_identity.device_id is null then raise exception 'A registered shop terminal is required'; end if;
    resolved_branch_id := terminal_identity.branch_id;
    member_id_value := terminal_identity.member_id;
    member_role_value := terminal_identity.member_role;
    saver_device_id := terminal_identity.device_id;
  end if;

  -- Batch B F5: held orders carry the price tier + customer they were
  -- rung under, and resolve prices exactly like the sale base
  -- (override > variant wholesale > product wholesale > variant
  -- absolute > product price + delta; pack price for pack lines).
  payload_price_tier := coalesce(nullif(order_payload ->> 'priceTier', ''), 'retail');
  if payload_price_tier not in ('retail', 'wholesale') then
    raise exception 'Order price tier is invalid';
  end if;
  if nullif(order_payload ->> 'customerId', '') is not null then
    if (order_payload ->> 'customerId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Order customer is invalid';
    end if;
    payload_customer_id := (order_payload ->> 'customerId')::uuid;
    if not exists (
      select 1 from public.customers customer_row
      where customer_row.id = payload_customer_id
        and customer_row.store_id = target_store_id
    ) then
      raise exception 'Order customer does not belong to this shop';
    end if;
  end if;
  if payload_price_tier = 'wholesale' then
    wholesale_allowed := owner_access
      or member_role_value = 'manager'
      or coalesce((select store_row.wholesale_open from public.stores store_row
                   where store_row.id = target_store_id), true)
      or exists (select 1 from public.customers customer_row
                 where customer_row.id = payload_customer_id
                   and customer_row.store_id = target_store_id
                   and customer_row.price_tier = 'wholesale');
    if not wholesale_allowed then
      raise exception 'Wholesale pricing is not allowed for this sale';
    end if;
  end if;

  if nullif(order_payload ->> 'assignedToMemberId', '') is not null
    and (order_payload ->> 'assignedToMemberId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Assigned staff member is invalid';
  end if;
  requested_member_id := nullif(order_payload ->> 'assignedToMemberId', '')::uuid;

  requested_status := coalesce(nullif(order_payload ->> 'status', ''), 'held');
  if requested_status not in ('open', 'held', 'preparing', 'ready') then raise exception 'Order status is invalid'; end if;

  for item_value in select value from jsonb_array_elements(order_payload -> 'items') as lines(value)
  loop
    item_qty := nullif(item_value ->> 'quantity', '')::numeric;
    if item_qty is null or item_qty <= 0 or item_qty > 100000 then raise exception 'Order item quantity is invalid'; end if;
    if coalesce(nullif(item_value ->> 'roundNumber', '')::integer, 1) not between 1 and 100 then
      raise exception 'Order round is invalid';
    end if;

    if item_value ->> 'productId' = 'manual' then
      if not app.store_has_module(target_store_id, 'manual_sales') then raise exception 'Manual sales are not enabled'; end if;
      expected_price := nullif(item_value ->> 'unitPrice', '')::numeric;
      if expected_price is null or expected_price < 0 then raise exception 'Manual order price is invalid'; end if;
      normalized_item := jsonb_build_object(
        'lineId', coalesce(item_value ->> 'lineId', extensions.gen_random_uuid()::text),
        'productId', 'manual', 'productName', left(coalesce(item_value ->> 'productName', 'Manual item'), 180),
        'sku', 'MANUAL', 'counterId', item_value ->> 'counterId', 'unitPrice', expected_price,
        'quantity', item_qty, 'roundNumber', coalesce(nullif(item_value ->> 'roundNumber', '')::integer, 1)
      );
    else
      if coalesce(item_value ->> 'productId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        raise exception 'Order product is invalid';
      end if;
      item_product_id := (item_value ->> 'productId')::uuid;
      select * into product_row from public.products product
      where product.id = item_product_id and product.store_id = target_store_id and product.is_active;
      if product_row.id is null then raise exception 'An order product is no longer active'; end if;

      item_variant_id := null;
      variant_row := null;
      if nullif(item_value ->> 'variantId', '') is not null then
        if (item_value ->> 'variantId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then raise exception 'Order variant is invalid'; end if;
        item_variant_id := (item_value ->> 'variantId')::uuid;
        select * into variant_row from public.product_variants variant
        where variant.id = item_variant_id and variant.product_id = product_row.id and variant.store_id = target_store_id and variant.is_active;
        if variant_row.id is null then raise exception 'An order variant is no longer active'; end if;
      end if;
      customer_override_price := null;
      if payload_customer_id is not null
        and coalesce(item_value ->> 'unitType', 'base') <> 'pack' then
        select override_row.price into customer_override_price
        from public.customer_product_prices override_row
        where override_row.store_id = target_store_id
          and override_row.customer_id = payload_customer_id
          and override_row.product_id = product_row.id;
      end if;
      if coalesce(item_value ->> 'unitType', 'base') = 'pack' then
        if coalesce(product_row.pack_size, 0) <= 1 or product_row.pack_price is null then
          raise exception 'Pack selling is not configured for this product';
        end if;
        expected_price := product_row.pack_price;
      else
        expected_price := case
          when customer_override_price is not null then customer_override_price
          when payload_price_tier = 'wholesale' and variant_row.wholesale_price is not null
            then variant_row.wholesale_price
          when payload_price_tier = 'wholesale' and product_row.wholesale_price is not null
            then product_row.wholesale_price
          when variant_row.price is not null then variant_row.price
          else product_row.price + coalesce(variant_row.price_delta, 0)
        end;
      end if;
      if nullif(item_value ->> 'unitPrice', '') is null
        or abs((item_value ->> 'unitPrice')::numeric - expected_price) > 0.005 then
        raise exception 'A product price changed. Refresh the order before saving it';
      end if;
      normalized_item := jsonb_build_object(
        'lineId', coalesce(item_value ->> 'lineId', extensions.gen_random_uuid()::text),
        'productId', product_row.id, 'variantId', item_variant_id,
        'productName', product_row.name, 'sku', coalesce(variant_row.sku, product_row.sku),
        'counterId', product_row.counter_id, 'unitPrice', expected_price,
        'unitCost', case when coalesce(item_value ->> 'unitType', 'base') = 'pack'
          then product_row.cost * product_row.pack_size else product_row.cost end,
        'quantity', item_qty, 'variantLabel', variant_row.label,
        'unitType', coalesce(item_value ->> 'unitType', 'base'),
        'packSize', case when coalesce(item_value ->> 'unitType', 'base') = 'pack'
          then product_row.pack_size end,
        'packLabel', case when coalesce(item_value ->> 'unitType', 'base') = 'pack'
          then product_row.pack_label end,
        'roundNumber', coalesce(nullif(item_value ->> 'roundNumber', '')::integer, 1),
        'batchNumber', item_value ->> 'batchNumber', 'serialNumber', item_value ->> 'serialNumber',
        'warrantyMonths', nullif(item_value ->> 'warrantyMonths', '')
      );
    end if;
    calculated_subtotal := calculated_subtotal + expected_price * item_qty;
    normalized_items := normalized_items || jsonb_build_array(normalized_item);
  end loop;

  payload_subtotal := nullif(order_payload ->> 'subtotal', '')::numeric;
  payload_discount := coalesce(nullif(order_payload ->> 'discount', '')::numeric, 0);
  payload_tax := coalesce(nullif(order_payload ->> 'tax', '')::numeric, 0);
  payload_total := nullif(order_payload ->> 'total', '')::numeric;
  payload_rounding_adjustment := nullif(order_payload ->> 'roundingAdjustment', '')::numeric;
  -- Same two total identities as checkout: exact legacy total, or the
  -- whole-kyat rounded total a current terminal holds the order at. The
  -- held total must match the eventual checkout total, so both sides of
  -- that comparison use the rounded value.
  if payload_subtotal is null or payload_total is null or payload_discount < 0 or payload_tax < 0
    or payload_discount > calculated_subtotal
    or abs(payload_subtotal - calculated_subtotal) > 0.01
    or not (
      abs(payload_total - (payload_subtotal - payload_discount + payload_tax)) <= 0.01
      or (
        payload_total = round(payload_total, 0)
        and abs(payload_total - round(payload_subtotal - payload_discount + payload_tax, 0)) <= 0.01
      )
    )
    or (
      payload_rounding_adjustment is not null
      and (
        abs(payload_rounding_adjustment) > 0.501
        or abs(
          (payload_subtotal - payload_discount + payload_tax + payload_rounding_adjustment)
          - payload_total
        ) > 0.01
      )
    ) then
    raise exception 'Order totals do not match its current products';
  end if;
  select coalesce(jsonb_agg(line.value - 'unitCost' order by line.ordinality), '[]'::jsonb)
  into audit_items
  from jsonb_array_elements(normalized_items) with ordinality as line(value, ordinality);

  if target_order_id is null then
    select * into order_row from public.open_orders order_record
    where order_record.store_id = target_store_id and order_record.local_id = local_id_value for update;
    if order_row.id is not null then
      target_order_id := order_row.id;
      expected_version := order_row.version;
    end if;
  end if;

  if target_order_id is null then
    saved_number := 'H-' || to_char(now() at time zone 'Asia/Yangon', 'YYMMDD') || '-' || upper(substr(extensions.gen_random_uuid()::text, 1, 5));
    requested_member_id := coalesce(requested_member_id, member_id_value);
    if requested_member_id is not null and not exists (
      select 1 from public.store_members member
      join public.store_member_branches member_branch
        on member_branch.member_id = member.id
        and member_branch.store_id = target_store_id
        and member_branch.branch_id = resolved_branch_id
      where member.id = requested_member_id and member.store_id = target_store_id
        and member.is_active and member.role in ('cashier', 'manager')
    ) then raise exception 'Assigned staff member is not active at this branch'; end if;
    if not owner_access and member_role_value = 'cashier'
      and requested_member_id is not null and requested_member_id <> member_id_value then
      raise exception 'Cashiers can only assign orders to themselves';
    end if;
    insert into public.open_orders(
      store_id, branch_id, local_id, order_number, customer_name, table_reference, customer_reference,
      assigned_to_member_id, status, items, subtotal, discount, tax, total, notes, created_by,
      customer_id, price_tier
    ) values (
      target_store_id, resolved_branch_id, local_id_value, saved_number,
      nullif(btrim(coalesce(order_payload ->> 'customerName', '')), ''),
      nullif(btrim(coalesce(order_payload ->> 'tableReference', '')), ''),
      nullif(btrim(coalesce(order_payload ->> 'customerReference', '')), ''),
      requested_member_id,
      requested_status, normalized_items, round(payload_subtotal, 2), round(payload_discount, 2),
      round(payload_tax, 2), round(payload_total, 2), nullif(btrim(coalesce(order_payload ->> 'notes', '')), ''),
      case when owner_access then auth.uid() else null end,
      payload_customer_id, payload_price_tier
    ) returning id, order_number, version, status into saved_id, saved_number, saved_version, saved_status;
    insert into public.open_order_events(store_id, order_id, branch_id, actor_user_id, actor_member_id, event_type, version, event_data)
    values (
      target_store_id, saved_id, resolved_branch_id, case when owner_access then auth.uid() else null end,
      member_id_value, 'created', saved_version,
      jsonb_build_object(
        'status', saved_status, 'total', round(payload_total, 2), 'items', audit_items,
        'customerName', nullif(btrim(coalesce(order_payload ->> 'customerName', '')), ''),
        'tableReference', nullif(btrim(coalesce(order_payload ->> 'tableReference', '')), ''),
        'customerReference', nullif(btrim(coalesce(order_payload ->> 'customerReference', '')), ''),
        'assignedToMemberId', requested_member_id,
        'notes', nullif(btrim(coalesce(order_payload ->> 'notes', '')), '')
      )
    );
  else
    select * into order_row from public.open_orders order_record
    where order_record.id = target_order_id and order_record.store_id = target_store_id for update;
    if order_row.id is null then raise exception 'Open order was not found'; end if;
    if order_row.local_id <> local_id_value then raise exception 'Order identity does not match this device draft'; end if;
    if order_row.branch_id <> resolved_branch_id then raise exception 'Order belongs to another branch'; end if;
    if order_row.status in ('completed', 'cancelled') then raise exception 'This order can no longer be changed'; end if;
    -- Batch B F10: another terminal holds a live claim (resumed it and
    -- has not finished). Block the re-save -- which is also the
    -- checkout re-save -- before payment, with a clear message.
    if not owner_access
      and order_row.claim_expires_at is not null
      and order_row.claim_expires_at > now()
      and order_row.claimed_by_device_id is not null
      and order_row.claimed_by_device_id is distinct from saver_device_id then
      raise exception 'This held order is in use on another terminal (%). Wait for it to finish, or ask a manager to check.',
        coalesce(order_row.claimed_by_name, 'another cashier');
    end if;
    select coalesce(jsonb_agg(line.value - 'unitCost' order by line.ordinality), '[]'::jsonb)
    into previous_audit_items
    from jsonb_array_elements(order_row.items) with ordinality as line(value, ordinality);
    requested_member_id := coalesce(requested_member_id, order_row.assigned_to_member_id, member_id_value);
    if requested_member_id is not null and not exists (
      select 1 from public.store_members member
      join public.store_member_branches member_branch
        on member_branch.member_id = member.id
        and member_branch.store_id = target_store_id
        and member_branch.branch_id = resolved_branch_id
      where member.id = requested_member_id and member.store_id = target_store_id
        and member.is_active and member.role in ('cashier', 'manager')
    ) then raise exception 'Assigned staff member is not active at this branch'; end if;
    if not owner_access and member_role_value = 'cashier'
      and requested_member_id is not null
      and requested_member_id <> member_id_value
      and requested_member_id is distinct from order_row.assigned_to_member_id then
      raise exception 'Cashiers can only assign orders to themselves';
    end if;
    if expected_version is null or expected_version <> order_row.version then
      if order_row.status = requested_status
        and order_row.items = normalized_items
        and order_row.customer_name is not distinct from nullif(btrim(coalesce(order_payload ->> 'customerName', '')), '')
        and order_row.table_reference is not distinct from nullif(btrim(coalesce(order_payload ->> 'tableReference', '')), '')
        and order_row.customer_reference is not distinct from nullif(btrim(coalesce(order_payload ->> 'customerReference', '')), '')
        and order_row.assigned_to_member_id is not distinct from requested_member_id
        and order_row.subtotal = round(payload_subtotal, 2)
        and order_row.discount = round(payload_discount, 2)
        and order_row.tax = round(payload_tax, 2)
        and order_row.total = round(payload_total, 2)
        and order_row.customer_id is not distinct from payload_customer_id
        and coalesce(order_row.price_tier, 'retail') = payload_price_tier
        and order_row.notes is not distinct from nullif(btrim(coalesce(order_payload ->> 'notes', '')), '') then
        return query select order_row.id, order_row.order_number, order_row.version, order_row.status;
        return;
      end if;
      raise exception 'Order changed on another terminal. Refresh before saving';
    end if;
    update public.open_orders set
      customer_name = nullif(btrim(coalesce(order_payload ->> 'customerName', '')), ''),
      table_reference = nullif(btrim(coalesce(order_payload ->> 'tableReference', '')), ''),
      customer_reference = nullif(btrim(coalesce(order_payload ->> 'customerReference', '')), ''),
      assigned_to_member_id = coalesce(requested_member_id, order_row.assigned_to_member_id),
      status = requested_status, version = version + 1, items = normalized_items,
      subtotal = round(payload_subtotal, 2), discount = round(payload_discount, 2),
      tax = round(payload_tax, 2), total = round(payload_total, 2),
      customer_id = payload_customer_id, price_tier = payload_price_tier,
      -- Holding the cart back releases the claim so another terminal can
      -- resume; a checkout re-save by the claimer renews it instead.
      claimed_by_device_id = case
        when coalesce((order_payload ->> 'releaseClaim')::boolean, false) then null
        else claimed_by_device_id end,
      claimed_by_member_id = case
        when coalesce((order_payload ->> 'releaseClaim')::boolean, false) then null
        else claimed_by_member_id end,
      claimed_by_name = case
        when coalesce((order_payload ->> 'releaseClaim')::boolean, false) then null
        else claimed_by_name end,
      claim_expires_at = case
        when coalesce((order_payload ->> 'releaseClaim')::boolean, false) then null
        when claimed_by_device_id is not null
          and claimed_by_device_id is not distinct from saver_device_id
          then now() + interval '15 minutes'
        else claim_expires_at end,
      notes = nullif(btrim(coalesce(order_payload ->> 'notes', '')), ''), updated_at = now()
    where id = target_order_id and store_id = target_store_id
    returning id, order_number, version, status into saved_id, saved_number, saved_version, saved_status;
    insert into public.open_order_events(store_id, order_id, branch_id, actor_user_id, actor_member_id, event_type, version, event_data)
    values (
      target_store_id, saved_id, resolved_branch_id, case when owner_access then auth.uid() else null end,
      member_id_value, 'updated', saved_version,
      jsonb_build_object(
        'before', jsonb_build_object(
          'status', order_row.status, 'total', order_row.total, 'items', previous_audit_items,
          'customerName', order_row.customer_name, 'tableReference', order_row.table_reference,
          'customerReference', order_row.customer_reference, 'assignedToMemberId', order_row.assigned_to_member_id,
          'notes', order_row.notes
        ),
        'after', jsonb_build_object(
          'status', saved_status, 'total', round(payload_total, 2), 'items', audit_items,
          'customerName', nullif(btrim(coalesce(order_payload ->> 'customerName', '')), ''),
          'tableReference', nullif(btrim(coalesce(order_payload ->> 'tableReference', '')), ''),
          'customerReference', nullif(btrim(coalesce(order_payload ->> 'customerReference', '')), ''),
          'assignedToMemberId', requested_member_id,
          'notes', nullif(btrim(coalesce(order_payload ->> 'notes', '')), '')
        )
      )
    );
  end if;

  return query select saved_id, saved_number, saved_version, saved_status;
end;
$$;
revoke all on function public.save_open_order(uuid, uuid, integer, jsonb, text) from public, anon, authenticated;
grant execute on function public.save_open_order(uuid, uuid, integer, jsonb, text) to anon, authenticated;

create or replace function public.cancel_open_order(
  target_store_id uuid,
  target_order_id uuid,
  expected_version integer,
  reason_value text,
  terminal_token text default null,
  target_local_id text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
-- Batch B (2026-12-23 audit F4-F8, F10).
declare order_row public.open_orders%rowtype; terminal_identity record; owner_access boolean := false; resolved_branch_id uuid; member_id_value uuid; cancelled_version integer;
begin
  if target_store_id is null or not app.store_has_module(target_store_id, 'open_orders') then raise exception 'Open orders are not enabled'; end if;
  if auth.uid() is not null and app.can_manage_store_staff(target_store_id) then
    owner_access := true;
  else
    select * into terminal_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
    if terminal_identity.device_id is null or terminal_identity.member_role <> 'manager' then raise exception 'A manager terminal is required to cancel an order'; end if;
    resolved_branch_id := terminal_identity.branch_id;
    member_id_value := terminal_identity.member_id;
  end if;
  if length(btrim(coalesce(reason_value, ''))) not between 1 and 500 then raise exception 'A cancellation reason is required'; end if;
  if target_order_id is null and nullif(btrim(target_local_id), '') is null then raise exception 'Order identity is required'; end if;
  select * into order_row from public.open_orders
  where store_id = target_store_id
    and ((target_order_id is not null and id = target_order_id)
      or (target_order_id is null and local_id = target_local_id))
  for update;
  if order_row.id is null then raise exception 'Active open order was not found'; end if;
  if not owner_access and order_row.branch_id <> resolved_branch_id then raise exception 'Order belongs to another branch'; end if;
  if order_row.status = 'cancelled' then return; end if;
  if order_row.status = 'completed' then raise exception 'Completed orders cannot be cancelled'; end if;
  if target_order_id is not null and (expected_version is null or expected_version <> order_row.version) then
    raise exception 'Order changed on another terminal. Refresh before cancelling';
  end if;
  update public.open_orders set status = 'cancelled', version = version + 1, updated_at = now(),
    claimed_by_device_id = null, claimed_by_member_id = null,
    claimed_by_name = null, claim_expires_at = null,
    cancelled_at = now(), cancelled_by_user_id = case when owner_access then auth.uid() else null end,
    cancelled_by_member_id = member_id_value, cancellation_reason = btrim(reason_value)
  where id = order_row.id and store_id = target_store_id
  returning version into cancelled_version;
  insert into public.open_order_events(store_id, order_id, branch_id, actor_user_id, actor_member_id, event_type, version, event_data)
  values (
    target_store_id, order_row.id, order_row.branch_id,
    case when owner_access then auth.uid() else null end, member_id_value,
    'cancelled', cancelled_version, jsonb_build_object('reason', btrim(reason_value), 'orderNumber', order_row.order_number)
  );
end;
$$;
revoke all on function public.cancel_open_order(uuid, uuid, integer, text, text, text) from public, anon, authenticated;
grant execute on function public.cancel_open_order(uuid, uuid, integer, text, text, text) to anon, authenticated;

create or replace function public.record_offline_transaction(transaction_payload jsonb, terminal_token text default null)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
-- Batch B (2026-12-23 audit F4-F8, F10).
declare
  target_store_id uuid := nullif(transaction_payload ->> 'storeId', '')::uuid;
  order_id uuid;
  order_row public.open_orders%rowtype;
  terminal_identity record;
  checkout_member_id uuid;
  completed_version integer;
  canonical_order_items jsonb;
  canonical_sale_items jsonb;
  saved_transaction_id uuid;
  local_transaction_id text := nullif(transaction_payload ->> 'localId', '');
begin
  if target_store_id is null then raise exception 'Transaction payload is missing storeId'; end if;
  if nullif(transaction_payload ->> 'openOrderId', '') is null then
    return public.record_offline_transaction_open_order_base(transaction_payload - 'openOrderId', terminal_token);
  end if;
  if transaction_payload ->> 'openOrderId' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Open order id is invalid';
  end if;
  if not app.store_has_module(target_store_id, 'open_orders') then raise exception 'Open orders are not enabled for this shop'; end if;
  order_id := (transaction_payload ->> 'openOrderId')::uuid;
  select * into order_row from public.open_orders
  where id = order_id and store_id = target_store_id for update;
  if order_row.id is null then raise exception 'Open order was not found for this shop'; end if;

  if auth.uid() is not null and app.can_manage_store_staff(target_store_id) then
    if nullif(transaction_payload ->> 'branchId', '')::uuid is distinct from order_row.branch_id then
      raise exception 'Sale and held order must use the same branch';
    end if;
  else
    select * into terminal_identity from app.cashier_terminal_identity(target_store_id, terminal_token);
    if terminal_identity.device_id is null or terminal_identity.branch_id <> order_row.branch_id then
      raise exception 'This terminal cannot check out an order from another branch';
    end if;
    checkout_member_id := terminal_identity.member_id;
  end if;

  if order_row.status in ('completed', 'cancelled') then
    if order_row.status <> 'completed' or order_row.checkout_local_id is distinct from local_transaction_id then
      -- Batch B F10: two terminals checked out the same held order (the
      -- claim prevents this online; offline both can still take cash).
      -- The money was already taken, so record this as a normal sale
      -- flagged duplicate-held for owner review instead of rejecting it
      -- into a dead letter. Stock/tax/pricing still validate in the
      -- chain below; only the held-order linkage is dropped.
      saved_transaction_id := public.record_offline_transaction_open_order_base(
        transaction_payload - 'openOrderId', terminal_token);
      if saved_transaction_id is null then
        raise exception 'Checkout did not create a transaction';
      end if;
      if not exists (
        select 1 from public.transactions transaction_row
        where transaction_row.id = saved_transaction_id
          and transaction_row.metadata ->> 'duplicateHeldCheckout' = 'true'
      ) then
        update public.transactions transaction_row
        set metadata = coalesce(transaction_row.metadata, '{}'::jsonb)
          || jsonb_build_object(
            'duplicateHeldCheckout', true,
            'duplicateHeldOrderId', order_row.id,
            'duplicateHeldOrderNumber', order_row.order_number,
            'duplicateHeldOrderStatus', order_row.status)
        where transaction_row.id = saved_transaction_id;
        insert into public.open_order_events(
          store_id, order_id, branch_id, actor_user_id, actor_member_id,
          event_type, version, event_data)
        values (
          target_store_id, order_row.id, order_row.branch_id,
          case when auth.uid() is not null and app.can_manage_store_staff(target_store_id)
            then auth.uid() else null end,
          checkout_member_id, 'updated', order_row.version,
          jsonb_build_object(
            'duplicateCheckout', true,
            'transactionId', saved_transaction_id,
            'transactionLocalId', local_transaction_id));
        perform app.log_pos_audit(
          target_store_id, order_row.branch_id, 'duplicate_held_checkout',
          'open_order', order_row.id, order_row.order_number, null,
          jsonb_build_object(
            'transactionId', saved_transaction_id,
            'heldOrderStatus', order_row.status,
            'checkoutMemberId', checkout_member_id));
      end if;
      return saved_transaction_id;
    end if;
  else
    select coalesce(jsonb_agg(jsonb_build_object(
      'lineId', item.value ->> 'lineId', 'productId', item.value ->> 'productId',
      'variantId', nullif(item.value ->> 'variantId', ''), 'quantity', (item.value ->> 'quantity')::numeric,
      'unitPrice', (item.value ->> 'unitPrice')::numeric,
      'unitType', coalesce(item.value ->> 'unitType', 'base'),
      'packSize', nullif(item.value ->> 'packSize', '')::numeric
    ) order by item.value ->> 'lineId'), '[]'::jsonb)
    into canonical_order_items from jsonb_array_elements(order_row.items) item(value);
    select coalesce(jsonb_agg(jsonb_build_object(
      'lineId', item.value ->> 'lineId', 'productId', item.value ->> 'productId',
      'variantId', nullif(item.value ->> 'variantId', ''), 'quantity', (item.value ->> 'quantity')::numeric,
      'unitPrice', (item.value ->> 'unitPrice')::numeric,
      'unitType', coalesce(item.value ->> 'unitType', 'base'),
      'packSize', nullif(item.value ->> 'packSize', '')::numeric
    ) order by item.value ->> 'lineId'), '[]'::jsonb)
    into canonical_sale_items from jsonb_array_elements(coalesce(transaction_payload -> 'items', '[]'::jsonb)) item(value);
    if canonical_order_items <> canonical_sale_items
      or round(order_row.discount, 2) <> round(coalesce((transaction_payload #>> '{totals,discount}')::numeric, 0), 2)
      or round(order_row.total, 2) <> round(coalesce((transaction_payload #>> '{totals,total}')::numeric, 0), 2) then
      raise exception 'The checkout cart changed from the held order. Save or reload it before payment';
    end if;
  end if;

  saved_transaction_id := public.record_offline_transaction_open_order_base(transaction_payload - 'openOrderId', terminal_token);
  if saved_transaction_id is null then raise exception 'Checkout did not create a transaction'; end if;
  update public.open_orders set status = 'completed', transaction_id = saved_transaction_id,
    checkout_local_id = local_transaction_id, version = version + 1, updated_at = now(),
    claimed_by_device_id = null, claimed_by_member_id = null,
    claimed_by_name = null, claim_expires_at = null
  where id = order_id and store_id = target_store_id and status <> 'completed'
  returning version into completed_version;
  if completed_version is not null then
    insert into public.open_order_events(store_id, order_id, branch_id, actor_user_id, actor_member_id, event_type, version, event_data)
    values (
      target_store_id, order_id, order_row.branch_id,
      case when auth.uid() is not null and app.can_manage_store_staff(target_store_id) then auth.uid() else null end,
      checkout_member_id, 'completed', completed_version,
      jsonb_build_object('transactionId', saved_transaction_id, 'transactionLocalId', local_transaction_id)
    );
  end if;
  return saved_transaction_id;
end;
$$;
revoke all on function public.record_offline_transaction(jsonb, text) from public, anon, authenticated;
grant execute on function public.record_offline_transaction(jsonb, text) to anon, authenticated;

-- ------------------------------------------------- F4/F6 sale chain
create or replace function public.record_offline_transaction_base(
  transaction_payload jsonb,
  terminal_token text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
-- Batch B (2026-12-23 audit F4-F8, F10).
declare
  target_store_id uuid;
  inserted_transaction_id uuid;
  existing_store_id uuid;
  line_item jsonb;
  payment_item jsonb;
  line_quantity numeric;
  line_unit_price numeric;
  line_unit_cost numeric;
  target_product_id uuid;
  target_variant_id uuid;
  target_counter_id uuid;
  next_stock numeric;
  product_counter_id uuid;
  product_unit_price numeric;
  product_unit_cost numeric;
  product_name_value text;
  product_sku_value text;
  variant_price_delta numeric;
  variant_sku_value text;
  stated_subtotal numeric;
  stated_discount numeric;
  stated_tax numeric;
  stated_total numeric;
  stated_rounding_adjustment numeric;
  derived_rounding_adjustment numeric;
  computed_subtotal numeric := 0;
  payment_total numeric := 0;
  item_count integer := 0;
  -- U4b wholesale/pack/variant pricing
  sale_customer_id uuid;
  sale_price_tier text;
  wholesale_allowed boolean := false;
  customer_override_price numeric;
  product_wholesale_price numeric;
  product_pack_size numeric;
  product_pack_price numeric;
  variant_absolute_price numeric;
  variant_wholesale_price numeric;
  line_unit_type text;
  line_base_quantity numeric;
  terminal_role text;
  configured_branch uuid;
  -- Batch B F4: queued snapshot honouring within policy.
  sale_created_at timestamptz;
  queued_snapshot boolean := false;
  wholesale_gate_variance boolean := false;
  price_variance jsonb := '[]'::jsonb;
  stated_unit_price numeric;
  resolved_unit_price numeric;
  product_is_active boolean;
  variant_is_active boolean;
  effective_pack_size numeric;
  pack_config_variance boolean;
begin
  target_store_id := nullif(transaction_payload ->> 'storeId', '')::uuid;

  if target_store_id is null or nullif(btrim(coalesce(transaction_payload ->> 'localId', '')), '') is null then
    raise exception 'Transaction payload is missing storeId or localId';
  end if;

  if not app.can_access_store(target_store_id)
    and not app.can_use_cashier_terminal(target_store_id, terminal_token) then
    raise exception 'Store access denied';
  end if;

  if terminal_token is not null and btrim(terminal_token) <> '' then
    update public.cashier_terminal_sessions
    set last_used_at = now()
    where store_id = target_store_id
      and token_hash = encode(extensions.digest(terminal_token, 'sha256'), 'hex')
      and revoked_at is null;
  end if;

  select id, store_id
  into inserted_transaction_id, existing_store_id
  from public.transactions
  where store_id = target_store_id
    and local_id = transaction_payload ->> 'localId';

  if found then
    return inserted_transaction_id;
  end if;

  if jsonb_typeof(coalesce(transaction_payload -> 'items', 'null'::jsonb)) <> 'array'
    or jsonb_array_length(coalesce(transaction_payload -> 'items', '[]'::jsonb)) = 0 then
    raise exception 'A completed transaction must contain at least one item';
  end if;

  if jsonb_typeof(coalesce(transaction_payload -> 'payments', 'null'::jsonb)) <> 'array'
    or jsonb_array_length(coalesce(transaction_payload -> 'payments', '[]'::jsonb)) = 0 then
    raise exception 'A completed transaction must contain a payment';
  end if;

  -- U4b: wholesale prices are honoured only for a wholesale-tier
  -- customer, a manager terminal, or when the shop leaves wholesale open
  -- (stores.wholesale_open, default true for walk-in wholesale trade).
  sale_created_at := coalesce(nullif(transaction_payload ->> 'createdAt', '')::timestamptz, now());
  -- Same window the clock-clamp trigger accepts as a genuine device time:
  -- a queued sale older than 7 days (or >15m in the future) is not a
  -- trustworthy snapshot and keeps today's strict repricing.
  queued_snapshot := sale_created_at between now() - interval '7 days'
    and now() + interval '15 minutes';
  sale_price_tier := coalesce(transaction_payload ->> 'priceTier', 'retail');
  if sale_price_tier = 'wholesale' then
    if coalesce(transaction_payload ->> 'customerId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      sale_customer_id := (transaction_payload ->> 'customerId')::uuid;
    end if;
    select identity_row.member_role into terminal_role
    from app.cashier_terminal_identity(target_store_id, terminal_token) identity_row;
    wholesale_allowed := terminal_role = 'manager'
      or coalesce((select store_row.wholesale_open from public.stores store_row
                   where store_row.id = target_store_id), true)
      or exists (select 1 from public.customers customer_row
                 where customer_row.id = sale_customer_id
                   and customer_row.store_id = target_store_id
                   and customer_row.price_tier = 'wholesale');
    if not wholesale_allowed then
      if queued_snapshot then
        -- Batch B F4: wholesale was open / the customer was wholesale-tier
        -- when this sale was queued; the gate changed while offline. The
        -- prices below still resolve from the catalog wholesale fields
        -- (never from the payload alone) and the variance is flagged in
        -- metadata + audit for owner review instead of dead-lettering
        -- money already taken.
        wholesale_gate_variance := true;
      else
        raise exception 'Wholesale pricing is not allowed for this sale';
      end if;
    end if;
  elsif coalesce(transaction_payload ->> 'customerId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    sale_customer_id := (transaction_payload ->> 'customerId')::uuid;
  end if;
  if nullif(current_setting('app.nexamint_branch_id', true), '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    configured_branch := nullif(current_setting('app.nexamint_branch_id', true), '')::uuid;
  end if;

  stated_subtotal := coalesce(nullif(transaction_payload #>> '{totals,subtotal}', '')::numeric, 0);
  stated_discount := coalesce(nullif(transaction_payload #>> '{totals,discount}', '')::numeric, 0);
  stated_tax := coalesce(nullif(transaction_payload #>> '{totals,tax}', '')::numeric, 0);
  stated_total := coalesce(nullif(transaction_payload #>> '{totals,total}', '')::numeric, 0);
  -- Whole-kyat rounding: the adjustment is derived on the server from the
  -- stated totals, never trusted from the client. A client-supplied
  -- roundingAdjustment is only checked for consistency (see below); legacy
  -- payloads that predate the field simply omit it.
  stated_rounding_adjustment := nullif(transaction_payload #>> '{totals,roundingAdjustment}', '')::numeric;
  derived_rounding_adjustment := round(
    stated_total - (stated_subtotal - stated_discount + stated_tax), 2
  );

  if stated_subtotal < 0 or stated_discount < 0 or stated_tax < 0 or stated_total < 0 then
    raise exception 'Transaction totals cannot be negative';
  end if;

  insert into public.transactions (
    store_id,
    local_id,
    transaction_number,
    status,
    subtotal,
    discount,
    tax,
    total,
    rounding_adjustment,
    metadata,
    created_at
  )
  values (
    target_store_id,
    transaction_payload ->> 'localId',
    coalesce(nullif(btrim(transaction_payload ->> 'transactionNumber'), ''), 'POS-' || (transaction_payload ->> 'localId')),
    'completed',
    stated_subtotal,
    stated_discount,
    stated_tax,
    stated_total,
    derived_rounding_adjustment,
    jsonb_build_object(
      'storeName', transaction_payload ->> 'storeName',
      'cashierName', transaction_payload ->> 'cashierName',
      'source', 'offline_queue',
      'roundingAdjustment', derived_rounding_adjustment
    ),
    coalesce((transaction_payload ->> 'createdAt')::timestamptz, now())
  )
  on conflict (store_id, local_id) do nothing
  returning id into inserted_transaction_id;

  if inserted_transaction_id is null then
    select id into inserted_transaction_id
    from public.transactions
    where store_id = target_store_id
      and local_id = transaction_payload ->> 'localId';
    return inserted_transaction_id;
  end if;

  -- S1 (s1_sorted_sale_lines): process lines in a deterministic lock order
  -- (product_id, then variant_id, then payload order; manual lines last) so
  -- two terminals selling the same products in opposite cart order cannot
  -- deadlock on product / variant / branch-inventory row locks. Money math
  -- is order-independent; only transaction_items insertion order changes.
  for line_item in
    select line_entry.value
    from jsonb_array_elements(transaction_payload -> 'items')
      with ordinality as line_entry(value, ordinality)
    order by
      case
        when line_entry.value ->> 'productId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then (line_entry.value ->> 'productId')::uuid
      end nulls last,
      case
        when line_entry.value ->> 'variantId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then (line_entry.value ->> 'variantId')::uuid
      end nulls last,
      line_entry.ordinality
  loop
    pack_config_variance := false;
    effective_pack_size := null;
    product_is_active := null;
    variant_is_active := null;
    variant_price_delta := null;
    variant_sku_value := null;
    variant_absolute_price := null;
    variant_wholesale_price := null;
    customer_override_price := null;
    line_unit_type := coalesce(line_item ->> 'unitType', 'base');
    line_quantity := coalesce(nullif(line_item ->> 'quantity', '')::numeric, 0);
    line_unit_price := coalesce(nullif(line_item ->> 'unitPrice', '')::numeric, 0);
    line_unit_cost := coalesce(nullif(line_item ->> 'unitCost', '')::numeric, 0);
    target_product_id := case
      when line_item ->> 'productId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then (line_item ->> 'productId')::uuid
      else null
    end;
    target_variant_id := case
      when line_item ->> 'variantId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then (line_item ->> 'variantId')::uuid
      else null
    end;
    target_counter_id := case
      when line_item ->> 'counterId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then (line_item ->> 'counterId')::uuid
      else null
    end;

    if line_quantity <= 0 then
      raise exception 'Transaction line quantity must be greater than zero';
    end if;

    if target_product_id is not null then
      select product_row.wholesale_price, product_row.pack_size, product_row.pack_price
      into product_wholesale_price, product_pack_size, product_pack_price
      from public.products product_row
      where product_row.id = target_product_id and product_row.store_id = target_store_id;
      if line_unit_type = 'pack' then
        -- Batch B F4: the pack the customer took is the queued packSize;
        -- a pack edit/removal while offline must not poison the sale.
        effective_pack_size := coalesce(
          nullif(line_item ->> 'packSize', '')::numeric, product_pack_size);
        if coalesce(effective_pack_size, 0) <= 1
          or effective_pack_size > 100000 then
          raise exception 'Pack selling is not configured for this product';
        end if;
        pack_config_variance := product_pack_price is null
          or product_pack_size is distinct from effective_pack_size;
        line_base_quantity := line_quantity * effective_pack_size;
      else
        line_base_quantity := line_quantity;
      end if;
      update public.products
      set
        stock = stock - line_base_quantity,
        updated_at = now()
      where id = target_product_id
        and store_id = target_store_id
        and stock >= line_base_quantity
      returning stock, counter_id, price, cost, name, sku, is_active
      into next_stock, product_counter_id, product_unit_price, product_unit_cost, product_name_value, product_sku_value, product_is_active;

      if next_stock is null then
        raise exception 'Product was not found or does not have enough stock';
      end if;

      if target_variant_id is not null then
        update public.product_variants
        set stock = stock - line_base_quantity
        where id = target_variant_id
          and product_id = target_product_id
          and store_id = target_store_id
          and stock >= line_base_quantity
        returning price_delta, sku, price, wholesale_price, is_active
        into variant_price_delta, variant_sku_value, variant_absolute_price, variant_wholesale_price, variant_is_active;

        if not found then
          raise exception 'Variant was not found or does not have enough stock';
        end if;
        if configured_branch is not null then
          update public.branch_variant_inventory inventory_row
          set quantity = inventory_row.quantity - line_base_quantity,
              updated_at = now()
          where inventory_row.branch_id = configured_branch
            and inventory_row.variant_id = target_variant_id
            and inventory_row.quantity >= line_base_quantity;
          if not found then
            raise exception 'Variant does not have enough stock at this branch';
          end if;
        end if;
      end if;

      -- A product sale always inherits its product counter; a payload cannot move it across departments.
      target_counter_id := product_counter_id;
      if sale_customer_id is not null and line_unit_type <> 'pack' then
        select override_row.price into customer_override_price
        from public.customer_product_prices override_row
        where override_row.store_id = target_store_id
          and override_row.customer_id = sale_customer_id
          and override_row.product_id = target_product_id;
      end if;
      resolved_unit_price := case
        when line_unit_type = 'pack' then product_pack_price
        when customer_override_price is not null then customer_override_price
        when sale_price_tier = 'wholesale' and variant_wholesale_price is not null then variant_wholesale_price
        when sale_price_tier = 'wholesale' and product_wholesale_price is not null then product_wholesale_price
        when variant_absolute_price is not null then variant_absolute_price
        else product_unit_price + coalesce(variant_price_delta, 0)
      end;
      -- Batch B F4 policy: honour the queued snapshot price when it is
      -- within 30% (or 100 Ks) of the price the catalog resolves now --
      -- the customer already paid the snapshot, and every honoured
      -- variance is flagged in metadata + audit, never silent. Outside
      -- the band the sale stops with a manager-review error instead of
      -- a totals mismatch nobody can act on. A removed pack price
      -- resolves to null: the snapshot is then checked against the
      -- retail value of the pack contents.
      stated_unit_price := nullif(line_item ->> 'unitPrice', '')::numeric;
      if resolved_unit_price is null then
        resolved_unit_price := product_unit_price * coalesce(effective_pack_size, 1);
      end if;
      if stated_unit_price is not null
        and abs(stated_unit_price - resolved_unit_price) > 0.005 then
        if queued_snapshot and stated_unit_price >= 0
          and abs(stated_unit_price - resolved_unit_price)
            <= greatest(0.3 * resolved_unit_price, 100) then
          line_unit_price := stated_unit_price;
          price_variance := price_variance || jsonb_build_array(jsonb_build_object(
            'productId', target_product_id,
            'productName', product_name_value,
            'statedPrice', stated_unit_price,
            'currentPrice', resolved_unit_price,
            'quantity', line_quantity,
            'reason', 'price_changed_while_queued'));
        else
          raise exception 'Queued price changed too much for %: manager review required before this sale can sync',
            coalesce(product_name_value, 'product');
        end if;
      else
        line_unit_price := resolved_unit_price;
      end if;
      if product_is_active is false or variant_is_active is false
        or pack_config_variance then
        price_variance := price_variance || jsonb_build_array(jsonb_build_object(
          'productId', target_product_id,
          'productName', product_name_value,
          'statedPrice', stated_unit_price,
          'currentPrice', resolved_unit_price,
          'quantity', line_quantity,
          'reason', case
            when pack_config_variance then 'pack_config_changed_while_queued'
            else 'retired_while_queued' end));
      end if;
      line_unit_cost := case when line_unit_type = 'pack'
        then product_unit_cost * effective_pack_size else product_unit_cost end;

      insert into public.inventory_movements (
        store_id,
        product_id,
        variant_id,
        movement_type,
        quantity_change,
        quantity_after,
        reason
      )
      values (
        target_store_id,
        target_product_id,
        target_variant_id,
        'sale',
        -line_base_quantity,
        next_stock,
        'POS sale sync'
      );
    else
      if line_unit_price < 0 or line_unit_cost < 0 then
        raise exception 'Manual item prices cannot be negative';
      end if;

      if target_counter_id is not null and not exists (
        select 1 from public.counters
        where id = target_counter_id and store_id = target_store_id and is_active = true
      ) then
        raise exception 'Transaction counter does not belong to this store';
      end if;
    end if;

    insert into public.transaction_items (
      store_id,
      transaction_id,
      product_id,
      variant_id,
      counter_id,
      product_name,
      sku,
      unit_price,
      unit_cost,
      quantity,
      line_total,
      line_cost,
      gross_profit,
      batch_number,
      serial_number,
      warranty_months,
      unit_type,
      pack_size
    )
    values (
      target_store_id,
      inserted_transaction_id,
      target_product_id,
      target_variant_id,
      target_counter_id,
      case
        when target_product_id is not null then product_name_value
        else coalesce(nullif(btrim(line_item ->> 'productName'), ''), 'Item')
      end,
      case
        when target_product_id is not null then coalesce(variant_sku_value, product_sku_value)
        else line_item ->> 'sku'
      end,
      line_unit_price,
      line_unit_cost,
      line_quantity,
      line_unit_price * line_quantity,
      line_unit_cost * line_quantity,
      (line_unit_price * line_quantity) - (line_unit_cost * line_quantity),
      line_item ->> 'batchNumber',
      line_item ->> 'serialNumber',
      nullif(line_item ->> 'warrantyMonths', '')::integer,
      line_unit_type,
      case when line_unit_type = 'pack' then effective_pack_size end
    );

    computed_subtotal := computed_subtotal + (line_unit_price * line_quantity);
    item_count := item_count + 1;
  end loop;

  -- Accept exactly two total identities, nothing in between:
  --   legacy:  total = computed subtotal - discount + tax (may be fractional,
  --            sent by frontends that predate whole-kyat rounding)
  --   rounded: total is a whole number of kyat equal to the nearest kyat of
  --            stated subtotal - discount + tax. The stated subtotal is used
  --            for the rounding target because it is the value the terminal
  --            rounded, and it is already pinned to the server-computed
  --            subtotal within 0.01 above, so this grants no extra slack
  --            beyond that existing tolerance at a .5 boundary.
  if item_count = 0
    or abs(stated_subtotal - computed_subtotal) > 0.01
    or stated_discount > computed_subtotal
    or not (
      abs(stated_total - (computed_subtotal - stated_discount + stated_tax)) <= 0.01
      or (
        stated_total = round(stated_total, 0)
        and abs(stated_total - round(stated_subtotal - stated_discount + stated_tax, 0)) <= 0.01
      )
    ) then
    raise exception 'Transaction totals do not match its items';
  end if;

  if stated_rounding_adjustment is not null
    and (
      abs(stated_rounding_adjustment) > 0.501
      or abs(
        (stated_subtotal - stated_discount + stated_tax + stated_rounding_adjustment)
        - stated_total
      ) > 0.01
    ) then
    raise exception 'Transaction rounding adjustment does not match its totals';
  end if;

  if jsonb_array_length(price_variance) > 0 or wholesale_gate_variance then
    update public.transactions transaction_row
    set metadata = coalesce(transaction_row.metadata, '{}'::jsonb)
      || jsonb_build_object(
        'priceVariance', price_variance,
        'wholesaleGateVariance', wholesale_gate_variance)
    where transaction_row.id = inserted_transaction_id;
  end if;

  for payment_item in select * from jsonb_array_elements(transaction_payload -> 'payments')
  loop
    if coalesce(nullif(payment_item ->> 'amount', '')::numeric, -1) < 0 then
      raise exception 'Payment amount cannot be negative';
    end if;

    payment_total := payment_total + coalesce(nullif(payment_item ->> 'amount', '')::numeric, 0);

    insert into public.payments (
      store_id,
      transaction_id,
      method,
      amount,
      reference,
      status,
      metadata,
      paid_at
    )
    values (
      target_store_id,
      inserted_transaction_id,
      coalesce(payment_item ->> 'method', 'cash'),
      coalesce(nullif(payment_item ->> 'amount', '')::numeric, 0),
      payment_item ->> 'reference',
      'completed',
      jsonb_strip_nulls(jsonb_build_object(
        'receivedAmount', payment_item ->> 'receivedAmount',
        'changeAmount', payment_item ->> 'changeAmount'
      )),
      coalesce((transaction_payload ->> 'createdAt')::timestamptz, now())
    );
  end loop;

  if abs(payment_total - stated_total) > 0.01 then
    raise exception 'Payment total does not match the transaction total';
  end if;

  insert into public.offline_sync_events (
    store_id,
    local_id,
    event_type,
    payload,
    sync_status,
    processed_at
  )
  values (
    target_store_id,
    transaction_payload ->> 'localId',
    'transaction.completed',
    transaction_payload,
    'processed',
    now()
  )
  on conflict (store_id, local_id) do update
  set
    payload = excluded.payload,
    sync_status = excluded.sync_status,
    processed_at = excluded.processed_at,
    error_message = null;

  return inserted_transaction_id;
end;
$$;
revoke all on function public.record_offline_transaction_base(jsonb, text) from public, anon, authenticated;

create or replace function public.record_offline_transaction_branch_unscoped(
  transaction_payload jsonb,
  terminal_token text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
-- Batch B (2026-12-23 audit F4-F8, F10).
declare
  target_store_id uuid;
  payload_local_id text;
  existing_transaction_id uuid;
  verified_device_id uuid;
  verified_member_id uuid;
  verified_member_name text;
  verified_member_role text;
  verified_branch_id uuid;
  target_shift_id uuid;
  stated_discount numeric(14, 2);
  configured_tax_rate numeric(6, 4);
  recorded_subtotal numeric(14, 2);
  recorded_discount numeric(14, 2);
  recorded_tax numeric(14, 2);
  recorded_total numeric(14, 2);
  trusted_tax numeric(14, 2);
  trusted_total numeric(14, 2);
  trusted_rounded_total numeric(14, 2);
  recorded_rounding_adjustment numeric(14, 2);
  inserted_transaction_id uuid;
  discount_approval_id uuid;
  discount_approval_manager_id uuid;
  discount_approval_manager_name text;
  shift_status_value text;
  shift_closed_at_value timestamptz;
  is_late_shift_sync boolean := false;
  -- U3 expiry guard / FEFO
  sale_business_date date;
  expired_policy text;
  expiry_override_ids uuid[];
  expiry_overridden boolean := false;
  expiry_overridden_ids uuid[] := array[]::uuid[];
  tax_variance jsonb;
  price_variance_value jsonb;
  guard_row record;
  lot_row record;
  remaining_to_deplete numeric;
  -- U4a khaata credit tender
  credit_amount numeric := 0;
  credit_customer_id uuid;
  credit_customer_row public.customers%rowtype;
begin
  target_store_id := nullif(transaction_payload ->> 'storeId', '')::uuid;
  payload_local_id := nullif(btrim(coalesce(transaction_payload ->> 'localId', '')), '');

  if target_store_id is null then
    raise exception 'Transaction payload is missing storeId';
  end if;

  if terminal_token is null or btrim(terminal_token) = '' then
    raise exception 'Sales must be completed from a registered cashier terminal with an open cash shift';
  end if;

  select identity_row.device_id, identity_row.member_id, identity_row.member_name, identity_row.member_role, identity_row.branch_id
  into verified_device_id, verified_member_id, verified_member_name, verified_member_role, verified_branch_id
  from app.cashier_terminal_identity(target_store_id, terminal_token) identity_row;

  if verified_member_id is null then
    raise exception 'Cashier terminal session is invalid, expired, or does not belong to this shop';
  end if;

  -- Preserve idempotency after a shift has closed: an already-synced receipt
  -- returns its existing transaction instead of trying to write a duplicate.
  if payload_local_id is not null then
    select transaction_row.id
    into existing_transaction_id
    from public.transactions transaction_row
    where transaction_row.store_id = target_store_id
      and transaction_row.local_id = payload_local_id;

    if existing_transaction_id is not null then
      return existing_transaction_id;
    end if;
  end if;

  -- U4a khaata: a credit tender posts to the customer's ledger in this
  -- same transaction. Lock the customer row so two terminals cannot both
  -- spend the last of the limit; an offline sale that exceeds the limit
  -- by sync time is rejected with a clear error (dead-letter), never
  -- silently converted to cash.
  select coalesce(sum(coalesce(nullif(payment_entry ->> 'amount', '')::numeric, 0)), 0)
  into credit_amount
  from jsonb_array_elements(coalesce(transaction_payload -> 'payments', '[]'::jsonb)) as payment_entry
  where payment_entry ->> 'method' = 'credit';
  if credit_amount > 0 then
    if coalesce(transaction_payload ->> 'customerId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Credit sale needs a customer on the khaata';
    end if;
    credit_customer_id := (transaction_payload ->> 'customerId')::uuid;
    select * into credit_customer_row
    from public.customers customer_row
    where customer_row.id = credit_customer_id
      and customer_row.store_id = target_store_id
    for update;
    if credit_customer_row.id is null or not credit_customer_row.is_active then
      raise exception 'Credit customer was not found in this shop';
    end if;
    if not credit_customer_row.credit_enabled then
      raise exception 'Credit is not enabled for this customer';
    end if;
    if credit_customer_row.credit_balance + credit_amount > credit_customer_row.credit_limit + 0.005 then
      raise exception 'Credit limit exceeded for this customer';
    end if;
  end if;

  stated_discount := coalesce(nullif(transaction_payload #>> '{totals,discount}', '')::numeric, 0);
  if stated_discount < 0 then
    raise exception 'Transaction discount cannot be negative';
  end if;
  if verified_member_role <> 'manager' and stated_discount > 0 then
    -- U2 manager-PIN-in-place: a single-use approval minted by
    -- approve_terminal_discount for this store/terminal/cashier, covering
    -- at least this discount. The sale must have been created inside the
    -- approval window, so an offline sale queued in time still settles
    -- when it syncs late; the token is consumed below in this transaction.
    select approval_row.id, approval_row.manager_member_id, manager_row.name
    into discount_approval_id, discount_approval_manager_id, discount_approval_manager_name
    from public.discount_approvals approval_row
    join public.store_members manager_row
      on manager_row.id = approval_row.manager_member_id
    where approval_row.store_id = target_store_id
      and approval_row.device_id = verified_device_id
      and approval_row.cashier_member_id = verified_member_id
      and approval_row.token_hash = encode(
        extensions.digest(coalesce(transaction_payload ->> 'discountApprovalToken', ''), 'sha256'), 'hex')
      and approval_row.max_discount >= stated_discount
      and approval_row.used_at is null
      and coalesce(nullif(transaction_payload ->> 'createdAt', '')::timestamptz, now())
        between approval_row.created_at - interval '2 minutes' and approval_row.expires_at
    for update of approval_row;
    if discount_approval_id is null then
      raise exception 'Only a manager can approve a cashier discount';
    end if;
  end if;

  if coalesce(transaction_payload ->> 'cashShiftId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'An open cash shift is required before a cashier can complete a sale';
  end if;
  target_shift_id := (transaction_payload ->> 'cashShiftId')::uuid;

  -- S1 late-sync recovery: lock the shift row (close_cash_shift takes the
  -- same row lock) so a sale racing a shift close is serialized with it:
  -- either the sale lands first and the close's expected cash includes it,
  -- or the close lands first and the sale is accepted below as a flagged
  -- late sync. A queued offline sale whose shift has since closed (same
  -- store, terminal and cashier) is therefore recorded on its original
  -- shift instead of being rejected forever. The closed shift row itself
  -- is never mutated: expected_cash / counted_cash / variance stay exactly
  -- as counted at close, and the transaction carries late_shift_sync plus
  -- metadata so the owner can reconcile the difference. A shift belonging
  -- to another cashier, terminal or shop is still rejected with the same
  -- message as before. Idempotency dedupe above still runs first, so a
  -- retry of an already-recorded sale returns it regardless of shift state.
  select shift_row.status, shift_row.closed_at
  into shift_status_value, shift_closed_at_value
  from public.cash_shifts shift_row
  where shift_row.id = target_shift_id
    and shift_row.store_id = target_store_id
    and shift_row.device_id = verified_device_id
    and shift_row.member_id = verified_member_id
  for update;

  if shift_status_value is null then
    raise exception 'Cash shift is not open for this cashier and terminal';
  end if;

  is_late_shift_sync := shift_status_value = 'closed';

  select store.tax_rate
  into configured_tax_rate
  from public.stores store
  where store.id = target_store_id;

  if configured_tax_rate is null then
    raise exception 'Store checkout settings were not found';
  end if;


  -- U3 expiry guard: expired-lot units are not sellable. Untracked stock
  -- (received before lot tracking) and fresh lots always sell; only a
  -- product whose remaining units are all expired blocks, unless the shop
  -- policy is manager_override, the seller is a manager, and the payload
  -- names the product as explicitly overridden.
  sale_business_date := (coalesce(nullif(transaction_payload ->> 'createdAt', '')::timestamptz, now())
    at time zone 'Asia/Yangon')::date;
  select store_row.expired_sale_policy into expired_policy
  from public.stores store_row where store_row.id = target_store_id;
  select coalesce(array_agg(value::uuid), array[]::uuid[]) into expiry_override_ids
  from jsonb_array_elements_text(coalesce(transaction_payload -> 'expiryOverrideProductIds', '[]'::jsonb)) as value
  where value ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  for guard_row in
    select item.product_id,
      sum(item.quantity) as requested,
      coalesce((select inventory.quantity from public.branch_inventory inventory
        where inventory.branch_id = verified_branch_id
          and inventory.product_id = item.product_id), 0) as branch_stock,
      coalesce((select sum(lot.quantity) from public.stock_items lot
        where lot.store_id = target_store_id and lot.product_id = item.product_id
          and lot.branch_id = verified_branch_id
          and lot.quantity > 0 and lot.expiry_date is not null
          and lot.expiry_date < sale_business_date), 0) as expired_qty,
      coalesce((select sum(lot.quantity) from public.stock_items lot
        where lot.store_id = target_store_id and lot.product_id = item.product_id
          and lot.branch_id = verified_branch_id
          and lot.quantity > 0
          and (lot.expiry_date is null or lot.expiry_date >= sale_business_date)), 0) as fresh_lot_qty,
      coalesce((select sum(lot.quantity) from public.stock_items lot
        where lot.store_id = target_store_id and lot.product_id = item.product_id
          and lot.branch_id = verified_branch_id
          and lot.quantity > 0), 0) as lot_qty,
      (select product_row.name from public.products product_row
        where product_row.id = item.product_id) as product_name
    from (
      select (entry ->> 'productId')::uuid as product_id,
        sum(coalesce(nullif(entry ->> 'quantity', '')::numeric, 0) * case when entry ->> 'unitType' = 'pack' then coalesce(nullif(entry ->> 'packSize', '')::numeric, 1) else 1 end) as quantity
      from jsonb_array_elements(coalesce(transaction_payload -> 'items', '[]'::jsonb)) as entry
      where (entry ->> 'productId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      group by 1
    ) item
    group by item.product_id
  loop
    if guard_row.expired_qty > 0
      and guard_row.requested > greatest(guard_row.branch_stock - guard_row.lot_qty, 0) + guard_row.fresh_lot_qty then
      if expired_policy = 'manager_override'
        and verified_member_role = 'manager'
        and guard_row.product_id = any (expiry_override_ids) then
        expiry_overridden := true;
        expiry_overridden_ids := array_append(expiry_overridden_ids, guard_row.product_id);
      else
        raise exception 'Expired stock cannot be sold: %', coalesce(guard_row.product_name, 'product');
      end if;
    end if;
  end loop;

  inserted_transaction_id := public.record_offline_transaction_base(transaction_payload, terminal_token);

  select transaction_row.subtotal, transaction_row.discount, transaction_row.tax, transaction_row.total,
    transaction_row.rounding_adjustment
  into recorded_subtotal, recorded_discount, recorded_tax, recorded_total,
    recorded_rounding_adjustment
  from public.transactions transaction_row
  where transaction_row.id = inserted_transaction_id
    and transaction_row.store_id = target_store_id;

  trusted_tax := round(greatest(0, recorded_subtotal - recorded_discount) * configured_tax_rate, 0);
  trusted_total := recorded_subtotal - recorded_discount + trusted_tax;
  -- Whole-kyat terminals round the final total to the nearest kyat; legacy
  -- terminals send the exact (possibly fractional) total. Accept exactly
  -- those two values against the server-recomputed tax, nothing between.
  trusted_rounded_total := round(trusted_total, 0);

  if abs(recorded_tax - trusted_tax) > 0.01
    or not (
      abs(recorded_total - trusted_total) <= 0.01
      or abs(recorded_total - trusted_rounded_total) <= 0.01
    ) then
    -- Batch B F4: the tax rate changed while this sale was queued. The
    -- customer paid the stated tax; honour it when the sale time is a
    -- trustworthy queued snapshot and the implied rate is sane
    -- (0-20% of the taxable base, total identity already proven in the
    -- base), and flag it. Anything else keeps the hard error.
    if coalesce(nullif(transaction_payload ->> 'createdAt', '')::timestamptz, now())
         between now() - interval '7 days' and now() + interval '15 minutes'
      and recorded_tax >= 0
      and recorded_tax <= round(0.2 * greatest(0, recorded_subtotal - recorded_discount), 0) + 1
      and (
        abs(recorded_total - (recorded_subtotal - recorded_discount + recorded_tax)) <= 0.01
        or abs(recorded_total - round(recorded_subtotal - recorded_discount + recorded_tax, 0)) <= 0.01
      ) then
      tax_variance := jsonb_build_object(
        'statedTax', recorded_tax,
        'currentRateTax', trusted_tax,
        'currentTaxRate', configured_tax_rate,
        'reason', 'tax_rate_changed_while_queued');
    else
      raise exception 'Transaction tax does not match this store checkout setting';
    end if;
  end if;

  update public.transactions transaction_row
  set
    cash_shift_id = target_shift_id,
    member_id = verified_member_id,
    late_shift_sync = is_late_shift_sync,
    metadata = coalesce(transaction_row.metadata, '{}'::jsonb) || jsonb_build_object(
      'cashierName', verified_member_name,
      'cashierMemberId', verified_member_id,
      'cashShiftId', target_shift_id,
      'taxRate', configured_tax_rate,
      'roundingAdjustment', coalesce(recorded_rounding_adjustment, 0),
      'lateShiftSync', is_late_shift_sync,
      'shiftClosedAt', shift_closed_at_value,
      'discountApprovedByMemberId', discount_approval_manager_id,
      'discountApprovedByName', discount_approval_manager_name,
      'expiryOverridden', expiry_overridden,
      'taxVariance', tax_variance,
      'syncedAt', now()
    )
  where transaction_row.id = inserted_transaction_id;

  -- Batch B F4: honoured queued variances are owner-reviewable, never
  -- silent. One audit row per sale that carried any variance.
  select transaction_row.metadata -> 'priceVariance'
  into price_variance_value
  from public.transactions transaction_row
  where transaction_row.id = inserted_transaction_id;
  if (price_variance_value is not null
      and jsonb_array_length(price_variance_value) > 0)
    or tax_variance is not null then
    perform app.log_pos_audit(
      target_store_id, verified_branch_id, 'offline_price_variance',
      'transaction', inserted_transaction_id, verified_member_name, null,
      jsonb_build_object(
        'priceVariance', price_variance_value,
        'taxVariance', tax_variance,
        'cashierMemberId', verified_member_id));
  end if;

  if credit_amount > 0 then
    insert into public.customer_credit_ledger (
      store_id, branch_id, customer_id, transaction_id, member_id,
      entry_type, amount, balance_after, method, reference
    ) values (
      target_store_id, verified_branch_id, credit_customer_id,
      inserted_transaction_id, verified_member_id,
      'credit_sale', credit_amount,
      credit_customer_row.credit_balance + credit_amount, 'credit',
      transaction_payload ->> 'transactionNumber'
    )
    on conflict (transaction_id) where entry_type = 'credit_sale' do nothing;
    if found then
      update public.customers customer_row
      set credit_balance = credit_customer_row.credit_balance + credit_amount,
          updated_at = now()
      where customer_row.id = credit_customer_id;
      perform app.log_pos_audit(
        target_store_id, verified_branch_id, 'khaata_credit_sale', 'customer',
        credit_customer_id, credit_customer_row.name, null,
        jsonb_build_object('amount', credit_amount, 'transactionId', inserted_transaction_id,
          'balanceAfter', credit_customer_row.credit_balance + credit_amount)
      );
    end if;
  end if;

  if discount_approval_id is not null then
    update public.discount_approvals approval_row
    set used_at = now(),
        used_transaction_id = inserted_transaction_id,
        used_local_id = payload_local_id
    where approval_row.id = discount_approval_id;
  end if;


  -- U3 FEFO depletion: consume lots earliest-expiry first (undated last)
  -- and stamp the batch actually sold onto the transaction line.
  for guard_row in
    select item.product_id, item.quantity as requested
    from (
      select (entry ->> 'productId')::uuid as product_id,
        sum(coalesce(nullif(entry ->> 'quantity', '')::numeric, 0) * case when entry ->> 'unitType' = 'pack' then coalesce(nullif(entry ->> 'packSize', '')::numeric, 1) else 1 end) as quantity
      from jsonb_array_elements(coalesce(transaction_payload -> 'items', '[]'::jsonb)) as entry
      where (entry ->> 'productId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      group by 1
    ) item
  loop
    remaining_to_deplete := guard_row.requested;
    for lot_row in
      select lot.id, lot.quantity, lot.batch_number
      from public.stock_items lot
      where lot.store_id = target_store_id
        and lot.product_id = guard_row.product_id
        and lot.branch_id = verified_branch_id
        and lot.quantity > 0
        -- Batch B F6: expired lots are consumed only when this product
        -- actually needed the manager override (fresh + untracked could
        -- not cover the sale). When fresh stock covers it, expired lots
        -- stay on the shelf for write-off instead of being sold first.
        and (lot.expiry_date is null
          or lot.expiry_date >= sale_business_date
          or guard_row.product_id = any (expiry_overridden_ids))
      order by
        case when lot.expiry_date < sale_business_date then 1 else 0 end,
        lot.expiry_date asc nulls last, lot.created_at asc, lot.id asc
      for update
    loop
      exit when remaining_to_deplete <= 0;
      update public.stock_items lot
      set quantity = greatest(lot.quantity - remaining_to_deplete, 0),
          status = case when lot.quantity - remaining_to_deplete <= 0 then 'sold' else lot.status end,
          updated_at = now()
      where lot.id = lot_row.id;
      if lot_row.batch_number is not null then
        update public.transaction_items item_row
        set batch_number = coalesce(item_row.batch_number, lot_row.batch_number)
        where item_row.transaction_id = inserted_transaction_id
          and item_row.product_id = guard_row.product_id
          and item_row.batch_number is null;
      end if;
      remaining_to_deplete := remaining_to_deplete - lot_row.quantity;
    end loop;
  end loop;
  if expiry_overridden then
    perform app.log_pos_audit(
      target_store_id,
      verified_branch_id,
      'expired_sale_override', 'transaction', inserted_transaction_id, verified_member_name, null,
      jsonb_build_object('managerMemberId', verified_member_id, 'productIds', to_jsonb(expiry_override_ids))
    );
  end if;

  perform app.allocate_transaction_discount(inserted_transaction_id);
  return inserted_transaction_id;
end;
$$;
revoke all on function public.record_offline_transaction_branch_unscoped(jsonb, text) from public, anon, authenticated;

-- ------------------------------------------------- F7 stock writers
create or replace function public.save_product_variant(
  target_store_id uuid,
  target_product_id uuid,
  target_variant_id uuid default null,
  target_branch_id uuid default null,
  variant_label text default null,
  variant_sku text default null,
  variant_barcode text default null,
  variant_price numeric default null,
  variant_wholesale_price numeric default null,
  variant_stock numeric default null,
  variant_is_active boolean default true
)
returns uuid
language plpgsql security definer set search_path = public
as $$
-- Batch B (2026-12-23 audit F4-F8, F10).
declare
  resolved_branch_id uuid;
  saved_variant_id uuid;
  previous_branch_stock numeric;
  stock_delta numeric;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Only the shop owner can manage variants';
  end if;
  if variant_stock is not null and variant_stock < 0 then
    raise exception 'Variant stock cannot be negative';
  end if;
  if length(btrim(coalesce(variant_label, ''))) = 0
     or length(btrim(coalesce(variant_sku, ''))) = 0 then
    raise exception 'Variant label and SKU are required';
  end if;
  if not exists (
    select 1 from public.products product_row
    where product_row.id = target_product_id
      and product_row.store_id = target_store_id
  ) then
    raise exception 'Product was not found in this shop';
  end if;
  resolved_branch_id := app.resolve_store_branch(target_store_id, target_branch_id);

  if target_variant_id is null then
    insert into public.product_variants (
      store_id, product_id, label, sku, barcode, price, wholesale_price,
      stock, is_active
    ) values (
      target_store_id, target_product_id, btrim(variant_label), btrim(variant_sku),
      nullif(btrim(coalesce(variant_barcode, '')), ''),
      variant_price, variant_wholesale_price, coalesce(variant_stock, 0),
      coalesce(variant_is_active, true)
    )
    returning id into saved_variant_id;
    insert into public.branch_variant_inventory (store_id, branch_id, variant_id, quantity)
    select target_store_id, branch_row.id, saved_variant_id,
      case when branch_row.id = resolved_branch_id then coalesce(variant_stock, 0) else 0 end
    from public.branches branch_row
    where branch_row.store_id = target_store_id
    on conflict (branch_id, variant_id) do nothing;
    -- Batch B F7: variant stock is a partition of product stock. Opening
    -- variant stock is real stock, so product + branch product move by
    -- the same amount through a movement (the movement trigger moves
    -- branch product). Before this, a variant could hold stock the
    -- product did not, and variant sales failed on product stock.
    if coalesce(variant_stock, 0) <> 0 then
      perform set_config('app.nexamint_branch_id', resolved_branch_id::text, true);
      update public.products product_row
      set stock = product_row.stock + variant_stock, updated_at = now()
      where product_row.id = target_product_id
        and product_row.store_id = target_store_id;
      insert into public.inventory_movements (
        store_id, product_id, variant_id, movement_type,
        quantity_change, quantity_after, reason
      ) values (
        target_store_id, target_product_id, saved_variant_id, 'adjustment',
        variant_stock, 0, 'Variant opening stock'
      );
    end if;
  else
    update public.product_variants variant_row
    set label = btrim(variant_label),
        sku = btrim(variant_sku),
        barcode = nullif(btrim(coalesce(variant_barcode, '')), ''),
        price = variant_price,
        wholesale_price = variant_wholesale_price,
        is_active = coalesce(variant_is_active, true),
        updated_at = now()
    where variant_row.id = target_variant_id
      and variant_row.product_id = target_product_id
      and variant_row.store_id = target_store_id
    returning variant_row.id into saved_variant_id;
    if saved_variant_id is null then
      raise exception 'Variant was not found for this product';
    end if;
    if variant_stock is not null then
      select inventory_row.quantity into previous_branch_stock
      from public.branch_variant_inventory inventory_row
      where inventory_row.branch_id = resolved_branch_id
        and inventory_row.variant_id = saved_variant_id
      for update;
      insert into public.branch_variant_inventory (store_id, branch_id, variant_id, quantity)
      values (target_store_id, resolved_branch_id, saved_variant_id, variant_stock)
      on conflict (branch_id, variant_id)
      do update set quantity = excluded.quantity, updated_at = now();
      stock_delta := variant_stock - coalesce(previous_branch_stock, 0);
      update public.product_variants variant_row
      set stock = greatest(0, variant_row.stock + stock_delta)
      where variant_row.id = saved_variant_id;
      -- Batch B F7: a variant stock count moves product + branch
      -- product by the same delta (partition model), with a movement.
      if stock_delta <> 0 then
        perform set_config('app.nexamint_branch_id', resolved_branch_id::text, true);
        update public.products product_row
        set stock = product_row.stock + stock_delta, updated_at = now()
        where product_row.id = target_product_id
          and product_row.store_id = target_store_id
          and product_row.stock + stock_delta >= 0;
        if not found then
          raise exception 'Product stock cannot cover this variant stock change';
        end if;
        insert into public.inventory_movements (
          store_id, product_id, variant_id, movement_type,
          quantity_change, quantity_after, reason
        ) values (
          target_store_id, target_product_id, saved_variant_id, 'adjustment',
          stock_delta, 0, 'Variant stock count'
        );
      end if;
    end if;
  end if;
  perform app.log_pos_audit(target_store_id, resolved_branch_id, 'product_variant_saved',
    'product', target_product_id, variant_label, null,
    jsonb_build_object('variantId', saved_variant_id, 'sku', variant_sku,
      'price', variant_price, 'stock', variant_stock));
  return saved_variant_id;
end;
$$;
revoke all on function public.save_product_variant(uuid, uuid, uuid, uuid, text, text, text, numeric, numeric, numeric, boolean) from public, anon;
grant execute on function public.save_product_variant(uuid, uuid, uuid, uuid, text, text, text, numeric, numeric, numeric, boolean) to authenticated;

create or replace function public.record_inventory_movement_branch_unscoped(movement_payload jsonb)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
-- Batch B (2026-12-23 audit F4-F8, F10).
declare
  target_store_id uuid;
  target_product_id uuid;
  target_variant_id uuid;
  target_movement_id uuid;
  quantity_delta numeric;
  next_quantity numeric;
  mapped_type text;
  existing_store_id uuid;
  resolved_branch_id uuid;
  previous_branch_variant_stock numeric;
begin
  target_store_id := nullif(movement_payload ->> 'storeId', '')::uuid;
  target_product_id := nullif(movement_payload ->> 'productId', '')::uuid;
  target_variant_id := case
    when movement_payload ->> 'variantId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then (movement_payload ->> 'variantId')::uuid
    else null
  end;
  target_movement_id := case
    when movement_payload ->> 'id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then (movement_payload ->> 'id')::uuid
    else gen_random_uuid()
  end;
  quantity_delta := coalesce(nullif(movement_payload ->> 'quantityChange', '')::numeric, 0);

  if target_store_id is null or target_product_id is null then
    raise exception 'Movement payload is missing storeId or productId';
  end if;

  if quantity_delta = 0 then
    raise exception 'Movement quantity cannot be zero';
  end if;

  if not app.can_access_store(target_store_id) then
    raise exception 'Store access denied';
  end if;

  select store_id, quantity_after
  into existing_store_id, next_quantity
  from public.inventory_movements
  where id = target_movement_id;

  if found then
    if existing_store_id <> target_store_id then
      raise exception 'Movement id belongs to another store';
    end if;
    return next_quantity;
  end if;

  mapped_type := case coalesce(movement_payload ->> 'movementType', 'adjustment')
    when 'receive' then 'purchase'
    when 'sale' then 'sale'
    when 'return' then 'return'
    else 'adjustment'
  end;

  update public.products
  set
    stock = stock + quantity_delta,
    updated_at = now()
  where id = target_product_id
    and store_id = target_store_id
    and stock + quantity_delta >= 0
  returning stock into next_quantity;

  if next_quantity is null then
    raise exception 'Product was not found or stock cannot become negative';
  end if;

  if target_variant_id is not null then
    update public.product_variants
    set stock = stock + quantity_delta
    where id = target_variant_id
      and product_id = target_product_id
      and store_id = target_store_id
      and stock + quantity_delta >= 0;

    if not found then
      raise exception 'Variant was not found or stock cannot become negative';
    end if;
    -- Batch B F7: branch variant stock moves with the same delta
    -- (branch product already moves via the movement trigger below).
    resolved_branch_id := coalesce(
      case when nullif(current_setting('app.nexamint_branch_id', true), '')
          ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then nullif(current_setting('app.nexamint_branch_id', true), '')::uuid end,
      app.default_store_branch(target_store_id));
    select inventory_row.quantity into previous_branch_variant_stock
    from public.branch_variant_inventory inventory_row
    where inventory_row.branch_id = resolved_branch_id
      and inventory_row.variant_id = target_variant_id
    for update;
    if coalesce(previous_branch_variant_stock, 0) + quantity_delta < 0 then
      raise exception 'Variant does not have enough stock at this branch';
    end if;
    insert into public.branch_variant_inventory (store_id, branch_id, variant_id, quantity)
    values (target_store_id, resolved_branch_id, target_variant_id, quantity_delta)
    on conflict (branch_id, variant_id)
    do update set quantity = public.branch_variant_inventory.quantity + excluded.quantity,
                  updated_at = now();
  end if;

  insert into public.inventory_movements (
    id,
    store_id,
    product_id,
    variant_id,
    movement_type,
    quantity_change,
    quantity_after,
    reason
  )
  values (
    target_movement_id,
    target_store_id,
    target_product_id,
    target_variant_id,
    mapped_type,
    quantity_delta,
    next_quantity,
    movement_payload ->> 'reason'
  );

  return next_quantity;
end;
$$;
revoke all on function public.record_inventory_movement_branch_unscoped(jsonb) from public, anon, authenticated;

drop function if exists public.transfer_branch_inventory(uuid, uuid, uuid, uuid, numeric, text);
create or replace function public.transfer_branch_inventory(
  target_store_id uuid,
  source_branch_id uuid,
  destination_branch_id uuid,
  target_product_id uuid,
  transfer_quantity numeric,
  transfer_reason text default null,
  target_variant_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
-- Batch B (2026-12-23 audit F4-F8, F10).
declare
  source_quantity numeric(14, 3);
  source_after numeric(14, 3);
  destination_after numeric(14, 3);
  normalized_reason text := nullif(btrim(coalesce(transfer_reason, '')), '');
  source_variant_quantity numeric;
  source_variant_total numeric;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Branch inventory access denied';
  end if;

  if not app.store_has_module(target_store_id, 'multi_branch') then
    raise exception 'Enable the Multi-branch module before transferring stock';
  end if;

  if source_branch_id is null or destination_branch_id is null or target_product_id is null then
    raise exception 'Choose a product and two branches';
  end if;

  if source_branch_id = destination_branch_id then
    raise exception 'Choose two different branches';
  end if;

  if transfer_quantity is null or transfer_quantity <= 0 then
    raise exception 'Transfer quantity must be greater than zero';
  end if;

  perform app.resolve_store_branch(target_store_id, source_branch_id);
  perform app.resolve_store_branch(target_store_id, destination_branch_id);

  if not exists (
    select 1
    from public.products product_row
    where product_row.id = target_product_id
      and product_row.store_id = target_store_id
  ) then
    raise exception 'Product was not found for this shop';
  end if;

  perform pg_advisory_xact_lock(hashtext(target_store_id::text || ':' || target_product_id::text));

  insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
  values (source_branch_id, target_store_id, target_product_id, 0)
  on conflict (branch_id, product_id) do nothing;

  insert into public.branch_inventory (branch_id, store_id, product_id, quantity)
  values (destination_branch_id, target_store_id, target_product_id, 0)
  on conflict (branch_id, product_id) do nothing;

  select inventory.quantity
  into source_quantity
  from public.branch_inventory inventory
  where inventory.branch_id = source_branch_id
    and inventory.product_id = target_product_id
  for update;

  if coalesce(source_quantity, 0) < transfer_quantity then
    raise exception 'Source branch does not have enough stock';
  end if;

  -- Batch B F7: variant stock is a partition of branch product stock.
  -- A plain product transfer may only move the non-variant portion;
  -- moving variant units needs the variant named so branch variant
  -- stock moves with it.
  if target_variant_id is not null then
    if not exists (
      select 1 from public.product_variants variant_row
      where variant_row.id = target_variant_id
        and variant_row.product_id = target_product_id
        and variant_row.store_id = target_store_id
    ) then
      raise exception 'Variant was not found for this product';
    end if;
    select inventory_row.quantity into source_variant_quantity
    from public.branch_variant_inventory inventory_row
    where inventory_row.branch_id = source_branch_id
      and inventory_row.variant_id = target_variant_id
    for update;
    if coalesce(source_variant_quantity, 0) < transfer_quantity then
      raise exception 'Source branch does not have enough variant stock';
    end if;
  else
    select coalesce(sum(inventory_row.quantity), 0) into source_variant_total
    from public.branch_variant_inventory inventory_row
    join public.product_variants variant_row
      on variant_row.id = inventory_row.variant_id
    where inventory_row.branch_id = source_branch_id
      and variant_row.product_id = target_product_id;
    if transfer_quantity > coalesce(source_quantity, 0) - source_variant_total then
      raise exception 'This product has variant stock at the source branch. Choose the variant to transfer, or transfer only the non-variant quantity (%)',
        greatest(coalesce(source_quantity, 0) - source_variant_total, 0);
    end if;
  end if;

  perform set_config('app.nexamint_branch_id', source_branch_id::text, true);
  insert into public.inventory_movements (
    store_id,
    product_id,
    variant_id,
    movement_type,
    quantity_change,
    quantity_after,
    reason
  )
  values (
    target_store_id,
    target_product_id,
    target_variant_id,
    'transfer',
    -transfer_quantity,
    0,
    coalesce(normalized_reason, 'Branch transfer out')
  )
  returning quantity_after into source_after;

  perform set_config('app.nexamint_branch_id', destination_branch_id::text, true);
  insert into public.inventory_movements (
    store_id,
    product_id,
    variant_id,
    movement_type,
    quantity_change,
    quantity_after,
    reason
  )
  values (
    target_store_id,
    target_product_id,
    target_variant_id,
    'transfer',
    transfer_quantity,
    0,
    coalesce(normalized_reason, 'Branch transfer in')
  )
  returning quantity_after into destination_after;

  if target_variant_id is not null then
    update public.branch_variant_inventory inventory_row
    set quantity = inventory_row.quantity - transfer_quantity, updated_at = now()
    where inventory_row.branch_id = source_branch_id
      and inventory_row.variant_id = target_variant_id;
    insert into public.branch_variant_inventory (store_id, branch_id, variant_id, quantity)
    values (target_store_id, destination_branch_id, target_variant_id, transfer_quantity)
    on conflict (branch_id, variant_id)
    do update set quantity = public.branch_variant_inventory.quantity + excluded.quantity,
                  updated_at = now();
  end if;

  return jsonb_build_object(
    'sourceBranchId', source_branch_id,
    'destinationBranchId', destination_branch_id,
    'productId', target_product_id,
    'quantity', transfer_quantity,
    'sourceQuantityAfter', source_after,
    'destinationQuantityAfter', destination_after
  );
end;
$$;
revoke all on function public.transfer_branch_inventory(uuid, uuid, uuid, uuid, numeric, text, uuid) from public, anon;
grant execute on function public.transfer_branch_inventory(uuid, uuid, uuid, uuid, numeric, text, uuid) to authenticated;

create or replace function app.restock_pack_return()
returns trigger
language plpgsql security definer set search_path = public
as $$
-- Batch B (2026-12-23 audit F4-F8, F10).
declare
  original_item record;
  return_branch_id uuid;
  return_store_id uuid;
  extra_quantity numeric;
begin
  if not new.restocked then
    return new;
  end if;
  select item_row.product_id, item_row.variant_id, item_row.unit_type, item_row.pack_size
  into original_item
  from public.transaction_items item_row
  where item_row.id = new.original_transaction_item_id;
  if original_item.product_id is null then
    return new;
  end if;
  select transaction_row.branch_id, return_row.store_id
  into return_branch_id, return_store_id
  from public.transaction_returns return_row
  join public.transactions transaction_row
    on transaction_row.id = return_row.return_transaction_id
  where return_row.id = new.return_id;
  if original_item.variant_id is not null and return_branch_id is not null then
    insert into public.branch_variant_inventory (store_id, branch_id, variant_id, quantity)
    values (return_store_id, return_branch_id, original_item.variant_id, new.quantity)
    on conflict (branch_id, variant_id)
    do update set quantity = public.branch_variant_inventory.quantity + excluded.quantity,
                  updated_at = now();
  end if;
  if original_item.unit_type = 'pack' and coalesce(original_item.pack_size, 1) > 1 then
    extra_quantity := new.quantity * (original_item.pack_size - 1);
    update public.products product_row
    set stock = product_row.stock + extra_quantity, updated_at = now()
    where product_row.id = original_item.product_id
      and product_row.store_id = return_store_id;
    if return_branch_id is not null then
      -- Batch B F7: record the pack-extra restock as a movement (the
      -- movement trigger moves branch product) instead of a silent
      -- branch update with no history.
      perform set_config('app.nexamint_branch_id', return_branch_id::text, true);
      insert into public.inventory_movements (
        store_id, product_id, variant_id, movement_type,
        quantity_change, quantity_after, reason
      ) values (
        return_store_id, original_item.product_id, original_item.variant_id,
        'return', extra_quantity, 0, 'Pack return extra units'
      );
    end if;
    if original_item.variant_id is not null then
      update public.product_variants variant_row
      set stock = variant_row.stock + extra_quantity
      where variant_row.id = original_item.variant_id;
      if return_branch_id is not null then
        update public.branch_variant_inventory inventory_row
        set quantity = inventory_row.quantity + extra_quantity, updated_at = now()
        where inventory_row.branch_id = return_branch_id
          and inventory_row.variant_id = original_item.variant_id;
      end if;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function app.restock_pack_return() from public, anon, authenticated;
drop trigger if exists restock_pack_return on public.transaction_return_items;
create trigger restock_pack_return
after insert on public.transaction_return_items
for each row execute function app.restock_pack_return();

-- ------------------------------------------------- F8 report totals
-- Same revenue/COGS formulas as get_financial_profit_loss (Finances),
-- uncapped, so Reports and Finances agree for the same period/branch.
create or replace function public.get_report_totals(
  target_store_id uuid,
  start_date date,
  end_date date,
  target_branch_id uuid default null
)
returns table (
  revenue numeric, cost_of_goods_sold numeric, gross_profit numeric,
  transaction_count bigint, line_count bigint, quantity_sold numeric
)
language plpgsql
security definer
set search_path = public
as $$
-- Batch B (2026-12-23 audit F4-F8, F10).
declare
  revenue_value numeric := 0;
  cogs_value numeric := 0;
  transaction_count_value bigint := 0;
  line_count_value bigint := 0;
  quantity_value numeric := 0;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id)
    or not (app.store_has_module(target_store_id, 'reports')
      or app.store_has_module(target_store_id, 'profit_loss_reports')) then
    raise exception 'Owner access to report totals is required';
  end if;
  if start_date is null or end_date is null or start_date > end_date then
    raise exception 'Report date range is invalid';
  end if;
  if target_branch_id is not null and not exists (
    select 1 from public.branches branch
    where branch.id = target_branch_id and branch.store_id = target_store_id
  ) then
    raise exception 'Report branch does not belong to this shop';
  end if;

  select coalesce(sum(transaction_row.subtotal - transaction_row.discount), 0),
    count(*)
  into revenue_value, transaction_count_value
  from public.transactions transaction_row
  where transaction_row.store_id = target_store_id
    and transaction_row.status = 'completed'
    and (transaction_row.created_at at time zone 'Asia/Yangon')::date
      between start_date and end_date
    and (target_branch_id is null or transaction_row.branch_id = target_branch_id);

  select coalesce(sum(item.line_cost), 0), count(*),
    coalesce(sum(item.quantity), 0)
  into cogs_value, line_count_value, quantity_value
  from public.transaction_items item
  join public.transactions transaction_row on transaction_row.id = item.transaction_id
  where transaction_row.store_id = target_store_id
    and transaction_row.status = 'completed'
    and (transaction_row.created_at at time zone 'Asia/Yangon')::date
      between start_date and end_date
    and (target_branch_id is null or transaction_row.branch_id = target_branch_id);

  return query select revenue_value, cogs_value, revenue_value - cogs_value,
    transaction_count_value, line_count_value, quantity_value;
end;
$$;
revoke all on function public.get_report_totals(uuid, date, date, uuid) from public, anon;
grant execute on function public.get_report_totals(uuid, date, date, uuid) to authenticated;


-- ------------------------------------------------- F7 stock reconciliation
-- Preview derivation drift without changing anything. Model: variant
-- stock is a partition of product stock; branch rows sum to the global
-- product/variant stock.
create or replace function public.get_stock_reconciliation(
  target_store_id uuid
)
returns table (
  product_id uuid, product_name text, variant_id uuid, variant_label text,
  branch_id uuid, branch_name text, issue text,
  expected numeric, actual numeric
)
language plpgsql
security definer
set search_path = public
as $$
-- Batch B (2026-12-23 audit F4-F8, F10).
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Owner access to stock reconciliation is required';
  end if;
  return query
  select product_row.id, product_row.name, null::uuid, null::text,
    null::uuid, null::text, 'product_global_vs_branch_sum',
    coalesce(branch_sum.quantity, 0), product_row.stock
  from public.products product_row
  left join lateral (
    select sum(inventory.quantity) as quantity
    from public.branch_inventory inventory
    where inventory.product_id = product_row.id
      and inventory.store_id = target_store_id
  ) branch_sum on true
  where product_row.store_id = target_store_id
    and product_row.stock is distinct from coalesce(branch_sum.quantity, 0)
  union all
  select variant_row.product_id, product_row.name, variant_row.id,
    variant_row.label, null::uuid, null::text,
    'variant_global_vs_branch_sum',
    coalesce(branch_sum.quantity, 0), variant_row.stock
  from public.product_variants variant_row
  join public.products product_row on product_row.id = variant_row.product_id
  left join lateral (
    select sum(inventory.quantity) as quantity
    from public.branch_variant_inventory inventory
    where inventory.variant_id = variant_row.id
      and inventory.store_id = target_store_id
  ) branch_sum on true
  where variant_row.store_id = target_store_id
    and variant_row.stock is distinct from coalesce(branch_sum.quantity, 0)
  union all
  select product_row.id, product_row.name, null::uuid, null::text,
    branch_row.id, branch_row.name, 'variant_partition_exceeds_branch_product',
    coalesce(branch_product.quantity, 0), variant_sum.quantity
  from public.products product_row
  join public.branches branch_row on branch_row.store_id = target_store_id
  left join public.branch_inventory branch_product
    on branch_product.branch_id = branch_row.id
    and branch_product.product_id = product_row.id
  join lateral (
    select sum(inventory.quantity) as quantity
    from public.branch_variant_inventory inventory
    join public.product_variants variant_row
      on variant_row.id = inventory.variant_id
    where inventory.branch_id = branch_row.id
      and variant_row.product_id = product_row.id
  ) variant_sum on variant_sum.quantity is not null
  where product_row.store_id = target_store_id
    and variant_sum.quantity > coalesce(branch_product.quantity, 0);
end;
$$;
revoke all on function public.get_stock_reconciliation(uuid) from public, anon;
grant execute on function public.get_stock_reconciliation(uuid) to authenticated;

-- Owner-invoked repair of derivation drift only (never run by the
-- migration itself): branch rows are the operational truth for globals;
-- where variant partition exceeds branch product, branch product is
-- raised to the variant sum through an adjustment movement (the
-- variant units physically exist; product stock was undercounted by
-- the old variant writer). Every change is audit-logged in summary.
create or replace function public.reconcile_stock_derivation(
  target_store_id uuid
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
-- Batch B (2026-12-23 audit F4-F8, F10).
declare
  drift_row record;
  fixed_count integer := 0;
  branch_sum numeric;
begin
  if target_store_id is null or not app.can_manage_store_staff(target_store_id) then
    raise exception 'Owner access to stock reconciliation is required';
  end if;

  for drift_row in
    select * from public.get_stock_reconciliation(target_store_id)
    where issue = 'variant_partition_exceeds_branch_product'
  loop
    perform set_config('app.nexamint_branch_id', drift_row.branch_id::text, true);
    update public.products product_row
    set stock = product_row.stock + (drift_row.actual - drift_row.expected),
        updated_at = now()
    where product_row.id = drift_row.product_id
      and product_row.store_id = target_store_id;
    insert into public.inventory_movements (
      store_id, product_id, movement_type, quantity_change, quantity_after, reason
    ) values (
      target_store_id, drift_row.product_id, 'adjustment',
      drift_row.actual - drift_row.expected, 0,
      'Stock reconciliation: variant partition'
    );
    fixed_count := fixed_count + 1;
  end loop;

  -- Global derivation is not a branch movement: clear any branch
  -- config a caller left set so the branch-decrease guard does not
  -- mistake a global correction for a branch sale.
  perform set_config('app.nexamint_branch_id', '', true);
  for drift_row in
    select product_row.id as product_id, product_row.stock as global_stock,
      coalesce((select sum(inventory.quantity)
        from public.branch_inventory inventory
        where inventory.product_id = product_row.id
          and inventory.store_id = target_store_id), 0) as branch_total
    from public.products product_row
    where product_row.store_id = target_store_id
  loop
    if drift_row.global_stock is distinct from drift_row.branch_total then
      update public.products product_row
      set stock = drift_row.branch_total, updated_at = now()
      where product_row.id = drift_row.product_id;
      fixed_count := fixed_count + 1;
    end if;
  end loop;

  for drift_row in
    select variant_row.id as variant_id, variant_row.stock as global_stock,
      coalesce((select sum(inventory.quantity)
        from public.branch_variant_inventory inventory
        where inventory.variant_id = variant_row.id
          and inventory.store_id = target_store_id), 0) as branch_total
    from public.product_variants variant_row
    where variant_row.store_id = target_store_id
  loop
    if drift_row.global_stock is distinct from drift_row.branch_total then
      update public.product_variants variant_row
      set stock = drift_row.branch_total, updated_at = now()
      where variant_row.id = drift_row.variant_id;
      fixed_count := fixed_count + 1;
    end if;
  end loop;

  if fixed_count > 0 then
    perform app.log_pos_audit(
      target_store_id, null, 'stock_reconciliation', 'inventory', null,
      'Stock derivation reconciled', null,
      jsonb_build_object('rowsFixed', fixed_count));
  end if;
  return fixed_count;
end;
$$;
revoke all on function public.reconcile_stock_derivation(uuid) from public, anon;
grant execute on function public.reconcile_stock_derivation(uuid) to authenticated;
