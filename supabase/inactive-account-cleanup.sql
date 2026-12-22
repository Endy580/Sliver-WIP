-- Skillshot: delete accounts that have been inactive for more than 3.5 months.
--
-- Paste into Supabase > SQL Editor > New query and click Run. Safe to run again.
--
-- "Inactive" means ALL of these are older than 3 months 15 days:
--   * when the account was created
--   * the last sign-in
--   * the last cloud save (the game saves whenever a signed-in player plays)
--   * the last time any of their sign-in sessions was used or refreshed
--     (so a player who stays signed in for months still counts as active)
-- If any one of those is recent, the account is kept.
-- Deleting the auth user also deletes their save (saves.user_id ... on delete cascade).
--
-- Runs every day at 08:00 UTC (3 AM Eastern) with Supabase Cron (pg_cron).
-- Everything lives in a schema the Data API does not expose, so nobody can call it
-- from the browser. Only the scheduler (as postgres) runs it.

create extension if not exists pg_cron;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

-- One row per run, so you can see what it did.
create table if not exists private.cleanup_log (
  ran_at  timestamptz not null default now(),
  deleted integer     not null
);
revoke all on private.cleanup_log from public, anon, authenticated;

-- Accounts that would be deleted right now (for checking before or after).
create or replace view private.inactive_accounts as
with activity as (
  select u.id,
         u.email,
         greatest(
           u.created_at,
           coalesce(u.last_sign_in_at, u.created_at),
           coalesce((select s.updated_at from public.saves s where s.user_id = u.id), u.created_at),
           coalesce((select max(greatest(se.updated_at, se.created_at)) from auth.sessions se where se.user_id = u.id), u.created_at)
         ) as last_active
  from auth.users u
)
select id, email, last_active
from activity
where last_active < now() - interval '3 months 15 days';
revoke all on private.inactive_accounts from public, anon, authenticated;

create or replace function private.delete_inactive_accounts(max_rows integer default 500)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  n integer;
begin
  with doomed as (
    select id from private.inactive_accounts limit max_rows
  )
  delete from auth.users u using doomed d where u.id = d.id;
  get diagnostics n = row_count;
  insert into private.cleanup_log (deleted) values (n);
  delete from private.cleanup_log where ran_at < now() - interval '1 year';
  return n;
end $$;
revoke all on function private.delete_inactive_accounts(integer) from public, anon, authenticated;

-- Schedule it (re-running this file just updates the same job).
select cron.schedule(
  'delete-inactive-accounts',
  '0 8 * * *',
  $$select private.delete_inactive_accounts()$$
);

-- Useful afterwards:
--   select * from private.inactive_accounts;          -- who would go today
--   select * from private.cleanup_log order by ran_at desc limit 20;
--   select * from cron.job_run_details order by start_time desc limit 5;
--   select cron.unschedule('delete-inactive-accounts');  -- turn it off
