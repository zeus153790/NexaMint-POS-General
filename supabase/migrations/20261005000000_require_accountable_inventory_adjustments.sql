-- A stock count difference or write-off changes the inventory truth. Keep an
-- explanation on every adjustment so owners can investigate it later.

create or replace function app.require_inventory_adjustment_reason()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.movement_type = 'adjustment'
    and nullif(btrim(coalesce(new.reason, '')), '') is null then
    raise exception 'Inventory adjustments require a reason';
  end if;

  return new;
end;
$$;

drop trigger if exists "10_require_inventory_adjustment_reason" on public.inventory_movements;
create trigger "10_require_inventory_adjustment_reason"
before insert on public.inventory_movements
for each row
execute function app.require_inventory_adjustment_reason();

revoke all on function app.require_inventory_adjustment_reason() from public;
