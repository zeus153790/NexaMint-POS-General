-- A full receipt return should refund exactly the tax originally charged. The
-- first return implementation calculated each partial return independently,
-- which can leave a rounding remainder across several returns. Preserve the
-- trusted return implementation as a base function and allocate tax from the
-- source receipt cumulatively instead.

do $$
begin
  if to_regprocedure('public.get_returnable_transaction_base(uuid,text,text)') is null
    and to_regprocedure('public.get_returnable_transaction(uuid,text,text)') is not null then
    alter function public.get_returnable_transaction(uuid, text, text)
      rename to get_returnable_transaction_base;
  end if;

  if to_regprocedure('public.process_pos_return_base(uuid,uuid,jsonb,text,text,text)') is null
    and to_regprocedure('public.process_pos_return(uuid,uuid,jsonb,text,text,text)') is not null then
    alter function public.process_pos_return(uuid, uuid, jsonb, text, text, text)
      rename to process_pos_return_base;
  end if;
end;
$$;

create or replace function public.get_returnable_transaction(
  target_store_id uuid,
  receipt_number text,
  terminal_token text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  source_receipt jsonb;
  source_transaction_id uuid;
  source_merchandise numeric(14, 2);
  source_tax numeric(14, 2);
  returned_merchandise numeric(14, 2);
  returned_tax numeric(14, 2);
begin
  source_receipt := public.get_returnable_transaction_base(target_store_id, receipt_number, terminal_token);
  source_transaction_id := nullif(source_receipt ->> 'id', '')::uuid;

  if source_transaction_id is null then
    raise exception 'Completed source receipt was not found in this shop';
  end if;

  select transaction_row.tax
  into source_tax
  from public.transactions transaction_row
  where transaction_row.id = source_transaction_id
    and transaction_row.store_id = target_store_id;

  select coalesce(sum(item.line_total), 0)
  into source_merchandise
  from public.transaction_items item
  where item.transaction_id = source_transaction_id;

  select
    coalesce(sum(-return_transaction.subtotal), 0),
    coalesce(sum(-return_transaction.tax), 0)
  into returned_merchandise, returned_tax
  from public.transaction_returns return_row
  join public.transactions return_transaction on return_transaction.id = return_row.return_transaction_id
  where return_row.store_id = target_store_id
    and return_row.original_transaction_id = source_transaction_id
    and return_transaction.status = 'completed';

  return source_receipt || jsonb_build_object(
    'tax', coalesce(source_tax, 0),
    'merchandiseTotal', source_merchandise,
    'returnedMerchandiseTotal', returned_merchandise,
    'returnedTaxTotal', returned_tax
  );
end;
$$;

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
  base_result jsonb;
  created_return_transaction_id uuid;
  source_sale public.transactions%rowtype;
  return_sale public.transactions%rowtype;
  source_merchandise numeric(14, 2);
  previously_returned_merchandise numeric(14, 2);
  previously_returned_tax numeric(14, 2);
  cumulative_returned_merchandise numeric(14, 2);
  cumulative_returned_tax numeric(14, 2);
  corrected_return_tax numeric(14, 2);
  corrected_return_total numeric(14, 2);
begin
  base_result := public.process_pos_return_base(
    target_store_id,
    original_transaction_id,
    return_lines,
    refund_method,
    return_reason,
    terminal_token
  );
  created_return_transaction_id := nullif(base_result ->> 'id', '')::uuid;

  if created_return_transaction_id is null then
    raise exception 'Return did not create a refund transaction';
  end if;

  -- The base function locks the source receipt. Lock it again here so this
  -- cumulative allocation remains serialized even when managers process
  -- returns from different terminals.
  select transaction_row.*
  into source_sale
  from public.transactions transaction_row
  where transaction_row.id = original_transaction_id
    and transaction_row.store_id = target_store_id
    and transaction_row.status = 'completed'
  for update;

  select transaction_row.*
  into return_sale
  from public.transactions transaction_row
  where transaction_row.id = created_return_transaction_id
    and transaction_row.store_id = target_store_id
    and transaction_row.status = 'completed'
  for update;

  if source_sale.id is null or return_sale.id is null then
    raise exception 'Return source or refund transaction was not found';
  end if;

  select coalesce(sum(item.line_total), 0)
  into source_merchandise
  from public.transaction_items item
  where item.transaction_id = source_sale.id;

  select
    coalesce(sum(-prior_return.subtotal), 0),
    coalesce(sum(-prior_return.tax), 0)
  into previously_returned_merchandise, previously_returned_tax
  from public.transaction_returns return_row
  join public.transactions prior_return on prior_return.id = return_row.return_transaction_id
  where return_row.store_id = target_store_id
    and return_row.original_transaction_id = source_sale.id
    and prior_return.status = 'completed'
    and prior_return.id <> created_return_transaction_id;

  cumulative_returned_merchandise := least(
    source_merchandise,
    previously_returned_merchandise + abs(return_sale.subtotal)
  );
  cumulative_returned_tax := case
    when source_merchandise <= 0 or coalesce(source_sale.tax, 0) <= 0 then 0
    -- Checkout tax is deliberately rounded to whole MMK. Allocate from the
    -- cumulative merchandise amount with the same precision so several
    -- partial returns always reconcile to the tax on the source receipt.
    when cumulative_returned_merchandise >= source_merchandise - 0.005 then source_sale.tax
    else round(source_sale.tax * cumulative_returned_merchandise / source_merchandise, 0)
  end;
  corrected_return_tax := greatest(
    0,
    least(
      coalesce(source_sale.tax, 0) - previously_returned_tax,
      cumulative_returned_tax - previously_returned_tax
    )
  );
  corrected_return_total := abs(return_sale.subtotal) + corrected_return_tax;

  update public.transactions transaction_row
  set
    tax = -corrected_return_tax,
    total = -corrected_return_total,
    metadata = coalesce(transaction_row.metadata, '{}'::jsonb) || jsonb_build_object(
      'refundAmount', corrected_return_total,
      'merchandiseRefund', abs(return_sale.subtotal),
      'refundTax', corrected_return_tax
    )
  where transaction_row.id = created_return_transaction_id;

  update public.payments payment
  set amount = -corrected_return_total
  where payment.store_id = target_store_id
    and payment.transaction_id = created_return_transaction_id
    and payment.status = 'completed';

  return base_result || jsonb_build_object(
    'refundAmount', corrected_return_total,
    'merchandiseRefund', abs(return_sale.subtotal),
    'refundTax', corrected_return_tax
  );
end;
$$;

revoke all on function public.get_returnable_transaction(uuid, text, text) from public;
revoke all on function public.process_pos_return(uuid, uuid, jsonb, text, text, text) from public;
revoke all on function public.get_returnable_transaction_base(uuid, text, text) from public;
revoke all on function public.process_pos_return_base(uuid, uuid, jsonb, text, text, text) from public;
grant execute on function public.get_returnable_transaction(uuid, text, text) to anon, authenticated;
grant execute on function public.process_pos_return(uuid, uuid, jsonb, text, text, text) to anon, authenticated;
