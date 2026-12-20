'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const { Pool } = require('pg');

const router = express.Router();
const databaseUrl = process.env.DATABASE_URL || '';
const pool = databaseUrl ? new Pool({
  connectionString: databaseUrl,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined
}) : null;
const sessionSecret = process.env.SESSION_SECRET || '';
const ready = (async () => {
  if (!pool) throw new Error('DATABASE_URL is required for admin authentication.');
  if (sessionSecret.length < 32) throw new Error('SESSION_SECRET must contain at least 32 characters.');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_users (
      id BIGSERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('owner','staff')),
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  const ownerEmail = String(process.env.OWNER_ADMIN_EMAIL || '').trim().toLowerCase();
  const ownerPassword = process.env.OWNER_ADMIN_PASSWORD || '';
  const owners = await pool.query("SELECT id FROM admin_users WHERE role='owner' LIMIT 1");
  if (!owners.rowCount && ownerEmail && ownerPassword.length >= 14) {
    const passwordHash = await bcrypt.hash(ownerPassword, 12);
    await pool.query(
      "INSERT INTO admin_users(email,password_hash,role) VALUES($1,$2,'owner') ON CONFLICT(email) DO NOTHING",
      [ownerEmail, passwordHash]
    );
  }
  await pool.query("CREATE INDEX IF NOT EXISTS admin_users_active_role_idx ON admin_users(active,role)");
  await pool.query('ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS google_sub TEXT');
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS admin_users_google_sub_idx ON admin_users(google_sub) WHERE google_sub IS NOT NULL');
  await pool.query(`CREATE TABLE IF NOT EXISTS admin_password_resets (
    id BIGSERIAL PRIMARY KEY,
    admin_id BIGINT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS admin_password_resets_admin_idx ON admin_password_resets(admin_id,created_at DESC)');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_attendance (
      id BIGSERIAL PRIMARY KEY,
      staff_id BIGINT NOT NULL REFERENCES admin_users(id),
      work_date DATE NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('present','leave')),
      time_in TIMESTAMPTZ,
      time_out TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(staff_id, work_date),
      CHECK ((status='leave' AND time_in IS NULL AND time_out IS NULL) OR (status='present' AND time_in IS NOT NULL AND (time_out IS NULL OR time_out >= time_in)))
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS admin_attendance_work_date_idx ON admin_attendance(work_date)');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    INSERT INTO admin_settings(setting_key,setting_value)
    VALUES ('closing_time','20:00'),('paid_leave_allowance','2')
    ON CONFLICT(setting_key) DO NOTHING
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_leave_requests (
      id BIGSERIAL PRIMARY KEY,
      staff_id BIGINT NOT NULL REFERENCES admin_users(id),
      start_date DATE NOT NULL,
      end_date DATE NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      special_review BOOLEAN NOT NULL DEFAULT FALSE,
      reviewed_by BIGINT REFERENCES admin_users(id),
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK(end_date >= start_date)
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS admin_leave_requests_staff_idx ON admin_leave_requests(staff_id,start_date,end_date)');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_leave_request_days (
      id BIGSERIAL PRIMARY KEY,
      request_id BIGINT REFERENCES admin_leave_requests(id) ON DELETE CASCADE,
      staff_id BIGINT NOT NULL REFERENCES admin_users(id),
      leave_date DATE NOT NULL,
      pay_type TEXT NOT NULL CHECK(pay_type IN ('paid','unpaid')),
      UNIQUE(staff_id,leave_date)
    )
  `);
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS admin_leave_request_days_request_date_idx ON admin_leave_request_days(request_id,leave_date) WHERE request_id IS NOT NULL');

})();

router.use(async (_req, res, next) => {
  try { await ready; next(); }
  catch (e) { console.error('admin auth initialization:', e.message); res.status(503).json({ error: 'Admin sign-in is not configured. Check the server environment settings.' }); }
});
const sessionStore = new PgSession({ pool, tableName: 'admin_sessions', createTableIfMissing: true });
router.use(session({
  name: 'minerva_admin',
  store: sessionStore,
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', maxAge: 8 * 60 * 60 * 1000 }
}));

router.use(async (req, res, next) => {
  if (!req.session.admin) return next();
  try {
    const result = await pool.query('SELECT id,email,role,active FROM admin_users WHERE id=$1', [req.session.admin.id]);
    const user = result.rows[0];
    if (!user || !user.active) {
      return req.session.destroy(() => {
        res.clearCookie('minerva_admin', { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production' });
        res.status(401).json({ error: 'Your account is inactive. Please contact the cafe owner.' });
      });
    }
    req.session.admin = { id: user.id, email: user.email, role: user.role };
    next();
  } catch (e) {
    console.error('admin account check:', e.message);
    res.status(503).json({ error: 'Could not verify your admin account.' });
  }
});
function adminTokenHash(token) { return crypto.createHash('sha256').update(token).digest('hex'); }
function adminResetBaseUrl() {
  return (process.env.APP_BASE_URL || 'https://minerva-cafe-test.onrender.com').replace(/\/+$/, '');
}
async function sendAdminResetEmail(email, url) {
  const key = process.env.RESEND_API_KEY || '';
  const from = process.env.PASSWORD_RESET_FROM || '';
  if (!key || !from) throw new Error('Password recovery email is not configured. Set RESEND_API_KEY and PASSWORD_RESET_FROM on the TEST service.');
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from, to: [email], subject: 'Reset your Minerva Cafe admin password',
      html: '<p>We received a request to reset your Minerva Cafe admin password.</p><p><a href="' + url + '">Reset your admin password</a></p><p>This link expires in 30 minutes and can be used once. If you did not request this, you can ignore this email.</p>'
    })
  });
  if (!response.ok) throw new Error('Password reset email could not be sent: ' + response.status);
}
router.post('/forgot-password', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }
  try {
    const found = await pool.query('SELECT id,email FROM admin_users WHERE email=$1 AND active=TRUE', [email]);
    if (found.rowCount) {
      const admin = found.rows[0];
      const token = crypto.randomBytes(32).toString('hex');
      await pool.query('UPDATE admin_password_resets SET used_at=NOW() WHERE admin_id=$1 AND used_at IS NULL', [admin.id]);
      await pool.query("DELETE FROM admin_password_resets WHERE expires_at<NOW()-INTERVAL '7 days' OR used_at<NOW()-INTERVAL '7 days'");
      await pool.query("INSERT INTO admin_password_resets(admin_id,token_hash,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 minutes')", [admin.id, adminTokenHash(token)]);
      await sendAdminResetEmail(admin.email, adminResetBaseUrl() + '/admin.html?resetToken=' + encodeURIComponent(token));
    }
    return res.json({ message: 'If an active admin account exists for that email and recovery is enabled, reset instructions will be sent.' });
  } catch (e) {
    console.error('admin password reset request:', e.message);
    return res.status(503).json({ error: 'Password recovery email is not configured or could not be sent. Please contact the cafe owner.' });
  }
});
router.post('/reset-password', async (req, res) => {
  try {
    const token = String(req.body?.token || '').trim();
    const password = String(req.body?.password || '');
    if (!/^[a-f0-9]{64}$/.test(token)) return res.status(400).json({ error: 'This password reset link is invalid or expired.' });
    if (password.length < 14 || password.length > 200) return res.status(400).json({ error: 'Your admin password must be at least 14 characters.' });
    const passwordHash = await bcrypt.hash(password, 12);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query('SELECT admin_id FROM admin_password_resets WHERE token_hash=$1 AND used_at IS NULL AND expires_at>NOW() FOR UPDATE', [adminTokenHash(token)]);
      if (!found.rowCount) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'This password reset link is invalid or expired.' }); }
      const adminId = found.rows[0].admin_id;
      const updated = await client.query("UPDATE admin_users SET password_hash=$1,updated_at=NOW() WHERE id=$2 AND active=TRUE RETURNING id", [passwordHash, adminId]);
      if (!updated.rowCount) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'This password reset link is invalid or expired.' }); }
      await client.query('UPDATE admin_password_resets SET used_at=NOW() WHERE admin_id=$1 AND used_at IS NULL', [adminId]);
      await client.query("DELETE FROM admin_sessions WHERE sess->'admin'->>'id'=$1", [String(adminId)]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
    finally { client.release(); }
    return res.json({ ok: true, message: 'Admin password updated. You can now sign in.' });
  } catch (e) {
    console.error('admin password reset:', e.message);
    return res.status(500).json({ error: 'Could not reset the admin password. Please try again.' });
  }
});
router.post('/login', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !password || email.length > 254 || password.length > 200) return res.status(400).json({ error: 'Enter your email and password.' });
    const result = await pool.query('SELECT id,email,password_hash,role,active FROM admin_users WHERE email=$1', [email]);
    const user = result.rows[0];
    const valid = user && user.active && await bcrypt.compare(password, user.password_hash);
    if (!valid) return res.status(401).json({ error: 'Email or password is incorrect.' });
    req.session.regenerate(err => {
      if (err) return res.status(500).json({ error: 'Could not start a secure session.' });
      req.session.admin = { id: user.id, email: user.email, role: user.role };
      req.session.save(saveErr => {
        if (saveErr) return res.status(500).json({ error: 'Could not save your sign-in session.' });
        return res.json({ user: { id: user.id, email: user.email, role: user.role } });
      });
    });
  } catch (e) { console.error('admin login:', e.message); res.status(500).json({ error: 'Sign-in failed. Please try again.' }); }
});


