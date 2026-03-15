const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { app, db } = require('../server.js');
const { v4: uuidv4 } = require('uuid');

let server;
let baseUrl;
const STAFF_TOKEN = process.env.STAFF_TOKEN || 'staff-dev-token-2026';

before(async () => {
  server = app.listen(0);
  const port = server.address().port;
  baseUrl = `http://localhost:${port}`;

  // Seed a paid order with qr_token for testing
  db.exec(`
    INSERT OR IGNORE INTO orders (id, order_number, session_id, buyer_name, buyer_email, buyer_phone, amount, payment_status, paid_at)
    VALUES (9999, 'ORD-TEST-CHECKIN', 1, 'Checkin Test', 'checkin@test.com', '0912345678', 1500, 'paid', datetime('now'));
  `);
  const qrToken = uuidv4();
  db.exec(`
    INSERT OR IGNORE INTO attendees (id, order_id, name, email, qr_token, checkin_status)
    VALUES (9999, 9999, 'Checkin Person', 'cp@test.com', '${qrToken}', 'not_checked_in');
  `);
  // Store for tests
  global.__test_qr_token = qrToken;

  // Also seed an unpaid attendee
  db.exec(`
    INSERT OR IGNORE INTO orders (id, order_number, session_id, buyer_name, buyer_email, buyer_phone, amount, payment_status)
    VALUES (9998, 'ORD-TEST-UNPAID', 1, 'Unpaid Test', 'unpaid@test.com', '0912345678', 1500, 'pending');
  `);
  const unpaidQR = uuidv4();
  db.exec(`
    INSERT OR IGNORE INTO attendees (id, order_id, name, email, qr_token, checkin_status)
    VALUES (9998, 9998, 'Unpaid Person', 'up@test.com', '${unpaidQR}', 'not_checked_in');
  `);
  global.__test_unpaid_qr = unpaidQR;
});

after(() => {
  server.close();
  db.exec("DELETE FROM checkin_logs WHERE attendee_id IN (9998, 9999); DELETE FROM attendees WHERE id IN (9998, 9999); DELETE FROM orders WHERE id IN (9998, 9999);");
});

async function request(method, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

describe('POST /api/checkin/scan', () => {
  it('should reject invalid staff token', async () => {
    const { status, data } = await request('POST', '/api/checkin/scan', {
      qr_token: global.__test_qr_token,
      staff_token: 'wrong-token',
    });
    assert.strictEqual(status, 401);
    assert.strictEqual(data.error, 'INVALID_STAFF_TOKEN');
  });

  it('should reject invalid qr token', async () => {
    const { status, data } = await request('POST', '/api/checkin/scan', {
      qr_token: 'non-existent-token',
      staff_token: STAFF_TOKEN,
    });
    assert.strictEqual(status, 400);
    assert.strictEqual(data.error, 'INVALID_QR_TOKEN');
  });

  it('should reject unpaid attendee', async () => {
    const { status, data } = await request('POST', '/api/checkin/scan', {
      qr_token: global.__test_unpaid_qr,
      staff_token: STAFF_TOKEN,
    });
    assert.strictEqual(status, 400);
    assert.strictEqual(data.error, 'NOT_PAID');
  });

  it('should check in successfully', async () => {
    const { status, data } = await request('POST', '/api/checkin/scan', {
      qr_token: global.__test_qr_token,
      staff_token: STAFF_TOKEN,
    });
    assert.strictEqual(status, 200);
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.data.attendee_name, 'Checkin Person');
    assert.ok(data.data.checked_in_at);
  });

  it('should reject duplicate checkin', async () => {
    const { status, data } = await request('POST', '/api/checkin/scan', {
      qr_token: global.__test_qr_token,
      staff_token: STAFF_TOKEN,
    });
    assert.strictEqual(status, 409);
    assert.strictEqual(data.error, 'ALREADY_CHECKED_IN');
  });
});
