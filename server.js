require('dotenv').config();
const express = require('express');
const Database = require('better-sqlite3');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// ─── Security ───────────────────────────────────────────────
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://js.tappaysdk.com", "https://unpkg.com"],
      frameSrc: ["'self'", "https://*.tappaysdk.com"],
      connectSrc: ["'self'", "https://*.tappaysdk.com"],
      imgSrc: ["'self'", "data:", "blob:"],
      styleSrc: ["'self'", "'unsafe-inline'"],
    },
  },
}));

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/', limiter);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// ─── Database ───────────────────────────────────────────────
const db = new Database(path.join(__dirname, 'registration.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      date TEXT NOT NULL,
      time TEXT NOT NULL,
      location TEXT,
      total_count INTEGER NOT NULL,
      reserved_count INTEGER DEFAULT 0,
      price INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT UNIQUE NOT NULL,
      session_id INTEGER NOT NULL,
      buyer_name TEXT NOT NULL,
      buyer_email TEXT NOT NULL,
      buyer_phone TEXT NOT NULL,
      amount INTEGER NOT NULL,
      payment_status TEXT DEFAULT 'pending',
      tappay_rec_trade_id TEXT,
      tappay_auth_code TEXT,
      bank_result_code TEXT,
      bank_result_msg TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      paid_at TEXT,
      FOREIGN KEY (session_id) REFERENCES sessions(id)
    );

    CREATE TABLE IF NOT EXISTS attendees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      qr_token TEXT UNIQUE,
      checkin_status TEXT DEFAULT 'not_checked_in',
      checked_in_at TEXT,
      FOREIGN KEY (order_id) REFERENCES orders(id)
    );

    CREATE TABLE IF NOT EXISTS payment_callbacks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT NOT NULL,
      callback_type TEXT NOT NULL,
      raw_data TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS email_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      recipient_email TEXT NOT NULL,
      email_type TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (order_id) REFERENCES orders(id)
    );

    CREATE TABLE IF NOT EXISTS checkin_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      attendee_id INTEGER NOT NULL,
      staff_token TEXT NOT NULL,
      result TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (attendee_id) REFERENCES attendees(id)
    );
  `);

  // Seed data if sessions table is empty
  const count = db.prepare('SELECT COUNT(*) as cnt FROM sessions').get();
  if (count.cnt === 0) {
    const insert = db.prepare('INSERT INTO sessions (name, date, time, location, total_count, price) VALUES (?, ?, ?, ?, ?, ?)');
    insert.run('2026 春季工作坊 A', '2026-04-15', '14:00-17:00', '台北市信義區', 30, 1500);
    insert.run('2026 春季工作坊 B', '2026-04-22', '10:00-13:00', '台北市大安區', 25, 1500);
    console.log('Seeded 2 sessions');
  }
}

initDatabase();

// ─── Helper: Generate Order Number ─────────────────────────
function generateOrderNumber() {
  const now = new Date();
  const date = now.toISOString().slice(0, 10).replace(/-/g, '');
  const rand = Math.random().toString(36).substring(2, 8).toUpperCase();
  return `ORD-${date}-${rand}`;
}

// ─── API: Sessions (FA-A) ───────────────────────────────────
app.get('/api/sessions', (req, res) => {
  const sessions = db.prepare(`
    SELECT id, name, date, time, location, price, total_count,
           (total_count - reserved_count) as available_count
    FROM sessions
  `).all();
  res.json({ success: true, data: sessions });
});

// ─── API: Create Order (FA-A) ───────────────────────────────
app.post('/api/orders/create', (req, res) => {
  const { session_id, buyer, attendees } = req.body;

  // Validation
  if (!session_id || !buyer || !buyer.name || !buyer.email || !buyer.phone) {
    return res.status(400).json({ success: false, error: 'INVALID_INPUT', message: '買家資料不完整' });
  }
  if (!Array.isArray(attendees) || attendees.length === 0) {
    return res.status(400).json({ success: false, error: 'INVALID_INPUT', message: '至少需要 1 位參加者' });
  }
  for (const a of attendees) {
    if (!a.name || !a.email) {
      return res.status(400).json({ success: false, error: 'INVALID_INPUT', message: '參加者姓名與 Email 為必填' });
    }
  }

  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(session_id);
  if (!session) {
    return res.status(404).json({ success: false, error: 'SESSION_NOT_FOUND', message: '場次不存在' });
  }

  // Transaction: check capacity + create order + attendees + update reserved
  const createOrder = db.transaction(() => {
    const current = db.prepare('SELECT reserved_count, total_count, price FROM sessions WHERE id = ?').get(session_id);
    const available = current.total_count - current.reserved_count;
    if (available < attendees.length) {
      return { error: 'SOLD_OUT' };
    }

    const orderNumber = generateOrderNumber();
    const amount = current.price * attendees.length;

    const orderResult = db.prepare(`
      INSERT INTO orders (order_number, session_id, buyer_name, buyer_email, buyer_phone, amount)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(orderNumber, session_id, buyer.name, buyer.email, buyer.phone, amount);

    const insertAttendee = db.prepare('INSERT INTO attendees (order_id, name, email) VALUES (?, ?, ?)');
    for (const a of attendees) {
      insertAttendee.run(orderResult.lastInsertRowid, a.name, a.email);
    }

    db.prepare('UPDATE sessions SET reserved_count = reserved_count + ? WHERE id = ?').run(attendees.length, session_id);

    return { success: true, order_number: orderNumber, amount, attendee_count: attendees.length, session_name: session.name };
  });

  const result = createOrder();
  if (result.error === 'SOLD_OUT') {
    return res.status(409).json({ success: false, error: 'SOLD_OUT', message: '名額已滿' });
  }
  res.json({ success: true, data: result });
});

