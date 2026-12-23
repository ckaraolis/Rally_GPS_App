-- Run once in Supabase SQL Editor so race control can issue driver join codes.
-- Safe to re-run: adds rally_id so each rally keeps its own entries.

create table if not exists rally_join_codes (
  code text primary key,
  rally_id uuid,
  car_number text not null,
  driver_name text not null,
  created_at timestamptz not null default now()
);

alter table rally_join_codes
  add column if not exists rally_id uuid;

drop index if exists rally_join_codes_car_number_lower_idx;

create unique index if not exists rally_join_codes_rally_car_lower_idx
  on rally_join_codes (rally_id, lower(car_number));

create index if not exists rally_join_codes_rally_id_idx
  on rally_join_codes (rally_id);

alter table rally_join_codes enable row level security;
