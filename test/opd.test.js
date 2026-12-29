process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../src/config/db');
const app = require('../src/app');
const {
    hashPassword,
    verifyPassword,
    generateSessionToken,
    hashSessionToken,
} = require('../src/utils/crypto');
const {
    normalizeNic,
    normalizePhin,
    normalizePhone,
    validateIsoDate,
    calculateAge,
    validatePasswordStrength,
    validateBloodPressure,
    assertQueueTransition,
} = require('../src/utils/validators');
const { sanitizeMetadata } = require('../src/repositories/auditRepo');

// Helper: start Express on ephemeral port
async function withServer(fn) {
    const server = await new Promise((resolve, reject) => {
        const s = app.listen(0, '127.0.0.1', (error) => error ? reject(error) : resolve(s));
    });
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
        await fn(baseUrl);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

// Helper: fake DB adapter for auth/RBAC middleware HTTP tests
function createMockPool({ sessions = {}, customQuery } = {}) {
    const auditLogs = [];
    const pool = {
        async query(sql, params = []) {
            if (typeof customQuery === 'function') {
                const res = await customQuery(sql, params, auditLogs);
                if (res !== undefined) return res;
            }
            if (sql.includes('FROM public.user_session s')) {
                const tokenHash = params[0];
                const session = sessions[tokenHash];
                return { rows: session ? [session] : [] };
            }
            if (sql.includes('UPDATE public.user_session SET last_seen_at')) {
                return { rows: [] };
            }
            if (sql.includes('INSERT INTO public.audit_log')) {
                auditLogs.push({ sql, params });
                return { rows: [{ audit_id: auditLogs.length, timestamp: new Date().toISOString() }] };
            }
            return { rows: [] };
        },
        async connect() {
            return {
                async query(sql, params = []) {
                    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
                    return pool.query(sql, params);
                },
                release() {},
            };
        },
        async end() {},
        auditLogs,
    };
    return pool;
}

function makeSession(roleName, overrides = {}) {
    const rawToken = generateSessionToken();
    const hash = hashSessionToken(rawToken);
    return {
        rawToken,
        hash,
        row: {
            session_id: 1,
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            revoked_at: null,
            user_id: overrides.user_id ?? 10,
            username: overrides.username ?? roleName.toLowerCase().replace(/\s+/g, '_'),
            email: `${roleName.toLowerCase().replace(/\s+/g, '')}@opd.local`,
            full_name: `Test ${roleName}`,
            status: overrides.status ?? 'ACTIVE',
            role_id: 1,
            room_id: null,
            role_name: roleName,
            room_code: null,
            room_name: null,
        },
    };
}

// ============================================================================
// 1. Unit tests — Validators
// ============================================================================

test('NIC validation accepts old and new Sri Lankan formats and rejects invalid ones', () => {
    assert.equal(normalizeNic('199012345678'), '199012345678');
    assert.equal(normalizeNic(' 901234567v '), '901234567V');
    assert.equal(normalizeNic('851234567X'), '851234567X');
    assert.equal(normalizeNic(''), null);
    assert.equal(normalizeNic(null), null);
    assert.throws(() => normalizeNic('12345'), /valid Sri Lankan NIC/);
    assert.throws(() => normalizeNic('901234567A'), /valid Sri Lankan NIC/);
    assert.throws(() => normalizeNic('1990123456789'), /valid Sri Lankan NIC/);
});

test('PHIN and phone validation', () => {
    assert.equal(normalizePhin(' phin-001 '), 'PHIN-001');
    assert.throws(() => normalizePhin('a'), /PHIN/);
    assert.equal(normalizePhone('077 234 5678'), '0772345678');
    assert.equal(normalizePhone('+94772345678'), '+94772345678');
    assert.throws(() => normalizePhone('12345'), /valid Sri Lankan phone/);
});

test('Date validation rejects invalid calendar dates and future DOBs', () => {
    assert.equal(validateIsoDate('1990-05-03', 'DOB'), '1990-05-03');
    assert.throws(() => validateIsoDate('2025-02-30', 'DOB'), /not a valid calendar date/);
    assert.throws(() => validateIsoDate('2999-01-01', 'DOB'), /cannot be in the future/);
    assert.throws(() => validateIsoDate('03/05/1990', 'DOB'), /YYYY-MM-DD/);
    const age = calculateAge('1990-05-03');
    assert.ok(Number.isInteger(age) && age >= 35 && age <= 40);
});

test('Password strength and blood pressure validation', () => {
    assert.equal(validatePasswordStrength('Strong!Pass2026'), 'Strong!Pass2026');
    assert.throws(() => validatePasswordStrength('weak'), /at least 10/);
    assert.throws(() => validatePasswordStrength('alllowercase123!'), /uppercase/);
    assert.equal(validateBloodPressure('120/80'), '120/80');
    assert.throws(() => validateBloodPressure('80/120'), /physiologic/);
    assert.throws(() => validateBloodPressure('invalid'), /systolic\/diastolic/);
});

test('Queue state machine allows valid transitions and blocks invalid ones', () => {
    assert.doesNotThrow(() => assertQueueTransition('WAITING', 'TRIAGED'));
    assert.doesNotThrow(() => assertQueueTransition('TRIAGED', 'CALLED'));
    assert.doesNotThrow(() => assertQueueTransition('IN_CONSULTATION', 'WAITING_FOR_PHARMACY'));
    assert.doesNotThrow(() => assertQueueTransition('IN_CONSULTATION', 'COMPLETED'));
    assert.doesNotThrow(() => assertQueueTransition('WAITING_FOR_PHARMACY', 'COMPLETED'));
    assert.throws(() => assertQueueTransition('COMPLETED', 'WAITING'), /Cannot change queue status/);
    assert.throws(() => assertQueueTransition('CANCELLED', 'IN_CONSULTATION'), /Cannot change queue status/);
    assert.throws(() => assertQueueTransition('WAITING', 'NONEXISTENT'), /Unsupported queue status/);
});

// ============================================================================
// 2. Unit tests — Cryptography & audit redaction
// ============================================================================

test('scrypt password hashing verifies correctly and rejects wrong passwords', async () => {
    const hash = await hashPassword('Hospital!Pass2026');
    assert.ok(hash.startsWith('scrypt$'));
    assert.equal(await verifyPassword('Hospital!Pass2026', hash), true);
    assert.equal(await verifyPassword('Wrong!Pass2026', hash), false);
    assert.equal(await verifyPassword('Hospital!Pass2026', 'not-a-valid-hash'), false);

    const t1 = generateSessionToken();
    const t2 = generateSessionToken();
    assert.notEqual(t1, t2);
    assert.equal(hashSessionToken(t1).length, 64);
});

test('Audit metadata sanitizer redacts secrets', () => {
    const clean = sanitizeMetadata({
        username: 'doctor1',
        password: 'super-secret-value',
        token: 'abc',
        Cookie: 'opd_session=xyz',
        role: 'Medical Officer',
    });
    assert.equal(clean.username, 'doctor1');
    assert.equal(clean.password, '[REDACTED]');
    assert.equal(clean.token, '[REDACTED]');
    assert.equal(clean.Cookie, '[REDACTED]');
    assert.equal(clean.role, 'Medical Officer');
    assert.deepEqual(sanitizeMetadata({ nested: [{ NewPassword: 'secret', api_key: 'key', token_id: 7 }] }),
        { nested: [{ NewPassword: '[REDACTED]', api_key: '[REDACTED]', token_id: 7 }] });
});

// ============================================================================
// 3. HTTP / Security / RBAC Integration Tests
// ============================================================================

test('Health endpoint returns 200 with security headers and correlation ID', async () => {
    await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/health`);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.success, true);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('x-frame-options'), 'DENY');
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.ok(res.headers.get('x-correlation-id'));
    });
});

test('Unauthenticated requests to protected endpoints are rejected with 401', async () => {
    db.setPool(createMockPool());
    await withServer(async (baseUrl) => {
        const endpoints = [
            ['GET', '/api/auth/me'],
            ['GET', '/api/patients'],
            ['POST', '/api/patients'],
            ['GET', '/api/queue'],
            ['POST', '/api/queue/tokens'],
            ['POST', '/api/triage'],
            ['POST', '/api/consultations'],
            ['GET', '/api/prescriptions'],
            ['POST', '/api/dispensing/1/dispense'],
            ['GET', '/api/medications'],
            ['GET', '/api/vaccinations/summary'],
            ['GET', '/api/reports/overview'],
            ['GET', '/api/audit-logs'],
        ];
        for (const [method, url] of endpoints) {
            const res = await fetch(`${baseUrl}${url}`, { method });
            assert.equal(res.status, 401, `${method} ${url} should return 401`);
        }
    });
});

test('Server-side RBAC enforces least privilege across all roles', async () => {
    const receptionist = makeSession('Receptionist');
    const pharmacist = makeSession('Pharmacist');
    const admin = makeSession('DMO_Administrator');
    const disabled = makeSession('Medical Officer', { status: 'INACTIVE' });

    const pool = createMockPool({
        sessions: {
            [receptionist.hash]: receptionist.row,
            [pharmacist.hash]: pharmacist.row,
            [admin.hash]: admin.row,
            [disabled.hash]: disabled.row,
        },
    });
    db.setPool(pool);

    await withServer(async (baseUrl) => {
        const call = (method, url, token, body) =>
            fetch(`${baseUrl}${url}`, {
                method,
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                },
                body: body ? JSON.stringify(body) : undefined,
            });

        // Receptionist cannot create consultations, view audit logs, or view reports
        assert.equal((await call('POST', '/api/consultations', receptionist.rawToken, { patient_id: 1, diagnosis: 'Test' })).status, 403);
        assert.equal((await call('GET', '/api/audit-logs', receptionist.rawToken)).status, 403);
        assert.equal((await call('GET', '/api/reports/overview', receptionist.rawToken)).status, 403);
        assert.equal((await call('GET', '/api/prescriptions', receptionist.rawToken)).status, 403);

        assert.equal((await call('GET', '/api/patients?q=Test', pharmacist.rawToken)).status, 403);
        assert.equal((await call('GET', '/api/patients/1', pharmacist.rawToken)).status, 403);

        // Pharmacist cannot modify diagnoses, cancel doctor prescriptions, or view audit logs
        assert.equal((await call('POST', '/api/consultations', pharmacist.rawToken, { patient_id: 1, diagnosis: 'Tamper' })).status, 403);
        assert.equal((await call('POST', '/api/prescriptions/1/cancel', pharmacist.rawToken, {})).status, 403);
        assert.equal((await call('GET', '/api/audit-logs', pharmacist.rawToken)).status, 403);

        // Pharmacist attempting to dispense without identity verification fails with 400
        assert.equal((await call('POST', '/api/dispensing/1/dispense', pharmacist.rawToken, {
            identity_verified: false,
            items: [{ prescription_item_id: 1, quantity: 1 }],
        })).status, 400);

        // DMO_Administrator cannot create clinical consultations or browse patient-identifiable queues/prescriptions
        assert.equal((await call('POST', '/api/consultations', admin.rawToken, { patient_id: 1, diagnosis: 'Admin edit' })).status, 403);
        assert.equal((await call('GET', '/api/queue', admin.rawToken)).status, 403);
        assert.equal((await call('GET', '/api/prescriptions', admin.rawToken)).status, 403);
        assert.equal((await call('GET', '/api/dispensing', admin.rawToken)).status, 403);
        assert.equal((await call('GET', '/api/queue', pharmacist.rawToken)).status, 403);

        // Inactive staff account is blocked immediately even with valid session token
        assert.equal((await call('GET', '/api/auth/me', disabled.rawToken)).status, 403);

        // Denied RBAC attempts were recorded in audit_log
        assert.ok(pool.auditLogs.length >= 6, 'Unauthorized access attempts should be audited');
    });
});

test('CORS blocks untrusted origins and invalid JSON returns 400', async () => {
    db.setPool(createMockPool());
    await withServer(async (baseUrl) => {
        const corsRes = await fetch(`${baseUrl}/api/health`, {
            headers: { Origin: 'https://evil.example.com' },
        });
        assert.equal(corsRes.status, 403);

        const jsonRes = await fetch(`${baseUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{bad json',
        });
        assert.equal(jsonRes.status, 400);
        const body = await jsonRes.json();
        assert.equal(body.code, 'INVALID_JSON');
    });
});

