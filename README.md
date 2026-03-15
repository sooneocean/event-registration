# TapPay 活動報名售票系統

Express 單體式報名網站，整合 TapPay Direct Pay 實現零跳轉信用卡付款。報名者在同一頁面完成填表與刷卡，付款成功後自動產生 QR Code 票券，活動現場工作人員用手機掃碼即可核銷。

## 功能

- **報名 + 付款一頁完成**：TapPay Fields 嵌入表單，不跳轉第三方頁面
- **3D Secure 支援**：銀行要求額外驗證時自動導向，完成後回調更新訂單
- **防連點保護**：前端 disable 按鈕 + 後端原子狀態機，杜絕重複扣款
- **QR Code 票券核銷**：付款成功即產生 QR Token，工作人員掃碼報到
- **斷點續查**：排程掃描卡住的訂單，主動呼叫 TapPay Record API 查帳

## 技術棧

| 項目 | 技術 |
|------|------|
| 後端 | Express.js（單檔 `server.js`） |
| 資料庫 | SQLite（better-sqlite3，WAL mode） |
| 前端 | Pure HTML + Vanilla JS |
| 金流 | TapPay Web SDK v5.19.2 + Pay by Prime API |
| QR 掃描 | html5-qrcode |

## 快速開始

### 前置條件

- Node.js >= 18
- TapPay Sandbox 帳號（到 [TapPay Portal](https://portal.tappaysdk.com) 註冊）

### 安裝與啟動

```bash
git clone https://github.com/sooneocean/event-registration.git
cd 0315
npm install
cp .env.example .env
```

編輯 `.env`，填入 TapPay Portal 取得的金鑰：

```
TAPPAY_APP_ID=12345            # Portal > Developer > Application
TAPPAY_APP_KEY=app_xxx...      # 同上
TAPPAY_PARTNER_KEY=partner_xxx... # Portal > Developer > Partner Key
TAPPAY_MERCHANT_ID=your_merchant # Portal > Merchant 設定
TAPPAY_SERVER_TYPE=sandbox     # sandbox 或 production
STAFF_TOKEN=your-secret-token  # 工作人員核銷用，自訂即可
PORT=3000
```

啟動：

```bash
npm start
# Server running on http://localhost:3000
```

首次啟動會自動建立 SQLite 資料庫並 seed 2 筆測試場次。

### 測試

```bash
npm test
# 19 個整合測試
```

## 頁面說明

| 路徑 | 用途 |
|------|------|
| `/` | 報名頁 — 選場次、填表、刷卡付款 |
| `/results.html?order=xxx&email=xxx` | 結果頁 — 查看訂單與付款狀態 |
| `/staff/scanner.html` | 掃碼頁 — 工作人員用手機掃 QR 核銷 |

## API 端點

| Method | Path | 說明 |
|--------|------|------|
| `GET` | `/api/sessions` | 取得場次列表（含剩餘名額） |
| `POST` | `/api/orders/create` | 建立報名訂單 |
| `POST` | `/api/checkout` | TapPay Pay by Prime 付款 |
| `POST` | `/api/tappay/notify` | TapPay 3D Secure 回調（由 TapPay 呼叫） |
| `POST` | `/api/orders/query` | 查詢訂單狀態 |
| `POST` | `/api/checkin/scan` | 掃碼核銷 |
| `GET` | `/api/config/tappay` | 取得前端用 TapPay 設定（不含 partner_key） |

## 資料庫 Schema

6 張表，啟動時自動建立：

- **sessions** — 場次（名稱、日期、名額、票價）
- **orders** — 訂單（買家資料、金額、付款狀態、TapPay 交易序號）
- **attendees** — 參加者（姓名、Email、QR Token、核銷狀態）
- **payment_callbacks** — 金流回調原始記錄
- **email_logs** — Email 發送記錄（目前為模擬，未實際寄信）
- **checkin_logs** — 核銷記錄

## 測試卡號（Sandbox）

| 卡別 | 卡號 | CVV | 到期日 |
|------|------|-----|--------|
| Visa | 4242 4242 4242 4242 | 123 | 任何未來日期 |
| MasterCard | 5451 4178 2523 0575 | 123 | 任何未來日期 |
| JCB | 3543 9234 8838 2426 | 123 | 任何未來日期 |

## 3D Secure 本地測試

TapPay 的 `backend_notify_url` 要求 HTTPS（port 443）。本地開發需要 tunnel：

```bash
# 用 ngrok
ngrok http 3000

# 或 cloudflare tunnel
cloudflared tunnel --url http://localhost:3000
```

取得公開 URL 後，設定環境變數讓系統知道回調地址：

```
BASE_URL=https://your-tunnel-url.ngrok.io
```

## 專案結構

```
├── server.js              # Express 主程式（所有 API + DB 邏輯）
├── package.json
├── .env.example           # 環境變數範例
├── .gitignore
├── public/
│   ├── index.html         # 報名頁（含 TapPay Fields）
│   ├── results.html       # 結果頁
│   └── staff/
│       └── scanner.html   # 工作人員掃碼頁
└── tests/
    ├── orders.test.js     # 訂單 API 測試
    ├── checkout.test.js   # 付款 API 測試
    └── checkin.test.js    # 核銷 API 測試
```

## 安全注意事項

- `TAPPAY_PARTNER_KEY` 只存在後端環境變數，前端不可見
- 前端只知道 `APP_ID` 和 `APP_KEY`（TapPay 設計上非機密）
- 所有 SQL 使用 parameterized query，防止 SQL injection
- helmet 設定 CSP，限制可載入的外部資源
- rate-limit：每 IP 每分鐘 30 次 API 請求
- 結果頁查詢不回傳 `qr_token`，避免票券外洩

## 目前不包含

- 退款功能
- 管理後台（場次 CRUD 請直接操作 DB）
- 真實 Email 寄送（只寫 email_logs 記錄）
- 多幣別 / 多票種
- 使用者帳號系統
