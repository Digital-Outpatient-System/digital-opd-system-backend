process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { Pool } = require('pg');

const TEST_DB_URL = process.env.TEST_DATABASE_URL || '';
const isLocal = (() => {
    try {
        const u = new URL(TEST_DB_URL);
        return u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    } catch {
        return false;
    }
})();

if (!isLocal) {
    test('PostgreSQL integration suite skipped (set local TEST_DATABASE_URL)', { skip: true }, () => {});
} else {
    const db = require('../src/config/db');
    const app = require('../src/app');

    const ADMIN_DB_URL = process.env.TEST_ADMIN_DATABASE_URL || TEST_DB_URL;
    const SEED_PASSWORD = process.env.SEED_DEFAULT_PASSWORD || 'OpdDev!2026';

    let server;
    let baseUrl;
    let appPool;
    let adminPool;

    async function api(method, url, { token, body, headers = {} } = {}) {
        const res = await fetch(`${baseUrl}${url}`, {
            method,
            headers: {
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
                ...headers,
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const data = await res.json().catch(() => null);
        return { status: res.status, headers: res.headers, body: data };
    }

    async function loginAs(username, password = SEED_PASSWORD) {
        const res = await api('POST', '/api/auth/login', {
            body: { username, password, includeToken: true },
        });
        assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.body)}`);
        return { token: res.body.data.session_token, user: res.body.data.user };
    }

    test.before(async () => {
        appPool = new Pool({ connectionString: TEST_DB_URL, max: 25 });
        adminPool = new Pool({ connectionString: ADMIN_DB_URL, max: 5 });
        db.setPool(appPool);

        server = await new Promise((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    test.after(async () => {
        if (server) await new Promise((resolve) => server.close(resolve));
        if (appPool) await appPool.end();
        if (adminPool) await adminPool.end();
    });

    test('DB security: runtime role opd_app cannot mutate/truncate audit_log or delete clinical rows; anon/authenticated denied', async () => {
        const rlsCheck = await adminPool.query(
            `SELECT relname, relrowsecurity FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relkind = 'r'
             ORDER BY relname`
        );
        assert.ok(rlsCheck.rows.length >= 21, `Expected >=21 tables, got ${rlsCheck.rows.length}`);
        for (const row of rlsCheck.rows) {
            assert.equal(row.relrowsecurity, true, `RLS must be enabled on ${row.relname}`);
        }

        // Verify runtime opd_app is strictly unprivileged
        await assert.rejects(
            appPool.query("UPDATE public.audit_log SET action = 'TAMPER'"),
            /permission denied|append-only/i
        );
        await assert.rejects(
            appPool.query('DELETE FROM public.audit_log'),
            /permission denied|append-only/i
        );
        await assert.rejects(
            appPool.query('TRUNCATE public.audit_log'),
            /permission denied|append-only/i
        );
        await assert.rejects(
            appPool.query('DELETE FROM public.patient'),
            /permission denied/i
        );
        await assert.rejects(
            appPool.query('DELETE FROM public.consultation'),
            /permission denied/i
        );
        await assert.rejects(
            appPool.query('DELETE FROM public.prescription'),
            /permission denied/i
        );

        // Even as owner, append-only triggers reject UPDATE/DELETE/TRUNCATE on audit_log
        await assert.rejects(
            adminPool.query("UPDATE public.audit_log SET action = 'TAMPER' WHERE 1=0; TRUNCATE public.audit_log"),
            /append-only/i
        );

        // Verify Supabase-style anon and authenticated roles have zero access if present
        for (const roleName of ['anon', 'authenticated']) {
            const exists = await adminPool.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [roleName]);
            if (exists.rows[0]) {
                const canRead = await adminPool.query('SELECT has_table_privilege($1, $2, $3) AS ok', [
                    roleName, 'public.patient', 'SELECT',
                ]);
                assert.equal(canRead.rows[0].ok, false, `${roleName} must not have SELECT on patient`);
            }
        }
    });

    test('End-to-end clinical journey + RBAC + idempotency + FEFO + vaccinations + reports + latency (<2s)', async () => {
        const reception = await loginAs('reception');
        const triage = await loginAs('triage');
        const doctor = await loginAs('doctor1');
        const pharmacist = await loginAs('pharmacist');
        const admin = await loginAs('admin');

        // 1. Register synthetic patient + duplicate check + latency measurement
        const tSearch0 = performance.now();
        const patRes = await api('POST', '/api/patients', {
            token: reception.token,
            body: {
                full_name: 'Synth Journey Patient',
                nic: '199412345678',
                phin: 'PHIN-SYNTH-9401',
                date_of_birth: '1994-06-15',
                gender: 'Female',
                phone: '0779001122',
                address: 'Test Lane, Belihuloya',
            },
        });
        assert.equal(patRes.status, 201, JSON.stringify(patRes.body));
        const patient = patRes.body.data;
        assert.ok(patient.patient_code.startsWith('PID-'));
        assert.ok(Number.isInteger(patient.age));

        // Duplicate NIC blocked
        const dupRes = await api('POST', '/api/patients', {
            token: reception.token,
            body: {
                full_name: 'Duplicate Patient',
                nic: '199412345678',
                date_of_birth: '1994-06-15',
                gender: 'Female',
            },
        });
        assert.equal(dupRes.status, 409);

        // Search patient under 2s target
        const searchRes = await api('GET', '/api/patients?nic=199412345678', { token: reception.token });
        const searchMs = performance.now() - tSearch0;
        assert.equal(searchRes.status, 200);
        assert.equal(searchRes.body.data.length, 1);
        assert.ok(searchMs < 2000, `Patient search exceeded 2s: ${searchMs}ms`);

        // 2. Issue queue token (auto-assigns doctor's room RM-01) under 2s target
        const tTok0 = performance.now();
        const tokRes = await api('POST', '/api/queue/tokens', {
            token: reception.token,
            body: { patient_id: patient.patient_id, doctor_id: doctor.user.user_id, priority: 'PRIORITY' },
        });
        const tokenMs = performance.now() - tTok0;
        assert.equal(tokRes.status, 201);
        assert.ok(tokenMs < 2000, `Token issuance exceeded 2s: ${tokenMs}ms`);
        const tokenRow = tokRes.body.data;
        assert.ok(tokenRow.room_id, 'Doctor default room should auto-populate on token');

        // 3. Triage observations + invalid BP rejected
        const badTriage = await api('POST', '/api/triage', {
            token: triage.token,
            body: { token_id: tokenRow.token_id, blood_pressure: '80/120' },
        });
        assert.equal(badTriage.status, 400);

        const triageRes = await api('POST', '/api/triage', {
            token: triage.token,
            body: {
                token_id: tokenRow.token_id,
                temperature: 38.2,
                blood_pressure: '118/76',
                pulse_rate: 88,
                oxygen_saturation: 98,
                symptoms: 'Fever and sore throat for 2 days',
            },
        });
        assert.equal(triageRes.status, 201);

        // 4. Doctor adds allergy, checks timeline, creates consultation + Rx (with idempotency retry)
        const allergyRes = await api('POST', `/api/patients/${patient.patient_id}/allergies`, {
            token: doctor.token,
            body: { allergen: 'Sulfa drugs', severity: 'SEVERE', reaction: 'Anaphylaxis' },
        });
        assert.equal(allergyRes.status, 201);

        const medsRes = await api('GET', '/api/medications?search=Amoxicillin', { token: doctor.token });
        assert.equal(medsRes.status, 200);
        const amox = medsRes.body.data[0];
        const initialStock = amox.stock_quantity;

        const consultKey = `test-consult-${Date.now()}`;
        const consultBody = {
            patient_id: patient.patient_id,
            token_id: tokenRow.token_id,
            diagnosis: 'Acute bacterial pharyngitis',
            diagnosis_category: 'Respiratory',
            symptoms: 'Fever, sore throat',
            clinical_notes: 'PRIVATE_DOCTOR_NOTE_DO_NOT_LEAK_TO_PHARMACY',
            idempotency_key: consultKey,
            medicines: [
                {
                    medication_id: amox.medication_id,
                    dosage: '1 Capsule',
                    frequency: 'TDS',
                    duration_days: 5,
                    quantity: 15,
                    instructions: 'After meals',
                },
            ],
        };
        const consult1 = await api('POST', '/api/consultations', { token: doctor.token, body: consultBody });
        assert.equal(consult1.status, 201);
        const rx = consult1.body.data.prescription;
        const rxItemId = rx.items[0].prescription_item_id;

        // Idempotent retry must NOT duplicate consultation or prescription
        const consultRetry = await api('POST', '/api/consultations', { token: doctor.token, body: consultBody });
        assert.equal(consultRetry.status, 200);
        assert.equal(consultRetry.body.data.duplicate, true);
        assert.equal(consultRetry.body.data.prescription.prescription_id, rx.prescription_id);

        // 5. RBAC enforcement on live DB
        assert.equal((await api('GET', '/api/queue', { token: pharmacist.token })).status, 403);
        assert.equal((await api('GET', '/api/patients', { token: pharmacist.token })).status, 403);
        assert.equal((await api('POST', '/api/prescriptions/' + rx.prescription_id + '/cancel', { token: pharmacist.token, body: {} })).status, 403);
        assert.equal((await api('GET', '/api/queue', { token: admin.token })).status, 403);
        assert.equal((await api('GET', '/api/prescriptions', { token: admin.token })).status, 403);
        assert.equal((await api('GET', '/api/dispensing', { token: admin.token })).status, 403);

        // Pharmacy prescription view must NOT leak private doctor clinical_notes
        const rxView = await api('GET', '/api/prescriptions', { token: pharmacist.token });
        assert.equal(rxView.status, 200);
        assert.ok(!JSON.stringify(rxView.body).includes('PRIVATE_DOCTOR_NOTE_DO_NOT_LEAK_TO_PHARMACY'));

        // 6. Partial dispensing + idempotent retry (no double deduction!) + final completion
        const partialKey = `test-disp-part-${Date.now()}`;
        const part1 = await api('POST', `/api/dispensing/${rx.prescription_id}/dispense`, {
            token: pharmacist.token,
            body: {
                identity_verified: true,
                idempotency_key: partialKey,
                items: [{ prescription_item_id: rxItemId, quantity: 5 }],
            },
        });
        assert.equal(part1.status, 201);
        assert.equal(part1.body.data.prescription_status, 'PARTIALLY_DISPENSED');

        // Retry with same key must NOT deduct stock a second time
        const partRetry = await api('POST', `/api/dispensing/${rx.prescription_id}/dispense`, {
            token: pharmacist.token,
            body: {
                identity_verified: true,
                idempotency_key: partialKey,
                items: [{ prescription_item_id: rxItemId, quantity: 5 }],
            },
        });
        assert.equal(partRetry.status, 200);
        assert.equal(partRetry.body.data.duplicate, true);

        const afterPartialMed = await api('GET', '/api/medications?search=Amoxicillin', { token: pharmacist.token });
        assert.equal(afterPartialMed.body.data[0].stock_quantity, initialStock - 5, 'Stock must be deducted exactly once');

        // Complete remaining 10
        const part2 = await api('POST', `/api/dispensing/${rx.prescription_id}/dispense`, {
            token: pharmacist.token,
            body: {
                identity_verified: true,
                idempotency_key: `test-disp-final-${Date.now()}`,
                items: [{ prescription_item_id: rxItemId, quantity: 10 }],
            },
        });
        assert.equal(part2.status, 201);
        assert.equal(part2.body.data.prescription_status, 'DISPENSED');

        // Negative stock adjustment rejected
        const negAdj = await api('POST', `/api/medications/${amox.medication_id}/adjust`, {
            token: pharmacist.token,
            body: { quantity_change: -999999, reason: 'Invalid test' },
        });
        assert.equal(negAdj.status, 409);

        // 7. Consultation WITHOUT medication completes encounter cleanly
        const tok2 = await api('POST', '/api/queue/tokens', {
            token: reception.token,
            body: { patient_id: patient.patient_id, doctor_id: doctor.user.user_id },
        });
        const consultNoRx = await api('POST', '/api/consultations', {
            token: doctor.token,
            body: {
                patient_id: patient.patient_id,
                token_id: tok2.body.data.token_id,
                diagnosis: 'Counseling / follow-up',
                idempotency_key: `test-norx-${Date.now()}`,
                medicines: [],
            },
        });
        assert.equal(consultNoRx.status, 201);
        assert.equal(consultNoRx.body.data.prescription, null);
        // Retry no-Rx consultation is also idempotent
        const consultNoRxRetry = await api('POST', '/api/consultations', {
            token: doctor.token,
            body: {
                patient_id: patient.patient_id,
                token_id: tok2.body.data.token_id,
                diagnosis: 'Counseling / follow-up',
                idempotency_key: consultNoRx.body.data.consultation.idempotency_key,
                medicines: [],
            },
        });
        assert.equal(consultNoRxRetry.status, 200);
        assert.equal(consultNoRxRetry.body.data.duplicate, true);

        // 8. Vaccination: unapproved does not invent date -> admin approves -> auto calculates
        const vList = await api('GET', '/api/vaccinations/vaccines', { token: doctor.token });
        const arv = vList.body.data.find((v) => v.vaccine_name === 'ARV');
        const unapprovedVac = await api('POST', '/api/vaccinations', {
            token: doctor.token,
            body: {
                patient_id: patient.patient_id,
                vaccine_id: arv.vaccine_id,
                course_id: 'SYNTH-ARV-UNAPP',
                dose_number: 1,
                administered_date: '2026-12-20',
            },
        });
        assert.equal(unapprovedVac.status, 201);
        assert.equal(unapprovedVac.body.data.next_dose_date, null);
        assert.equal(unapprovedVac.body.data.schedule_source, 'NONE');

        const approveRes = await api('PATCH', `/api/vaccinations/vaccines/${arv.vaccine_id}/schedule`, {
            token: admin.token,
            body: {
                regimen: 'Approved test regimen Day 0, Day 3, Day 7',
                schedule_days: [0, 3, 7],
                is_schedule_approved: true,
            },
        });
        assert.equal(approveRes.status, 200);

        const approvedVac = await api('POST', '/api/vaccinations', {
            token: doctor.token,
            body: {
                patient_id: patient.patient_id,
                vaccine_id: arv.vaccine_id,
                course_id: 'SYNTH-ARV-APP',
                dose_number: 1,
                administered_date: '2026-12-20',
            },
        });
        assert.equal(approvedVac.status, 201);
        assert.equal(String(approvedVac.body.data.next_dose_date).slice(0, 10), '2026-12-23');

        // Duplicate dose in same course blocked
        const dupDose = await api('POST', '/api/vaccinations', {
            token: doctor.token,
            body: {
                patient_id: patient.patient_id,
                vaccine_id: arv.vaccine_id,
                course_id: 'SYNTH-ARV-APP',
                dose_number: 1,
                administered_date: '2026-12-20',
            },
        });
        assert.equal(dupDose.status, 409);

        // 9. Admin reports contain NO patient-identifiable data
        const reportRes = await api('GET', '/api/reports/overview', { token: admin.token });
        assert.equal(reportRes.status, 200);
        const reportStr = JSON.stringify(reportRes.body.data);
        assert.ok(!reportStr.includes('Synth Journey Patient'));
        assert.ok(!reportStr.includes('199412345678'));
        assert.ok(!reportStr.includes('PHIN-SYNTH-9401'));

        // 10. Audit logs contain lifecycle events and NO passwords/hashes
        const auditRes = await api('GET', '/api/audit-logs?limit=100', { token: admin.token });
        assert.equal(auditRes.status, 200);
        const auditStr = JSON.stringify(auditRes.body.data);
        assert.ok(!auditStr.includes(SEED_PASSWORD));
        assert.ok(!auditStr.includes('scrypt$'));
        assert.ok(auditRes.body.data.some((row) => row.action === 'MEDICATION_DISPENSED'));
        assert.ok(auditRes.body.data.some((row) => row.action === 'UNAUTHORIZED_ACCESS'));
    });

    test('Expired-only medication batch is blocked from dispensing', async () => {
        const pharmacist = await loginAs('pharmacist');
        const doctor = await loginAs('doctor1');
        const reception = await loginAs('reception');

        const medRes = await api('POST', '/api/medications', {
            token: pharmacist.token,
            body: { medication_name: 'SynthExpiredDrug', strength: '10mg', form: 'Tablet', unit: 'Tabs' },
        });
        assert.equal(medRes.status, 201);
        const medId = medRes.body.data.medication_id;

        const batchRes = await api('POST', `/api/medications/${medId}/batches`, {
            token: pharmacist.token,
            body: { batch_number: 'EXP-2020-01', expiry_date: '2020-01-01', quantity: 50 },
        });
        assert.equal(batchRes.status, 201);

        const pat = await api('POST', '/api/patients', {
            token: reception.token,
            body: { full_name: 'Synth Exp Test', date_of_birth: '1988-01-01', gender: 'Male' },
        });
        const consult = await api('POST', '/api/consultations', {
            token: doctor.token,
            body: {
                patient_id: pat.body.data.patient_id,
                diagnosis: 'Expiry block test',
                medicines: [{ medication_id: medId, dosage: '1 Tab', frequency: 'OD', duration_days: 5, quantity: 5 }],
            },
        });
        const rx = consult.body.data.prescription;
        const disp = await api('POST', `/api/dispensing/${rx.prescription_id}/dispense`, {
            token: pharmacist.token,
            body: {
                identity_verified: true,
                items: [{ prescription_item_id: rx.items[0].prescription_item_id, quantity: 5 }],
            },
        });
        assert.equal(disp.status, 409);
        assert.equal(disp.body.code, 'EXPIRED_STOCK');
    });

    test('Concurrency: 20 simultaneous queue tokens are unique & 10 simultaneous dispenses prevent over-dispensing', async () => {
        const reception = await loginAs('reception');
        const doctor = await loginAs('doctor1');
        const pharmacist = await loginAs('pharmacist');

        const pat = await api('POST', '/api/patients', {
            token: reception.token,
            body: { full_name: 'Synth Concurrency Patient', date_of_birth: '1991-02-02', gender: 'Male' },
        });
        const patientId = pat.body.data.patient_id;

        const tokenCalls = Array.from({ length: 20 }, () =>
            api('POST', '/api/queue/tokens', {
                token: reception.token,
                body: { patient_id: patientId },
            })
        );
        const tokenResults = await Promise.all(tokenCalls);
        for (const r of tokenResults) assert.equal(r.status, 201);
        const numbers = tokenResults.map((r) => r.body.data.token_number);
        assert.equal(new Set(numbers).size, 20, 'All 20 concurrent token numbers must be unique');

        // Race 10 simultaneous dispenses on a medication with stock = 10
        const med = await api('POST', '/api/medications', {
            token: pharmacist.token,
            body: { medication_name: 'SynthRaceDrug', strength: '5mg', form: 'Tablet', unit: 'Tabs' },
        });
        const medId = med.body.data.medication_id;
        await api('POST', `/api/medications/${medId}/batches`, {
            token: pharmacist.token,
            body: { batch_number: 'RACE-01', expiry_date: '2029-12-31', quantity: 10 },
        });

        const consult = await api('POST', '/api/consultations', {
            token: doctor.token,
            body: {
                patient_id: patientId,
                diagnosis: 'Dispense race test',
                medicines: [{ medication_id: medId, dosage: '1 Tab', frequency: 'OD', duration_days: 10, quantity: 10 }],
            },
        });
        const rx = consult.body.data.prescription;
        const itemId = rx.items[0].prescription_item_id;

        const dispCalls = Array.from({ length: 10 }, (_, idx) =>
            api('POST', `/api/dispensing/${rx.prescription_id}/dispense`, {
                token: pharmacist.token,
                body: {
                    identity_verified: true,
                    idempotency_key: `race-disp-${Date.now()}-${idx}`,
                    items: [{ prescription_item_id: itemId, quantity: 10 }],
                },
            })
        );
        const dispResults = await Promise.all(dispCalls);
        const okCount = dispResults.filter((r) => r.status === 201).length;
        const conflictCount = dispResults.filter((r) => r.status === 409).length;
        assert.equal(okCount, 1, 'Exactly one concurrent dispense must succeed');
        assert.equal(conflictCount, 9, 'All other 9 concurrent dispenses must conflict cleanly');

        const afterRace = await api('GET', '/api/medications?search=SynthRaceDrug', { token: pharmacist.token });
        assert.equal(afterRace.body.data[0].stock_quantity, 0, 'Stock must never drop below zero');
    });

    test('Inactive staff account loses active session access immediately', async () => {
        const admin = await loginAs('admin');
        const created = await api('POST', '/api/staff', {
            token: admin.token,
            body: {
                username: `tempstaff_${Date.now()}`,
                email: `temp_${Date.now()}@opd.local`,
                full_name: 'Temp Verification Staff',
                role_name: 'Receptionist',
                password: 'Temp!Strong2026',
            },
        });
        assert.equal(created.status, 201);
        const tempSession = await loginAs(created.body.data.username, 'Temp!Strong2026');
        assert.equal((await api('GET', '/api/auth/me', { token: tempSession.token })).status, 200);

        const deactivate = await api('PATCH', `/api/staff/${created.body.data.user_id}`, {
            token: admin.token,
            body: { status: 'INACTIVE' },
        });
        assert.equal(deactivate.status, 200);
        assert.equal((await api('GET', '/api/auth/me', { token: tempSession.token })).status, 401);
    });
}
