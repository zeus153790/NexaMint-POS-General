create or replace function public.list_store_cash_shifts(
  target_store_id uuid,
  target_branch_id uuid default null,
  terminal_token text default null,
  include_closed boolean default false
)
returns table (
  id uuid,
  store_id uuid,
  branch_id uuid,
  branch_name text,
  member_id uuid,
  cashier_name text,
  terminal_label text,
  opened_at timestamptz,
  opening_float numeric,
  expected_cash numeric,
  counted_cash numeric,
  variance numeric,
  status text,
  note text,
  closed_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  terminal_identity record;
  scoped_branch_id uuid := target_branch_id;
  is_store_manager boolean := false;
begin
  if target_store_id is null then
    raise exception 'A valid store is required';
  end if;

  if auth.uid() is not null then
    is_store_manager := app.is_platform_admin() or exists (
      select 1 from public.stores store_row
      where store_row.id = target_store_id
        and store_row.owner_user_id = auth.uid()
    );
  end if;

  select * into terminal_identity
  from app.cashier_terminal_identity(target_store_id, terminal_token);

  if not is_store_manager then
    if terminal_identity.device_id is null then
      raise exception 'A valid owner or staff terminal session is required';
    end if;

    if scoped_branch_id is not null and scoped_branch_id <> terminal_identity.branch_id then
      raise exception 'This terminal can only view shifts for its assigned branch';
    end if;
    scoped_branch_id := terminal_identity.branch_id;
  elsif scoped_branch_id is not null and not exists (
    select 1 from public.branches branch_row
    where branch_row.id = scoped_branch_id
      and branch_row.store_id = target_store_id
  ) then
    raise exception 'Branch does not belong to this store';
  end if;

  return query
  select
    shift_row.id,
    shift_row.store_id,
    shift_row.branch_id,
    branch_row.name,
    shift_row.member_id,
    member_row.name,
    device_row.label,
    shift_row.opened_at,
    shift_row.opening_float,
    coalesce(
      case when shift_row.status = 'open' then app.cash_shift_expected_cash(shift_row.id) end,
      shift_row.expected_cash,
      shift_row.opening_float
    ),
    shift_row.counted_cash,
    shift_row.variance,
    shift_row.status,
    shift_row.note,
    shift_row.closed_at
  from public.cash_shifts shift_row
  join public.branches branch_row
    on branch_row.id = shift_row.branch_id
    and branch_row.store_id = target_store_id
  join public.store_members member_row
    on member_row.id = shift_row.member_id
    and member_row.store_id = target_store_id
  join public.cashier_terminal_devices device_row
    on device_row.id = shift_row.device_id
    and device_row.store_id = target_store_id
  where shift_row.store_id = target_store_id
    and (scoped_branch_id is null or shift_row.branch_id = scoped_branch_id)
    and (include_closed or shift_row.status = 'open')
    and (
      is_store_manager
      or (terminal_identity.member_role = 'manager' and shift_row.branch_id = terminal_identity.branch_id)
      or (shift_row.branch_id = terminal_identity.branch_id and shift_row.member_id = terminal_identity.member_id)
    )
  order by (shift_row.status = 'open') desc, shift_row.opened_at desc
  limit 100;
end;
$$;

revoke all on function public.list_store_cash_shifts(uuid, uuid, text, boolean) from public;
grant execute on function public.list_store_cash_shifts(uuid, uuid, text, boolean) to anon, authenticated;