async function verifyGoogleCredential(credential) {
  const clientId = process.env.GOOGLE_CLIENT_ID || '';
  if (!clientId) throw Object.assign(new Error('Google sign-in is not configured yet.'), { status: 503 });
  if (typeof credential !== 'string' || credential.length < 100 || credential.length > 10000) throw Object.assign(new Error('Google sign-in could not be verified.'), { status: 401 });
  const response = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential));
  if (!response.ok) throw Object.assign(new Error('Google sign-in could not be verified. Please try again.'), { status: 401 });
  const claims = await response.json();
  const now = Math.floor(Date.now() / 1000);
  if (claims.aud !== clientId || !['accounts.google.com','https://accounts.google.com'].includes(claims.iss) ||
      claims.email_verified !== 'true' || !claims.sub || !claims.email ||
      !Number.isFinite(Number(claims.exp)) || Number(claims.exp) <= now) {
    throw Object.assign(new Error('Google sign-in could not be verified. Please try again.'), { status: 401 });
  }
  return { sub: String(claims.sub), email: String(claims.email).trim().toLowerCase(), name: String(claims.name || '').trim().slice(0,120) };
}

router.get('/google-config', (_req,res) => res.json({ clientId: process.env.GOOGLE_CLIENT_ID || '' }));
router.post('/google', async (req,res) => {
  try {
    const identity = await verifyGoogleCredential(req.body?.credential);
    const found = await pool.query('SELECT id,email,role,active,google_sub FROM admin_users WHERE email=$1', [identity.email]);
    const user = found.rows[0];
    if (!user || !user.active) return res.status(403).json({ error: 'Google sign-in is only available for an existing active owner or staff account.' });
    if (user.google_sub && user.google_sub !== identity.sub) return res.status(409).json({ error: 'This admin email is already linked to a different Google account. Use your existing sign-in method.' });
    if (!user.google_sub) {
      const linked = await pool.query('UPDATE admin_users SET google_sub=$1,updated_at=NOW() WHERE id=$2 AND active=TRUE AND (google_sub IS NULL OR google_sub=$1) RETURNING id,email,role', [identity.sub,user.id]);
      if (!linked.rowCount) return res.status(409).json({ error: 'This admin account is already linked to another Google account.' });
      user.id=linked.rows[0].id; user.email=linked.rows[0].email; user.role=linked.rows[0].role;
    }
    const admin = { id:user.id,email:user.email,role:user.role };
    req.session.regenerate(err => {
      if (err) return res.status(500).json({ error: 'Could not start a secure session.' });
      req.session.admin = admin;
      req.session.save(saveErr => saveErr ? res.status(500).json({ error: 'Could not save your sign-in session.' }) : res.json({ user:admin }));
    });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error:e.message });
    console.error('admin Google sign-in:',e.message);
    res.status(503).json({ error:'Google sign-in is temporarily unavailable. Please try again.' });
  }
});

router.get('/me', (req, res) => {
  if (!req.session.admin) return res.status(401).json({ error: 'Not signed in.' });
  res.json({ user: req.session.admin });
});

// Return recent orders. Staff receive masked contact details; the owner receives full details.
router.get('/orders', async (req, res) => {
  if (!req.session.admin) return res.status(401).json({ error: 'Admin sign-in required.' });
  try {
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 50;
    const result = await pool.query(
      `SELECT order_id,status,fulfillment_status,payment_method,payment_details,amount_paise,currency,customer,order_type,
              delivery_address,items,created_at,paid_at
       FROM cafe_orders ORDER BY created_at DESC LIMIT $1`,
      [limit]
    );
    const isOwner = req.session.admin.role === 'owner';
    const orders = result.rows.map(row => {
      const customer = row.customer && typeof row.customer === 'object' ? row.customer : {};
      const safeCustomer = isOwner ? customer : {
        name: customer.name || '',
        phone: maskPhone(customer.phone),
        email: maskEmail(customer.email)
      };
      return {
        orderId: row.order_id,
        status: row.status,
        fulfillmentStatus: row.fulfillment_status || 'order_received',
        paymentMethod: row.payment_method,
        paymentDetails: row.payment_details && typeof row.payment_details === 'object' ? row.payment_details : {},
        paymentStatus: row.status === 'paid' ? 'captured' : row.status === 'payment_failed' || row.status === 'failed' ? 'failed' : row.status === 'cancelled' ? 'cancelled' : row.payment_method === 'cod' ? 'due_on_delivery' : row.payment_method === 'pickup' ? 'due_at_pickup' : 'pending',
        amountPaise: row.amount_paise,
        currency: row.currency,
        customer: safeCustomer,
        orderType: row.order_type,
        deliveryAddress: isOwner ? row.delivery_address : (row.delivery_address ? 'Hidden for staff' : ''),
        items: row.items,
        createdAt: row.created_at,
        paidAt: row.paid_at
      };
    });
    res.json({ orders, role: isOwner ? 'owner' : 'staff' });
  } catch (e) {
    console.error('admin orders:', e.message);
    res.status(500).json({ error: 'Could not load orders.' });
  }
});
function maskPhone(value) {
  const phone = String(value || '');
  const digits = phone.replace(/\D/g, '');
  return digits.length < 3 ? 'Hidden' : `${'X'.repeat(Math.min(digits.length - 2, 10))}${digits.slice(-2)}`;
}
function maskEmail(value) {
  const email = String(value || '');
  const at = email.indexOf('@');
  return at < 1 ? (email ? 'Hidden' : '') : `${email[0]}***${email.slice(at)}`;
}
// Delivery progress is stored separately from payment status.
const ORDER_PROGRESS = ['order_received','heading_to_restaurant','picking_up_order','preparing_order','out_for_delivery','order_delivered'];
router.put('/orders/:orderId/status', async (req, res) => {
  if (!req.session.admin) return res.status(401).json({ error: 'Admin sign-in required.' });
  if (req.session.admin.role !== 'owner') return res.status(403).json({ error: 'Owner permission required.' });
  const orderId = String(req.params.orderId || '');
  const nextStatus = String(req.body?.fulfillmentStatus || '');
  if (!/^MVC-[0-9a-f-]{36}$/i.test(orderId) || !ORDER_PROGRESS.includes(nextStatus)) {
    return res.status(400).json({ error: 'Invalid order or delivery status.' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock the order row so simultaneous owner/staff updates cannot skip or
    // overwrite a delivery stage based on stale reads.
    const current = await client.query(
      'SELECT fulfillment_status FROM cafe_orders WHERE order_id=$1 FOR UPDATE',
      [orderId]
    );
    if (!current.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Order not found.' });
    }
    const currentStatus = ORDER_PROGRESS.includes(current.rows[0].fulfillment_status) ? current.rows[0].fulfillment_status : 'order_received';
    const currentIndex = ORDER_PROGRESS.indexOf(currentStatus);
    const nextIndex = ORDER_PROGRESS.indexOf(nextStatus);
    if (nextIndex !== currentIndex + 1 && nextIndex !== currentIndex) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Please move the order through the delivery stages in sequence.' });
    }
    const updated = await client.query(
      'UPDATE cafe_orders SET fulfillment_status=$1 WHERE order_id=$2 RETURNING order_id,fulfillment_status',
      [nextStatus, orderId]
    );
    await client.query('COMMIT');
    return res.json({ orderId: updated.rows[0].order_id, fulfillmentStatus: updated.rows[0].fulfillment_status });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('admin order progress update:', e.message);
    return res.status(500).json({ error: 'Could not update delivery status.' });
  } finally {
    client.release();
  }
});
// Attendance dates are always calculated by the server in India Standard Time.
const indiaWorkDate = "(NOW() AT TIME ZONE 'Asia/Kolkata')::date";
router.get('/attendance/today', async (req, res) => {
  if (!req.session.admin) return res.status(401).json({ error: 'Admin sign-in required.' });
  try {
    if (req.session.admin.role === 'owner') {
      const result = await pool.query(`
        SELECT u.id AS staff_id,u.email,
          COALESCE(a.status,CASE WHEN d.pay_type IS NOT NULL THEN 'leave'
            WHEN (NOW() AT TIME ZONE 'Asia/Kolkata')::time >=
              COALESCE((SELECT setting_value::time FROM admin_settings WHERE setting_key='closing_time'),'20:00'::time)
            THEN 'absent' ELSE NULL END) AS status,
          a.time_in,a.time_out,d.pay_type
        FROM admin_users u
        LEFT JOIN admin_attendance a ON a.staff_id=u.id AND a.work_date=${indiaWorkDate}
        LEFT JOIN admin_leave_request_days d ON d.staff_id=u.id AND d.leave_date=${indiaWorkDate}
        WHERE u.role='staff' ORDER BY u.email
      `);
      return res.json({ role: 'owner', attendance: result.rows });
    }
    const result = await pool.query(`
      SELECT COALESCE(a.status,CASE WHEN d.pay_type IS NOT NULL THEN 'leave' ELSE NULL END) AS status,
        a.time_in,a.time_out,d.pay_type
      FROM (SELECT $1::bigint AS staff_id) s
      LEFT JOIN admin_attendance a ON a.staff_id=s.staff_id AND a.work_date=${indiaWorkDate}
      LEFT JOIN admin_leave_request_days d ON d.staff_id=s.staff_id AND d.leave_date=${indiaWorkDate}
    `, [req.session.admin.id]);
    return res.json({ role: 'staff', record: result.rows[0]?.status ? result.rows[0] : null });
  } catch (e) {
    console.error('admin attendance today:', e.message);
    res.status(500).json({ error: 'Could not load attendance.' });
  }
});

router.post('/attendance/time-in', async (req, res) => {
  if (!req.session.admin || req.session.admin.role !== 'staff') return res.status(req.session.admin ? 403 : 401).json({ error: 'Staff sign-in required.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Use the same per-staff lock as leave submission and approval so those
    // operations cannot race with a time-in for the same work date.
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [req.session.admin.id]);
    const result = await client.query(`INSERT INTO admin_attendance(staff_id,work_date,status,time_in) SELECT $1,${indiaWorkDate},'present',NOW() WHERE NOT EXISTS (SELECT 1 FROM admin_leave_request_days WHERE staff_id=$1 AND leave_date=${indiaWorkDate}) ON CONFLICT(staff_id,work_date) DO NOTHING RETURNING status,time_in,time_out`, [req.session.admin.id]);
    if (!result.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'You have already marked attendance or leave for today.' });
    }
    await client.query('COMMIT');
    res.status(201).json({ record: result.rows[0] });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('admin attendance time-in:', e.message);
    res.status(500).json({ error: 'Could not record time in.' });
  } finally {
    client.release();
  }
});

