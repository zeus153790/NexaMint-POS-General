-- Keep line-level revenue and gross profit aligned with the total discount paid.
-- The original trusted sale RPC records authoritative list prices first. This wrapper
-- then allocates a transaction discount proportionally across its items, preserving
-- item, counter, and category profit reports without trusting client-supplied costs.

do $$
begin
  if to_regprocedure('public.record_offline_transaction_base(jsonb,text)') is null then
    alter function public.record_offline_transaction(jsonb, text)
      rename to record_offline_transaction_base;
  end if;
end;
$$;

create or replace function app.allocate_transaction_discount(target_transaction_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  transaction_discount numeric(14, 2);
  line_subtotal numeric(14, 2);
  discount_already_allocated boolean;
begin
  select
    transaction_row.discount,
    coalesce(transaction_row.metadata ->> 'line_discount_allocated' = 'true', false)
  into transaction_discount, discount_already_allocated
  from public.transactions as transaction_row
  where transaction_row.id = target_transaction_id;

  if not found or discount_already_allocated then
    return;
  end if;

  select coalesce(sum(line_total), 0)
  into line_subtotal
  from public.transaction_items
  where transaction_id = target_transaction_id;

  if transaction_discount <= 0 or line_subtotal <= 0 then
    update public.transactions
    set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('line_discount_allocated', true)
    where id = target_transaction_id;
    return;
  end if;

  with parameters as (
    select least(transaction_discount, line_subtotal) as discount_total
  ),
  ordered_lines as (
    select
      item.id,
      item.line_total,
      item.line_cost,
      parameters.discount_total,
      row_number() over (order by item.id) as line_number,
      count(*) over () as line_count,
      sum(item.line_total) over () as subtotal
    from public.transaction_items as item
    cross join parameters
    where item.transaction_id = target_transaction_id
  ),
  allocations as (
    select
      id,
      case
        when line_number = line_count then
          discount_total - coalesce(
            sum(round(discount_total * line_total / nullif(subtotal, 0), 2)) over (
              order by id rows between unbounded preceding and 1 preceding
            ),
            0
          )
        else round(discount_total * line_total / nullif(subtotal, 0), 2)
      end as line_discount
    from ordered_lines
  )
  update public.transaction_items as item
  set
    line_total = greatest(0, item.line_total - allocations.line_discount),
    gross_profit = item.line_total - allocations.line_discount - item.line_cost
  from allocations
  where item.id = allocations.id;

  update public.transactions
  set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('line_discount_allocated', true)
  where id = target_transaction_id;
end;
$$;

-- Correct already-recorded transactions once when this migration is applied.
do $$
declare
  transaction_row record;
begin
  for transaction_row in
    select id
    from public.transactions
    where discount > 0
      and coalesce(metadata ->> 'line_discount_allocated' = 'true', false) = false
  loop
    perform app.allocate_transaction_discount(transaction_row.id);
  end loop;
end;
$$;

create or replace function public.record_offline_transaction(
  transaction_payload jsonb,
  terminal_token text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  inserted_transaction_id uuid;
begin
  inserted_transaction_id := public.record_offline_transaction_base(transaction_payload, terminal_token);
  perform app.allocate_transaction_discount(inserted_transaction_id);
  return inserted_transaction_id;
end;
$$;

revoke all on function app.allocate_transaction_discount(uuid) from public;
revoke all on function public.record_offline_transaction_base(jsonb, text) from public, anon, authenticated;
revoke all on function public.record_offline_transaction(jsonb, text) from public;
grant execute on function public.record_offline_transaction(jsonb, text) to anon, authenticated;
