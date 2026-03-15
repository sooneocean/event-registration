const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { app, db } = require('../server.js');

// Simple test helper: make HTTP requests to the app
const http = require('http');

let server;
let baseUrl;

before(async () => {
  server = app.listen(0);
  const port = server.address().port;
  baseUrl = `http://localhost:${port}`;
});

after(() => {
  server.close();
  // Clean test data
  db.exec("DELETE FROM attendees; DELETE FROM orders; UPDATE sessions SET reserved_count = 0;");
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

describe('GET /api/sessions', () => {
  it('should return sessions with available_count', async () => {
    const { status, data } = await request('GET', '/api/sessions');
    assert.strictEqual(status, 200);
    assert.strictEqual(data.success, true);
    assert.ok(Array.isArray(data.data));
    assert.ok(data.data.length >= 2);
    assert.ok('available_count' in data.data[0]);
    assert.ok('price' in data.data[0]);
  });
});

describe('POST /api/orders/create', () => {
  it('should create order with transaction', async () => {
    const { status, data } = await request('POST', '/api/orders/create', {
      session_id: 1,
      buyer: { name: 'Test Buyer', email: 'test@example.com', phone: '0912345678' },
      attendees: [
        { name: 'Attendee 1', email: 'a1@example.com' },
        { name: 'Attendee 2', email: 'a2@example.com' },
      ],
    });
    assert.strictEqual(status, 200);
    assert.strictEqual(data.success, true);
    assert.ok(data.data.order_number.startsWith('ORD-'));
    assert.strictEqual(data.data.attendee_count, 2);
    assert.strictEqual(data.data.amount, 3000); // 1500 * 2

    // Verify reserved_count was updated
    const session = db.prepare('SELECT reserved_count FROM sessions WHERE id = 1').get();
    assert.strictEqual(session.reserved_count, 2);
  });

  it('should reject missing buyer info', async () => {
    const { status, data } = await request('POST', '/api/orders/create', {
      session_id: 1,
      buyer: { name: 'Test' },
      attendees: [{ name: 'A', email: 'a@a.com' }],
    });
    assert.strictEqual(status, 400);
    assert.strictEqual(data.error, 'INVALID_INPUT');
  });

  it('should reject zero attendees', async () => {
    const { status, data } = await request('POST', '/api/orders/create', {
      session_id: 1,
      buyer: { name: 'Test', email: 't@t.com', phone: '0912345678' },
      attendees: [],
    });
    assert.strictEqual(status, 400);
    assert.strictEqual(data.error, 'INVALID_INPUT');
  });

  it('should return 409 when sold out', async () => {
    // Set session to full
    db.prepare('UPDATE sessions SET reserved_count = total_count WHERE id = 2').run();

    const { status, data } = await request('POST', '/api/orders/create', {
      session_id: 2,
      buyer: { name: 'Test', email: 't@t.com', phone: '0912345678' },
      attendees: [{ name: 'A', email: 'a@a.com' }],
    });
    assert.strictEqual(status, 409);
    assert.strictEqual(data.error, 'SOLD_OUT');

    // Reset
    db.prepare('UPDATE sessions SET reserved_count = 0 WHERE id = 2').run();
  });

  it('should return 404 for non-existent session', async () => {
    const { status, data } = await request('POST', '/api/orders/create', {
      session_id: 999,
      buyer: { name: 'Test', email: 't@t.com', phone: '0912345678' },
      attendees: [{ name: 'A', email: 'a@a.com' }],
    });
    assert.strictEqual(status, 404);
    assert.strictEqual(data.error, 'SESSION_NOT_FOUND');
  });
});

describe('POST /api/orders/query', () => {
  it('should query order by number and email', async () => {
    // Create an order first
    const createRes = await request('POST', '/api/orders/create', {
      session_id: 1,
      buyer: { name: 'Query Test', email: 'query@test.com', phone: '0912345678' },
      attendees: [{ name: 'A', email: 'a@test.com' }],
    });
    const orderNumber = createRes.data.data.order_number;

    const { status, data } = await request('POST', '/api/orders/query', {
      order_number: orderNumber,
      buyer_email: 'query@test.com',
    });
    assert.strictEqual(status, 200);
    assert.strictEqual(data.data.order_number, orderNumber);
    assert.strictEqual(data.data.buyer.name, 'Query Test');
    assert.ok(Array.isArray(data.data.attendees));
  });

  it('should not return qr_token in query', async () => {
    const orders = db.prepare("SELECT order_number, buyer_email FROM orders LIMIT 1").get();
    if (!orders) return; // skip if no orders

    const { data } = await request('POST', '/api/orders/query', {
      order_number: orders.order_number,
      buyer_email: orders.buyer_email,
    });
    // qr_token should not be in attendee objects
    if (data.data && data.data.attendees) {
      for (const a of data.data.attendees) {
        assert.strictEqual('qr_token' in a, false, 'qr_token should not be returned');
      }
    }
  });

  it('should return 404 for wrong email', async () => {
    const orders = db.prepare("SELECT order_number FROM orders LIMIT 1").get();
    if (!orders) return;

    const { status, data } = await request('POST', '/api/orders/query', {
      order_number: orders.order_number,
      buyer_email: 'wrong@email.com',
    });
    assert.strictEqual(status, 404);
    assert.strictEqual(data.error, 'ORDER_NOT_FOUND');
  });
});