router.post('/attendance/time-out', async (req, res) => {
  if (!req.session.admin || req.session.admin.role !== 'staff') return res.status(req.session.admin ? 403 : 401).json({ error: 'Staff sign-in required.' });
  try {
    const result = await pool.query(`UPDATE admin_attendance SET time_out=NOW() WHERE staff_id=$1 AND work_date=${indiaWorkDate} AND status='present' AND time_in IS NOT NULL AND time_out IS NULL RETURNING status,time_in,time_out`, [req.session.admin.id]);
    if (!result.rowCount) return res.status(409).json({ error: 'Time out is available only after you mark time in, and only once per day.' });
    res.json({ record: result.rows[0] });
  } catch (e) {
    console.error('admin attendance time-out:', e.message);
    res.status(500).json({ error: 'Could not record time out.' });
  }
});

router.post('/attendance/leave', async (req, res) => {
  if (!req.session.admin || req.session.admin.role !== 'staff') return res.status(req.session.admin ? 403 : 401).json({ error: 'Staff sign-in required.' });
  try {
    const client=await pool.connect();
    try{
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)',[req.session.admin.id]);
      const approvedLeave=await client.query(`SELECT 1 FROM admin_leave_request_days WHERE staff_id=$1 AND leave_date=${indiaWorkDate} LIMIT 1`,[req.session.admin.id]);
      if(approvedLeave.rowCount){await client.query('ROLLBACK');return res.status(409).json({ error: 'You already have approved leave recorded for today.' });}
      const result = await client.query(`INSERT INTO admin_attendance(staff_id,work_date,status) VALUES($1,${indiaWorkDate},'leave') ON CONFLICT(staff_id,work_date) DO NOTHING RETURNING status,work_date`, [req.session.admin.id]);
      if (!result.rowCount){await client.query('ROLLBACK');return res.status(409).json({ error: 'You have already recorded attendance or leave for today.' });}
      const allowanceResult=await client.query("SELECT setting_value FROM admin_settings WHERE setting_key='paid_leave_allowance'");
      const allowance=Math.max(0,Math.min(31,Number.parseInt(allowanceResult.rows[0]?.setting_value||'2',10)||0));
      const usedResult=await client.query("SELECT COUNT(*)::int AS used FROM admin_leave_request_days WHERE staff_id=$1 AND pay_type='paid' AND to_char(leave_date,'YYYY-MM')=to_char(NOW() AT TIME ZONE 'Asia/Kolkata','YYYY-MM')",[req.session.admin.id]);
      const payType=usedResult.rows[0].used<allowance?'paid':'unpaid';
      await client.query(`INSERT INTO admin_leave_request_days(request_id,staff_id,leave_date,pay_type) VALUES(NULL,$1,${indiaWorkDate},$2)`,[req.session.admin.id,payType]);
      await client.query('COMMIT');
      res.status(201).json({ record: result.rows[0],payType });
    }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  } catch (e) {
    console.error('admin attendance leave:', e.message);
    res.status(500).json({ error: 'Could not record leave.' });
  }
});

function validDateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0,10) === value;
}
function eachCalendarDate(start, end) {
  const dates=[]; const d=new Date(start+'T00:00:00Z'); const last=new Date(end+'T00:00:00Z');
  while(d<=last && dates.length<366){dates.push(d.toISOString().slice(0,10));d.setUTCDate(d.getUTCDate()+1);}
  return dates;
}
router.get('/leave-requests', async (req,res) => {
  if (!req.session.admin) return res.status(401).json({error:'Admin sign-in required.'});
  try {
    if(req.session.admin.role==='owner'){
      const result=await pool.query(`
        SELECT r.id,r.staff_id,u.email,r.start_date,r.end_date,r.reason,r.status,r.special_review,r.created_at,r.reviewed_at,
          COUNT(d.leave_date)::int AS approved_days,
          COUNT(d.leave_date) FILTER (WHERE d.pay_type='paid')::int AS paid_days,
          COUNT(d.leave_date) FILTER (WHERE d.pay_type='unpaid')::int AS unpaid_days
        FROM admin_leave_requests r JOIN admin_users u ON u.id=r.staff_id
        LEFT JOIN admin_leave_request_days d ON d.request_id=r.id
        GROUP BY r.id,u.email ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END,r.created_at DESC
      `);
      return res.json({requests:result.rows,role:'owner'});
    }
    const result=await pool.query(`
      SELECT r.id,r.start_date,r.end_date,r.reason,r.status,r.special_review,r.created_at,r.reviewed_at,
        COUNT(d.leave_date)::int AS approved_days,
        COUNT(d.leave_date) FILTER (WHERE d.pay_type='paid')::int AS paid_days,
        COUNT(d.leave_date) FILTER (WHERE d.pay_type='unpaid')::int AS unpaid_days
      FROM admin_leave_requests r LEFT JOIN admin_leave_request_days d ON d.request_id=r.id
      WHERE r.staff_id=$1 GROUP BY r.id ORDER BY r.created_at DESC
    `,[req.session.admin.id]);
    res.json({requests:result.rows,role:'staff'});
  } catch(e){console.error('admin leave list:',e.message);res.status(500).json({error:'Could not load leave requests.'});}
});
router.post('/leave-requests', async (req,res) => {
  if(!req.session.admin || req.session.admin.role!=='staff') return res.status(req.session.admin?403:401).json({error:'Staff sign-in required.'});
  try {
    const start=String(req.body?.startDate||''), end=String(req.body?.endDate||''), reason=String(req.body?.reason||'').trim();
    if(!validDateString(start)||!validDateString(end)||end<start) return res.status(400).json({error:'Choose valid start and end dates.'});
    const dates=eachCalendarDate(start,end);
    if(!dates.length||dates.length>366) return res.status(400).json({error:'A request can cover at most 366 calendar days.'});
    const todayResult=await pool.query(`SELECT ${indiaWorkDate}::text AS today`);
    if(start<todayResult.rows[0].today) return res.status(400).json({error:'Leave requests cannot start in the past.'});
    if(reason.length>500) return res.status(400).json({error:'Reason must be 500 characters or fewer.'});
    const client=await pool.connect();
    try{
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)',[req.session.admin.id]);
      const overlap=await client.query(`
        SELECT id FROM admin_leave_requests
        WHERE staff_id=$1 AND status IN ('pending','approved')
          AND daterange(start_date,end_date,'[]') && daterange($2::date,$3::date,'[]')
        UNION ALL
        SELECT a.id FROM admin_attendance a
        WHERE a.staff_id=$1 AND a.work_date BETWEEN $2::date AND $3::date
        LIMIT 1
      `,[req.session.admin.id,start,end]);
      if(overlap.rowCount){await client.query('ROLLBACK');return res.status(409).json({error:'These dates overlap an existing leave request or a day with attendance already recorded.'});}
      const created=await client.query(`
        INSERT INTO admin_leave_requests(staff_id,start_date,end_date,reason,special_review)
        VALUES($1,$2,$3,$4,$5) RETURNING id,start_date,end_date,status,special_review,created_at
      `,[req.session.admin.id,start,end,reason,dates.length>2]);
      await client.query('COMMIT');
      return res.status(201).json({request:created.rows[0],message:dates.length>2?'Submitted for special owner review because it exceeds 2 consecutive days.':'Leave request submitted for owner approval.'});
    }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  }catch(e){console.error('admin leave request create:',e.message);res.status(500).json({error:'Could not submit leave request.'});}
});
router.post('/leave-requests/:id/review', requireOwner, async (req,res) => {
  const id=Number(req.params.id), decision=req.body?.decision;
  if(!Number.isSafeInteger(id)||id<1||!['approved','rejected'].includes(decision)) return res.status(400).json({error:'Invalid leave request or decision.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const found=await client.query('SELECT * FROM admin_leave_requests WHERE id=$1 FOR UPDATE',[id]);
    if(!found.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Leave request not found.'});}
    const request=found.rows[0];
    if(request.status!=='pending'){await client.query('ROLLBACK');return res.status(409).json({error:'This request has already been reviewed.'});}
    if(decision==='approved'){
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)',[request.staff_id]);
      const dates=eachCalendarDate(String(request.start_date).slice(0,10),String(request.end_date).slice(0,10));
      const conflict=await client.query(`
        SELECT 1
        FROM generate_series($2::date,$3::date,'1 day'::interval) AS requested(day)
        WHERE EXISTS (
          SELECT 1 FROM admin_leave_request_days d
          WHERE d.staff_id=$1 AND d.leave_date=requested.day::date
        ) OR EXISTS (
          SELECT 1 FROM admin_attendance a
          WHERE a.staff_id=$1 AND a.work_date=requested.day::date
        )
        LIMIT 1
      `,[request.staff_id,request.start_date,request.end_date]);
      if(conflict.rowCount){await client.query('ROLLBACK');return res.status(409).json({error:'Some dates already have attendance or leave recorded for this staff member.'});}
      const setting=await client.query("SELECT setting_value FROM admin_settings WHERE setting_key='paid_leave_allowance'");
      const allowance=Math.max(0,Math.min(31,Number.parseInt(setting.rows[0]?.setting_value||'2',10)||0));
      const byMonth=new Map();
      for(const date of dates){const month=date.slice(0,7);byMonth.set(month,(byMonth.get(month)||[]).concat(date));}
      for(const [month,monthDates] of byMonth){
        const used=await client.query(`
          SELECT COUNT(*)::int AS used FROM admin_leave_request_days
          WHERE staff_id=$1 AND pay_type='paid' AND to_char(leave_date,'YYYY-MM')=$2
        `,[request.staff_id,month]);
        let remaining=Math.max(0,allowance-used.rows[0].used);
        for(const date of monthDates){
          const payType=remaining>0?'paid':'unpaid';if(remaining>0)remaining--;
          await client.query('INSERT INTO admin_leave_request_days(request_id,staff_id,leave_date,pay_type) VALUES($1,$2,$3,$4)',[id,request.staff_id,date,payType]);
        }
      }
    }
    await client.query('UPDATE admin_leave_requests SET status=$1,reviewed_by=$2,reviewed_at=NOW() WHERE id=$3',[decision,req.session.admin.id,id]);
    await client.query('COMMIT');
    res.json({ok:true,status:decision});
  }catch(e){await client.query('ROLLBACK');if(e.code==='23505')return res.status(409).json({error:'A leave day conflicts with another approved leave record.'});console.error('admin leave review:',e.message);res.status(500).json({error:'Could not review leave request.'});}
  finally{client.release();}
});
router.get('/leave-balances', requireOwner, async (_req,res)=>{
  try{
    const result=await pool.query(`
      SELECT u.id AS staff_id,u.email,
        COALESCE(COUNT(d.leave_date) FILTER (WHERE d.pay_type='paid'),0)::int AS paid_used,
        COALESCE(COUNT(d.leave_date) FILTER (WHERE d.pay_type='unpaid'),0)::int AS unpaid_used
      FROM admin_users u
      LEFT JOIN admin_leave_request_days d ON d.staff_id=u.id
        AND to_char(d.leave_date,'YYYY-MM')=to_char(NOW() AT TIME ZONE 'Asia/Kolkata','YYYY-MM')
      WHERE u.role='staff' GROUP BY u.id,u.email ORDER BY u.email
    `);
    const setting=await pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='paid_leave_allowance'");
    const allowance=Math.max(0,Math.min(31,Number.parseInt(setting.rows[0]?.setting_value||'2',10)||0));
    res.json({allowance,month:(await pool.query("SELECT to_char(NOW() AT TIME ZONE 'Asia/Kolkata','YYYY-MM') AS month")).rows[0].month,staff:result.rows.map(x=>({...x,paid_remaining:Math.max(0,allowance-x.paid_used)}))});
  }catch(e){console.error('admin leave balances:',e.message);res.status(500).json({error:'Could not load leave balances.'});}
});
router.get('/settings', requireOwner, async (_req,res)=>{
  try{const r=await pool.query('SELECT setting_key,setting_value FROM admin_settings');const values=Object.fromEntries(r.rows.map(x=>[x.setting_key,x.setting_value]));res.json({closingTime:values.closing_time||'20:00',paidLeaveAllowance:Number(values.paid_leave_allowance||2)});}
  catch(e){console.error('admin settings:',e.message);res.status(500).json({error:'Could not load settings.'});}
});
router.put('/settings', requireOwner, async (req,res)=>{
  const closingTime=String(req.body?.closingTime||''), allowance=Number(req.body?.paidLeaveAllowance);
  if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(closingTime)||!Number.isInteger(allowance)||allowance<0||allowance>31) return res.status(400).json({error:'Enter a valid closing time and a paid leave allowance from 0 to 31 days.'});
  try{
    await pool.query(`
      INSERT INTO admin_settings(setting_key,setting_value) VALUES('closing_time',$1),('paid_leave_allowance',$2)
      ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()
    `,[closingTime,String(allowance)]);
    res.json({closingTime,paidLeaveAllowance:allowance});
  }catch(e){console.error('admin settings update:',e.message);res.status(500).json({error:'Could not save settings.'});}
});


