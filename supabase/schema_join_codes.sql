-- Run once in Supabase SQL Editor so race control can issue driver join codes.

create table if not exists rally_join_codes (
  code text primary key,
  car_number text not null,
  driver_name text not null,
  created_at timestamptz not null default now()
);

create unique index if not exists rally_join_codes_car_number_lower_idx
  on rally_join_codes (lower(car_number));

alter table rally_join_codes enable row level security;