// ─── API: Query Order (FA-A) ────────────────────────────────
app.post('/api/orders/query', (req, res) => {
  const { order_number, buyer_email } = req.body;
  if (!order_number || !buyer_email) {
    return res.status(400).json({ success: false, error: 'INVALID_INPUT', message: '請提供訂單編號與 Email' });
  }

  const order = db.prepare(`
    SELECT o.*, s.name as session_name, s.date as session_date, s.time as session_time, s.location as session_location
    FROM orders o JOIN sessions s ON o.session_id = s.id
    WHERE o.order_number = ? AND o.buyer_email = ?
  `).get(order_number, buyer_email);

  if (!order) {
    return res.status(404).json({ success: false, error: 'ORDER_NOT_FOUND', message: '查無訂單' });
  }

  // Do NOT return qr_token for security
  const attendeeList = db.prepare(`
    SELECT name, email, checkin_status, checked_in_at FROM attendees WHERE order_id = ?
  `).all(order.id);

  res.json({
    success: true,
    data: {
      order_number: order.order_number,
      payment_status: order.payment_status,
      amount: order.amount,
      session_name: order.session_name,
      session_date: order.session_date,
      session_time: order.session_time,
      session_location: order.session_location,
      buyer: { name: order.buyer_name, email: order.buyer_email, phone: order.buyer_phone },
      attendees: attendeeList,
      created_at: order.created_at,
      paid_at: order.paid_at,
    },
  });
});

// ─── API: Checkout / Pay by Prime (FA-B) ────────────────────
app.post('/api/checkout', async (req, res) => {
  const { prime, order_number } = req.body;
  if (!prime || !order_number) {
    return res.status(400).json({ success: false, error: 'INVALID_INPUT', message: '缺少 prime 或 order_number' });
  }

  const order = db.prepare('SELECT * FROM orders WHERE order_number = ?').get(order_number);
  if (!order) {
    return res.status(404).json({ success: false, error: 'ORDER_NOT_FOUND', message: '訂單不存在' });
  }

  // Idempotency: atomic state transition pending → processing
  const updated = db.prepare(
    "UPDATE orders SET payment_status = 'processing' WHERE order_number = ? AND payment_status = 'pending'"
  ).run(order_number);

  if (updated.changes === 0) {
    return res.status(409).json({ success: false, error: 'ALREADY_PROCESSING', message: '訂單已在處理中或已付款' });
  }

  // Determine base URL for 3D Secure redirect
  const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;

  try {
    const tappayEndpoint = process.env.TAPPAY_SERVER_TYPE === 'production'
      ? 'https://prod.tappaysdk.com/tpc/payment/pay-by-prime'
      : 'https://sandbox.tappaysdk.com/tpc/payment/pay-by-prime';

    const tappayBody = {
      prime,
      partner_key: process.env.TAPPAY_PARTNER_KEY,
      merchant_id: process.env.TAPPAY_MERCHANT_ID,
      amount: order.amount,
      currency: 'TWD',
      order_number: order.order_number,
      details: '活動報名',
      cardholder: {
        phone_number: order.buyer_phone,
        name: order.buyer_name,
        email: order.buyer_email,
      },
      three_domain_secure: true,
      result_url: {
        frontend_redirect_url: `${baseUrl}/results.html?order=${order.order_number}&email=${encodeURIComponent(order.buyer_email)}`,
        backend_notify_url: `${baseUrl}/api/tappay/notify`,
      },
    };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    const tappayRes = await fetch(tappayEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.TAPPAY_PARTNER_KEY,
      },
      body: JSON.stringify(tappayBody),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    const tappayData = await tappayRes.json();

    // Log callback
    db.prepare('INSERT INTO payment_callbacks (order_number, callback_type, raw_data) VALUES (?, ?, ?)')
      .run(order_number, 'direct', JSON.stringify(tappayData));

    if (tappayData.status === 0) {
      // Success: update order + generate QR tokens
      completePayment(order, tappayData);
      return res.json({
        success: true,
        data: {
          payment_status: 'paid',
          rec_trade_id: tappayData.rec_trade_id,
          redirect: `/results.html?order=${order.order_number}&email=${encodeURIComponent(order.buyer_email)}`,
        },
      });
    }

    if (tappayData.payment_url) {
      // 3D Secure required
      return res.json({
        success: true,
        data: {
          payment_status: 'requires_3d',
          payment_url: tappayData.payment_url,
        },
      });
    }

    // Payment failed
    db.prepare(
      "UPDATE orders SET payment_status = 'failed', bank_result_code = ?, bank_result_msg = ? WHERE order_number = ?"
    ).run(tappayData.bank_result_code || String(tappayData.status), tappayData.msg || '', order_number);

    return res.json({
      success: false,
      message: tappayData.msg || '付款失敗',
      data: {
        payment_status: 'failed',
        bank_result_code: tappayData.bank_result_code,
        bank_result_msg: tappayData.bank_result_msg || tappayData.msg,
      },
    });

  } catch (err) {
    // Timeout or network error — revert to pending so user can retry
    db.prepare("UPDATE orders SET payment_status = 'pending' WHERE order_number = ? AND payment_status = 'processing'")
      .run(order_number);

    if (err.name === 'AbortError') {
      return res.status(500).json({ success: false, error: 'PAYMENT_TIMEOUT', message: 'TapPay API 逾時，請重試' });
    }
    console.error('Checkout error:', err);
    return res.status(500).json({ success: false, error: 'INTERNAL_ERROR', message: '系統錯誤，請重試' });
  }
});