const menuVisibilityCatalog = JSON.parse(fs.readFileSync(path.join(__dirname, 'menu-visibility-catalog.json'), 'utf8'));
const menuVisibilityObject = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
async function readMenuVisibility() {
  const [row,descriptionRow] = await Promise.all([
    pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_visibility'"),
    pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_item_descriptions'")
  ]);
  let saved={},separateDescriptions={};
  if(row.rowCount) { try { saved=JSON.parse(row.rows[0].setting_value)||{}; } catch {} }
  if(descriptionRow.rowCount) { try { separateDescriptions=JSON.parse(descriptionRow.rows[0].setting_value)||{}; } catch {} }
  return {
    categories:menuVisibilityObject(saved.categories),
    items:menuVisibilityObject(saved.items),
    names:menuVisibilityObject(saved.names),
    descriptions:{...menuVisibilityObject(saved.descriptions),...menuVisibilityObject(separateDescriptions)}
  };
}
router.get('/menu-visibility/public', async (_req,res) => {
  try { res.set('Cache-Control','no-store'); res.json(await readMenuVisibility()); }
  catch(e) { console.error('public menu visibility:',e.message); res.status(503).json({error:'Menu availability is temporarily unavailable.'}); }
});
router.get('/menu-visibility', requireOwner, async (_req,res) => {
  try {
    res.set('Cache-Control','no-store');
    res.json({catalog:menuVisibilityCatalog,visibility:await readMenuVisibility()});
  } catch(e) { console.error('admin menu visibility:',e.message); res.status(500).json({error:'Could not load menu visibility.'}); }
});
router.put('/menu-visibility', requireOwner, async (req,res) => {
  const categories=req.body?.categories, items=req.body?.items;
  const descriptions=req.body?.descriptions||{}, names=req.body?.names||{};
  const validCategories=new Set(menuVisibilityCatalog.categories.map(c=>c.slug));
  const validItems=new Set(menuVisibilityCatalog.categories.flatMap(c=>c.items.map(i=>i.key)));
  if(!categories||typeof categories!=='object'||Array.isArray(categories)||
     !items||typeof items!=='object'||Array.isArray(items)||
     !descriptions||typeof descriptions!=='object'||Array.isArray(descriptions)||
     !names||typeof names!=='object'||Array.isArray(names)||
     Object.entries(categories).some(([k,v])=>!validCategories.has(k)||typeof v!=='boolean')||
     Object.entries(items).some(([k,v])=>!validItems.has(k)||typeof v!=='boolean')||
     Object.entries(descriptions).some(([k,v])=>!validItems.has(k)||typeof v!=='string'||v.length>500)||
     Object.entries(names).some(([k,v])=>!validItems.has(k)||typeof v!=='string'||v.trim().length>180)) {
    return res.status(400).json({error:'The menu settings, item names or descriptions are invalid. Refresh and try again.'});
  }
  try {
    const cleanNames={};
    for(const [key,value] of Object.entries(names)) {
      const original=menuVisibilityCatalog.categories.flatMap(c=>c.items).find(item=>item.key===key)?.name;
      const clean=value.trim();
      if(clean&&clean!==original)cleanNames[key]=clean;
    }
    const cleanDescriptions={};
    for(const [key,value] of Object.entries(descriptions)) {
      const clean=value.trim();
      if(clean)cleanDescriptions[key]=clean;
    }
    const value={categories,items,names:cleanNames};
    await pool.query("INSERT INTO admin_settings(setting_key,setting_value) VALUES('menu_visibility',$1) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()",[JSON.stringify(value)]);
    await pool.query("INSERT INTO admin_settings(setting_key,setting_value) VALUES('menu_item_descriptions',$1) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()",[JSON.stringify(cleanDescriptions)]);
    res.set('Cache-Control','no-store');
    res.json({ok:true,visibility:{...value,descriptions:cleanDescriptions}});
  } catch(e) { console.error('save menu visibility:',e.message); res.status(500).json({error:'Could not save menu settings and descriptions.'}); }
});

router.get('/menu-item-descriptions/public', async (_req,res) => {
  try {
    const result=await pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_item_descriptions'");
    let descriptions={}; try { descriptions=result.rows[0]?JSON.parse(result.rows[0].setting_value):{}; } catch {}
    res.set('Cache-Control','no-store'); res.json({descriptions});
  } catch(e) { console.error('public item descriptions:',e.message); res.status(503).json({error:'Item descriptions are temporarily unavailable.'}); }
});

router.post('/logout', (req, res) => {
  req.session.destroy(err => {
    if (err) return res.status(500).json({ error: 'Could not sign out.' });
    res.clearCookie('minerva_admin', { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production' });
    res.json({ ok: true });
  });
});
function requireOwner(req, res, next) {
  if (!req.session.admin) return res.status(401).json({ error: 'Admin sign-in required.' });
  if (req.session.admin.role !== 'owner') return res.status(403).json({ error: 'Owner permission required.' });
  next();
}

router.get('/staff', requireOwner, async (_req, res) => {
  try {
    const result = await pool.query("SELECT id,email,active,created_at FROM admin_users WHERE role='staff' ORDER BY created_at DESC");
    res.json({ staff: result.rows });
  } catch (e) {
    console.error('admin staff list:', e.message);
    res.status(500).json({ error: 'Could not load staff accounts.' });
  }
});

router.post('/staff', requireOwner, async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }
    if (password.length < 14 || password.length > 200) {
      return res.status(400).json({ error: 'Staff passwords must be at least 14 characters.' });
    }
    const passwordHash = await bcrypt.hash(password, 12);
    const result = await pool.query("INSERT INTO admin_users(email,password_hash,role) VALUES($1,$2,'staff') RETURNING id,email,active,created_at", [email, passwordHash]);
    res.status(201).json({ staff: result.rows[0] });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'An account with that email already exists.' });
    console.error('admin staff create:', e.message);
    res.status(500).json({ error: 'Could not create staff account.' });
  }
});

router.post('/staff/:id/status', requireOwner, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1 || typeof req.body?.active !== 'boolean') {
      return res.status(400).json({ error: 'Invalid staff account or status.' });
    }
    const result = await pool.query("UPDATE admin_users SET active=$1,updated_at=NOW() WHERE id=$2 AND role='staff' RETURNING id,email,active,created_at", [req.body.active, id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    res.json({ staff: result.rows[0] });
  } catch (e) {
    console.error('admin staff status:', e.message);
    res.status(500).json({ error: 'Could not update staff account.' });
  }
});


