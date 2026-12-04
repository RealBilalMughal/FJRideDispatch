-- ORS API Key Manager: multi-key rotation with auto-switch on rate limit
create table public.ors_api_keys (
  id            uuid        primary key default gen_random_uuid(),
  ref_no        bigint      not null unique default nextval('public.ref_no_seq'),
  account_name  text        not null,
  account_email text,
  api_key       text        not null,
  is_active     boolean     not null default false,
  usage_today   int         not null default 0,
  usage_date    date,
  created_at    timestamptz not null default now()
);

alter table public.ors_api_keys enable row level security;

-- Only super_admin can read / write keys (they contain live API credentials)
create policy "ors_keys_super_admin"
  on public.ors_api_keys
  for all
  using  (private.current_user_role() = 'super_admin')
  with check (private.current_user_role() = 'super_admin');

-- RPC: increment today's usage for one key (resets counter when date rolls over)
create or replace function public.ors_key_inc(key_id uuid)
returns void language sql security definer
set search_path = public, private
as $$
  update public.ors_api_keys
  set
    usage_today = case
      when usage_date = current_date then usage_today + 1
      else 1
    end,
    usage_date = current_date
  where id = key_id;
$$;

-- RPC: set exactly one key active (all others become inactive atomically)
create or replace function public.ors_key_set_active(key_id uuid)
returns void language sql security definer
set search_path = public, private
as $$
  update public.ors_api_keys set is_active = (id = key_id);
$$;

-- RPC: deactivate exhausted key, activate the next one by ref_no order.
-- Returns the new active key's id (null = no other key available).
-- Called by the Edge Function on a 429 response.
create or replace function public.ors_key_switch(exhausted_id uuid)
returns uuid language plpgsql security definer
set search_path = public, private
as $$
declare
  next_id uuid;
begin
  update public.ors_api_keys set is_active = false where id = exhausted_id;
  select id into next_id
  from public.ors_api_keys
  where not is_active
  order by ref_no
  limit 1;
  if next_id is not null then
    update public.ors_api_keys set is_active = true where id = next_id;
  end if;
  return next_id;
end;
$$;

-- Grant execute: authenticated users call ors_key_set_active from the UI;
-- service_role calls ors_key_inc + ors_key_switch from Edge Functions.
grant execute on function public.ors_key_inc(uuid)        to service_role;
grant execute on function public.ors_key_switch(uuid)     to service_role;
grant execute on function public.ors_key_set_active(uuid) to authenticated, service_role;
