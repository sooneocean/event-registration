const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { app, db } = require('../server.js');

let server;
let baseUrl;

before(async () => {
  server = app.listen(0);
  const port = server.address().port;
  baseUrl = `http://localhost:${port}`;
});

after(() => {
  server.close();
  db.exec("DELETE FROM payment_callbacks WHERE order_number LIKE 'ORD-TEST-%'; DELETE FROM email_logs WHERE order_id IN (SELECT id FROM orders WHERE order_number LIKE 'ORD-TEST-%'); DELETE FROM attendees WHERE order_id IN (SELECT id FROM orders WHERE order_number LIKE 'ORD-TEST-%'); DELETE FROM orders WHERE order_number LIKE 'ORD-TEST-%';");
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

describe('POST /api/checkout', () => {
  it('should reject missing prime', async () => {
    const { status, data } = await request('POST', '/api/checkout', {
      order_number: 'ORD-TEST-123',
    });
    assert.strictEqual(status, 400);
    assert.strictEqual(data.error, 'INVALID_INPUT');
  });

  it('should reject non-existent order', async () => {
    const { status, data } = await request('POST', '/api/checkout', {
      prime: 'test-prime',
      order_number: 'ORD-NONEXIST-000',
    });
    assert.strictEqual(status, 404);
    assert.strictEqual(data.error, 'ORDER_NOT_FOUND');
  });

  it('should reject non-pending order (idempotency)', async () => {
    // Create order then set to processing
    const createRes = await request('POST', '/api/orders/create', {
      session_id: 1,
      buyer: { name: 'Idem Test', email: 'idem@test.com', phone: '0912345678' },
      attendees: [{ name: 'A', email: 'a@test.com' }],
    });
    const orderNumber = createRes.data.data.order_number;

    // Manually set to processing
    db.prepare("UPDATE orders SET payment_status = 'processing' WHERE order_number = ?").run(orderNumber);

    const { status, data } = await request('POST', '/api/checkout', {
      prime: 'test-prime',
      order_number: orderNumber,
    });
    assert.strictEqual(status, 409);
    assert.strictEqual(data.error, 'ALREADY_PROCESSING');
  });

  // Note: Testing actual TapPay API calls requires sandbox credentials
  // These tests verify the request validation and idempotency logic
});

describe('POST /api/tappay/notify', () => {
  it('should accept notify and return 200', async () => {
    const res = await fetch(`${baseUrl}/api/tappay/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rec_trade_id: 'TEST-REC-001',
        status: 0,
        order_number: 'ORD-NONEXIST-NOTIFY',
        amount: 1500,
        msg: 'Success',
      }),
    });
    // Should always return 200
    assert.strictEqual(res.status, 200);
  });
});

describe('GET /api/config/tappay', () => {
  it('should return tappay config without partner_key', async () => {
    const { status, data } = await request('GET', '/api/config/tappay');
    assert.strictEqual(status, 200);
    assert.ok('app_id' in data.data);
    assert.ok('app_key' in data.data);
    assert.ok('server_type' in data.data);
    // Must NOT contain partner_key
    assert.strictEqual('partner_key' in data.data, false);
  });
});