// Owner-only image management. Uploads are committed to the TEST GitHub branch,
// so they survive Render restarts and redeployments. The token stays server-side.
const IMAGE_ROOT = 'public/images/All pictures';
function githubConfig() {
  const token = process.env.GITHUB_TOKEN || '';
  const repo = process.env.GITHUB_REPO || 'minervacafe/minerva-cafe-ordering';
  const branch = process.env.GITHUB_BRANCH || 'admin-dashboard-phase-1';
  if (!token || token.length < 20) throw new Error('Image uploads are not configured. Add a GitHub fine-grained token with Contents read/write permission as GITHUB_TOKEN in the TEST Render service.');
  if (repo !== 'minervacafe/minerva-cafe-ordering') throw new Error('Image management is restricted to the Minerva Cafe TEST repository.');
  if (branch !== 'admin-dashboard-phase-1') throw new Error('Image management is restricted to the admin-dashboard-phase-1 TEST branch.');
  return { token, repo, branch };
}
async function githubContents(pathname) {
  const cfg = githubConfig();
  const url = 'https://api.github.com/repos/' + cfg.repo + '/contents/' + pathname.split('/').map(encodeURIComponent).join('/') + '?ref=' + encodeURIComponent(cfg.branch);
  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + cfg.token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || 'GitHub image folder could not be read.');
    error.status = response.status;
    throw error;
  }
  return data;
}
router.get('/github-connection', requireOwner, async (_req, res) => {
  try {
    const cfg = githubConfig();
    const entries = await githubContents(IMAGE_ROOT);
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      repository: cfg.repo,
      branch: cfg.branch,
      checked: IMAGE_ROOT,
      entries: Array.isArray(entries) ? entries.length : 0,
      message: 'GitHub accepted the token for a read-only repository contents request.'
    });
  } catch (e) {
    console.error('GitHub read-only connection check:', e.message);
    const status = e.status === 401 || e.status === 403 ? 502 : (e.status || 503);
    res.status(status).json({ ok: false, error: e.status === 401 ? 'GitHub rejected the token.' : e.status === 403 ? 'GitHub denied read access.' : e.message || 'GitHub read-only check failed.' });
  }
});
router.get('/images/categories', requireOwner, async (_req, res) => {
  try {
    const entries = await githubContents(IMAGE_ROOT);
    res.json({ categories: entries.filter(x => x.type === 'dir').map(x => x.name).sort((a,b) => a.localeCompare(b)) });
  } catch (e) {
    console.error('image categories:', e.message);
    res.status(e.status || 503).json({ error: e.message });
  }
});
router.get('/images/files', requireOwner, async (req, res) => {
  try {
    const normalizeCategory = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
    const requestedCategory = normalizeCategory(req.query.category);
    const categories = await githubContents(IMAGE_ROOT);
    const matchedCategory = categories.find(x => x.type === 'dir' && normalizeCategory(x.name) === requestedCategory);
    if (!matchedCategory) return res.status(400).json({ error: 'Choose a valid image category.' });
    // Always use the canonical folder name returned by GitHub, not the browser's casing.
    const entries = await githubContents(IMAGE_ROOT + '/' + matchedCategory.name);
    res.json({ files: entries.filter(x => x.type === 'file' && /\.(jpe?g|png|webp|gif)$/i.test(x.name)).map(x => ({ name: x.name, url: x.download_url, size: x.size, sha: x.sha })).sort((a,b) => a.name.localeCompare(b.name)) });
  } catch (e) {
    console.error('image files:', e.message);
    res.status(e.status || 503).json({ error: e.message });
  }
});
// Pass authenticated owner requests for additional /api/admin routes to the
// parent Express app. Those routes are registered after this router is mounted
// in server.js and perform their own owner authorization checks.
router.use((req, res, next) => {
  if (!req.session.admin) return res.status(401).json({ error: 'Admin sign-in required.' });
  if (req.session.admin.role !== 'owner') return res.status(403).json({ error: 'Owner permission required.' });
  return next();
});
module.exports = router;
module.exports.sessionStore = sessionStore;let googleSigningKeys = { expiresAt: 0, keys: [] };
async function verifyGoogleCredential(credential) {
  const clientId = process.env.GOOGLE_CLIENT_ID || '';
  if (!clientId) throw Object.assign(new Error('Google sign-in is not configured yet.'), { status: 503 });
  if (typeof credential !== 'string' || credential.length < 100 || credential.length > 10000) throw Object.assign(new Error('Google sign-in could not be verified.'), { status: 401 });
  const parts = credential.split('.');
  if (parts.length !== 3) throw Object.assign(new Error('Google sign-in could not be verified.'), { status: 401 });
  let header, claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch { throw Object.assign(new Error('Google sign-in could not be verified.'), { status: 401 }); }
  if (header.alg !== 'RS256' || !header.kid) throw Object.assign(new Error('Google sign-in could not be verified.'), { status: 401 });
  try {
    if (Date.now() >= googleSigningKeys.expiresAt || !googleSigningKeys.keys.length) {
      const response = await fetch('https://www.googleapis.com/oauth2/v3/certs');
      if (!response.ok) throw new Error('Google signing certificates are unavailable.');
      const cacheControl = response.headers.get('cache-control') || '';
      const maxAge = Number((cacheControl.match(/max-age=(\\d+)/i) || [])[1] || 300);
      const body = await response.json();
      googleSigningKeys = { keys: Array.isArray(body.keys) ? body.keys : [], expiresAt: Date.now() + Math.max(60, Math.min(maxAge, 3600)) * 1000 };
    }
    const jwk = googleSigningKeys.keys.find(key => key.kid === header.kid && key.kty === 'RSA' && key.use === 'sig');
    if (!jwk) throw new Error('Google signing key was not found.');
    const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const validSignature = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), publicKey, Buffer.from(parts[2], 'base64url'));
    const now = Math.floor(Date.now() / 1000);
    const audienceValid = claims.aud === clientId || (Array.isArray(claims.aud) && claims.aud.includes(clientId));
    if (!validSignature || !audienceValid || !['accounts.google.com','https://accounts.google.com'].includes(claims.iss) ||
        !(claims.email_verified === true || claims.email_verified === 'true') || !claims.sub || !claims.email ||
        !Number.isFinite(Number(claims.exp)) || Number(claims.exp) <= now ||
        (claims.iat && Number(claims.iat) > now + 300)) throw new Error('Google ID token validation failed.');
    return { sub: String(claims.sub), email: String(claims.email).trim().toLowerCase(), name: String(claims.name || '').trim().slice(0,120) };
  } catch (error) {
    if (error.status) throw error;
    throw Object.assign(new Error('Google sign-in could not be verified. Please try again.'), { status: 401 });
  }
}

router.get('/google-config', (_req,res) => res.json({ clientId: process.env.GOOGLE_CLIENT_ID || '' }));
router.post('/google', async (req,res) => {
  try {
    const identity = await verifyGoogleCredential(req.body?.credential);
    const found = await pool.query('SELECT id,email,role,active,google_sub FROM admin_users WHERE email=$1', [identity.email]);
    const user = found.rows[0];
    if (!user || !user.active) return res.status(403).json({ error: 'Google sign-in is only available for an existing active owner or staff account.' });
    if (user.google_sub && user.google_sub !== identity.sub) return res.status(409).json({ error: 'This admin email is already linked to a different Google account. Use your existing sign-in method.' });
    if (!user.google_sub) {
      const linked = await pool.query('UPDATE admin_users SET google_sub=$1,updated_at=NOW() WHERE id=$2 AND active=TRUE AND (google_sub IS NULL OR google_sub=$1) RETURNING id,email,role', [identity.sub,user.id]);
      if (!linked.rowCount) return res.status(409).json({ error: 'This admin account is already linked to another Google account.' });
      user.id=linked.rows[0].id; user.email=linked.rows[0].email; user.role=linked.rows[0].role;
    }
    const admin = { id:user.id,email:user.email,role:user.role };
    req.session.regenerate(err => {
      if (err) return res.status(500).json({ error: 'Could not start a secure session.' });
      req.session.admin = admin;
      req.session.save(saveErr => saveErr ? res.status(500).json({ error: 'Could not save your sign-in session.' }) : res.json({ user:admin }));
    });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error:e.message });
    console.error('admin Google sign-in:',e.message);
    res.status(503).json({ error:'Google sign-in is temporarily unavailable. Please try again.' });
  }
});

router.get('/me', (req, res) => {
  if (!req.session.admin) return res.status(401).json({ error: 'Not signed in.' });
  res.json({ user: req.session.admin });
});

