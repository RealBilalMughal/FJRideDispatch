-- Per-city maximum estimated travel time for grouped Smart Planner rides.
alter table public.cities
  add column if not exists club_ride_max_travel_min integer not null default 70;
