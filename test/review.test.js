process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/config/db');
const { extractSessionToken } = require('../src/middlewares/authMiddleware');
const { auditPatientReads } = require('../src/middlewares/auditLogger');
const { requireRoles } = require('../src/middlewares/rbacMiddleware');
const { validatePositiveInt, validateIsoDate } = require('../src/utils/validators');

test('Malformed cookies cannot crash authentication or poison cookie parsing', () => {
    assert.equal(extractSessionToken({ headers: { cookie: 'invalid=%E0%A4%A; opd_session=valid' } }), 'valid');
    assert.equal(extractSessionToken({ headers: { cookie: 'opd_session=%QZ; __proto__=anything' } }), null);
});

test('Patient reads are audited in one batch, without duplicates, and fail closed', async () => {
    let calls = [];
    db.setPool({ async query(sql, params) { calls.push({ sql, params }); return { rows: [] }; } });
    const req = { user: { user_id: 9, username: 'staff' }, correlationId: 'test-correlation' };
    await auditPatientReads(req, [12, 12, 13, null]);
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /INSERT INTO public.audit_log/);
    assert.deepEqual(calls[0].params[5], [12, 13]);
    await auditPatientReads(req, []);
    assert.equal(calls.length, 1);
    db.setPool({ async query() { throw new Error('audit failure'); } });
    await assert.rejects(auditPatientReads(req, [12]), /audit failure/);
});

test('Role middleware denies pharmacy access, logs the route pattern without private search terms', async () => {
    const calls = [];
    db.setPool({ async query(sql, params) { calls.push(params); return { rows: [] }; } });
    const req = {
        user: { user_id: 1, username: 'pharmacist', role_name: 'Pharmacist' },
        method: 'GET', baseUrl: '/api/patients', route: { path: '/' },
        originalUrl: '/api/patients?q=private-patient-name',
    };
    let status;
    const res = { status(code) { status = code; return this; }, json() {} };
    await requireRoles('Medical Officer')(req, res, () => assert.fail('Access must be denied'));
    assert.equal(status, 403);
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0][7]).path, '/api/patients/');
    assert.ok(!JSON.stringify(calls).includes('private-patient-name'));
});

test('validatePositiveInt rejects empty strings, null, and booleans when min is 0', () => {
    assert.equal(validatePositiveInt(0, 'Stock', { min: 0 }), 0);
    assert.equal(validatePositiveInt('12', 'Stock', { min: 0 }), 12);
    for (const bad of ['', '   ', null, undefined, true, false, 1.5, -1]) {
        assert.throws(() => validatePositiveInt(bad, 'Stock', { min: 0 }), { code: 'INVALID_NUMBER' });
    }
});

test('validateIsoDate enforces leap years, minYear, maxYear, and future restrictions', () => {
    assert.equal(validateIsoDate('2024-02-29', 'DOB'), '2024-02-29');
    assert.throws(() => validateIsoDate('2025-02-29', 'DOB'), { code: 'INVALID_DATE' });
    assert.throws(() => validateIsoDate('1899-12-31', 'DOB'), { code: 'INVALID_DATE' });
    assert.throws(() => validateIsoDate('2101-01-01', 'Expiry', { allowFuture: true }), { code: 'INVALID_DATE' });
    assert.throws(() => validateIsoDate('2099-01-01', 'DOB'), { code: 'INVALID_DATE' });
});