// Return recent orders. Staff receive masked contact details; the owner receives full details.
router.get('/orders', async (req, res) => {
  if (!req.session.admin) return res.status(401).json({ error: 'Admin sign-in required.' });
  try {
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 50;
    const result = await pool.query(
      `SELECT order_id,status,fulfillment_status,payment_method,payment_details,amount_paise,currency,customer,order_type,
              delivery_address,items,created_at,paid_at
       FROM cafe_orders ORDER BY created_at DESC LIMIT $1`,
      [limit]
    );
    const isOwner = req.session.admin.role === 'owner';
    const orders = result.rows.map(row => {
      const customer = row.customer && typeof row.customer === 'object' ? row.customer : {};
      const safeCustomer = isOwner ? customer : {
        name: customer.name || '',
        phone: maskPhone(customer.phone),
        email: maskEmail(customer.email)
      };
      return {
        orderId: row.order_id,
        status: row.status,
        fulfillmentStatus: row.fulfillment_status || 'order_received',
        paymentMethod: row.payment_method,
        paymentDetails: row.payment_details && typeof row.payment_details === 'object' ? row.payment_details : {},
        paymentStatus: row.status === 'paid' ? 'captured' : row.status === 'payment_failed' || row.status === 'failed' ? 'failed' : row.status === 'cancelled' ? 'cancelled' : row.payment_method === 'cod' ? 'due_on_delivery' : row.payment_method === 'pickup' ? 'due_at_pickup' : 'pending',
        amountPaise: row.amount_paise,
        currency: row.currency,
        customer: safeCustomer,
        orderType: row.order_type,
        deliveryAddress: isOwner ? row.delivery_address : (row.delivery_address ? 'Hidden for staff' : ''),
        items: row.items,
        createdAt: row.created_at,
        paidAt: row.paid_at
      };
    });
    res.json({ orders, role: isOwner ? 'owner' : 'staff' });
  } catch (e) {
    console.error('admin orders:', e.message);
    res.status(500).json({ error: 'Could not load orders.' });
  }
});
function maskPhone(value) {
  const phone = String(value || '');
  const digits = phone.replace(/\D/g, '');
  return digits.length < 3 ? 'Hidden' : `${'X'.repeat(Math.min(digits.length - 2, 10))}${digits.slice(-2)}`;
}
function maskEmail(value) {
  const email = String(value || '');
  const at = email.indexOf('@');
  return at < 1 ? (email ? 'Hidden' : '') : `${email[0]}***${email.slice(at)}`;
}
// Delivery progress is stored separately from payment status.
const ORDER_PROGRESS = ['order_received','heading_to_restaurant','picking_up_order','preparing_order','out_for_delivery','order_delivered'];
router.put('/orders/:orderId/status', async (req, res) => {
  if (!req.session.admin) return res.status(401).json({ error: 'Admin sign-in required.' });
  if (req.session.admin.role !== 'owner') return res.status(403).json({ error: 'Owner permission required.' });
  const orderId = String(req.params.orderId || '');
  const nextStatus = String(req.body?.fulfillmentStatus || '');
  if (!/^MVC-[0-9a-f-]{36}$/i.test(orderId) || !ORDER_PROGRESS.includes(nextStatus)) {
    return res.status(400).json({ error: 'Invalid order or delivery status.' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock the order row so simultaneous owner/staff updates cannot skip or
    // overwrite a delivery stage based on stale reads.
    const current = await client.query(
      'SELECT fulfillment_status FROM cafe_orders WHERE order_id=$1 FOR UPDATE',
      [orderId]
    );
    if (!current.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Order not found.' });
    }
    const currentStatus = ORDER_PROGRESS.includes(current.rows[0].fulfillment_status) ? current.rows[0].fulfillment_status : 'order_received';
    const currentIndex = ORDER_PROGRESS.indexOf(currentStatus);
    const nextIndex = ORDER_PROGRESS.indexOf(nextStatus);
    if (nextIndex !== currentIndex + 1 && nextIndex !== currentIndex) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Please move the order through the delivery stages in sequence.' });
    }
    const updated = await client.query(
      'UPDATE cafe_orders SET fulfillment_status=$1 WHERE order_id=$2 RETURNING order_id,fulfillment_status',
      [nextStatus, orderId]
    );
    await client.query('COMMIT');
    return res.json({ orderId: updated.rows[0].order_id, fulfillmentStatus: updated.rows[0].fulfillment_status });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('admin order progress update:', e.message);
    return res.status(500).json({ error: 'Could not update delivery status.' });
  } finally {
    client.release();
  }
});
// Attendance dates are always calculated by the server in India Standard Time.
const indiaWorkDate = "(NOW() AT TIME ZONE 'Asia/Kolkata')::date";
router.get('/attendance/today', async (req, res) => {
  if (!req.session.admin) return res.status(401).json({ error: 'Admin sign-in required.' });
  try {
    if (req.session.admin.role === 'owner') {
      const result = await pool.query(`
        SELECT u.id AS staff_id,u.email,
          COALESCE(a.status,CASE WHEN d.pay_type IS NOT NULL THEN 'leave'
            WHEN (NOW() AT TIME ZONE 'Asia/Kolkata')::time >=
              COALESCE((SELECT setting_value::time FROM admin_settings WHERE setting_key='closing_time'),'20:00'::time)
            THEN 'absent' ELSE NULL END) AS status,
          a.time_in,a.time_out,d.pay_type
        FROM admin_users u
        LEFT JOIN admin_attendance a ON a.staff_id=u.id AND a.work_date=${indiaWorkDate}
        LEFT JOIN admin_leave_request_days d ON d.staff_id=u.id AND d.leave_date=${indiaWorkDate}
        WHERE u.role='staff' ORDER BY u.email
      `);
      return res.json({ role: 'owner', attendance: result.rows });
    }
    const result = await pool.query(`
      SELECT COALESCE(a.status,CASE WHEN d.pay_type IS NOT NULL THEN 'leave' ELSE NULL END) AS status,
        a.time_in,a.time_out,d.pay_type
      FROM (SELECT $1::bigint AS staff_id) s
      LEFT JOIN admin_attendance a ON a.staff_id=s.staff_id AND a.work_date=${indiaWorkDate}
      LEFT JOIN admin_leave_request_days d ON d.staff_id=s.staff_id AND d.leave_date=${indiaWorkDate}
    `, [req.session.admin.id]);
    return res.json({ role: 'staff', record: result.rows[0]?.status ? result.rows[0] : null });
  } catch (e) {
    console.error('admin attendance today:', e.message);
    res.status(500).json({ error: 'Could not load attendance.' });
  }
});

router.post('/attendance/time-in', async (req, res) => {
  if (!req.session.admin || req.session.admin.role !== 'staff') return res.status(req.session.admin ? 403 : 401).json({ error: 'Staff sign-in required.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Use the same per-staff lock as leave submission and approval so those
    // operations cannot race with a time-in for the same work date.
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [req.session.admin.id]);
    const result = await client.query(`INSERT INTO admin_attendance(staff_id,work_date,status,time_in) SELECT $1,${indiaWorkDate},'present',NOW() WHERE NOT EXISTS (SELECT 1 FROM admin_leave_request_days WHERE staff_id=$1 AND leave_date=${indiaWorkDate}) ON CONFLICT(staff_id,work_date) DO NOTHING RETURNING status,time_in,time_out`, [req.session.admin.id]);
    if (!result.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'You have already marked attendance or leave for today.' });
    }
    await client.query('COMMIT');
    res.status(201).json({ record: result.rows[0] });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('admin attendance time-in:', e.message);
    res.status(500).json({ error: 'Could not record time in.' });
  } finally {
    client.release();
  }
});

router.post('/attendance/time-out', async (req, res) => {
  if (!req.session.admin || req.session.admin.role !== 'staff') return res.status(req.session.admin ? 403 : 401).json({ error: 'Staff sign-in required.' });
  try {
    const result = await pool.query(`UPDATE admin_attendance SET time_out=NOW() WHERE staff_id=$1 AND work_date=${indiaWorkDate} AND status='present' AND time_in IS NOT NULL AND time_out IS NULL RETURNING status,time_in,time_out`, [req.session.admin.id]);
    if (!result.rowCount) return res.status(409).json({ error: 'Time out is available only after you mark time in, and only once per day.' });
    res.json({ record: result.rows[0] });
  } catch (e) {
    console.error('admin attendance time-out:', e.message);
    res.status(500).json({ error: 'Could not record time out.' });
  }
});

router.post('/attendance/leave', async (req, res) => {
  if (!req.session.admin || req.session.admin.role !== 'staff') return res.status(req.session.admin ? 403 : 401).json({ error: 'Staff sign-in required.' });
  try {
    const client=await pool.connect();
    try{
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)',[req.session.admin.id]);
      const approvedLeave=await client.query(`SELECT 1 FROM admin_leave_request_days WHERE staff_id=$1 AND leave_date=${indiaWorkDate} LIMIT 1`,[req.session.admin.id]);
      if(approvedLeave.rowCount){await client.query('ROLLBACK');return res.status(409).json({ error: 'You already have approved leave recorded for today.' });}
      const result = await client.query(`INSERT INTO admin_attendance(staff_id,work_date,status) VALUES($1,${indiaWorkDate},'leave') ON CONFLICT(staff_id,work_date) DO NOTHING RETURNING status,work_date`, [req.session.admin.id]);
      if (!result.rowCount){await client.query('ROLLBACK');return res.status(409).json({ error: 'You have already recorded attendance or leave for today.' });}
      const allowanceResult=await client.query("SELECT setting_value FROM admin_settings WHERE setting_key='paid_leave_allowance'");
      const allowance=Math.max(0,Math.min(31,Number.parseInt(allowanceResult.rows[0]?.setting_value||'2',10)||0));
      const usedResult=await client.query("SELECT COUNT(*)::int AS used FROM admin_leave_request_days WHERE staff_id=$1 AND pay_type='paid' AND to_char(leave_date,'YYYY-MM')=to_char(NOW() AT TIME ZONE 'Asia/Kolkata','YYYY-MM')",[req.session.admin.id]);
      const payType=usedResult.rows[0].used<allowance?'paid':'unpaid';
      await client.query(`INSERT INTO admin_leave_request_days(request_id,staff_id,leave_date,pay_type) VALUES(NULL,$1,${indiaWorkDate},$2)`,[req.session.admin.id,payType]);
      await client.query('COMMIT');
      res.status(201).json({ record: result.rows[0],payType });
    }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  } catch (e) {
    console.error('admin attendance leave:', e.message);
    res.status(500).json({ error: 'Could not record leave.' });
  }
});

function validDateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0,10) === value;
}
function eachCalendarDate(start, end) {
  const dates=[]; const d=new Date(start+'T00:00:00Z'); const last=new Date(end+'T00:00:00Z');
  while(d<=last && dates.length<366){dates.push(d.toISOString().slice(0,10));d.setUTCDate(d.getUTCDate()+1);}
  return dates;
}
router.get('/leave-requests', async (req,res) => {
  if (!req.session.admin) return res.status(401).json({error:'Admin sign-in required.'});
  try {
    if(req.session.admin.role==='owner'){
      const result=await pool.query(`
        SELECT r.id,r.staff_id,u.email,r.start_date,r.end_date,r.reason,r.status,r.special_review,r.created_at,r.reviewed_at,
          COUNT(d.leave_date)::int AS approved_days,
          COUNT(d.leave_date) FILTER (WHERE d.pay_type='paid')::int AS paid_days,
          COUNT(d.leave_date) FILTER (WHERE d.pay_type='unpaid')::int AS unpaid_days
        FROM admin_leave_requests r JOIN admin_users u ON u.id=r.staff_id
        LEFT JOIN admin_leave_request_days d ON d.request_id=r.id
        GROUP BY r.id,u.email ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END,r.created_at DESC
      `);
      return res.json({requests:result.rows,role:'owner'});
    }
    const result=await pool.query(`
      SELECT r.id,r.start_date,r.end_date,r.reason,r.status,r.special_review,r.created_at,r.reviewed_at,
        COUNT(d.leave_date)::int AS approved_days,
        COUNT(d.leave_date) FILTER (WHERE d.pay_type='paid')::int AS paid_days,
        COUNT(d.leave_date) FILTER (WHERE d.pay_type='unpaid')::int AS unpaid_days
      FROM admin_leave_requests r LEFT JOIN admin_leave_request_days d ON d.request_id=r.id
      WHERE r.staff_id=$1 GROUP BY r.id ORDER BY r.created_at DESC
    `,[req.session.admin.id]);
    res.json({requests:result.rows,role:'staff'});
  } catch(e){console.error('admin leave list:',e.message);res.status(500).json({error:'Could not load leave requests.'});}
});
router.post('/leave-requests', async (req,res) => {
  if(!req.session.admin || req.session.admin.role!=='staff') return res.status(req.session.admin?403:401).json({error:'Staff sign-in required.'});
  try {
    const start=String(req.body?.startDate||''), end=String(req.body?.endDate||''), reason=String(req.body?.reason||'').trim();
    if(!validDateString(start)||!validDateString(end)||end<start) return res.status(400).json({error:'Choose valid start and end dates.'});
    const dates=eachCalendarDate(start,end);
    if(!dates.length||dates.length>366) return res.status(400).json({error:'A request can cover at most 366 calendar days.'});
    const todayResult=await pool.query(`SELECT ${indiaWorkDate}::text AS today`);
    if(start<todayResult.rows[0].today) return res.status(400).json({error:'Leave requests cannot start in the past.'});
    if(reason.length>500) return res.status(400).json({error:'Reason must be 500 characters or fewer.'});
    const client=await pool.connect();
    try{
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)',[req.session.admin.id]);
      const overlap=await client.query(`
        SELECT id FROM admin_leave_requests
        WHERE staff_id=$1 AND status IN ('pending','approved')
          AND daterange(start_date,end_date,'[]') && daterange($2::date,$3::date,'[]')
        UNION ALL
        SELECT a.id FROM admin_attendance a
        WHERE a.staff_id=$1 AND a.work_date BETWEEN $2::date AND $3::date
        LIMIT 1
      `,[req.session.admin.id,start,end]);
      if(overlap.rowCount){await client.query('ROLLBACK');return res.status(409).json({error:'These dates overlap an existing leave request or a day with attendance already recorded.'});}
      const created=await client.query(`
        INSERT INTO admin_leave_requests(staff_id,start_date,end_date,reason,special_review)
        VALUES($1,$2,$3,$4,$5) RETURNING id,start_date,end_date,status,special_review,created_at
      `,[req.session.admin.id,start,end,reason,dates.length>2]);
      await client.query('COMMIT');
      return res.status(201).json({request:created.rows[0],message:dates.length>2?'Submitted for special owner review because it exceeds 2 consecutive days.':'Leave request submitted for owner approval.'});
    }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  }catch(e){console.error('admin leave request create:',e.message);res.status(500).json({error:'Could not submit leave request.'});}
});
router.post('/leave-requests/:id/review', requireOwner, async (req,res) => {
  const id=Number(req.params.id), decision=req.body?.decision;
  if(!Number.isSafeInteger(id)||id<1||!['approved','rejected'].includes(decision)) return res.status(400).json({error:'Invalid leave request or decision.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const found=await client.query('SELECT * FROM admin_leave_requests WHERE id=$1 FOR UPDATE',[id]);
    if(!found.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Leave request not found.'});}
    const request=found.rows[0];
    if(request.status!=='pending'){await client.query('ROLLBACK');return res.status(409).json({error:'This request has already been reviewed.'});}
    if(decision==='approved'){
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)',[request.staff_id]);
      const dates=eachCalendarDate(String(request.start_date).slice(0,10),String(request.end_date).slice(0,10));
      const conflict=await client.query(`
        SELECT 1
        FROM generate_series($2::date,$3::date,'1 day'::interval) AS requested(day)
        WHERE EXISTS (
          SELECT 1 FROM admin_leave_request_days d
          WHERE d.staff_id=$1 AND d.leave_date=requested.day::date
        ) OR EXISTS (
          SELECT 1 FROM admin_attendance a
          WHERE a.staff_id=$1 AND a.work_date=requested.day::date
        )
        LIMIT 1
      `,[request.staff_id,request.start_date,request.end_date]);
      if(conflict.rowCount){await client.query('ROLLBACK');return res.status(409).json({error:'Some dates already have attendance or leave recorded for this staff member.'});}
      const setting=await client.query("SELECT setting_value FROM admin_settings WHERE setting_key='paid_leave_allowance'");
      const allowance=Math.max(0,Math.min(31,Number.parseInt(setting.rows[0]?.setting_value||'2',10)||0));
      const byMonth=new Map();
      for(const date of dates){const month=date.slice(0,7);byMonth.set(month,(byMonth.get(month)||[]).concat(date));}
      for(const [month,monthDates] of byMonth){
        const used=await client.query(`
          SELECT COUNT(*)::int AS used FROM admin_leave_request_days
          WHERE staff_id=$1 AND pay_type='paid' AND to_char(leave_date,'YYYY-MM')=$2
        `,[request.staff_id,month]);
        let remaining=Math.max(0,allowance-used.rows[0].used);
        for(const date of monthDates){
          const payType=remaining>0?'paid':'unpaid';if(remaining>0)remaining--;
          await client.query('INSERT INTO admin_leave_request_days(request_id,staff_id,leave_date,pay_type) VALUES($1,$2,$3,$4)',[id,request.staff_id,date,payType]);
        }
      }
    }
    await client.query('UPDATE admin_leave_requests SET status=$1,reviewed_by=$2,reviewed_at=NOW() WHERE id=$3',[decision,req.session.admin.id,id]);
    await client.query('COMMIT');
    res.json({ok:true,status:decision});
  }catch(e){await client.query('ROLLBACK');if(e.code==='23505')return res.status(409).json({error:'A leave day conflicts with another approved leave record.'});console.error('admin leave review:',e.message);res.status(500).json({error:'Could not review leave request.'});}
  finally{client.release();}
});
router.get('/leave-balances', requireOwner, async (_req,res)=>{
  try{
    const result=await pool.query(`
      SELECT u.id AS staff_id,u.email,
        COALESCE(COUNT(d.leave_date) FILTER (WHERE d.pay_type='paid'),0)::int AS paid_used,
        COALESCE(COUNT(d.leave_date) FILTER (WHERE d.pay_type='unpaid'),0)::int AS unpaid_used
      FROM admin_users u
      LEFT JOIN admin_leave_request_days d ON d.staff_id=u.id
        AND to_char(d.leave_date,'YYYY-MM')=to_char(NOW() AT TIME ZONE 'Asia/Kolkata','YYYY-MM')
      WHERE u.role='staff' GROUP BY u.id,u.email ORDER BY u.email
    `);
    const setting=await pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='paid_leave_allowance'");
    const allowance=Math.max(0,Math.min(31,Number.parseInt(setting.rows[0]?.setting_value||'2',10)||0));
    res.json({allowance,month:(await pool.query("SELECT to_char(NOW() AT TIME ZONE 'Asia/Kolkata','YYYY-MM') AS month")).rows[0].month,staff:result.rows.map(x=>({...x,paid_remaining:Math.max(0,allowance-x.paid_used)}))});
  }catch(e){console.error('admin leave balances:',e.message);res.status(500).json({error:'Could not load leave balances.'});}
});
router.get('/settings', requireOwner, async (_req,res)=>{
  try{const r=await pool.query('SELECT setting_key,setting_value FROM admin_settings');const values=Object.fromEntries(r.rows.map(x=>[x.setting_key,x.setting_value]));res.json({closingTime:values.closing_time||'20:00',paidLeaveAllowance:Number(values.paid_leave_allowance||2)});}
  catch(e){console.error('admin settings:',e.message);res.status(500).json({error:'Could not load settings.'});}
});
router.put('/settings', requireOwner, async (req,res)=>{
  const closingTime=String(req.body?.closingTime||''), allowance=Number(req.body?.paidLeaveAllowance);
  if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(closingTime)||!Number.isInteger(allowance)||allowance<0||allowance>31) return res.status(400).json({error:'Enter a valid closing time and a paid leave allowance from 0 to 31 days.'});
  try{
    await pool.query(`
      INSERT INTO admin_settings(setting_key,setting_value) VALUES('closing_time',$1),('paid_leave_allowance',$2)
      ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()
    `,[closingTime,String(allowance)]);
    res.json({closingTime,paidLeaveAllowance:allowance});
  }catch(e){console.error('admin settings update:',e.message);res.status(500).json({error:'Could not save settings.'});}
});


