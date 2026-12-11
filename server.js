require('dotenv').config();
const express = require('express');
const session = require('express-session');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const Razorpay = require('razorpay');
const SQLiteStore = require('connect-sqlite3')(session);

const app = express();
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);
if (process.env.NODE_ENV === 'production' && (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32 || !process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD.length < 14)) { throw new Error('Production requires SESSION_SECRET (32+ chars) and ADMIN_PASSWORD (14+ chars).'); }
const port = Number(process.env.PORT || 3000);
const dataDir = process.env.DATA_DIR || __dirname;
fs.mkdirSync(dataDir, { recursive: true });
const dbPath = process.env.DB_PATH || path.join(dataDir, 'orders.sqlite');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.exec(`CREATE TABLE IF NOT EXISTS orders (
 id TEXT PRIMARY KEY, created_at TEXT NOT NULL, customer_name TEXT NOT NULL, phone TEXT NOT NULL,
 email TEXT, order_type TEXT NOT NULL, address TEXT, items_json TEXT NOT NULL, amount_paise INTEGER NOT NULL,
 payment_method TEXT NOT NULL, payment_status TEXT NOT NULL, order_status TEXT NOT NULL,
 razorpay_order_id TEXT, razorpay_payment_id TEXT
)`);
// Customer accounts and order ownership for the website's My Account area.
db.exec(`CREATE TABLE IF NOT EXISTS customers (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
 password_salt TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TEXT NOT NULL
)`);
const orderColumns = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
if (!orderColumns.includes('customer_id')) db.exec('ALTER TABLE orders ADD COLUMN customer_id TEXT');
const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, 'catalog.json'), 'utf8'));
const products = new Map(catalog.map(p => [p.id, p]));
const productsByNamePrice = new Map(catalog.map(p => [p.name + '|' + p.pricePaise, p]));
const razorpayConfigured = Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET && !process.env.RAZORPAY_KEY_ID.includes('replace'));
const razorpay = razorpayConfigured ? new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET }) : null;

