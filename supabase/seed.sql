-- ============================================================================
-- Synthetic Development Seed Data (NO real patient data)
-- Run staff account seeding with: npm run seed (hashes passwords with scrypt)
-- ============================================================================

INSERT INTO public.role (role_name)
VALUES
    ('Receptionist'),
    ('Medical Officer'),
    ('Pharmacist'),
    ('DMO_Administrator'),
    ('Triage Nurse')
ON CONFLICT (role_name) DO NOTHING;

INSERT INTO public.consultation_room (room_code, room_name, is_active)
VALUES
    ('RM-01', 'OPD Consultation Room 1', TRUE),
    ('RM-02', 'OPD Consultation Room 2', TRUE),
    ('RM-03', 'OPD Procedure & Immunization Room', TRUE)
ON CONFLICT (room_code) DO NOTHING;

-- Vaccine catalogue. Schedules are intentionally marked unapproved until
-- verified by the hospital's District Medical Officer (DMO).
INSERT INTO public.vaccine (vaccine_name, regimen, description, schedule_days, is_schedule_approved)
VALUES
    ('ARV', 'Hospital-approved post-exposure regimen (pending DMO confirmation)', 'Anti-Rabies Vaccine', NULL, FALSE),
    ('Tetanus', 'Hospital-approved TT regimen (pending DMO confirmation)', 'Tetanus Toxoid Vaccine', NULL, FALSE)
ON CONFLICT (LOWER(TRIM(vaccine_name))) DO NOTHING;

-- Synthetic pharmacy inventory catalogue for development/testing
INSERT INTO public.medication (medication_name, strength, form, unit, stock_quantity, low_stock_threshold, storage_location)
VALUES
    ('Paracetamol', '500mg', 'Tablet', 'Tabs', 1850, 100, 'A-12'),
    ('Amoxicillin', '500mg', 'Capsule', 'Caps', 420, 50, 'B-04'),
    ('Cetirizine', '10mg', 'Tablet', 'Tabs', 18, 25, 'C-88'),
    ('Metformin', '500mg', 'Tablet', 'Tabs', 980, 100, 'A-03'),
    ('Losartan', '50mg', 'Tablet', 'Tabs', 350, 50, 'D-12'),
    ('Omeprazole', '20mg', 'Capsule', 'Caps', 210, 40, 'B-11'),
    ('Antacid Suspension', '200ml', 'Syrup', 'Bottle', 42, 15, 'C-02'),
    ('Salbutamol', '2mg', 'Tablet', 'Tabs', 7, 20, 'C-17'),
    ('Atorvastatin', '10mg', 'Tablet', 'Tabs', 500, 50, 'A-21')
ON CONFLICT (
    LOWER(TRIM(medication_name)),
    LOWER(TRIM(COALESCE(strength, ''))),
    LOWER(TRIM(COALESCE(form, '')))
) DO NOTHING;

-- Synthetic batch records aligned with catalogue items
INSERT INTO public.medication_batch (medication_id, batch_number, expiry_date, quantity_available, storage_location)
SELECT m.medication_id, b.batch_number, b.expiry_date::date, m.stock_quantity, m.storage_location
FROM public.medication m
JOIN (VALUES
    ('Paracetamol', '500mg', 'DEV-PCM-2704', '2028-04-30'),
    ('Amoxicillin', '500mg', 'DEV-AMX-2711', '2027-11-30'),
    ('Cetirizine', '10mg', 'DEV-CTZ-2709', '2027-09-30'),
    ('Metformin', '500mg', 'DEV-MET-2806', '2028-06-30'),
    ('Losartan', '50mg', 'DEV-LOS-2802', '2028-02-28'),
    ('Omeprazole', '20mg', 'DEV-OMP-2803', '2028-03-31'),
    ('Antacid Suspension', '200ml', 'DEV-ANT-2801', '2028-01-31'),
    ('Salbutamol', '2mg', 'DEV-SLB-2710', '2027-10-31'),
    ('Atorvastatin', '10mg', 'DEV-ATV-2805', '2028-05-31')
) AS b(name, strength, batch_number, expiry_date)
    ON LOWER(m.medication_name) = LOWER(b.name)
   AND LOWER(COALESCE(m.strength, '')) = LOWER(b.strength)
ON CONFLICT (medication_id, batch_number) DO NOTHING;