const menuVisibilityCatalog = JSON.parse(fs.readFileSync(path.join(__dirname, 'menu-visibility-catalog.json'), 'utf8'));
const menuVisibilityObject = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
async function readMenuVisibility() {
  const [row,descriptionRow] = await Promise.all([
    pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_visibility'"),
    pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_item_descriptions'")
  ]);
  let saved={},separateDescriptions={};
  if(row.rowCount) { try { saved=JSON.parse(row.rows[0].setting_value)||{}; } catch {} }
  if(descriptionRow.rowCount) { try { separateDescriptions=JSON.parse(descriptionRow.rows[0].setting_value)||{}; } catch {} }
  return {
    categories:menuVisibilityObject(saved.categories),
    items:menuVisibilityObject(saved.items),
    names:menuVisibilityObject(saved.names),
    descriptions:{...menuVisibilityObject(saved.descriptions),...menuVisibilityObject(separateDescriptions)}
  };
}
router.get('/menu-visibility/public', async (_req,res) => {
  try { res.set('Cache-Control','no-store'); res.json(await readMenuVisibility()); }
  catch(e) { console.error('public menu visibility:',e.message); res.status(503).json({error:'Menu availability is temporarily unavailable.'}); }
});
router.get('/menu-visibility', requireOwner, async (_req,res) => {
  try {
    res.set('Cache-Control','no-store');
    res.json({catalog:menuVisibilityCatalog,visibility:await readMenuVisibility()});
  } catch(e) { console.error('admin menu visibility:',e.message); res.status(500).json({error:'Could not load menu visibility.'}); }
});
router.put('/menu-visibility', requireOwner, async (req,res) => {
  const categories=req.body?.categories, items=req.body?.items;
  const descriptions=req.body?.descriptions||{}, names=req.body?.names||{};
  const validCategories=new Set(menuVisibilityCatalog.categories.map(c=>c.slug));
  const validItems=new Set(menuVisibilityCatalog.categories.flatMap(c=>c.items.map(i=>i.key)));
  if(!categories||typeof categories!=='object'||Array.isArray(categories)||
     !items||typeof items!=='object'||Array.isArray(items)||
     !descriptions||typeof descriptions!=='object'||Array.isArray(descriptions)||
     !names||typeof names!=='object'||Array.isArray(names)||
     Object.entries(categories).some(([k,v])=>!validCategories.has(k)||typeof v!=='boolean')||
     Object.entries(items).some(([k,v])=>!validItems.has(k)||typeof v!=='boolean')||
     Object.entries(descriptions).some(([k,v])=>!validItems.has(k)||typeof v!=='string'||v.length>500)||
     Object.entries(names).some(([k,v])=>!validItems.has(k)||typeof v!=='string'||v.trim().length>180)) {
    return res.status(400).json({error:'The menu settings, item names or descriptions are invalid. Refresh and try again.'});
  }
  try {
    const cleanNames={};
    for(const [key,value] of Object.entries(names)) {
      const original=menuVisibilityCatalog.categories.flatMap(c=>c.items).find(item=>item.key===key)?.name;
      const clean=value.trim();
      if(clean&&clean!==original)cleanNames[key]=clean;
    }
    const cleanDescriptions={};
    for(const [key,value] of Object.entries(descriptions)) {
      const clean=value.trim();
      if(clean)cleanDescriptions[key]=clean;
    }
    const value={categories,items,names:cleanNames};
    await pool.query("INSERT INTO admin_settings(setting_key,setting_value) VALUES('menu_visibility',$1) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()",[JSON.stringify(value)]);
    await pool.query("INSERT INTO admin_settings(setting_key,setting_value) VALUES('menu_item_descriptions',$1) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()",[JSON.stringify(cleanDescriptions)]);
    res.set('Cache-Control','no-store');
    res.json({ok:true,visibility:{...value,descriptions:cleanDescriptions}});
  } catch(e) { console.error('save menu visibility:',e.message); res.status(500).json({error:'Could not save menu settings and descriptions.'}); }
});

router.get('/menu-item-descriptions/public', async (_req,res) => {
  try {
    const result=await pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_item_descriptions'");
    let descriptions={}; try { descriptions=result.rows[0]?JSON.parse(result.rows[0].setting_value):{}; } catch {}
    res.set('Cache-Control','no-store'); res.json({descriptions});
  } catch(e) { console.error('public item descriptions:',e.message); res.status(503).json({error:'Item descriptions are temporarily unavailable.'}); }
});

router.post('/logout', (req, res) => {
  req.session.destroy(err => {
    if (err) return res.status(500).json({ error: 'Could not sign out.' });
    res.clearCookie('minerva_admin', { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production' });
    res.json({ ok: true });
  });
});
function requireOwner(req, res, next) {
  if (!req.session.admin) return res.status(401).json({ error: 'Admin sign-in required.' });
  if (req.session.admin.role !== 'owner') return res.status(403).json({ error: 'Owner permission required.' });
  next();
}

router.get('/staff', requireOwner, async (_req, res) => {
  try {
    const result = await pool.query("SELECT id,email,active,created_at FROM admin_users WHERE role='staff' ORDER BY created_at DESC");
    res.json({ staff: result.rows });
  } catch (e) {
    console.error('admin staff list:', e.message);
    res.status(500).json({ error: 'Could not load staff accounts.' });
  }
});

router.post('/staff', requireOwner, async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }
    if (password.length < 14 || password.length > 200) {
      return res.status(400).json({ error: 'Staff passwords must be at least 14 characters.' });
    }
    const passwordHash = await bcrypt.hash(password, 12);
    const result = await pool.query("INSERT INTO admin_users(email,password_hash,role) VALUES($1,$2,'staff') RETURNING id,email,active,created_at", [email, passwordHash]);
    res.status(201).json({ staff: result.rows[0] });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'An account with that email already exists.' });
    console.error('admin staff create:', e.message);
    res.status(500).json({ error: 'Could not create staff account.' });
  }
});

router.post('/staff/:id/status', requireOwner, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1 || typeof req.body?.active !== 'boolean') {
      return res.status(400).json({ error: 'Invalid staff account or status.' });
    }
    const result = await pool.query("UPDATE admin_users SET active=$1,updated_at=NOW() WHERE id=$2 AND role='staff' RETURNING id,email,active,created_at", [req.body.active, id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    res.json({ staff: result.rows[0] });
  } catch (e) {
    console.error('admin staff status:', e.message);
    res.status(500).json({ error: 'Could not update staff account.' });
  }
});


// Owner-only image management. Uploads are committed to the TEST GitHub branch,
// so they survive Render restarts and redeployments. The token stays server-side.
const IMAGE_ROOT = 'public/images/All pictures';
function githubConfig() {
  const token = process.env.GITHUB_TOKEN || '';
  const repo = process.env.GITHUB_REPO || 'minervacafe/minerva-cafe-ordering';
  const branch = process.env.GITHUB_BRANCH || 'admin-dashboard-phase-1';
  if (!token || token.length < 20) throw new Error('Image uploads are not configured. Add a GitHub fine-grained token with Contents read/write permission as GITHUB_TOKEN in the TEST Render service.');
  if (repo !== 'minervacafe/minerva-cafe-ordering') throw new Error('Image management is restricted to the Minerva Cafe TEST repository.');
  if (branch !== 'admin-dashboard-phase-1') throw new Error('Image management is restricted to the admin-dashboard-phase-1 TEST branch.');
  return { token, repo, branch };
}
async function githubContents(pathname) {
  const cfg = githubConfig();
  const url = 'https://api.github.com/repos/' + cfg.repo + '/contents/' + pathname.split('/').map(encodeURIComponent).join('/') + '?ref=' + encodeURIComponent(cfg.branch);
  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + cfg.token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || 'GitHub image folder could not be read.');
    error.status = response.status;
    throw error;
  }
  return data;
}
router.get('/github-connection', requireOwner, async (_req, res) => {
  try {
    const cfg = githubConfig();
    const entries = await githubContents(IMAGE_ROOT);
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      repository: cfg.repo,
      branch: cfg.branch,
      checked: IMAGE_ROOT,
      entries: Array.isArray(entries) ? entries.length : 0,
      message: 'GitHub accepted the token for a read-only repository contents request.'
    });
  } catch (e) {
    console.error('GitHub read-only connection check:', e.message);
    const status = e.status === 401 || e.status === 403 ? 502 : (e.status || 503);
    res.status(status).json({ ok: false, error: e.status === 401 ? 'GitHub rejected the token.' : e.status === 403 ? 'GitHub denied read access.' : e.message || 'GitHub read-only check failed.' });
  }
});
router.get('/images/categories', requireOwner, async (_req, res) => {
  try {
    const entries = await githubContents(IMAGE_ROOT);
    res.json({ categories: entries.filter(x => x.type === 'dir').map(x => x.name).sort((a,b) => a.localeCompare(b)) });
  } catch (e) {
    console.error('image categories:', e.message);
    res.status(e.status || 503).json({ error: e.message });
  }
});
router.get('/images/files', requireOwner, async (req, res) => {
  try {
    const normalizeCategory = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
    const requestedCategory = normalizeCategory(req.query.category);
    const categories = await githubContents(IMAGE_ROOT);
    const matchedCategory = categories.find(x => x.type === 'dir' && normalizeCategory(x.name) === requestedCategory);
    if (!matchedCategory) return res.status(400).json({ error: 'Choose a valid image category.' });
    // Always use the canonical folder name returned by GitHub, not the browser's casing.
    const entries = await githubContents(IMAGE_ROOT + '/' + matchedCategory.name);
    res.json({ files: entries.filter(x => x.type === 'file' && /\.(jpe?g|png|webp|gif)$/i.test(x.name)).map(x => ({ name: x.name, url: x.download_url, size: x.size, sha: x.sha })).sort((a,b) => a.name.localeCompare(b.name)) });
  } catch (e) {
    console.error('image files:', e.message);
    res.status(e.status || 503).json({ error: e.message });
  }
});
// Pass authenticated owner requests for additional /api/admin routes to the
// parent Express app. Those routes are registered after this router is mounted
// in server.js and perform their own owner authorization checks.
router.use((req, res, next) => {
  if (!req.session.admin) return res.status(401).json({ error: 'Admin sign-in required.' });
  if (req.session.admin.role !== 'owner') return res.status(403).json({ error: 'Owner permission required.' });
  return next();
});
module.exports = router;
module.exports.sessionStore = sessionStore;
