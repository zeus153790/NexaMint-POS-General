-- Batch S1 money recovery: late-sync sales after shift close, return
-- idempotency, deterministic sale-line lock order.
--
-- Problems (Silent Essentials Audit 2026-12-20, sections 1/2/4):
-- 1. An offline sale queued against a cash shift that has since closed was
--    rejected forever with "Cash shift is not open": cash taken and receipt
--    printed, but the sale could never sync. The shift check also took no
--    row lock, so a sale could land after close_cash_shift computed
--    expected cash.
-- 2. Returns had no idempotency key: a retry after a network drop that
--    followed a successful commit refunded and restocked a second time.
-- 3. Sale lines locked product rows in cart order, so two terminals selling
--    the same products in opposite order could deadlock.
--
-- Design:
-- - Late sales are ACCEPTED onto their original (now closed) shift, flagged
--   transactions.late_shift_sync = true plus metadata lateShiftSync /
--   shiftClosedAt / syncedAt. They are not reassigned to a later shift
--   (the cash was in the original drawer) and the closed shift row is never
--   mutated (expected/counted/variance stay as counted; the flag is the
--   owner's reconciliation signal). The shift row is locked FOR UPDATE,
--   serializing with close_cash_shift's identical lock. Store/terminal/
--   cashier ownership checks are unchanged, and the existing idempotency
--   dedupe still runs before the shift check.
-- - Returns: the frontend sends one client-generated UUID per return
--   attempt as clientReturnId on each return line. Carrying it inside the
--   existing jsonb argument (instead of a new RPC parameter) keeps the
--   signature stable: older frontends omit it (server behaves as before),
--   and this frontend against an older server is safe because the old
--   return core ignores unknown line keys. The outer process_pos_return
--   wrapper dedupes under an advisory lock before delegating, stamps
--   transaction_returns.client_return_id after a successful return, and a
--   partial unique index (store_id, client_return_id) backstops races.
--   Replay requires a manager session at the same branch but not an open
--   shift, mirroring sale dedupe-before-shift-check.
-- - Sale lines are processed ordered by product_id, then variant_id, then
--   payload order (manual lines last) for a deterministic lock order.
--
-- Only three functions are redefined, in place, under their existing
-- wrapper-chain names; every other layer is untouched:
--   public.record_offline_transaction_base            (core sale write;
--     body from 20261219000000 + sorted line loop)
--   public.record_offline_transaction_branch_unscoped (terminal/shift/tax
--     gate; body from 20261219000000 + shift lock / late-sync flag)
--   public.process_pos_return                         (outer customer-
--     attribution wrapper; body from 20261009000000 + return idempotency)
-- Rounding identity, tax recomputation, discount gate, atomicity and
-- privileges are unchanged. Safe to apply BEFORE the S1 frontend deploys
-- (old terminals keep working; late sync and sorted lines apply to them
-- immediately, returns simply carry no key yet) and safe to re-run.
-- Drift guards below abort if a live body no longer matches the repository
-- definition this migration was built from: run
-- supabase/tests/money_recovery_preflight.sql first and reconcile.

do $$
declare
  target_function text;
  function_body text;
begin
  foreach target_function in array array[
    'public.record_offline_transaction_base(jsonb,text)',
    'public.record_offline_transaction_branch_unscoped(jsonb,text)',
    'public.process_pos_return(uuid,uuid,jsonb,text,text,text)'
  ]
  loop
    if to_regprocedure(target_function) is null then
      raise exception 'S1 money recovery migration aborted: % is missing. Apply the earlier migrations first.', target_function;
    end if;
  end loop;

  select pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)
    into function_body;
  if function_body not like '%derived_rounding_adjustment%'
    or (
      function_body not like '%for line_item in select * from jsonb_array_elements(transaction_payload -> ''items'')%'
      and function_body not like '%s1_sorted_sale_lines%'
    ) then
    raise exception 'S1 money recovery migration aborted: record_offline_transaction_base has drifted from the repository definition.';
  end if;

  select pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
    into function_body;
  if function_body not like '%trusted_rounded_total%'
    or (
      function_body not like '%and shift.status = ''open''%'
      and function_body not like '%is_late_shift_sync%'
    ) then
    raise exception 'S1 money recovery migration aborted: record_offline_transaction_branch_unscoped has drifted from the repository definition.';
  end if;

  select pg_get_functiondef('public.process_pos_return(uuid,uuid,jsonb,text,text,text)'::regprocedure)
    into function_body;
  if function_body not like '%process_pos_return_customer_attribution_base%'
    or function_body not like '%original_customer_phone%'
    or (
      function_body like '%client_return_id%'
      and function_body not like '%s1_return_idempotency%'
    ) then
    raise exception 'S1 money recovery migration aborted: process_pos_return has drifted from the repository definition.';
  end if;
end;
$$;

-- Late-sync flag. Existing rows default false, which is exact: before this
-- migration a sale could only sync onto an open shift.
alter table public.transactions
  add column if not exists late_shift_sync boolean not null default false;

