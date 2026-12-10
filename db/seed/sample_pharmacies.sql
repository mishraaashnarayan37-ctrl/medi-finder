-- MedFinder: sample areas and pharmacies (not real businesses).
-- Same data as the prototype's built-in demo. Safe to run more than once.

BEGIN;

INSERT INTO areas (name, lat, lng) VALUES
  ('Boisar West', 19.800, 72.744),
  ('Boisar East', 19.802, 72.762),
  ('Tarapur',     19.815, 72.715),
  ('Palghar',     19.697, 72.765)
ON CONFLICT (name) DO NOTHING;

INSERT INTO pharmacies (name, area_id, address, phone, lat, lng, hours, open_24h)
SELECT s.name, a.id, 'Sample address, ' || s.area, '0000000000', s.lat, s.lng, s.hours, s.open_24h
FROM (VALUES
  ('Example Pharmacy 1', 'Boisar West', 19.8010, 72.7460, '8 am – 10 pm', false),
  ('Example Pharmacy 2', 'Boisar West', 19.7975, 72.7405, '9 am – 9 pm',  false),
  ('Example Pharmacy 3', 'Boisar East', 19.8030, 72.7600, '24 hours',     true),
  ('Example Pharmacy 4', 'Boisar East', 19.8055, 72.7665, '8 am – 11 pm', false),
  ('Example Pharmacy 5', 'Tarapur',     19.8140, 72.7180, '9 am – 10 pm', false),
  ('Example Pharmacy 6', 'Tarapur',     19.8175, 72.7120, '24 hours',     true),
  ('Example Pharmacy 7', 'Palghar',     19.7000, 72.7640, '8 am – 10 pm', false),
  ('Example Pharmacy 8', 'Palghar',     19.6940, 72.7690, '24 hours',     true)
) AS s(name, area, lat, lng, hours, open_24h)
JOIN areas a ON a.name = s.area
WHERE NOT EXISTS (
  SELECT 1 FROM pharmacies p WHERE p.name = s.name AND p.area_id = a.id
);

COMMIT;