app.use(express.json({ limit: '100kb', verify: (req, res, buf) => { req.rawBody = Buffer.from(buf); } }));
app.use(session({ store: new SQLiteStore({ db: 'sessions.sqlite', dir: process.env.SESSION_DB_DIR || dataDir }), name: 'minerva.sid', secret: process.env.SESSION_SECRET || 'development-only-change-me', resave: false, saveUninitialized: false, cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 8 * 60 * 60 * 1000 } }));
app.use(express.static(path.join(__dirname, 'public')));
function requireCustomer(req, res, next) { if (req.session && req.session.customerId) return next(); return res.status(401).json({ error: 'Please sign in to your Minerva Cafe account.' }); }
function requireAdmin(req, res, next) { if (req.session && req.session.admin) return next(); return res.status(401).json({ error: 'Admin login required' }); }
function normalizeOrder(body) {
  const { customer = {}, orderType, address = '', items = [], paymentMethod } = body || {};
  if (!customer.name || !customer.phone) throw new Error('Customer name and phone are required.');
  if (!['pickup', 'delivery'].includes(orderType)) throw new Error('Choose pickup or delivery.');
  if (orderType === 'delivery' && !String(address).trim()) throw new Error('Delivery address is required.');
  if (!['razorpay', 'pickup', 'cod'].includes(paymentMethod)) throw new Error('Choose a supported payment method.');
  if (paymentMethod === 'pickup' && orderType !== 'pickup') throw new Error('Pay at pickup is available for pickup orders only.');
  if (paymentMethod === 'cod' && orderType !== 'delivery') throw new Error('Pay on delivery is available for delivery orders only.');
  if (!Array.isArray(items) || !items.length) throw new Error('Your cart is empty.');
  let total = 0;
  const safeItems = items.map(row => {
    const qty = Number(row.quantity);
    const submittedName = String(row.name || '').trim();
    const submittedPrice = Math.round(Number(row.price) * 100);
    const p = productsByNamePrice.get(submittedName + '|' + submittedPrice);
    if (!p || !Number.isInteger(qty) || qty < 1 || qty > 50) throw new Error('A cart item or price is invalid. Refresh the menu and try again.');
    total += p.pricePaise * qty;
    return { id: p.id, name: p.name, quantity: qty, unitPricePaise: p.pricePaise, lineTotalPaise: p.pricePaise * qty };
  });
  if (total < 100) throw new Error('Order total is below the payment gateway minimum.');
  return { customerName: String(customer.name).trim().slice(0,120), phone: String(customer.phone).trim().slice(0,30), email: String(customer.email || '').trim().slice(0,160), orderType, address: String(address).trim().slice(0,1000), items: safeItems, total, paymentMethod };
}
const insertOrder = db.prepare(`INSERT INTO orders (id,created_at,customer_name,phone,email,order_type,address,items_json,amount_paise,payment_method,payment_status,order_status,razorpay_order_id,razorpay_payment_id,customer_id) VALUES (@id,@created_at,@customer_name,@phone,@email,@order_type,@address,@items_json,@amount_paise,@payment_method,@payment_status,@order_status,@razorpay_order_id,@razorpay_payment_id,@customer_id)`);
app.get('/api/menu', (_req,res) => res.json(catalog.map(({id,name,pricePaise,category}) => ({id,name,pricePaise,category}))));
function publicCustomer(row) { return row ? { id: row.id, name: row.name, phone: row.phone, email: row.email } : null; }
function passwordDigest(password, salt) { return crypto.scryptSync(password, salt, 64).toString('hex'); }
app.post('/api/customer/register', (req,res) => {
  try {
    const name=String(req.body.name||'').trim().slice(0,120), phone=String(req.body.phone||'').replace(/\D/g,''), email=String(req.body.email||'').trim().toLowerCase().slice(0,160), password=String(req.body.password||'');
    if (!name || phone.length!==10 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length<8 || password.length>200) return res.status(400).json({error:'Enter your name, a 10-digit phone number, a valid email, and a password of at least 8 characters.'});
    const id=crypto.randomUUID(), salt=crypto.randomBytes(16).toString('hex');
    db.prepare('INSERT INTO customers (id,name,phone,email,password_salt,password_hash,created_at) VALUES (?,?,?,?,?,?,?)').run(id,name,phone,email,salt,passwordDigest(password,salt),new Date().toISOString());
    req.session.regenerate(err => { if (err) return res.status(500).json({error:'Could not start your account session.'}); req.session.customerId=id; req.session.save(saveErr => { if (saveErr) return res.status(500).json({error:'Could not save your account session.'}); res.json({customer:{id,name,phone,email}}); }); });
  } catch(e) { if (String(e.code||'').includes('CONSTRAINT')) return res.status(409).json({error:'An account with this email already exists. Please sign in.'}); res.status(400).json({error:'Could not create your account.'}); }
});
app.post('/api/customer/login', (req,res) => {
  const email=String(req.body.email||'').trim().toLowerCase(), password=String(req.body.password||'');
  const row=db.prepare('SELECT * FROM customers WHERE email=?').get(email);
  const digest=row ? passwordDigest(password,row.password_salt) : passwordDigest(password, 'minerva-invalid-account-salt');
  if (!row || !crypto.timingSafeEqual(Buffer.from(digest),Buffer.from(row.password_hash))) return res.status(401).json({error:'Email or password is incorrect.'});
  req.session.regenerate(err => { if (err) return res.status(500).json({error:'Could not start your account session.'}); req.session.customerId=row.id; req.session.save(saveErr => { if (saveErr) return res.status(500).json({error:'Could not save your account session.'}); res.json({customer:publicCustomer(row)}); }); });
});
app.get('/api/customer/me', (req,res) => { const row=req.session.customerId ? db.prepare('SELECT * FROM customers WHERE id=?').get(req.session.customerId) : null; res.json({customer:publicCustomer(row)}); });
app.post('/api/customer/logout', (req,res) => { delete req.session.customerId; res.json({ok:true}); });
app.get('/api/customer/orders', requireCustomer, (req,res) => {
  const rows=db.prepare('SELECT id,created_at,order_type,address,items_json,amount_paise,payment_method,payment_status,order_status FROM orders WHERE customer_id=? ORDER BY created_at DESC LIMIT 100').all(req.session.customerId);
  res.json(rows.map(r=>({...r,items:JSON.parse(r.items_json),items_json:undefined})));
});
app.post('/api/checkout', requireCustomer, async (req,res) => {
  try {
    const account = db.prepare('SELECT * FROM customers WHERE id=?').get(req.session.customerId); if (!account) return res.status(401).json({error:'Please sign in to your Minerva Cafe account.'});
    const requestBody = {...req.body, customer: { name: account.name, phone: account.phone, email: account.email }};
    const o = normalizeOrder(requestBody); const id = crypto.randomUUID(); const now = new Date().toISOString();
    let rzpOrderId = null;
    if (o.paymentMethod === 'razorpay') {
      if (!razorpay) return res.status(503).json({ error: 'Online payments are not configured yet. Use test Razorpay credentials after deployment.' });
      const rz = await razorpay.orders.create({ amount: o.total, currency: 'INR', receipt: id.slice(0,40), notes: { cafe: 'Minerva Cafe', local_order_id: id } });
      rzpOrderId = rz.id;
    }
    insertOrder.run({ id, created_at: now, customer_name:o.customerName, phone:o.phone, email:o.email, order_type:o.orderType, address:o.address, items_json:JSON.stringify(o.items), amount_paise:o.total, payment_method:o.paymentMethod, payment_status:o.paymentMethod==='pickup'?'pay_at_pickup':o.paymentMethod==='cod'?'pay_on_delivery':'pending', order_status:'received', razorpay_order_id:rzpOrderId, razorpay_payment_id:null, customer_id:req.session.customerId });
    res.json({ orderId:id, amount:o.total, currency:'INR', paymentMethod:o.paymentMethod, razorpayOrderId:rzpOrderId, keyId: o.paymentMethod==='razorpay' ? process.env.RAZORPAY_KEY_ID : null });
  } catch (e) { res.status(400).json({ error: e.message || 'Could not create order.' }); }
});
app.post('/api/customer/orders/:id/pay', requireCustomer, async (req,res) => {
  try {
    const order=db.prepare('SELECT * FROM orders WHERE id=? AND customer_id=?').get(req.params.id,req.session.customerId);
    if (!order) return res.status(404).json({error:'Bill not found in your account.'});
    if (order.payment_status==='paid') return res.status(409).json({error:'This bill is already marked paid.'});
    if (!razorpay) return res.status(503).json({error:'Online payment is not configured yet. Please contact Minerva Cafe to pay using the other available options.'});
    const rz=await razorpay.orders.create({amount:order.amount_paise,currency:'INR',receipt:order.id.slice(0,40),notes:{cafe:'Minerva Cafe',local_order_id:order.id,customer_account:order.customer_id}});
    db.prepare('UPDATE orders SET razorpay_order_id=? WHERE id=? AND customer_id=?').run(rz.id,order.id,req.session.customerId);
    res.json({orderId:order.id,amount:order.amount_paise,currency:'INR',razorpayOrderId:rz.id,keyId:process.env.RAZORPAY_KEY_ID,customer:{name:order.customer_name,email:order.email,phone:order.phone}});
  } catch(_e) { res.status(500).json({error:'Could not start payment for this bill. Please try again.'}); }
});
app.post('/api/payment/verify', async (req,res) => {
  try {
    const { orderId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    if (!orderId || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) return res.status(400).json({error:'Missing payment verification fields.'});
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
    if (!order || order.razorpay_order_id !== razorpay_order_id) return res.status(400).json({error:'Order does not match.'});
    const expected = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET).update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
    const a = Buffer.from(expected); const b = Buffer.from(String(razorpay_signature));
    if (a.length !== b.length || !crypto.timingSafeEqual(a,b)) return res.status(400).json({error:'Payment signature verification failed.'});
    const payment = await razorpay.payments.fetch(razorpay_payment_id);
    if (payment.order_id !== razorpay_order_id || Number(payment.amount) !== Number(order.amount_paise) || payment.currency !== 'INR') return res.status(400).json({error:'Payment details do not match this order.'});
    if (payment.status !== 'captured') return res.status(409).json({error:'Payment is not captured yet. If your bank shows a debit, please wait for confirmation before retrying.'});
    db.prepare("UPDATE orders SET payment_status='paid', razorpay_payment_id=? WHERE id=?").run(razorpay_payment_id, orderId);
    res.json({ok:true, orderId});
  } catch (_e) { res.status(500).json({error:'Could not verify payment. Check the Razorpay dashboard before retrying if money was deducted.'}); }
});
app.post('/api/razorpay/webhook', (req,res) => {
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    const signature = req.get('x-razorpay-signature') || '';
    if (!secret || !signature || !req.rawBody) return res.status(400).send('Webhook not configured');
    const expected = crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
    const a = Buffer.from(expected); const b = Buffer.from(signature);
    if (a.length !== b.length || !crypto.timingSafeEqual(a,b)) return res.status(400).send('Invalid signature');
    const event = req.body && req.body.event;
    const entity = req.body && req.body.payload && req.body.payload.payment && req.body.payload.payment.entity;
    const orderEntity = req.body && req.body.payload && req.body.payload.order && req.body.payload.order.entity;
    const rzpOrderId = (entity && entity.order_id) || (orderEntity && orderEntity.id);
    if (['payment.captured','order.paid'].includes(event) && rzpOrderId) db.prepare("UPDATE orders SET payment_status='paid', razorpay_payment_id=COALESCE(?,razorpay_payment_id) WHERE razorpay_order_id=?").run(entity && entity.id || null, rzpOrderId);
    if (event === 'payment.failed' && rzpOrderId) db.prepare("UPDATE orders SET payment_status='failed' WHERE razorpay_order_id=? AND payment_status!='paid'").run(rzpOrderId);
    res.json({ received: true });
  } catch (_e) { res.status(500).send('Webhook processing failed'); }
});
const loginAttempts = new Map();
app.post('/api/admin/login', (req,res) => { const ip=req.ip; const rec=loginAttempts.get(ip)||{count:0,until:0}; if(rec.until>Date.now()) return res.status(429).json({error:'Too many login attempts. Try again later.'}); if (!process.env.ADMIN_PASSWORD || req.body.password !== process.env.ADMIN_PASSWORD) { rec.count++; if(rec.count>=8){rec.until=Date.now()+15*60*1000;rec.count=0;} loginAttempts.set(ip,rec); return res.status(401).json({error:'Invalid password.'}); } loginAttempts.delete(ip); req.session.admin = true; res.json({ok:true}); });
app.post('/api/admin/logout', requireAdmin, (req,res) => req.session.destroy(() => res.json({ok:true})));
app.get('/api/admin/orders', requireAdmin, (_req,res) => { const rows = db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 500').all(); res.json(rows.map(r=>({...r,items:JSON.parse(r.items_json),items_json:undefined}))); });
app.patch('/api/admin/orders/:id', requireAdmin, (req,res) => { const status = String(req.body.status || ''); if (!['received','preparing','ready','completed','cancelled'].includes(status)) return res.status(400).json({error:'Invalid status.'}); const result = db.prepare('UPDATE orders SET order_status=? WHERE id=?').run(status,req.params.id); if (!result.changes) return res.status(404).json({error:'Order not found.'}); res.json({ok:true}); });
app.patch('/api/admin/orders/:id/payment-status', requireAdmin, (req,res) => { const order=db.prepare('SELECT payment_status FROM orders WHERE id=?').get(req.params.id); if (!order) return res.status(404).json({error:'Order not found.'}); if (req.body.status !== 'paid') return res.status(400).json({error:'Only confirming a received payment is supported.'}); db.prepare("UPDATE orders SET payment_status='paid' WHERE id=?").run(req.params.id); res.json({ok:true}); });
app.get('/api/health', (_req,res) => res.json({ok:true, onlinePaymentsConfigured:razorpayConfigured}));
app.listen(port, () => console.log(`Minerva Cafe ordering server listening on port ${port}`));