// ─── API: TapPay 3D Secure Notify (FA-B) ────────────────────
app.post('/api/tappay/notify', async (req, res) => {
  // Always respond 200 to TapPay
  res.status(200).send('OK');

  const notifyData = req.body;
  const orderNumber = notifyData.order_number;
  if (!orderNumber) return;

  // Log callback
  db.prepare('INSERT INTO payment_callbacks (order_number, callback_type, raw_data) VALUES (?, ?, ?)')
    .run(orderNumber, 'notify', JSON.stringify(notifyData));

  // Verify with Record API
  try {
    const verified = await verifyWithRecordAPI(notifyData.rec_trade_id);
    if (verified && verified.status === 0) {
      const order = db.prepare('SELECT * FROM orders WHERE order_number = ?').get(orderNumber);
      if (order && order.payment_status !== 'paid') {
        completePayment(order, { rec_trade_id: notifyData.rec_trade_id, auth_code: notifyData.auth_code });
      }
    } else {
      db.prepare(
        "UPDATE orders SET payment_status = 'failed', bank_result_msg = ? WHERE order_number = ? AND payment_status != 'paid'"
      ).run(notifyData.msg || 'Verification failed', orderNumber);
    }
  } catch (err) {
    console.error('Notify verification error:', err);
  }
});

// ─── Helper: Complete Payment ───────────────────────────────
function completePayment(order, tappayData) {
  const doComplete = db.transaction(() => {
    db.prepare(`
      UPDATE orders SET payment_status = 'paid', tappay_rec_trade_id = ?, tappay_auth_code = ?, paid_at = datetime('now')
      WHERE id = ? AND payment_status != 'paid'
    `).run(tappayData.rec_trade_id, tappayData.auth_code || '', order.id);

    // Generate QR tokens for each attendee
    const attendees = db.prepare('SELECT * FROM attendees WHERE order_id = ?').all(order.id);
    const updateQR = db.prepare('UPDATE attendees SET qr_token = ? WHERE id = ?');
    for (const a of attendees) {
      if (!a.qr_token) {
        updateQR.run(uuidv4(), a.id);
      }
    }

    // Email logs
    db.prepare('INSERT INTO email_logs (order_id, recipient_email, email_type) VALUES (?, ?, ?)')
      .run(order.id, order.buyer_email, 'buyer_confirmation');
    for (const a of attendees) {
      db.prepare('INSERT INTO email_logs (order_id, recipient_email, email_type) VALUES (?, ?, ?)')
        .run(order.id, a.email, 'attendee_ticket');
    }
  });
  doComplete();
}

// ─── Helper: Verify with Record API ─────────────────────────
async function verifyWithRecordAPI(recTradeId) {
  if (!recTradeId) return null;

  const endpoint = process.env.TAPPAY_SERVER_TYPE === 'production'
    ? 'https://prod.tappaysdk.com/tpc/transaction/query'
    : 'https://sandbox.tappaysdk.com/tpc/transaction/query';

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': process.env.TAPPAY_PARTNER_KEY,
    },
    body: JSON.stringify({
      partner_key: process.env.TAPPAY_PARTNER_KEY,
      filters: { rec_trade_id: recTradeId },
    }),
  });

  const data = await response.json();

  // Log the query
  db.prepare('INSERT INTO payment_callbacks (order_number, callback_type, raw_data) VALUES (?, ?, ?)')
    .run(recTradeId, 'query', JSON.stringify(data));

  if (data.status === 0 && data.trade_records && data.trade_records.length > 0) {
    return data.trade_records[0];
  }
  return null;
}