// ============================================================================
// 4. Static migration integrity checks
// ============================================================================

test('SQL migrations enforce append-only audit log, RLS, covering FK indexes, and safe deletes', () => {
    const migDir = path.join(__dirname, '..', 'supabase', 'migrations');
    const hardening = fs.readFileSync(path.join(migDir, '20261227000000_opd_schema_hardening.sql'), 'utf8');
    const security = fs.readFileSync(path.join(migDir, '20261227000100_security_and_indexes.sql'), 'utf8');
    const truncateProt = fs.readFileSync(path.join(migDir, '20261227000200_audit_truncate_protection.sql'), 'utf8');

    assert.match(hardening, /trg_audit_log_append_only/);
    assert.match(hardening, /daily_token_counter/);
    assert.match(hardening, /idx_queue_token_daily_unique/);
    assert.match(hardening, /chk_medication_stock_nonneg/);
    assert.match(hardening, /ON DELETE RESTRICT/);
    assert.match(truncateProt, /trg_audit_log_no_truncate/);
    assert.match(truncateProt, /BEFORE TRUNCATE ON public\.audit_log/);
    assert.match(truncateProt, /idx_consultation_idempotency_key/);

    assert.match(security, /DROP INDEX IF EXISTS public\.idx_patient_nic/);
    assert.match(security, /DROP INDEX IF EXISTS public\.idx_patient_phin/);
    assert.match(security, /ENABLE ROW LEVEL SECURITY/);
    assert.match(security, /REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon/);
    assert.match(security, /REVOKE ALL ON ALL TABLES IN SCHEMA public FROM authenticated/);
    assert.match(security, /rls_auto_enable/);
    assert.match(security, /deny_direct_api_access/);
});
