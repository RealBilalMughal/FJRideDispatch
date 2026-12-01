-- Vehicle driver PIN for odometer login
-- Each vehicle gets a 4-digit PIN; drivers sign in with vehicle_no + PIN
-- rather than a phone number + password.

alter table public.vehicles
  add column if not exists driver_pin varchar(4);
