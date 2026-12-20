-- U4b post-migration test: run AFTER 20261220190000. Read-only.
do $$
declare fn text;
begin
  foreach fn in array array[
    'public.set_product_trade_fields(uuid,uuid,numeric,text,numeric,numeric,text)',
    'public.save_product_variant(uuid,uuid,uuid,uuid,text,text,text,numeric,numeric,numeric,boolean)',
    'public.set_customer_price_tier(uuid,uuid,text)',
    'public.set_customer_product_price(uuid,uuid,uuid,numeric)',
    'public.list_customer_product_prices(uuid,uuid)',
    'public.update_platform_subscription(uuid,text,text,timestamptz,integer,numeric)',
    'public.create_platform_invoice(uuid,numeric,date,date,date,text,uuid)',
    'public.list_platform_invoices(uuid)',
    'public.record_platform_invoice_payment(uuid,text,text,timestamptz)',
    'public.void_platform_invoice(uuid)'
  ] loop
    if to_regprocedure(fn) is null then raise exception 'U4b TEST FAIL: % missing', fn; end if;
    if has_function_privilege('anon', fn, 'execute') then
      raise exception 'U4b TEST FAIL: anon can execute %', fn;
    end if;
  end loop;
  if to_regprocedure('public.list_terminal_customer_prices(uuid,text,uuid)') is null then
    raise exception 'U4b TEST FAIL: terminal customer prices RPC missing';
  end if;
  if 'wholesale' = any (app.plan_modules('starter')) then
    raise exception 'U4b TEST FAIL: wholesale leaked into starter plan';
  end if;
  if not ('wholesale' = any (app.plan_modules('pro'))) then
    raise exception 'U4b TEST FAIL: wholesale missing from pro plan';
  end if;
  if pg_get_functiondef('public.record_offline_transaction_base(jsonb,text)'::regprocedure)
       not like '%Wholesale pricing is not allowed%' then
    raise exception 'U4b TEST FAIL: sale base lost wholesale gate';
  end if;
  if pg_get_functiondef('public.record_offline_transaction_branch_unscoped(jsonb,text)'::regprocedure)
       not like '%Credit limit exceeded%' then
    raise exception 'U4b TEST FAIL: wrapper lost U4a khaata check';
  end if;
  if pg_get_functiondef('public.get_terminal_catalog(uuid,text)'::regprocedure)
       not like '%product_variants_json%' then
    raise exception 'U4b TEST FAIL: terminal catalog has no variants';
  end if;
  raise notice 'U4b TEST PASS: wholesale/pack/variants/billing objects present and gated.';
end $$;
