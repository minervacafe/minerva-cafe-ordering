# Minerva Cafe — Independent Razorpay Test Checkout

This is the independent Minerva Cafe website and ordering project, updated with the latest landing-page file and virtual-assistant design. It does not connect to Menuthere. The existing espresso-and-gold landing-page design is preserved, with a cart, pickup/delivery checkout, server-side price validation, Razorpay Standard Checkout, SQLite order storage, and a password-protected order dashboard.

## Security: do this before deployment
- Never paste API keys into ChatGPT, the landing-page HTML, screenshots, GitHub, or this ZIP.
- Add `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` only in your hosting provider's **private environment variables / secrets** settings. Use the Test Mode key ID (normally starts `rzp_test_`) and its matching secret.
- Keep `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `SESSION_SECRET`, and `ADMIN_PASSWORD` server-side only.
- Do not enable Live Mode. This package is for Test Mode testing only until you deliberately decide otherwise.
- This ZIP is not deployed. Opening `public/index.html` directly on your phone will not run checkout; run the Node server on a host that supports Node.js 20+, HTTPS, and persistent disk.

## Required private environment variables

Set these in your host's environment/secrets dashboard (not in `public/`):

- `NODE_ENV=production`
- `RAZORPAY_KEY_ID=rzp_test_...` (your actual Test Mode key ID)
- `RAZORPAY_KEY_SECRET=...` (matching Test Mode secret)
- `SESSION_SECRET=` a random string at least 32 characters long
- `ADMIN_PASSWORD=` a unique password at least 14 characters long
- `RAZORPAY_WEBHOOK_SECRET=` a strong random secret you choose for the webhook
- `PUBLIC_BASE_URL=https://YOUR-HOSTNAME` (after hosting)
- `DATA_DIR=` the persistent disk directory provided by your host, if required by that host

The `.env.example` file contains placeholders only, not your keys. If testing locally, copy it to `.env` and fill it locally; never include `.env` in an upload or share it. On a hosted deployment, prefer the host's private environment settings.

## Deploy and test
1. Upload/extract the complete project folder to a Node.js host (not static-only hosting). Keep `public/`, `server.js`, `catalog.json`, `package.json`, and `.env.example` together.
2. Set the environment variables above in the host dashboard. Do not use Live Mode keys.
3. Install dependencies with `npm install`; start with `npm start` (Node.js 20+).
4. Configure the host's persistent disk for the database files. Without persistent storage, order history can be lost on restart/redeploy.
5. Open `https://YOUR-HOSTNAME/api/health`. It should show `onlinePaymentsConfigured: true` after the Test Mode keys are configured. This endpoint does not reveal the secret.
6. Open the website, add an item, choose pickup or delivery, and complete a Razorpay **test** payment using Razorpay's supported test flow. Confirm the order appears in `/admin.html` and the payment is marked paid only after server-side verification.
7. For webhook updates, create a webhook in the Razorpay Test Mode dashboard pointing to `https://YOUR-HOSTNAME/api/razorpay/webhook`, subscribe to `payment.captured`, `payment.failed`, and `order.paid`, and enter the same webhook secret in the host environment variables.

## Order dashboard
Open `https://YOUR-HOSTNAME/admin.html` and sign in with `ADMIN_PASSWORD`. It shows saved orders and allows status changes. Keep the password private.

## Important limitations
- Test Mode payments are simulated; they do not collect real customer money.
- This starter does not automatically send SMS/email order notifications.
- Check the catalogue against your final menu and prices before public launch. The server rejects cart items whose name/price pair is not in `catalog.json`.
- Do not switch to Live Mode or accept real payments until you have tested the complete flow and reviewed delivery charges, taxes, refunds, privacy information, and backups.

## Integration design
Razorpay's documented flow is followed: create the payment order on the server, open Standard Checkout in the browser, verify the signature on the server, and check payment status before marking an order paid. Official documentation: https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/build-integration/


## Payment options update (11 Dec 2026)
- Online checkout enables debit card, credit card, and UPI through Razorpay. UPI Collect remains hidden; customers can use supported UPI options including QR when Razorpay presents it.
- Pickup orders can be marked pay-at-pickup; delivery orders can be marked pay-on-delivery. The checkout tells customers to scan the official Minerva Cafe QR presented by staff/delivery person for those in-person payments.
- Configure a genuine Minerva Cafe QR in the Razorpay dashboard and have staff/delivery personnel present it at payment time. This HTML does not embed or generate a static QR image.
- This update has not been tested against live Razorpay credentials. Keep Razorpay in Test Mode until the server is deployed and tested end-to-end.

## Customer accounts and bills
- Customers can create an account with name, 10-digit phone, email, and password, or sign in through **My Account**.
- Pickup and pay-on-delivery orders placed while signed in are linked to that account. The customer can view itemized bills, order status, payment status, and amount due under **My Account**.
- An unpaid bill offers **Pay this bill online (UPI / card)** using the configured Razorpay Standard Checkout. Alternatively, the customer can pay at pickup or delivery using the payment methods offered by café staff/delivery personnel. A bill is marked paid only after server-side Razorpay verification or staff confirm receipt in the password-protected order dashboard using **Confirm payment received (cash/card/UPI)**. Staff must only use this after actually receiving payment.
- Customer accounts and bills require the Node.js backend and persistent database; this will not work by opening the HTML file alone or on static-only hosting. Existing orders from before account support are not automatically linked to an account.
- This initial account version uses email + password and does not include SMS/email verification, password reset, or account recovery. Do not launch publicly until those account-security and support workflows are reviewed and configured.