// ─── Scheduled: Scan stale processing orders (FA-B) ─────────
// Only start scheduler when running as main process (not in tests)
if (require.main === module) {
setInterval(async () => {
  const staleOrders = db.prepare(`
    SELECT * FROM orders
    WHERE payment_status = 'processing'
    AND created_at < datetime('now', '-10 minutes')
  `).all();

  for (const order of staleOrders) {
    if (!order.tappay_rec_trade_id) {
      // No rec_trade_id — revert to pending
      db.prepare("UPDATE orders SET payment_status = 'pending' WHERE id = ? AND payment_status = 'processing'")
        .run(order.id);
      continue;
    }
    try {
      const record = await verifyWithRecordAPI(order.tappay_rec_trade_id);
      if (record && record.record_status === 0) {
        completePayment(order, { rec_trade_id: order.tappay_rec_trade_id, auth_code: record.auth_code });
      } else {
        db.prepare("UPDATE orders SET payment_status = 'failed', bank_result_msg = 'Stale order timeout' WHERE id = ? AND payment_status = 'processing'")
          .run(order.id);
      }
    } catch (err) {
      console.error('Stale order scan error:', err);
    }
  }
}, 5 * 60 * 1000); // Every 5 minutes
} // end if (require.main === module) for setInterval

// ─── API: Check-in Scan (FA-C) ──────────────────────────────
app.post('/api/checkin/scan', (req, res) => {
  const { qr_token, staff_token } = req.body;

  // Verify staff token
  if (!staff_token || staff_token !== process.env.STAFF_TOKEN) {
    return res.status(401).json({ success: false, error: 'INVALID_STAFF_TOKEN', message: 'Staff Token 無效' });
  }

  if (!qr_token) {
    return res.status(400).json({ success: false, error: 'INVALID_QR_TOKEN', message: 'QR Token 不可為空' });
  }

  // Find attendee by qr_token
  const attendee = db.prepare(`
    SELECT a.*, o.payment_status, o.order_number, s.name as session_name
    FROM attendees a
    JOIN orders o ON a.order_id = o.id
    JOIN sessions s ON o.session_id = s.id
    WHERE a.qr_token = ?
  `).get(qr_token);

  if (!attendee) {
    return res.status(400).json({ success: false, error: 'INVALID_QR_TOKEN', message: 'QR Token 無效或不存在' });
  }

  if (attendee.payment_status !== 'paid') {
    db.prepare('INSERT INTO checkin_logs (attendee_id, staff_token, result) VALUES (?, ?, ?)')
      .run(attendee.id, staff_token, 'invalid');
    return res.status(400).json({ success: false, error: 'NOT_PAID', message: '此票券尚未付款' });
  }

  // Atomic check-in: only update if not already checked in
  const updated = db.prepare(`
    UPDATE attendees SET checkin_status = 'checked_in', checked_in_at = datetime('now')
    WHERE id = ? AND checkin_status != 'checked_in'
  `).run(attendee.id);

  if (updated.changes === 0) {
    db.prepare('INSERT INTO checkin_logs (attendee_id, staff_token, result) VALUES (?, ?, ?)')
      .run(attendee.id, staff_token, 'duplicate');
    return res.status(409).json({ success: false, error: 'ALREADY_CHECKED_IN', message: '此票券已核銷' });
  }

  db.prepare('INSERT INTO checkin_logs (attendee_id, staff_token, result) VALUES (?, ?, ?)')
    .run(attendee.id, staff_token, 'success');

  const checkedIn = db.prepare('SELECT checked_in_at FROM attendees WHERE id = ?').get(attendee.id);

  res.json({
    success: true,
    data: {
      attendee_name: attendee.name,
      attendee_email: attendee.email,
      session_name: attendee.session_name,
      checked_in_at: checkedIn.checked_in_at,
    },
  });
});

// ─── API: TapPay Config for Frontend ────────────────────────
app.get('/api/config/tappay', (req, res) => {
  res.json({
    success: true,
    data: {
      app_id: parseInt(process.env.TAPPAY_APP_ID) || 0,
      app_key: process.env.TAPPAY_APP_KEY || '',
      server_type: process.env.TAPPAY_SERVER_TYPE || 'sandbox',
    },
  });
});

// ─── Start Server ───────────────────────────────────────────
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

module.exports = { app, db };
