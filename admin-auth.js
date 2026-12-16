'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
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
})();

router.use(async (_req, res, next) => {
  try { await ready; next(); }
  catch (e) { console.error('admin auth initialization:', e.message); res.status(503).json({ error: 'Admin sign-in is not configured. Check the server environment settings.' }); }
});
router.use(session({
  name: 'minerva_admin',
  store: new PgSession({ pool, tableName: 'admin_sessions', createTableIfMissing: true }),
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
      `SELECT order_id,status,payment_method,amount_paise,currency,customer,order_type,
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
        paymentMethod: row.payment_method,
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
// Attendance dates are always calculated by the server in India Standard Time.
const indiaWorkDate = "(NOW() AT TIME ZONE 'Asia/Kolkata')::date";
router.get('/attendance/today', async (req, res) => {
  if (!req.session.admin) return res.status(401).json({ error: 'Admin sign-in required.' });
  try {
    if (req.session.admin.role === 'owner') {
      const result = await pool.query(`
        SELECT u.id AS staff_id,u.email,a.status,a.time_in,a.time_out
        FROM admin_users u
        LEFT JOIN admin_attendance a ON a.staff_id=u.id AND a.work_date=${indiaWorkDate}
        WHERE u.role='staff' ORDER BY u.email
      `);
      return res.json({ role: 'owner', attendance: result.rows });
    }
    const result = await pool.query(`SELECT status,time_in,time_out FROM admin_attendance WHERE staff_id=$1 AND work_date=${indiaWorkDate}`, [req.session.admin.id]);
    return res.json({ role: 'staff', record: result.rows[0] || null });
  } catch (e) {
    console.error('admin attendance today:', e.message);
    res.status(500).json({ error: 'Could not load attendance.' });
  }
});

router.post('/attendance/time-in', async (req, res) => {
  if (!req.session.admin || req.session.admin.role !== 'staff') return res.status(req.session.admin ? 403 : 401).json({ error: 'Staff sign-in required.' });
  try {
    const result = await pool.query(`INSERT INTO admin_attendance(staff_id,work_date,status,time_in) VALUES($1,${indiaWorkDate},'present',NOW()) ON CONFLICT(staff_id,work_date) DO NOTHING RETURNING status,time_in,time_out`, [req.session.admin.id]);
    if (!result.rowCount) return res.status(409).json({ error: 'You have already marked attendance or leave for today.' });
    res.status(201).json({ record: result.rows[0] });
  } catch (e) {
    console.error('admin attendance time-in:', e.message);
    res.status(500).json({ error: 'Could not record time in.' });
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
    const result = await pool.query(`INSERT INTO admin_attendance(staff_id,work_date,status) VALUES($1,${indiaWorkDate},'leave') ON CONFLICT(staff_id,work_date) DO NOTHING RETURNING status`, [req.session.admin.id]);
    if (!result.rowCount) return res.status(409).json({ error: 'You have already recorded attendance or leave for today.' });
    res.status(201).json({ record: result.rows[0] });
  } catch (e) {
    console.error('admin attendance leave:', e.message);
    res.status(500).json({ error: 'Could not record leave.' });
  }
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
    if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email) || email.length > 254) {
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
router.use((req, res) => {
  if (!req.session.admin) return res.status(401).json({ error: 'Admin sign-in required.' });
  if (req.session.admin.role !== 'owner') return res.status(403).json({ error: 'Owner permission required.' });
  return res.status(404).json({ error: 'This admin feature is not available yet.' });
});
module.exports = router;
