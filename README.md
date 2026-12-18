Markdown
## My First Project

I am setting up my GitHub project using my Android phone.
# Minerva Cafe checkout — Render deployment (Razorpay Test Mode)

This package serves the current Minerva Cafe HTML page and backend API from the same Render web service. It supports guest checkout and stores orders in PostgreSQL. The backend validates submitted item names and prices against `menu-catalog.json`; it does not trust the browser's total. Payment is marked paid only after server-side signature validation and a Razorpay API fetch confirms that the payment is captured and matches the expected order amount.

## Before you start

- GitHub account to hold this project repository.
- Render account.
- Razorpay account with Test Mode enabled. Use only the Test Mode Key ID (`rzp_test_...`) and its matching Test Mode Key Secret. Never put the secret in the HTML, GitHub, or a public document.
- Do not enter Live Mode keys. The backend deliberately rejects a key ID that does not start with `rzp_test_`.

## Deploy on Render

1. Upload the extracted project folder to a new **private GitHub repository**. The project root must contain `server.js`, `package.json`, `menu-catalog.json`, and the `public/` folder.
2. In Render, create a **PostgreSQL** database. Choose a region close to your web service. Copy its **Internal Database URL** for use by a web service in the same Render region.
3. Create a **Web Service** in Render connected to that repository. Set:
   - Runtime: Node
   - Build command: `npm install`
   - Start command: `npm start`
   - Health check path: `/api/health`
4. In the service's Environment settings, add:
   - `NODE_ENV` = `production`
   - `DATABASE_URL` = the Render PostgreSQL Internal Database URL
   - `RAZORPAY_KEY_ID` = your Test Mode key ID starting with `rzp_test_`
   - `RAZORPAY_KEY_SECRET` = the matching Test Mode secret
   Render sets `PORT` automatically.
5. Deploy and wait until Render reports the service is live.
6. Open `https://YOUR-SERVICE.onrender.com/api/health`. Expected response resembles `{"ok":true,"database":"connected","paymentMode":"test"}`. If not, check Render logs and environment variables.
7. Open `https://YOUR-SERVICE.onrender.com/`. This is the website served by the backend. Do not open `index.html` as a local file for payment testing.
8. Test guest checkout with a small test order using Razorpay's official Test Mode test payment details. Review Razorpay Dashboard in Test Mode; no real money should move.

## API routes

- `GET /api/health` checks database and reports whether Test Mode configuration is present (does not reveal secrets).
- `POST /api/checkout` validates customer/order data and menu prices, creates a Razorpay order for online payments, or records an unpaid pickup/delivery order.
- `POST /api/payment/verify` validates Razorpay's signature, fetches the payment from Razorpay, confirms amount/order/currency and requires `captured` status before marking the order paid.

## Important notes

- Keep `RAZORPAY_KEY_SECRET` private. Never add it to frontend HTML or commit it to GitHub.
- This package includes guest ordering and payment verification. The existing HTML's customer account/login routes (`/api/customer/...`) are not implemented in this first backend package; guest checkout is the supported flow. Account registration/login requires a separate secure implementation.
- The generated `menu-catalog.json` is based on menu rows in the supplied HTML. If menu prices change, update the catalog and redeploy.
- The database stores orders and payment state, but this starter does not include an admin order dashboard, email/SMS notifications, refunds, or automated fulfilment.
- Render's free web services may sleep when idle and take time to wake.
- The verify endpoint marks an order paid only when Razorpay reports `captured`. Configure automatic capture in Razorpay Test Mode if available for your account.

## Admin dashboard — Phase 1

The admin sign-in is served at `/admin` and uses a PostgreSQL-backed session. Admin accounts are stored separately from customer orders in `admin_users`; existing `cafe_orders` records are not migrated, deleted, or rewritten.

Set these environment variables in Render (never commit real values):
- `SESSION_SECRET`: a random secret of at least 32 characters.
- `OWNER_ADMIN_EMAIL`: the owner's sign-in email.
- `OWNER_ADMIN_PASSWORD`: a unique initial password of at least 14 characters.

On the first startup, if no owner account exists and both owner values meet the requirements, the server creates the owner account using bcrypt password hashing. If an owner already exists, these variables do not overwrite that account. Keep the owner password private and change it through a future account-management phase.

Phase 1 provides sign-in, session check, and sign-out. Order management and staff account management are not enabled yet. Do not treat the dashboard as production-ready until the remaining admin routes and security checks are implemented and tested.
