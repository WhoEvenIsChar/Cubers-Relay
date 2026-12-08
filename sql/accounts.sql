-- Cubers accounts. Lives in its own schema; the tables are not reachable from the API, only the cubers_* functions are.
create schema if not exists cubers;
revoke all on schema cubers from public, anon, authenticated;

create table if not exists cubers.accounts (
  id bigserial primary key,
  name text not null,
  name_lower text not null unique,
  pass_hash text not null,
  color text,
  fails int not null default 0,
  locked_until timestamptz,
  is_admin boolean not null default false,        -- the very first account (the game's owner)
  banned boolean not null default false,
  ban_reason text,
  created_at timestamptz not null default now()
);
create table if not exists cubers.sessions (
  token_hash text primary key,
  account_id bigint not null references cubers.accounts(id) on delete cascade,
  created_at timestamptz not null default now(),
  last_used timestamptz not null default now()
);
create index if not exists cubers_sessions_acc on cubers.sessions(account_id);
create table if not exists cubers.friends (
  requester bigint not null references cubers.accounts(id) on delete cascade,
  target bigint not null references cubers.accounts(id) on delete cascade,
  accepted boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (requester, target),
  check (requester <> target)
);
alter table cubers.accounts enable row level security;
alter table cubers.sessions enable row level security;
alter table cubers.friends enable row level security;
revoke all on all tables in schema cubers from public, anon, authenticated;

create or replace function cubers._new_session(p_id bigint) returns text
language plpgsql security definer set search_path = cubers, extensions, public as $$
declare t text;
begin
  t := encode(gen_random_bytes(24), 'hex');
  insert into cubers.sessions(token_hash, account_id) values (encode(digest(t, 'sha256'), 'hex'), p_id);
  delete from cubers.sessions where account_id = p_id and token_hash not in
    (select token_hash from cubers.sessions where account_id = p_id order by last_used desc limit 8);
  return t;
end $$;

create or replace function cubers._acct(p_token text) returns bigint
language sql security definer set search_path = cubers, extensions, public as $$
  select account_id from cubers.sessions where token_hash = encode(digest(coalesce(p_token,''), 'sha256'), 'hex');
$$;

create or replace function public.cubers_signup(p_name text, p_pass text, p_color text) returns json
language plpgsql security definer set search_path = cubers, extensions, public as $$
declare new_id bigint; n text := btrim(coalesce(p_name,''));
begin
  if n !~ '^[A-Za-z0-9_ .-]{3,14}$' then return json_build_object('ok', false, 'err', 'name'); end if;
  if length(coalesce(p_pass,'')) < 4 or length(p_pass) > 64 then return json_build_object('ok', false, 'err', 'pass'); end if;
  if (select count(*) from cubers.accounts where created_at > now() - interval '1 minute') > 30 then return json_build_object('ok', false, 'err', 'busy'); end if;
  if exists (select 1 from cubers.accounts where name_lower = lower(n)) then return json_build_object('ok', false, 'err', 'taken'); end if;
  if exists (select 1 from cubers.accounts) and lower(n) in ('admin','administrator','mod','moderator','staff','owner','system','support','server','cubers','cuber') then return json_build_object('ok', false, 'err', 'taken'); end if;
  insert into cubers.accounts(name, name_lower, pass_hash, color, is_admin)
    values (n, lower(n), crypt(p_pass, gen_salt('bf', 8)), case when p_color ~ '^#[0-9a-fA-F]{6}$' then lower(p_color) end, not exists (select 1 from cubers.accounts)) returning id into new_id;
  return json_build_object('ok', true, 'name', n, 'color', p_color, 'token', cubers._new_session(new_id), 'admin', (select is_admin from cubers.accounts where id = new_id));
end $$;

create or replace function public.cubers_login(p_name text, p_pass text) returns json
language plpgsql security definer set search_path = cubers, extensions, public as $$
declare a cubers.accounts%rowtype;
begin
  select * into a from cubers.accounts where name_lower = lower(btrim(coalesce(p_name,'')));
  if not found then return json_build_object('ok', false, 'err', 'bad'); end if;
  if a.locked_until is not null and a.locked_until > now() then return json_build_object('ok', false, 'err', 'locked'); end if;
  if a.pass_hash = crypt(coalesce(p_pass,''), a.pass_hash) then
    if a.banned then return json_build_object('ok', false, 'err', 'banned'); end if;
    update cubers.accounts set fails = 0, locked_until = null where id = a.id;
    return json_build_object('ok', true, 'name', a.name, 'color', a.color, 'token', cubers._new_session(a.id), 'admin', a.is_admin);
  end if;
  update cubers.accounts set
    locked_until = case when fails + 1 >= 5 then now() + interval '5 minutes' else locked_until end,
    fails = case when fails + 1 >= 5 then 0 else fails + 1 end
  where id = a.id;
  return json_build_object('ok', false, 'err', 'bad');
end $$;

create or replace function public.cubers_verify(p_token text) returns json
language plpgsql security definer set search_path = cubers, extensions, public as $$
declare a cubers.accounts%rowtype; aid bigint := cubers._acct(p_token);
begin
  if aid is null then return json_build_object('ok', false); end if;
  select * into a from cubers.accounts where id = aid;
  if a.banned then return json_build_object('ok', false, 'err', 'banned'); end if;
  update cubers.sessions set last_used = now() where token_hash = encode(digest(p_token, 'sha256'), 'hex');
  return json_build_object('ok', true, 'name', a.name, 'color', a.color, 'admin', a.is_admin);
end $$;

create or replace function public.cubers_logout(p_token text) returns json
language plpgsql security definer set search_path = cubers, extensions, public as $$
begin
  delete from cubers.sessions where token_hash = encode(digest(coalesce(p_token,''), 'sha256'), 'hex');
  return json_build_object('ok', true);
end $$;

create or replace function public.cubers_change_pass(p_token text, p_old text, p_new text) returns json
language plpgsql security definer set search_path = cubers, extensions, public as $$
declare a cubers.accounts%rowtype; aid bigint := cubers._acct(p_token);
begin
  if aid is null then return json_build_object('ok', false, 'err', 'login'); end if;
  if length(coalesce(p_new,'')) < 4 or length(p_new) > 64 then return json_build_object('ok', false, 'err', 'pass'); end if;
  select * into a from cubers.accounts where id = aid;
  if a.locked_until is not null and a.locked_until > now() then return json_build_object('ok', false, 'err', 'locked'); end if;
  if a.pass_hash <> crypt(coalesce(p_old,''), a.pass_hash) then
    update cubers.accounts set
      locked_until = case when fails + 1 >= 5 then now() + interval '5 minutes' else locked_until end,
      fails = case when fails + 1 >= 5 then 0 else fails + 1 end
    where id = aid;
    return json_build_object('ok', false, 'err', 'bad');
  end if;
  update cubers.accounts set pass_hash = crypt(p_new, gen_salt('bf', 8)), fails = 0, locked_until = null where id = aid;
  delete from cubers.sessions where account_id = aid;          -- other devices must log in again
  return json_build_object('ok', true, 'token', cubers._new_session(aid));
end $$;

create or replace function public.cubers_set_color(p_token text, p_color text) returns json
language plpgsql security definer set search_path = cubers, extensions, public as $$
declare aid bigint := cubers._acct(p_token);
begin
  if aid is null or p_color !~ '^#[0-9a-fA-F]{6}$' then return json_build_object('ok', false); end if;
  update cubers.accounts set color = lower(p_color) where id = aid;
  return json_build_object('ok', true);
end $$;

create or replace function public.cubers_name_taken(p_name text) returns boolean
language sql security definer set search_path = cubers, extensions, public as $$
  select exists (select 1 from cubers.accounts where name_lower = lower(btrim(coalesce(p_name,''))));
$$;

create or replace function public.cubers_friend_request(p_token text, p_name text) returns json
language plpgsql security definer set search_path = cubers, extensions, public as $$
declare me bigint := cubers._acct(p_token); other bigint;
begin
  if me is null then return json_build_object('ok', false, 'err', 'login'); end if;
  select id into other from cubers.accounts where name_lower = lower(btrim(coalesce(p_name,'')));
  if other is null then return json_build_object('ok', false, 'err', 'nouser'); end if;
  if other = me then return json_build_object('ok', false, 'err', 'self'); end if;
  if exists (select 1 from cubers.friends where accepted and ((requester = me and target = other) or (requester = other and target = me))) then
    return json_build_object('ok', false, 'err', 'already'); end if;
  if exists (select 1 from cubers.friends where requester = other and target = me) then
    update cubers.friends set accepted = true where requester = other and target = me;
    return json_build_object('ok', true, 'state', 'friends');
  end if;
  if (select count(*) from cubers.friends where requester = me) >= 200 then return json_build_object('ok', false, 'err', 'many'); end if;
  insert into cubers.friends(requester, target) values (me, other) on conflict do nothing;
  return json_build_object('ok', true, 'state', 'sent');
end $$;

create or replace function public.cubers_friend_respond(p_token text, p_name text, p_accept boolean) returns json
language plpgsql security definer set search_path = cubers, extensions, public as $$
declare me bigint := cubers._acct(p_token); other bigint;
begin
  if me is null then return json_build_object('ok', false, 'err', 'login'); end if;
  select id into other from cubers.accounts where name_lower = lower(btrim(coalesce(p_name,'')));
  if other is null then return json_build_object('ok', false); end if;
  if p_accept then update cubers.friends set accepted = true where requester = other and target = me;
  else delete from cubers.friends where requester = other and target = me and not accepted; end if;
  return json_build_object('ok', true);
end $$;

create or replace function public.cubers_friend_remove(p_token text, p_name text) returns json
language plpgsql security definer set search_path = cubers, extensions, public as $$
declare me bigint := cubers._acct(p_token); other bigint;
begin
  if me is null then return json_build_object('ok', false, 'err', 'login'); end if;
  select id into other from cubers.accounts where name_lower = lower(btrim(coalesce(p_name,'')));
  if other is null then return json_build_object('ok', false); end if;
  delete from cubers.friends where (requester = me and target = other) or (requester = other and target = me);
  return json_build_object('ok', true);
end $$;

create or replace function public.cubers_friends(p_token text) returns json
language plpgsql security definer set search_path = cubers, extensions, public as $$
declare me bigint := cubers._acct(p_token);
begin
  if me is null then return json_build_object('ok', false); end if;
  return json_build_object('ok', true,
    'friends', coalesce((select json_agg(a.name order by a.name_lower) from cubers.friends f join cubers.accounts a on a.id = case when f.requester = me then f.target else f.requester end
                          where f.accepted and (f.requester = me or f.target = me)), '[]'::json),
    'incoming', coalesce((select json_agg(a.name order by a.name_lower) from cubers.friends f join cubers.accounts a on a.id = f.requester where not f.accepted and f.target = me), '[]'::json),
    'outgoing', coalesce((select json_agg(a.name order by a.name_lower) from cubers.friends f join cubers.accounts a on a.id = f.target where not f.accepted and f.requester = me), '[]'::json));
end $$;

create or replace function public.cubers_admin_ban(p_token text, p_name text, p_ban boolean, p_reason text) returns json
language plpgsql security definer set search_path = cubers, extensions, public as $$
declare aid bigint := cubers._acct(p_token); target cubers.accounts%rowtype;
begin
  if aid is null or not (select is_admin from cubers.accounts where id = aid) then return json_build_object('ok', false, 'err', 'admin'); end if;
  select * into target from cubers.accounts where name_lower = lower(btrim(coalesce(p_name,'')));
  if not found then return json_build_object('ok', false, 'err', 'nouser'); end if;
  if target.is_admin then return json_build_object('ok', false, 'err', 'self'); end if;
  update cubers.accounts set banned = p_ban, ban_reason = case when p_ban then left(coalesce(p_reason,''), 200) end where id = target.id;
  if p_ban then delete from cubers.sessions where account_id = target.id; end if;
  return json_build_object('ok', true, 'name', target.name);
end $$;

revoke all on function cubers._new_session(bigint), cubers._acct(text) from public, anon, authenticated;
do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'cubers\_%' loop
    execute 'revoke all on function ' || f || ' from public';
    execute 'grant execute on function ' || f || ' to anon, authenticated, service_role';
  end loop;
end $$;
