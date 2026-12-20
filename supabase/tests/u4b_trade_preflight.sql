-- U4b preflight: run BEFORE 20261220190000. Read-only.
do $$
begin
  if to_regprocedure('public.record_supplier_payable(uuid, uuid, numeric, numeric, text, date, text, text, uuid)') is null then
    raise exception 'PREFLIGHT FAIL: apply U1, U2, U3 and U4a first.';
  end if;
  if to_regclass('public.branch_variant_inventory') is not null then
    raise notice 'PREFLIGHT: U4b objects already exist; migration is re-run safe.';
  end if;
  raise notice 'PREFLIGHT PASS: ready for U4b 20261220190000.';
end $$;
select count(*) as existing_variants from public.product_variants;
select plan, count(*) as clients from public.platform_clients group by plan order by plan;
