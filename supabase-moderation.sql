create table if not exists public.moderation_actions (
  id uuid primary key default gen_random_uuid(),
  target_session_id text not null,
  target_pseudo text,
  action_type text not null,
  reason text,
  expires_at bigint,
  created_at bigint not null default (extract(epoch from now()) * 1000)::bigint,
  issued_by_session_id text,
  issued_by_pseudo text
);

alter table public.moderation_actions
  drop constraint if exists moderation_actions_action_type_check;

alter table public.moderation_actions
  add constraint moderation_actions_action_type_check
  check (action_type in ('ban', 'mute', 'kick', 'panel_cooldown', 'panel_unlock'));

create index if not exists moderation_actions_target_session_idx
  on public.moderation_actions (target_session_id, action_type, created_at desc);

alter table public.moderation_actions enable row level security;

do $$
begin
  if not exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename = 'moderation_actions'
      and policyname = 'Public can read moderation actions'
  ) then
    create policy "Public can read moderation actions"
      on public.moderation_actions
      for select
      using (true);
  end if;

  if not exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename = 'moderation_actions'
      and policyname = 'Public can insert moderation actions'
  ) then
    create policy "Public can insert moderation actions"
      on public.moderation_actions
      for insert
      with check (true);
  end if;
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'moderation_actions'
  ) then
    alter publication supabase_realtime add table public.moderation_actions;
  end if;
end $$;

create table if not exists public.admin_accounts (
  id uuid primary key default gen_random_uuid(),
  identifier text not null,
  identifier_normalized text not null unique,
  password_hash text not null,
  role text not null default 'moderator',
  created_at bigint not null default (extract(epoch from now()) * 1000)::bigint
);

alter table public.admin_accounts
  drop constraint if exists admin_accounts_role_check;

alter table public.admin_accounts
  add constraint admin_accounts_role_check
  check (role in ('owner', 'moderator'));

create index if not exists admin_accounts_identifier_idx
  on public.admin_accounts (identifier_normalized);

insert into public.admin_accounts (identifier, identifier_normalized, password_hash, role)
values ('redenfer', 'redenfer', '362d7e1601fd78165434611a7b186642630c89f60c0d4f047343e5e65f4176b3', 'owner')
on conflict (identifier_normalized) do update
set identifier = excluded.identifier,
    password_hash = excluded.password_hash,
    role = excluded.role;

alter table public.admin_accounts enable row level security;

do $$
begin
  if not exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename = 'admin_accounts'
      and policyname = 'Public can read admin accounts'
  ) then
    create policy "Public can read admin accounts"
      on public.admin_accounts
      for select
      using (true);
  end if;

  if not exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename = 'admin_accounts'
      and policyname = 'Public can insert admin accounts'
  ) then
    create policy "Public can insert admin accounts"
      on public.admin_accounts
      for insert
      with check (true);
  end if;

  if not exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename = 'admin_accounts'
      and policyname = 'Public can delete admin accounts'
  ) then
    create policy "Public can delete admin accounts"
      on public.admin_accounts
      for delete
      using (true);
  end if;
end $$;

create table if not exists public.site_commands (
  id uuid primary key default gen_random_uuid(),
  command_type text not null,
  issued_by_session_id text,
  issued_by_identifier text,
  created_at bigint not null default (extract(epoch from now()) * 1000)::bigint
);

alter table public.site_commands
  drop constraint if exists site_commands_type_check;

alter table public.site_commands
  add constraint site_commands_type_check
  check (command_type in ('reload_all'));

create index if not exists site_commands_created_idx
  on public.site_commands (created_at desc);

alter table public.site_commands enable row level security;

do $$
begin
  if not exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename = 'site_commands'
      and policyname = 'Public can read site commands'
  ) then
    create policy "Public can read site commands"
      on public.site_commands
      for select
      using (true);
  end if;

  if not exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename = 'site_commands'
      and policyname = 'Public can insert site commands'
  ) then
    create policy "Public can insert site commands"
      on public.site_commands
      for insert
      with check (true);
  end if;

  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'site_commands'
  ) then
    alter publication supabase_realtime add table public.site_commands;
  end if;
end $$;