create index if not exists idx_transactions_late_shift_sync
  on public.transactions (store_id, cash_shift_id)
  where late_shift_sync;

-- Client return idempotency key. Nullable: returns recorded before this
-- migration (and by older frontends) have no key and are unaffected.
alter table public.transaction_returns
  add column if not exists client_return_id uuid;

create unique index if not exists idx_transaction_returns_store_client_return
  on public.transaction_returns (store_id, client_return_id)
  where client_return_id is not null;

-- Core sale write: price/stock re-derivation, idempotency, payment sum.
-- Body from 20261219000000 with only the S1 line-order change marked.
create or replace function public.record_offline_transaction_base(
  transaction_payload jsonb,
  terminal_token text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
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
    variant_price_delta := null;
    variant_sku_value := null;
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
      update public.products
      set
        stock = stock - line_quantity,
        updated_at = now()
      where id = target_product_id
        and store_id = target_store_id
        and is_active = true
        and stock >= line_quantity
      returning stock, counter_id, price, cost, name, sku
      into next_stock, product_counter_id, product_unit_price, product_unit_cost, product_name_value, product_sku_value;

      if next_stock is null then
        raise exception 'Product was not found, is inactive, or does not have enough stock';
      end if;

      if target_variant_id is not null then
        update public.product_variants
        set stock = stock - line_quantity
        where id = target_variant_id
          and product_id = target_product_id
          and store_id = target_store_id
          and is_active = true
          and stock >= line_quantity
        returning price_delta, sku into variant_price_delta, variant_sku_value;

        if not found then
          raise exception 'Variant was not found, is inactive, or does not have enough stock';
        end if;
      end if;

      -- A product sale always inherits its product counter; a payload cannot move it across departments.
      target_counter_id := product_counter_id;
      line_unit_price := product_unit_price + coalesce(variant_price_delta, 0);
      line_unit_cost := product_unit_cost;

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
        -line_quantity,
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
      warranty_months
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
      nullif(line_item ->> 'warrantyMonths', '')::integer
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

-- Checkout settings wrapper: terminal, shift, manager discount gate,
-- server-recomputed tax and total. Body from 20261219000000 with only the
-- S1 shift-lock / late-sync changes marked.
create or replace function public.record_offline_transaction_branch_unscoped(
  transaction_payload jsonb,
  terminal_token text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  target_store_id uuid;
  payload_local_id text;
  existing_transaction_id uuid;
  verified_device_id uuid;
  verified_member_id uuid;
  verified_member_name text;
  verified_member_role text;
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
  shift_status_value text;
  shift_closed_at_value timestamptz;
  is_late_shift_sync boolean := false;
begin
  target_store_id := nullif(transaction_payload ->> 'storeId', '')::uuid;
  payload_local_id := nullif(btrim(coalesce(transaction_payload ->> 'localId', '')), '');

  if target_store_id is null then
    raise exception 'Transaction payload is missing storeId';
  end if;

  if terminal_token is null or btrim(terminal_token) = '' then
    raise exception 'Sales must be completed from a registered cashier terminal with an open cash shift';
  end if;

  select identity_row.device_id, identity_row.member_id, identity_row.member_name, identity_row.member_role
  into verified_device_id, verified_member_id, verified_member_name, verified_member_role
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

  stated_discount := coalesce(nullif(transaction_payload #>> '{totals,discount}', '')::numeric, 0);
  if stated_discount < 0 then
    raise exception 'Transaction discount cannot be negative';
  end if;
  if verified_member_role <> 'manager' and stated_discount > 0 then
    raise exception 'Only a manager can approve a cashier discount';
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
    raise exception 'Transaction tax does not match this store checkout setting';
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
      'syncedAt', now()
    )
  where transaction_row.id = inserted_transaction_id;

  perform app.allocate_transaction_discount(inserted_transaction_id);
  return inserted_transaction_id;
end;
$$;

-- Outer return wrapper: customer attribution. Body from 20261009000000 with
-- only the S1 return-idempotency changes marked.
create or replace function public.process_pos_return(
  target_store_id uuid,
  original_transaction_id uuid,
  return_lines jsonb,
  refund_method text,
  return_reason text,
  terminal_token text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  return_result jsonb;
  raw_return_transaction_id text;
  return_transaction_id uuid;
  original_customer_id uuid;
  original_customer_name text;
  original_customer_phone text;
  -- S1 (s1_return_idempotency): client-generated UUID per return attempt,
  -- carried on each return line (older frontends omit it and older servers
  -- ignore the extra line key, so this is safe in either deploy order).
  requested_return_key uuid;
  raw_return_key text;
  distinct_return_key_count integer;
  existing_original_id uuid;
  existing_return_id uuid;
  existing_return_number text;
  existing_return_subtotal numeric;
  existing_return_tax numeric;
  existing_return_total numeric;
  existing_refund_method text;
  existing_return_branch_id uuid;
  replay_manager_identity record;
  stamped_return_txn_id uuid;
begin
  select count(distinct key_value), min(key_value)
  into distinct_return_key_count, raw_return_key
  from (
    select nullif(btrim(coalesce(line_entry.value ->> 'clientReturnId', '')), '') as key_value
    from jsonb_array_elements(
      case when jsonb_typeof(return_lines) = 'array' then return_lines else '[]'::jsonb end
    ) as line_entry(value)
  ) keys
  where keys.key_value is not null;

  if coalesce(distinct_return_key_count, 0) > 1 then
    raise exception 'Return idempotency key is inconsistent across return lines';
  end if;

  if raw_return_key is not null then
    if raw_return_key !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Return idempotency key is invalid';
    end if;
    requested_return_key := raw_return_key::uuid;

    -- Serialize concurrent retries of the same attempt; the unique index on
    -- (store_id, client_return_id) is the backstop if this lock is bypassed.
    perform pg_advisory_xact_lock(
      hashtextextended(target_store_id::text || ':' || requested_return_key::text, 0)
    );

    select
      return_row.original_transaction_id,
      return_txn.id,
      return_txn.transaction_number,
      return_txn.subtotal,
      return_txn.tax,
      return_txn.total,
      return_row.refund_method,
      return_txn.branch_id
    into
      existing_original_id,
      existing_return_id,
      existing_return_number,
      existing_return_subtotal,
      existing_return_tax,
      existing_return_total,
      existing_refund_method,
      existing_return_branch_id
    from public.transaction_returns return_row
    join public.transactions return_txn
      on return_txn.id = return_row.return_transaction_id
    where return_row.store_id = target_store_id
      and return_row.client_return_id = requested_return_key;

    if existing_return_id is not null then
      if existing_original_id is distinct from original_transaction_id then
        raise exception 'Return idempotency key was already used for a different receipt';
      end if;
      -- Replay: the refund already committed (e.g. the network dropped
      -- before the manager saw the result). Return the original result
      -- instead of refunding/restocking twice. A manager session at the
      -- same branch is still required, but deliberately NOT an open shift:
      -- the manager may have closed the shift before retrying, mirroring
      -- the sale path's dedupe-before-shift-check.
      select * into replay_manager_identity
      from app.cashier_terminal_identity(target_store_id, terminal_token);
      if replay_manager_identity.member_role is distinct from 'manager'
        or replay_manager_identity.branch_id is distinct from existing_return_branch_id then
        raise exception 'A manager PIN is required for returns';
      end if;
      return jsonb_build_object(
        'id', existing_return_id,
        'transactionNumber', existing_return_number,
        'refundAmount', abs(existing_return_total),
        'merchandiseRefund', abs(existing_return_subtotal),
        'refundTax', abs(existing_return_tax),
        'refundMethod', existing_refund_method,
        'idempotentReplay', true
      );
    end if;
  end if;

  return_result := public.process_pos_return_customer_attribution_base(
    target_store_id,
    original_transaction_id,
    return_lines,
    refund_method,
    return_reason,
    terminal_token
  );

  raw_return_transaction_id := nullif(return_result ->> 'id', '');
  if raw_return_transaction_id is null
    or raw_return_transaction_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Return did not create a refund transaction';
  end if;
  return_transaction_id := raw_return_transaction_id::uuid;

  if requested_return_key is not null then
    -- NB: compare against stamped_return_txn_id, not return_transaction_id:
    -- the latter is also a column of transaction_returns, so the unqualified
    -- RHS would raise ERROR 42702 (the hotfix-2 bug class).
    stamped_return_txn_id := return_transaction_id;
    update public.transaction_returns return_row
    set client_return_id = requested_return_key
    where return_row.store_id = target_store_id
      and return_row.return_transaction_id = stamped_return_txn_id
      and return_row.client_return_id is null;
  end if;

  select
    transaction_row.customer_id,
    coalesce(transaction_row.metadata ->> 'customerName', customer_row.name),
    coalesce(transaction_row.metadata ->> 'customerPhone', customer_row.phone)
  into original_customer_id, original_customer_name, original_customer_phone
  from public.transactions transaction_row
  left join public.customers customer_row on customer_row.id = transaction_row.customer_id
  where transaction_row.id = original_transaction_id
    and transaction_row.store_id = target_store_id;

  if original_customer_id is not null then
    update public.transactions
    set
      customer_id = original_customer_id,
      metadata = coalesce(metadata, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
        'customerId', original_customer_id,
        'customerName', original_customer_name,
        'customerPhone', original_customer_phone
      ))
    where id = return_transaction_id
      and store_id = target_store_id;
  end if;

  return return_result;
end;
$$;

-- Re-assert existing privileges (create or replace already preserves them):
-- internal chain layers stay uncallable, process_pos_return stays a
-- terminal RPC.
revoke all on function public.record_offline_transaction_base(jsonb, text) from public, anon, authenticated;
revoke all on function public.record_offline_transaction_branch_unscoped(jsonb, text) from public, anon, authenticated;
revoke all on function public.process_pos_return(uuid, uuid, jsonb, text, text, text) from public;
grant execute on function public.process_pos_return(uuid, uuid, jsonb, text, text, text) to anon, authenticated;
