'use strict';
const express = require('express');
const helmet = require('helmet');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');
const Razorpay = require('razorpay');

const adminAuth = require('./admin-auth');
const customerAuth = require('./customer-auth');

const app = express();
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(express.json({ limit: '12mb' }));
app.use((req, res, next) => {
  // Avoid stale checkout/page assets after TEST deployments, especially on Android browsers.
  const requestPath = req.path.toLowerCase();
  if (req.method === 'GET' && (
    requestPath === '/' ||
    requestPath.endsWith('.html') ||
    requestPath.endsWith('.htm') ||
    requestPath.endsWith('.js') ||
    requestPath.endsWith('.css') ||
    req.accepts('html')
  )) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  }
  next();
});
const PORT = Number(process.env.PORT || 10000);
const KEY_ID = process.env.RAZORPAY_KEY_ID || '';
const KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || '';
const DATABASE_URL = process.env.DATABASE_URL || '';
const pool = DATABASE_URL ? new Pool({ connectionString: DATABASE_URL, ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined }) : null;
let razorpay = null;
function testModeConfigured() { return KEY_ID.startsWith('rzp_test_') && KEY_SECRET.length >= 8; }
function getRazorpay() {
  if (!testModeConfigured()) throw new Error('Razorpay Test Mode is not configured. Add an rzp_test_ key ID and its matching Test Mode secret in Render environment variables.');
  if (!razorpay) razorpay = new Razorpay({ key_id: KEY_ID, key_secret: KEY_SECRET });
  return razorpay;
}
async function initDb() {
  if (!pool) throw new Error('DATABASE_URL is missing. Attach a Render PostgreSQL database and set DATABASE_URL.');
  await pool.query(`CREATE TABLE IF NOT EXISTS cafe_orders (
    order_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    payment_method TEXT NOT NULL,
    amount_paise INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'INR',
    customer JSONB NOT NULL,
    order_type TEXT NOT NULL,
    delivery_address TEXT,
    items JSONB NOT NULL,
    razorpay_order_id TEXT UNIQUE,
    razorpay_payment_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    paid_at TIMESTAMPTZ
  )`);
  await pool.query(`ALTER TABLE cafe_orders ADD COLUMN IF NOT EXISTS payment_details JSONB`);
  await pool.query('ALTER TABLE cafe_orders ADD COLUMN IF NOT EXISTS customer_account_id BIGINT');
  await pool.query("ALTER TABLE cafe_orders ADD COLUMN IF NOT EXISTS fulfillment_status TEXT NOT NULL DEFAULT 'order_received'");
  await pool.query(`CREATE TABLE IF NOT EXISTS admin_menu_items (
    id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    category_slug TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    price NUMERIC(10,2) NOT NULL CHECK (price > 0 AND price <= 500000),
    image_url TEXT,
    is_available BOOLEAN NOT NULL DEFAULT TRUE,
    deleted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query("ALTER TABLE admin_menu_items ADD COLUMN IF NOT EXISTS size_options JSONB NOT NULL DEFAULT '[]'::jsonb");
  await pool.query("ALTER TABLE admin_menu_items ADD COLUMN IF NOT EXISTS subcategory TEXT NOT NULL DEFAULT ''");
  await pool.query("CREATE INDEX IF NOT EXISTS admin_menu_items_active_idx ON admin_menu_items(category_slug) WHERE deleted_at IS NULL");
}
let dbInitError = null;
const ready = initDb().then(() => true).catch((e) => { dbInitError = e; console.error('database initialization failed:', e.message); return false; });
async function ensureDb() { if (!(await ready)) throw dbInitError || new Error('Database is not ready.'); }
app.get('/api/health', async (_req, res) => {
  try { await ensureDb(); await pool.query('SELECT 1'); res.json({ ok: true, database: 'connected', paymentMode: testModeConfigured() ? 'test' : 'not_configured' }); }
  catch (e) { res.status(503).json({ ok: false, error: e.message }); }
});
function cleanText(v, max=500) { return typeof v === 'string' ? v.trim().slice(0,max) : ''; }
function normalizeMenuName(value) { return String(value||'').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu,' ').trim().replace(/\s+/g,' '); }
const menuVisibilityStructure = JSON.parse(fs.readFileSync(path.join(__dirname,'menu-visibility-catalog.json'),'utf8'));
const menuPriceCatalog = JSON.parse(fs.readFileSync(path.join(__dirname,'menu-price-catalog.json'),'utf8'));
const menuSubcategories = {
  'chinese':['Starters','Chinese main course (lunch and dinner)'],
  'indian-main-course':['Specialities','Jain specialities (lunch and dinner)','Rotis (lunch and dinner)','Biryani','Salad/Raitha','Papad','Desserts'],
  'cakes':['Cool cakes (all cakes are also available in eggless version)','Specialities'],
  'pizzas':['Speciality Pizzas','Flavor Fun Pizzas','Melts','Fun Fiesta'],
  'ice creams':['Icecream','300 ml packs','750 ml packs','Kulfi','Icecream no sugar added'],
  'biscuits':['Sugar Free Biscuits and Cookies','2 in 1 Biscuits','3 in 1 Assorted Collection','Hallmark Cookies','Rusks']
};
function validateMenuSubcategory(categorySlug,value) {
  const options=menuSubcategories[categorySlug]||[];
  const subcategory=cleanText(value,120);
  if(options.length&&!options.includes(subcategory))throw new Error('Choose a valid subcategory for this menu category.');
  if(!options.length&&subcategory)throw new Error('This menu category does not use subcategories.');
  return subcategory;
}
function resolveMenuName(name, names={}) {
  const sizeMatch=name.match(/^(.*?)(\s+\((?:single slice|1 kg|\d+\s*ml)\))$/i);
  const base=sizeMatch?sizeMatch[1]:name, suffix=sizeMatch?sizeMatch[2]:'';
  const matches=menuVisibilityStructure.categories.flatMap(category=>category.items.filter(entry=>normalizeMenuName(names[entry.key]||entry.name)===normalizeMenuName(base)).map(entry=>entry.name));
  return matches.length===1?matches[0]+suffix:name;
}
async function buildItems(input, names={}, savedPrices={}, savedVisibility={}, savedFields={}) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 100) throw new Error('Your cart is empty or contains too many different items.');
  const items = await Promise.all(input.map(async (item) => {
    const name = cleanText(item && item.name, 180);
    const priceKey = cleanText(item && item.priceKey, 140);
    const qty = Number(item && item.quantity);
    const clientPrice = Number(item && item.price);
    if (!name || !Number.isInteger(qty) || qty < 1 || qty > 50) throw new Error('One or more cart items have invalid quantities.');
    if (!priceKey) throw new Error('The menu has been updated. Refresh the page before placing your order.');
    if (priceKey.startsWith('new:')) {
      const id=priceKey.slice(4);
      const found=await pool.query("SELECT id,category_slug,name,price,size_options,is_available,deleted_at FROM admin_menu_items WHERE id=$1",[id]);
      const record=found.rows[0];
      if(!record||record.deleted_at||!record.is_available) throw new Error('“'+name+'” is currently unavailable. Please refresh the menu.');
      if(savedVisibility.categories&&savedVisibility.categories[record.category_slug]===false) throw new Error('“'+name+'” is currently unavailable. Please refresh the menu.');
      const options=Array.isArray(record.size_options)?record.size_options:[];
      let price=Number(record.price),storedName=record.name,priceField='Price';
      if(options.length===1&&normalizeMenuName(name)===normalizeMenuName(record.name)){
        price=Number(options[0].price);priceField=options[0].label;storedName=record.name;
      }else if(options.length){
        const prefix=record.name+' (', suffix=')';
        if(!name.startsWith(prefix)||!name.endsWith(suffix)) throw new Error('Choose a size for “'+record.name+'” before adding it to the cart.');
        const selectedLabel=name.slice(prefix.length,-suffix.length);
        const selected=options.find(option=>normalizeMenuName(option.label)===normalizeMenuName(selectedLabel));
        if(!selected) throw new Error('The selected size for “'+record.name+'” is invalid.');
        price=Number(selected.price);storedName=record.name+' ('+selected.label+')';priceField=selected.label;
        if(normalizeMenuName(name)!==normalizeMenuName(storedName)) throw new Error('A cart item no longer matches the menu. Refresh and try again.');
      }else if(normalizeMenuName(name)!==normalizeMenuName(record.name)) throw new Error('A cart item no longer matches the menu. Refresh and try again.');
      if(!Number.isFinite(price)||Math.round(price*100)!==Math.round(clientPrice*100)) throw new Error('The price for “'+name+'” has changed. Refresh the menu and try again.');
      return {name:storedName,price,quantity:qty,priceKey,priceField,lineTotal:Math.round(price*100)*qty};
    }
    if (priceKey) {
      const record=menuPriceCatalog.items.find(entry=>entry.id===priceKey);
      if(!record) throw new Error('A menu item price reference is invalid. Refresh the menu and try again.');
      const category=menuVisibilityStructure.categories.find(entry=>entry.slug===record.category);
      // Ice Cream price-record indexes include visual section headings, so they are not
      // zero-based indexes into the visibility catalogue. Match by the record's
      // ordinal within its category; both catalogues preserve the same item order.
      const itemOrdinal=menuPriceCatalog.items.filter(entry=>entry.category===record.category).findIndex(entry=>entry.id===record.id);
      const visibilityItem=category&&itemOrdinal>=0?category.items[itemOrdinal]:null;
      if(!visibilityItem) throw new Error('A menu item could not be matched to its menu section.');
      const fields=Array.isArray(savedFields[priceKey])&&savedFields[priceKey].length?savedFields[priceKey]:record.fields;
      const suffixMatch=name.match(/^(.*?)\s+\((.+)\)$/);
      const baseName=suffixMatch?suffixMatch[1]:name;
      const selectedLabel=suffixMatch?suffixMatch[2]:'';
      const expectedName=names[visibilityItem.key]||visibilityItem.name;
      if(normalizeMenuName(baseName)!==normalizeMenuName(expectedName)) throw new Error('A cart item no longer matches its menu section. Refresh the menu and try again.');
      let fieldIndex=0;
      if(fields.length>1) {
        if(!suffixMatch) throw new Error('Choose a size for “'+name+'” before adding it to the cart.');
        fieldIndex=fields.findIndex(field=>normalizeMenuName(field.label)===normalizeMenuName(selectedLabel));
        if(fieldIndex<0) throw new Error('The selected size for “'+name+'” is invalid.');
      } else if(suffixMatch) throw new Error('The selected size for “'+name+'” is no longer available. Refresh the menu and try again.');
      const configured=Array.isArray(savedPrices[priceKey])?savedPrices[priceKey]:fields.map(field=>field.default);
      const allowedPrice=configured[fieldIndex];
      if(allowedPrice===null||allowedPrice===undefined||!Number.isFinite(Number(allowedPrice))||Math.round(Number(allowedPrice)*100)!==Math.round(clientPrice*100)) {
        throw new Error('The price for “'+name+'” has changed. Refresh the menu and try again.');
      }
      const price=Number(allowedPrice);
      return {name,price,quantity:qty,priceKey,priceField:fields[fieldIndex].label,lineTotal:Math.round(price*100)*qty};
    }
    throw new Error('This menu item is missing its current price reference. Refresh the menu and try again.');
  }));
  const amountPaise = items.reduce((sum, item) => sum + item.lineTotal, 0);
  if (!Number.isSafeInteger(amountPaise) || amountPaise < 100 || amountPaise > 50000000) throw new Error('Order total is outside the permitted range.');
  return { items, amountPaise };
}
app.use('/api/checkout', customerAuth.sessionMiddleware);
app.post('/api/checkout', async (req, res) => {
  try {
    await ensureDb();
    const body = req.body || {};
    const customer = { name: cleanText(body.customer && body.customer.name, 120), phone: cleanText(body.customer && body.customer.phone, 30), email: cleanText(body.customer && body.customer.email, 160) };
    const orderType = body.orderType === 'delivery' ? 'delivery' : body.orderType === 'pickup' ? 'pickup' : '';
    const paymentMethod = ['razorpay','pickup','cod'].includes(body.paymentMethod) ? body.paymentMethod : '';
    const address = cleanText(body.address, 1000);
    if (customer.name.length < 2 || customer.phone.replace(/\D/g,'').length < 8) return res.status(400).json({ error: 'Please enter a valid customer name and phone number.' });
    if (customer.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
    if (!orderType || !paymentMethod) return res.status(400).json({ error: 'Choose a valid order type and payment method.' });
    if (orderType === 'delivery' && address.length < 8) return res.status(400).json({ error: 'Please enter your complete delivery address.' });
    if (paymentMethod === 'cod' && orderType !== 'delivery') return res.status(400).json({ error: 'Pay on delivery is available only for delivery orders.' });
    if (paymentMethod === 'pickup' && orderType !== 'pickup') return res.status(400).json({ error: 'Pay at pickup is available only for pickup orders.' });
    const visibilityRow = await pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_visibility'");
    const asObject = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    let savedVisibility = {};
    if (visibilityRow.rowCount) { try { savedVisibility=JSON.parse(visibilityRow.rows[0].setting_value)||{}; } catch {} }
    const visibility = {
      categories: asObject(savedVisibility.categories),
      items: asObject(savedVisibility.items),
      names: asObject(savedVisibility.names)
    };
    const names=visibility.names;
    const [pricesRow,fieldsRow]=await Promise.all([
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_prices'"),
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_price_fields'")
    ]);
    let savedPrices={},savedFields={};
    if(pricesRow.rowCount) { try { savedPrices=JSON.parse(pricesRow.rows[0].setting_value)||{}; } catch {} }
    if(fieldsRow.rowCount) { try { savedFields=JSON.parse(fieldsRow.rows[0].setting_value)||{}; } catch {} }
    const { items, amountPaise } = await buildItems(body.items,names,savedPrices,visibility,savedFields);
    for (const item of items) {
      if(item.priceKey) {
        const record=menuPriceCatalog.items.find(entry=>entry.id===item.priceKey);
        const category=record&&menuVisibilityStructure.categories.find(entry=>entry.slug===record.category);
        // Use the category's ordered item list, not the visual row index (which
        // includes Ice Cream section headings).
        const itemOrdinal=record?menuPriceCatalog.items.filter(entry=>entry.category===record.category).findIndex(entry=>entry.id===record.id):-1;
        const entry=category&&itemOrdinal>=0?category.items[itemOrdinal]:null;
        if(entry&&(visibility.categories[record.category]===false||visibility.items[entry.key]===false)) {
          throw new Error('“'+item.name+'” is currently unavailable. Please refresh the menu and choose another item.');
        }
      } else {
        const sizeMatch=item.name.match(/^(.*?)(\s+\((?:single slice|1 kg|\d+\s*ml)\))$/i);
        const base=sizeMatch?sizeMatch[1]:item.name;
        const memberships=menuVisibilityStructure.categories.flatMap(category=>category.items.filter(entry=>normalizeMenuName(names[entry.key]||entry.name)===normalizeMenuName(base)).map(entry=>({category:category.slug,key:entry.key})));
        if (memberships.length && !memberships.some(entry=>visibility.categories[entry.category]!==false && visibility.items[entry.key]!==false)) {
          throw new Error('“'+item.name+'” is currently unavailable. Please refresh the menu and choose another item.');
        }
      }
    }
    const orderId = 'MVC-' + crypto.randomUUID();
    if (paymentMethod === 'razorpay') {
      const rp = getRazorpay();
      const rpOrder = await rp.orders.create({ amount: amountPaise, currency: 'INR', receipt: orderId.slice(0,40), notes: { cafe_order_id: orderId, order_type: orderType } });
      await pool.query(
        `INSERT INTO cafe_orders
        (order_id,status,payment_method,amount_paise,customer,customer_account_id,order_type,delivery_address,items,razorpay_order_id)
        VALUES($1,'payment_pending',$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          orderId,
          paymentMethod,
          amountPaise,
          JSON.stringify(customer),
          req.session?.customer?.id || null,
          orderType,
          address || null,
          JSON.stringify(items),
          rpOrder.id
        ]
      );
      return res.json({
        orderId,
        paymentMethod,
        keyId: KEY_ID,
        amount: amountPaise,
        currency: 'INR',
        razorpayOrderId: rpOrder.id
      });
    }

    await pool.query(
      `INSERT INTO cafe_orders
      (order_id,status,payment_method,amount_paise,customer,customer_account_id,order_type,delivery_address,items)
      VALUES($1,'awaiting_payment',$2,$3,$4,$5,$6,$7,$8)`,
      [
        orderId,
        paymentMethod,
        amountPaise,
        JSON.stringify(customer),
        req.session?.customer?.id || null,
        orderType,
        address || null,
        JSON.stringify(items)
      ]
    );
    return res.json({ orderId, paymentMethod });
 }catch (e) {
    console.error('checkout error:', e.message);
    return res.status(400).json({ error: e.message || 'Could not create checkout order.' });
  }
});
app.post('/api/payment/verify', async (req, res) => {
  try {
    await ensureDb();
    const { orderId } = req.body || {};
    const razorpay_order_id = cleanText(req.body && req.body.razorpay_order_id, 100);
    const razorpay_payment_id = cleanText(req.body && req.body.razorpay_payment_id, 100);
    const razorpay_signature = cleanText(req.body && req.body.razorpay_signature, 200);
    if (!orderId || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) return res.status(400).json({ error: 'Missing Razorpay payment verification fields.' });
    const result = await pool.query('SELECT * FROM cafe_orders WHERE order_id=$1 AND razorpay_order_id=$2', [cleanText(orderId,100),razorpay_order_id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Order was not found.' });
    const order = result.rows[0];
    if (order.status === 'paid') {
      // Idempotent verification must still return the payment instrument so the receipt
      // page can distinguish UPI, card, netbanking, wallet, etc. on a repeat callback.
      const paidPaymentId = cleanText(order.razorpay_payment_id || razorpay_payment_id, 100);
      if (paidPaymentId) {
        const paidPayment = await getRazorpay().payments.fetch(paidPaymentId);
        if (paidPayment.order_id !== razorpay_order_id || Number(paidPayment.amount) !== Number(order.amount_paise) || paidPayment.currency !== 'INR' || paidPayment.status !== 'captured') {
          return res.status(409).json({ error: 'The previously verified payment details could not be confirmed.' });
        }
        const paymentDetails = { method: paidPayment.method || null, wallet: paidPayment.wallet || null, bank: paidPayment.bank || null, card: paidPayment.card ? { type: paidPayment.card.type || null, network: paidPayment.card.network || null } : null };
        await pool.query('UPDATE cafe_orders SET payment_details=$1 WHERE order_id=$2 AND status=\'paid\'', [JSON.stringify(paymentDetails),order.order_id]);
        return res.json({ verified: true, orderId: order.order_id, status: 'paid', paymentDetails });
      }
      return res.json({ verified: true, orderId: order.order_id, status: 'paid' });
    }
    const expected = crypto.createHmac('sha256', KEY_SECRET).update(`${razorpay_order_id}|${razorpay_payment_id}`).digest();
    let supplied; try { supplied = Buffer.from(razorpay_signature, 'hex'); } catch { supplied = Buffer.alloc(0); }
    if (!KEY_SECRET || supplied.length !== expected.length || !crypto.timingSafeEqual(expected, supplied)) return res.status(400).json({ error: 'Razorpay signature verification failed. The order has not been marked paid.' });
    const rp = getRazorpay();
    const payment = await rp.payments.fetch(razorpay_payment_id);
    if (payment.order_id !== razorpay_order_id || Number(payment.amount) !== Number(order.amount_paise) || payment.currency !== 'INR') return res.status(400).json({ error: 'Payment details do not match this order. The order has not been marked paid.' });
    console.log('Razorpay payment status:', payment.status);
    if (payment.status !== 'captured') return res.status(409).json({ error: `Payment status is ${payment.status}, not captured. The order has not been marked paid.` });
    const paymentDetails = { method: payment.method || null, wallet: payment.wallet || null, bank: payment.bank || null, card: payment.card ? { type: payment.card.type || null, network: payment.card.network || null } : null };
    await pool.query(`UPDATE cafe_orders SET status='paid',razorpay_payment_id=$1,payment_details=$2,paid_at=NOW() WHERE order_id=$3 AND status='payment_pending'`, [razorpay_payment_id,JSON.stringify(paymentDetails),order.order_id]);
    return res.json({ verified: true, orderId: order.order_id, status: 'paid', paymentDetails });
  } catch (e) {
    console.error('payment verification error:', e.message);
    return res.status(500).json({ error: 'Could not verify payment with Razorpay. Do not retry payment until its status is checked.' });
  }
});
app.get('/api/orders/:orderId/receipt', async (req,res) => {
  try {
    await ensureDb();
    const orderId=cleanText(req.params.orderId,100);
    if(!/^MVC-[0-9a-f-]{36}$/i.test(orderId)) return res.status(400).json({error:'Invalid order number.'});
    const result=await pool.query('SELECT order_id,status,fulfillment_status,payment_method,amount_paise,currency,order_type,items,payment_details,razorpay_payment_id,created_at,paid_at FROM cafe_orders WHERE order_id=$1',[orderId]);
    if(!result.rowCount) return res.status(404).json({error:'Order was not found.'});
    const order=result.rows[0];
    let paymentDetails=order.payment_details||{};
    // Backfill the payment instrument for older paid orders created before receipt recovery was added.
    if(order.status==='paid'&&order.payment_method==='razorpay'&&!paymentDetails.method&&order.razorpay_payment_id){
      try {
        const payment=await getRazorpay().payments.fetch(order.razorpay_payment_id);
        if(payment.status==='captured'&&payment.currency==='INR'&&Number(payment.amount)===Number(order.amount_paise)){
          paymentDetails={method:payment.method||null,wallet:payment.wallet||null,bank:payment.bank||null,card:payment.card?{type:payment.card.type||null,network:payment.card.network||null}:null};
          await pool.query('UPDATE cafe_orders SET payment_details=$1 WHERE order_id=$2',[JSON.stringify(paymentDetails),order.order_id]);
        }
      } catch(paymentLookupError) {
        console.error('receipt payment instrument lookup:',paymentLookupError.message);
      }
    }
    res.set('Cache-Control','no-store');
    return res.json({
      orderId:order.order_id,
      status:order.status,
      fulfillmentStatus:order.fulfillment_status||'order_received',
      paymentMethod:order.payment_method,
      paymentDetails,
      orderType:order.order_type,
      items:Array.isArray(order.items)?order.items:[],
      total:Number(order.amount_paise)/100,
      currency:order.currency,
      paymentStatus:order.status==='paid'?'Payment successful — captured and verified':order.status==='payment_failed'?'Payment failed':order.status==='cancelled'?'Payment cancelled':order.payment_method==='cod'?'Payment due on delivery':order.payment_method==='pickup'?'Payment due at pickup':'Payment pending',
      createdAt:order.created_at,
      paidAt:order.paid_at
    });
  } catch(e) {
    console.error('order receipt lookup:',e.message);
    return res.status(500).json({error:'Could not load order details. Please contact Minerva Cafe.'});
  }
});
app.get('/api/menu-visibility/public', async (_req,res) => {
  try {
    const [row,descriptionRow]=await Promise.all([
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_visibility'"),
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_item_descriptions'")
    ]);
    let saved={},separateDescriptions={};
    if(row.rowCount) { try { saved=JSON.parse(row.rows[0].setting_value)||{}; } catch {} }
    if(descriptionRow.rowCount) { try { separateDescriptions=JSON.parse(descriptionRow.rows[0].setting_value)||{}; } catch {} }
    const object=value=>value&&typeof value==='object'&&!Array.isArray(value)?value:{};
    const visibility={
      categories:object(saved.categories),
      items:object(saved.items),
      names:object(saved.names),
      descriptions:{...object(separateDescriptions),...object(saved.descriptions)}
    };
    res.set('Cache-Control','no-store, max-age=0, must-revalidate');
    res.json({...visibility,catalog:menuVisibilityStructure});
  } catch(e) { console.error('public menu visibility:',e.message); res.status(503).json({error:'Menu availability unavailable.'}); }
});
app.get('/api/menu-prices/public', async (_req,res) => {
  try {
    const [pricesRow,fieldsRow]=await Promise.all([
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_prices'"),
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_price_fields'")
    ]);
    let prices={},savedFields={};
    if(pricesRow.rowCount) { try { prices=JSON.parse(pricesRow.rows[0].setting_value)||{}; } catch {} }
    if(fieldsRow.rowCount) { try { savedFields=JSON.parse(fieldsRow.rows[0].setting_value)||{}; } catch {} }
    res.set('Cache-Control','no-store, max-age=0, must-revalidate');
    res.json({prices:prices&&typeof prices==='object'&&!Array.isArray(prices)?prices:{},catalog:effectiveMenuPriceFields(savedFields)});
  } catch(e) { console.error('public menu prices:',e.message); res.status(503).json({error:'Menu prices unavailable.'}); }
});
app.get('/api/menu-item-descriptions/public', async (_req,res) => {
  try {
    const [visibilityRow,descriptionRow]=await Promise.all([
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_visibility'"),
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_item_descriptions'")
    ]);
    let saved={descriptions:{},names:{}},separateDescriptions={};
    if(visibilityRow.rowCount) { try { saved=JSON.parse(visibilityRow.rows[0].setting_value)||saved; } catch {} }
    if(descriptionRow.rowCount) { try { separateDescriptions=JSON.parse(descriptionRow.rows[0].setting_value)||{}; } catch {} }
    const object=value=>value&&typeof value==='object'&&!Array.isArray(value)?value:{};
    res.set('Cache-Control','no-store');
    res.json({descriptions:{...object(separateDescriptions),...object(saved.descriptions)},names:object(saved.names)});
  } catch(e) { console.error('public menu descriptions:',e.message); res.status(503).json({error:'Menu descriptions unavailable.'}); }
});
app.use('/api/admin', async (_req, res, next) => {
  try {
    await ensureDb();
    next();
  } catch (e) {
    console.error('admin database initialization:', e.message);
    res.status(503).json({ error: 'The database is not ready. Admin features are temporarily unavailable.' });
  }
});
app.use('/api/admin', adminAuth);
app.use('/api/customer', customerAuth);

function requireOwner(req,res) {
  if (!req.session || !req.session.admin) { res.status(401).json({error:'Admin sign-in required.'}); return false; }
  if (req.session.admin.role !== 'owner') { res.status(403).json({error:'Owner access required.'}); return false; }
  return true;
}
const menuVisibilityCatalog = JSON.parse(fs.readFileSync(path.join(__dirname,'menu-visibility-catalog.json'),'utf8'));

app.get('/api/admin/menu-items', async (req,res) => {
  if(!requireOwner(req,res)) return;
  try {
    const result=await pool.query("SELECT id,category_slug,subcategory,name,description,price::float AS price,size_options,image_url,is_available,created_at FROM admin_menu_items WHERE deleted_at IS NULL ORDER BY category_slug,name");
    res.set('Cache-Control','no-store'); res.json({items:result.rows});
  } catch(e) { console.error('admin menu items:',e.message); res.status(500).json({error:'Could not load added menu items.'}); }
});
app.post('/api/admin/menu-items', async (req,res) => {
  if(!requireOwner(req,res)) return;
  let client;
  try {
    const body=req.body||{}, category=menuVisibilityCatalog.categories.find(x=>x.slug===String(body.categorySlug||''));
    const name=cleanText(body.name,180), description=cleanText(body.description,500);
    const subcategory=validateMenuSubcategory(category?.slug||'',body.subcategory);
    const sizes=Array.isArray(body.sizes)?body.sizes:[];
    if(!category) return res.status(400).json({error:'Choose an existing menu category.'});
    const supportsMultipleSizes=category.slug==='ice creams'||category.slug==='cakes';
    if(name.length<2) return res.status(400).json({error:'Enter a valid menu item name.'});
    if(sizes.length<1||sizes.length>12) return res.status(400).json({error:'Add between 1 and 12 size and price entries.'});
    if(!supportsMultipleSizes&&sizes.length>1) return res.status(400).json({error:'Multiple sizes are available only for Ice Cream and Cakes. Use one price for this category.'});
    const cleanSizes=sizes.map(size=>({label:cleanText(size&&size.label,60),price:Number(size&&size.price)}));
    const labels=cleanSizes.map(size=>normalizeMenuName(size.label));
    if((cleanSizes.length>1&&cleanSizes.some(size=>size.label.length<1))||cleanSizes.some(size=>!Number.isFinite(size.price)||size.price<=0||size.price>500000)||new Set(labels.filter(Boolean)).size!==labels.filter(Boolean).length)
      return res.status(400).json({error:'Each size needs a unique name and a price greater than zero and no more than ₹500,000.'});
    client=await pool.connect();
    await client.query('BEGIN');
    // Serialize creates within a category so simultaneous requests cannot add duplicates.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[category.slug]);
    const existing=await client.query("SELECT name FROM admin_menu_items WHERE category_slug=$1 AND deleted_at IS NULL",[category.slug]);
    const duplicate=existing.rows.some(row=>normalizeMenuName(row.name)===normalizeMenuName(name));
    const staticDuplicate=category.items.some(x=>normalizeMenuName(x.name)===normalizeMenuName(name));
    if(duplicate||staticDuplicate){
      await client.query('ROLLBACK');
      return res.status(409).json({error:'An item with this name already exists in the selected category.'});
    }
    const inserted=await client.query("INSERT INTO admin_menu_items(category_slug,subcategory,name,description,price,size_options,image_url,is_available) VALUES($1,$2,$3,$4,$5,$6::jsonb,NULL,$7) RETURNING id,category_slug,subcategory,name,description,price::float AS price,size_options,image_url,is_available",[category.slug,subcategory,name,description,cleanSizes[0].price,JSON.stringify(cleanSizes),body.isAvailable!==false]);
    await client.query('COMMIT');
    res.status(201).json({saved:true,item:inserted.rows[0]});
  } catch(e) {
    if(client){try{await client.query('ROLLBACK')}catch{}}
    console.error('admin menu item create:',e.message);
    res.status(400).json({error:e.message||'Could not add menu item.'});
  } finally { if(client)client.release(); }
});
app.put('/api/admin/menu-items/:id', async (req,res) => {
  if(!requireOwner(req,res)) return;
  try {
    const id=cleanText(req.params.id,80),body=req.body||{};
    if(typeof body.isAvailable!=='boolean') return res.status(400).json({error:'Choose whether this item is available.'});
    let result;
    if(body.subcategory!==undefined){
      const current=await pool.query("SELECT category_slug FROM admin_menu_items WHERE id=$1 AND deleted_at IS NULL",[id]);
      if(!current.rowCount) return res.status(404).json({error:'Menu item was not found or is deleted.'});
      const subcategory=validateMenuSubcategory(current.rows[0].category_slug,body.subcategory);
      result=await pool.query("UPDATE admin_menu_items SET subcategory=$2,is_available=$3,updated_at=NOW() WHERE id=$1 AND deleted_at IS NULL RETURNING id,name,category_slug,subcategory,description,price::float AS price,size_options,image_url,is_available",[id,subcategory,body.isAvailable]);
    }else if(body.description!==undefined){
      const description=cleanText(body.description,500);
      result=await pool.query("UPDATE admin_menu_items SET description=$2,is_available=$3,updated_at=NOW() WHERE id=$1 AND deleted_at IS NULL RETURNING id,name,category_slug,description,price::float AS price,size_options,is_available",[id,description,body.isAvailable]);
    }else if(body.name!==undefined){
      const name=cleanText(body.name,180);
      if(name.length<2) return res.status(400).json({error:'Enter a valid menu item name.'});
      const current=await pool.query("SELECT category_slug FROM admin_menu_items WHERE id=$1 AND deleted_at IS NULL",[id]);
      if(!current.rowCount) return res.status(404).json({error:'Menu item was not found or is deleted.'});
      const category=menuVisibilityCatalog.categories.find(x=>x.slug===current.rows[0].category_slug);
      const duplicate=await pool.query("SELECT id,name FROM admin_menu_items WHERE category_slug=$1 AND deleted_at IS NULL AND id<>$2",[current.rows[0].category_slug,id]);
      if(duplicate.rows.some(row=>normalizeMenuName(row.name)===normalizeMenuName(name))||(category&&category.items.some(item=>normalizeMenuName(item.name)===normalizeMenuName(name))))
        return res.status(409).json({error:'An item with this name already exists in the selected category.'});
      result=await pool.query("UPDATE admin_menu_items SET name=$2,is_available=$3,updated_at=NOW() WHERE id=$1 AND deleted_at IS NULL RETURNING id,name,category_slug,price::float AS price,size_options,is_available",[id,name,body.isAvailable]);
    // Availability-only saves must never rewrite or clear an item's prices/sizes.
    }else if(body.sizes===undefined&&body.price===undefined){
      result=await pool.query("UPDATE admin_menu_items SET is_available=$2,updated_at=NOW() WHERE id=$1 AND deleted_at IS NULL RETURNING id,price::float AS price,size_options,is_available",[id,body.isAvailable]);
    }else if(Array.isArray(body.sizes)){
      const current=await pool.query("SELECT category_slug FROM admin_menu_items WHERE id=$1 AND deleted_at IS NULL",[id]);
      if(!current.rowCount) return res.status(404).json({error:'Menu item was not found or is deleted.'});
      const supportsMultipleSizes=current.rows[0].category_slug==='ice creams'||current.rows[0].category_slug==='cakes';
      const sizes=body.sizes.map(size=>({label:cleanText(size&&size.label,60),price:Number(size&&size.price)}));
      const labels=sizes.map(size=>normalizeMenuName(size.label));
      if(sizes.length<1||sizes.length>12||sizes.some(size=>!size.label||!Number.isFinite(size.price)||size.price<=0||size.price>500000)||new Set(labels).size!==labels.length)
        return res.status(400).json({error:'Each size needs a unique name and a valid price.'});
      if(!supportsMultipleSizes&&sizes.length>1) return res.status(400).json({error:'Multiple sizes are available only for Ice Cream and Cakes. This item must have one price.'});
      result=await pool.query("UPDATE admin_menu_items SET price=$2,size_options=$3::jsonb,is_available=$4,updated_at=NOW() WHERE id=$1 AND deleted_at IS NULL RETURNING id,price::float AS price,size_options,is_available",[id,sizes[0].price,JSON.stringify(sizes),body.isAvailable]);
    }else{
      const price=Number(body.price);
      if(!Number.isFinite(price)||price<=0||price>500000) return res.status(400).json({error:'Enter a valid price greater than zero and no more than ₹500,000.'});
      result=await pool.query("UPDATE admin_menu_items SET price=$2,size_options='[]'::jsonb,is_available=$3,updated_at=NOW() WHERE id=$1 AND deleted_at IS NULL RETURNING id,price::float AS price,size_options,is_available",[id,price,body.isAvailable]);
    }
    if(!result.rowCount) return res.status(404).json({error:'Menu item was not found or is deleted.'});
    res.json({saved:true,item:result.rows[0]});
  } catch(e) { console.error('admin menu item update:',e.message); res.status(400).json({error:'Could not update this menu item.'}); }
});
app.delete('/api/admin/menu-items/:id', async (req,res) => {
  if(!requireOwner(req,res)) return;
  try {
    const id=cleanText(req.params.id,80);
    const result=await pool.query("UPDATE admin_menu_items SET deleted_at=NOW(),is_available=FALSE,updated_at=NOW() WHERE id=$1 AND deleted_at IS NULL RETURNING id",[id]);
    if(!result.rowCount) return res.status(404).json({error:'Menu item was not found or is already deleted.'});
    res.json({deleted:true,id});
  } catch(e) { console.error('admin menu item delete:',e.message); res.status(500).json({error:'Could not delete menu item.'}); }
});
app.get('/api/menu-items/public', async (_req,res) => {
  try {
    const result=await pool.query("SELECT id,category_slug,subcategory,name,description,price::float AS price,size_options,image_url FROM admin_menu_items WHERE deleted_at IS NULL AND is_available=TRUE ORDER BY created_at,id");
    const visibilityRow=await pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_visibility'");
    let visibility={}; if(visibilityRow.rowCount){try{visibility=JSON.parse(visibilityRow.rows[0].setting_value)||{}}catch{}}
    const categories=visibility.categories&&typeof visibility.categories==='object'?visibility.categories:{};
    const items=result.rows.filter(item=>categories[item.category_slug]!==false);
    res.set('Cache-Control','no-store, max-age=0, must-revalidate'); res.json({items});
  } catch(e) { console.error('public added menu items:',e.message); res.status(503).json({error:'Added menu items unavailable.'}); }
});

const menuImageRoot = path.join(__dirname,'public','images','All pictures');
const imageMimeExtensions = {'image/jpeg':['.jpg','.jpeg'],'image/png':['.png'],'image/webp':['.webp'],'image/gif':['.gif']};
const TEST_IMAGE_BRANCH = 'admin-dashboard-phase-1';
function safeImageCategory(value) {
  const category=String(value||'').trim();
  if (!category || category==='.' || category==='..' || category.includes('/') || category.includes('\\') || category.length>180) return null;
  return category;
}
function normalizeImageCategoryName(value) {
  return String(value||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim().replace(/\s+/g,' ');
}
async function resolveImageCategory(value) {
  const requested=safeImageCategory(value);
  if(!requested) return null;
  const entries=await githubDirectory('public/images/All pictures');
  const match=entries.find(entry=>entry.type==='dir'&&normalizeImageCategoryName(entry.name)===normalizeImageCategoryName(requested));
  return match?match.name:null;
}
function testGitHubConfig() {
  const token=process.env.GITHUB_TOKEN||'';
  const repository=process.env.GITHUB_REPO||'minervacafe/minerva-cafe-ordering';
  const branch=process.env.GITHUB_BRANCH||TEST_IMAGE_BRANCH;
  if (!token || repository!=='minervacafe/minerva-cafe-ordering' || branch!==TEST_IMAGE_BRANCH) throw new Error('The approved TEST GitHub connection is not configured.');
  return {token,repository,branch};
}
function githubApiBaseUrl() {
  const testOverride=process.env.NODE_ENV==='test'&&process.env.GITHUB_API_BASE_URL;
  return testOverride?String(testOverride).replace(/\/$/,''):'https://api.github.com';
}
function githubContentsUrl(repository,relativePath,branch) {
  const encoded=relativePath.split('/').map(encodeURIComponent).join('/');
  return githubApiBaseUrl()+'/repos/'+repository+'/contents/'+encoded+'?ref='+encodeURIComponent(branch);
}
async function githubDirectory(relativePath) {
  const {token,repository,branch}=testGitHubConfig();
  const response=await fetch(githubContentsUrl(repository,relativePath,branch),{headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
  if(!response.ok) throw new Error('GitHub image listing failed ('+response.status+').');
  const entries=await response.json();
  if(!Array.isArray(entries)) throw new Error('GitHub returned an invalid image folder listing.');
  return entries;
}
async function githubImageExists(category,name) {
  const entries=await githubDirectory('public/images/All pictures/'+category);
  return entries.some(entry=>entry.type==='file'&&entry.name===name&&/\.(jpe?g|png|webp|gif)$/i.test(entry.name));
}
app.get('/api/admin/menu-visibility', async (req,res) => {
  if(!requireOwner(req,res)) return;
  try {
    const [row,descriptionRow]=await Promise.all([
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_visibility'"),
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_item_descriptions'")
    ]);
    let saved={},legacyDescriptions={};
    if(row.rowCount) { try { saved=JSON.parse(row.rows[0].setting_value)||{}; } catch {} }
    if(descriptionRow.rowCount) { try { legacyDescriptions=JSON.parse(descriptionRow.rows[0].setting_value)||{}; } catch {} }
    const object=value=>value&&typeof value==='object'&&!Array.isArray(value)?value:{};
    const visibility={
      categories:object(saved.categories),
      items:object(saved.items),
      descriptions:{...object(legacyDescriptions),...object(saved.descriptions)},
      names:object(saved.names)
    };
    res.set('Cache-Control','no-store');
    res.json({catalog:menuVisibilityCatalog,visibility});
  } catch(e) { console.error('menu visibility load:',e.message); res.status(500).json({error:'Could not load menu availability.'}); }
});
function effectiveMenuPriceFields(savedFields={}) {
  return menuPriceCatalog.items.map(item => ({
    ...item,
    multiSizeAllowed: item.category==='ice creams' ? item.fields.length>1
      : item.category==='desserts' && ['dark chocolate cake','twice baked chocolate cake'].includes(normalizeMenuName(item.name)),
    fields: Array.isArray(savedFields[item.id]) && savedFields[item.id].length
      ? savedFields[item.id].map(field=>({label:String(field.label||'').trim(),default:field.default??null}))
      : item.fields
  }));
}
app.get('/api/admin/menu-prices', async (req,res) => {
  if(!requireOwner(req,res)) return;
  try {
    const [pricesRow,fieldsRow]=await Promise.all([
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_prices'"),
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_price_fields'")
    ]);
    let prices={},savedFields={};
    if(pricesRow.rowCount) { try { prices=JSON.parse(pricesRow.rows[0].setting_value)||{}; } catch {} }
    if(fieldsRow.rowCount) { try { savedFields=JSON.parse(fieldsRow.rows[0].setting_value)||{}; } catch {} }
    res.set('Cache-Control','no-store');
    res.json({catalog:effectiveMenuPriceFields(savedFields),prices:prices&&typeof prices==='object'&&!Array.isArray(prices)?prices:{},fields:savedFields});
  } catch(e) { console.error('menu prices load:',e.message); res.status(500).json({error:'Could not load menu prices.'}); }
});
app.put('/api/admin/menu-prices/:id', async (req,res) => {
  if(!requireOwner(req,res)) return;
  try {
    const id=String(req.params.id||'');
    const item=menuPriceCatalog.items.find(entry=>entry.id===id);
    if(!item) return res.status(400).json({error:'Unknown menu item price record.'});
    const multiAllowed=(item.category==='ice creams'&&item.fields.length>1)||(item.category==='desserts'&&['dark chocolate cake','twice baked chocolate cake'].includes(normalizeMenuName(item.name)));
    const labelsInput=req.body&&req.body.fields,input=req.body&&req.body.prices;
    if(!Array.isArray(input)||!Array.isArray(labelsInput)||input.length!==labelsInput.length||input.length<1||input.length>12) return res.status(400).json({error:'Enter a price and size label for every row.'});
    if(!multiAllowed&&input.length!==1) return res.status(400).json({error:'Multiple sizes are available only for Ice Cream and the two multi-size Cake entries.'});
    const fields=labelsInput.map((field,index)=>{
      let label=String(field&&field.label||'').trim().slice(0,60);
      if(!label) throw new Error('Every size row needs a name.');
      if(!multiAllowed) label=item.category==='ice creams'?String(item.fields[0]?.label||'Price'):'Price';
      return {label,default:null};
    });
    const normalized=fields.map(field=>normalizeMenuName(field.label));
    if(new Set(normalized).size!==normalized.length) return res.status(400).json({error:'Size names must be unique for this item.'});
    const values=input.map(value=>{
      if(value===null||value==='') return null;
      const n=Number(value);
      if(!Number.isFinite(n)||n<=0||n>500000) throw new Error('Prices must be greater than zero and no more than ₹500,000.');
      return Math.round(n*100)/100;
    });
    if(values.every(value=>value===null)) return res.status(400).json({error:'At least one size must have a price.'});
    const [pricesRow,fieldsRow]=await Promise.all([
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_prices'"),
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_price_fields'")
    ]);
    let prices={},savedFields={};
    if(pricesRow.rowCount) { try { prices=JSON.parse(pricesRow.rows[0].setting_value)||{}; } catch {} }
    if(fieldsRow.rowCount) { try { savedFields=JSON.parse(fieldsRow.rows[0].setting_value)||{}; } catch {} }
    if(!prices||typeof prices!=='object'||Array.isArray(prices)) prices={};
    if(!savedFields||typeof savedFields!=='object'||Array.isArray(savedFields)) savedFields={};
    prices[id]=values;savedFields[id]=fields;
    await pool.query("INSERT INTO admin_settings(setting_key,setting_value,updated_at) VALUES('menu_prices',$1,NOW()) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()",[JSON.stringify(prices)]);
    await pool.query("INSERT INTO admin_settings(setting_key,setting_value,updated_at) VALUES('menu_price_fields',$1,NOW()) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()",[JSON.stringify(savedFields)]);
    const [checkPrices,checkFields]=await Promise.all([
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_prices'"),
      pool.query("SELECT setting_value FROM admin_settings WHERE setting_key='menu_price_fields'")
    ]);
    const verifiedPrices=checkPrices.rowCount?JSON.parse(checkPrices.rows[0].setting_value||'{}'):{};
    const verifiedFields=checkFields.rowCount?JSON.parse(checkFields.rows[0].setting_value||'{}'):{};
    if(JSON.stringify(verifiedPrices[id])!==JSON.stringify(values)||JSON.stringify(verifiedFields[id])!==JSON.stringify(fields)) throw new Error('Saved size and price details could not be verified. Please retry.');
    res.set('Cache-Control','no-store');
    res.json({saved:true,id,prices:values,fields});
  } catch(e) { console.error('menu price save:',e.message); res.status(400).json({error:e.message||'Could not save menu prices.'}); }
});
app.put('/api/admin/menu-visibility', async (req,res) => {
  if(!requireOwner(req,res)) return;
  try {
    const input=req.body||{};
    if(!input.categories||typeof input.categories!=='object'||Array.isArray(input.categories)||!input.items||typeof input.items!=='object'||Array.isArray(input.items)) return res.status(400).json({error:'Invalid menu availability data.'});
    const categoryKeys=new Set(menuVisibilityCatalog.categories.map(c=>c.slug));
    const itemKeys=new Set(menuVisibilityCatalog.categories.flatMap(c=>c.items.map(i=>i.key)));
    const categories={},items={},descriptions={},names={};
    for(const [key,value] of Object.entries(input.categories)) {
      if(!categoryKeys.has(key)||typeof value!=='boolean') return res.status(400).json({error:'Invalid menu category setting.'});
      categories[key]=value;
    }
    for(const [key,value] of Object.entries(input.items)) {
      if(!itemKeys.has(key)||typeof value!=='boolean') return res.status(400).json({error:'Invalid menu item setting.'});
      items[key]=value;
    }
    if(input.descriptions!==undefined) {
      if(!input.descriptions||typeof input.descriptions!=='object'||Array.isArray(input.descriptions)) return res.status(400).json({error:'Invalid item descriptions.'});
      for(const [key,value] of Object.entries(input.descriptions)) {
        if(!itemKeys.has(key)||typeof value!=='string'||value.length>500) return res.status(400).json({error:'Invalid item description.'});
        const clean=value.trim(); if(clean) descriptions[key]=clean;
      }
    }
    if(input.names!==undefined) {
      if(!input.names||typeof input.names!=='object'||Array.isArray(input.names)) return res.status(400).json({error:'Invalid item names.'});
      for(const [key,value] of Object.entries(input.names)) {
        if(!itemKeys.has(key)||typeof value!=='string'||value.trim().length>180) return res.status(400).json({error:'Invalid menu item name.'});
        const original=menuVisibilityCatalog.categories.flatMap(c=>c.items).find(item=>item.key===key)?.name;
        const clean=value.trim();if(clean&&clean!==original)names[key]=clean;
      }
    }
    const visibility={categories,items,descriptions,names};
    const client=await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("INSERT INTO admin_settings(setting_key,setting_value,updated_at) VALUES('menu_visibility',$1,NOW()) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()",[JSON.stringify(visibility)]);
      // The new visibility record now owns the complete description map. Clear the
      // legacy store only when the caller supplied descriptions, so cleared text
      // cannot reappear on the next dashboard reload.
      if(input.descriptions!==undefined) {
        await client.query("INSERT INTO admin_settings(setting_key,setting_value,updated_at) VALUES('menu_item_descriptions','{}',NOW()) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()");
      }
      await client.query('COMMIT');
    } catch(error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    res.json({saved:true,visibility});
  } catch(e) { console.error('menu visibility save:',e.message); res.status(500).json({error:'Could not save menu availability.'}); }
});
app.get('/api/admin/images/categories', async (req,res) => {
  if(!requireOwner(req,res)) return;
  try {
    const entries=await githubDirectory('public/images/All pictures');
    const categories=entries.filter(entry=>entry.type==='dir').map(entry=>entry.name).sort((a,b)=>a.localeCompare(b));
    res.set('Cache-Control','no-store'); res.json({categories});
  } catch(e) { console.error('image categories:',e.message); res.status(503).json({error:'Could not load menu image folders from the TEST GitHub branch.'}); }
});
app.get('/api/admin/images/files', async (req,res) => {
  if(!requireOwner(req,res)) return;
  try {
    const requested=String(req.query.category||'').trim();
    const itemKey=String(req.query.itemKey||'').trim();
    // Resolve the folder from the selected menu item first. This makes the
    // filename pre-check use the same authoritative category as the upload route,
    // even when Android/mobile form state sends an empty folder or a menu slug.
    let menuCategory=itemKey
      ? menuVisibilityCatalog.categories.find(entry=>entry.items.some(item=>item.key===itemKey))
      : null;
    if(itemKey.startsWith('new:')) {
      const found=await pool.query("SELECT category_slug FROM admin_menu_items WHERE id=$1 AND deleted_at IS NULL",[itemKey.slice(4)]);
      if(found.rows[0]) menuCategory=menuVisibilityCatalog.categories.find(entry=>entry.slug===found.rows[0].category_slug)||null;
    }
    let category=menuCategory
      ? await resolveImageCategory(menuCategory.label)||await resolveImageCategory(menuCategory.slug)
      : null;
    // Backward-compatible fallback for gallery refreshes that do not include an item key.
    if(!category) category=await resolveImageCategory(requested);
    if(!category && requested && menuVisibilityCatalog && Array.isArray(menuVisibilityCatalog.categories)) {
      const requestedMenuCategory=menuVisibilityCatalog.categories.find(entry =>
        String(entry.slug||'').toLowerCase()===requested.toLowerCase() ||
        normalizeImageCategoryName(entry.label)===normalizeImageCategoryName(requested)
      );
      if(requestedMenuCategory) category=await resolveImageCategory(requestedMenuCategory.label)||await resolveImageCategory(requestedMenuCategory.slug);
    }
    if(!category) return res.status(400).json({error:'Could not resolve the image folder for the selected menu item. Re-select the category and refresh the gallery.'});
    const requestedFolder=requested?await resolveImageCategory(requested):null;
    if(menuCategory&&requestedFolder&&requestedFolder!==category) return res.status(400).json({error:'The selected item belongs to a different image category. Re-select the menu item and try again.'});
    const entries=await githubDirectory('public/images/All pictures/'+category);
    const files=entries.filter(entry=>entry.type==='file'&&/\.(jpe?g|png|webp|gif)$/i.test(entry.name)).map(entry=>({
      name:entry.name,
      url:'/images/All%20pictures/'+encodeURIComponent(category)+'/'+encodeURIComponent(entry.name),
      sha:entry.sha
    })).sort((a,b)=>a.name.localeCompare(b.name));
    res.set('Cache-Control','no-store'); res.json({files});
  } catch(e) { console.error('image files:',e.message); res.status(503).json({error:'Could not load menu images from the TEST GitHub branch.'}); }
});
app.get('/api/admin/github-connection', async (req,res) => {
  if(!requireOwner(req,res)) return;
  const token=process.env.GITHUB_TOKEN||'';
  const repository=process.env.GITHUB_REPO||'minervacafe/minerva-cafe-ordering';
  const targetBranch=process.env.GITHUB_BRANCH||TEST_IMAGE_BRANCH;
  if(targetBranch!==TEST_IMAGE_BRANCH) return res.status(503).json({ok:false,error:'GitHub image access is restricted to the TEST branch admin-dashboard-phase-1.'});
  if(!token) return res.status(503).json({ok:false,error:'GITHUB_TOKEN is not configured.'});
  if(repository!=='minervacafe/minerva-cafe-ordering') return res.status(503).json({ok:false,error:'Repository is not the approved TEST repository.'});
  try {
    const response=await fetch('https://api.github.com/repos/'+repository+'/contents/public/images/All%20pictures?ref='+encodeURIComponent(targetBranch),{
      method:'GET',
      headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}
    });
    if(!response.ok) {
      const status=response.status;
      return res.status(502).json({ok:false,error:status===401?'GitHub rejected the token.':status===403?'GitHub denied read access.':status===404?'Repository, branch, or image folder was not found or is not accessible.':'GitHub read-only check failed (HTTP '+status+').' });
    }
    const data=await response.json();
    res.set('Cache-Control','no-store');
    res.json({ok:true,repository,branch:targetBranch,checked:'public/images/All pictures',entries:Array.isArray(data)?data.length:0,message:'GitHub accepted the token for a read-only repository contents request.'});
  } catch(e) {
    console.error('GitHub read-only connection check:',e.message);
    res.status(502).json({ok:false,error:'Could not reach GitHub for the read-only connection check.'});
  }
});
app.post('/api/admin/github-write-test', async (req,res) => {
  if(!requireOwner(req,res)) return;
  const token=process.env.GITHUB_TOKEN||'';
  const repository=process.env.GITHUB_REPO||'minervacafe/minerva-cafe-ordering';
  const targetBranch=process.env.GITHUB_BRANCH||TEST_IMAGE_BRANCH;
  if(targetBranch!==TEST_IMAGE_BRANCH) return res.status(503).json({ok:false,error:'GitHub write test is restricted to the TEST branch admin-dashboard-phase-1.'});
  if(!token) return res.status(503).json({ok:false,error:'GITHUB_TOKEN is not configured on the TEST service.'});
  if(repository!=='minervacafe/minerva-cafe-ordering') return res.status(503).json({ok:false,error:'Repository is not the approved TEST repository.'});
  const relativePath=' .github-write-test-PLACEHOLDER.txt'.trim();
  const testPath='.github-write-test-'+crypto.randomUUID()+'.txt';
  const apiUrl='https://api.github.com/repos/'+repository+'/contents/'+encodeURIComponent(testPath);
  const headers={Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json'};
  let createdSha=null;
  try {
    const write=await fetch(apiUrl,{method:'PUT',headers,body:JSON.stringify({message:'Verify TEST admin GitHub write access',content:Buffer.from('Temporary Minerva Cafe TEST write-permission check.\n').toString('base64'),branch:targetBranch})});
    const writeResult=await write.json().catch(()=>({}));
    if(!write.ok) {
      const status=write.status;
      return res.status(502).json({ok:false,writeVerified:false,error:status===401?'GitHub rejected the Render token.':status===403?'GitHub denied write access for the Render token.':'GitHub write test failed (HTTP '+status+').'});
    }
    createdSha=writeResult.content&&writeResult.content.sha;
    if(!createdSha) throw new Error('GitHub accepted the write but did not return the temporary file SHA.');
    const remove=await fetch(apiUrl,{method:'DELETE',headers,body:JSON.stringify({message:'Clean up temporary TEST GitHub write-permission check',sha:createdSha,branch:targetBranch})});
    const removeResult=await remove.json().catch(()=>({}));
    if(!remove.ok) {
      console.error('GitHub write test cleanup failed:',remove.status,removeResult.message||'');
      return res.status(502).json({ok:false,writeVerified:true,cleanupVerified:false,error:'GitHub write access succeeded, but temporary test-file cleanup failed. Contact the site maintainer before retrying.'});
    }
    res.set('Cache-Control','no-store');
    return res.json({ok:true,writeVerified:true,cleanupVerified:true,repository,branch:targetBranch,message:'Render GITHUB_TOKEN successfully created and removed a temporary file on the TEST branch.'});
  } catch(e) {
    console.error('GitHub write test:',e.message);
    return res.status(502).json({ok:false,writeVerified:!!createdSha,cleanupVerified:false,error:'Could not complete the temporary GitHub write test.'});
  }
});
app.post('/api/admin/images/upload', async (req,res) => {
  if(!requireOwner(req,res)) return;
  const token=process.env.GITHUB_TOKEN||'';
  const repository=process.env.GITHUB_REPO||'minervacafe/minerva-cafe-ordering';
  const targetBranch=process.env.GITHUB_BRANCH||TEST_IMAGE_BRANCH;
  if(targetBranch!==TEST_IMAGE_BRANCH) return res.status(503).json({ok:false,error:'GitHub image access is restricted to the TEST branch admin-dashboard-phase-1.'});
  if(!token) return res.status(503).json({error:'Image uploads need a GitHub token. Add GITHUB_TOKEN to the TEST website environment settings.'});
  if(repository!=='minervacafe/minerva-cafe-ordering') return res.status(503).json({error:'Image uploads are restricted to the Minerva Cafe test repository.'});
  try {
    const requestedCategory=String(req.body&&req.body.category||'');
    const name=String(req.body&&req.body.name||'');
    const mime=String(req.body&&req.body.mime||'');
    const contentBase64=String(req.body&&req.body.contentBase64||'');
    const itemKey=String(req.body&&req.body.itemKey||'');
    // Resolve the selected menu item's category as a fallback as well as the
    // folder/slug sent by the browser. This avoids rejecting a valid selection
    // when a mobile file picker or stale form state omits the folder metadata.
    let menuCategory=menuVisibilityCatalog.categories.find(entry=>entry.items.some(item=>item.key===itemKey));
    let addedMenuItem=null;
    if(itemKey.startsWith('new:')){
      const found=await pool.query("SELECT id,category_slug FROM admin_menu_items WHERE id=$1 AND deleted_at IS NULL",[itemKey.slice(4)]);
      addedMenuItem=found.rows[0]||null;
      if(addedMenuItem)menuCategory=menuVisibilityCatalog.categories.find(entry=>entry.slug===addedMenuItem.category_slug)||null;
    }
    if(!menuCategory) return res.status(400).json({error:'Choose a valid menu item before uploading a photo.'});
    // The selected menu item is authoritative. Resolve its folder from the server-side
    // catalogue so stale/mobile browser category metadata cannot block a valid upload.
    const category=await resolveImageCategory(menuCategory.label)||await resolveImageCategory(menuCategory.slug);
    const requestedFolder=requestedCategory?await resolveImageCategory(requestedCategory):null;
    const allowedExtensions=imageMimeExtensions[mime];
    if(!category) return res.status(400).json({error:'No GitHub image folder matches the selected menu category "'+(menuCategory.label||menuCategory.slug)+'". Check the folder name on the TEST branch.'});
    if(requestedFolder&&requestedFolder!==category) return res.status(400).json({error:'The selected menu item belongs to the "'+category+'" image folder, not "'+requestedFolder+'". Re-select the item under its correct menu category.'});
    if(!name||name.length>180||name==='.'||name==='..'||name.includes('/')||name.includes('\\')||!allowedExtensions||!allowedExtensions.includes(path.extname(name).toLowerCase())) return res.status(400).json({error:'Invalid image filename or format.'});
    if(!/^[A-Za-z0-9+/]+={0,2}$/.test(contentBase64)) return res.status(400).json({error:'The uploaded image data is invalid.'});
    const bytes=Buffer.from(contentBase64,'base64');
    if(!bytes.length||bytes.length>7.5*1024*1024) return res.status(400).json({error:'Image must be 7.5 MB or smaller.'});
    const relativePath='public/images/All pictures/'+category+'/'+name;
    const encodedPath=relativePath.split('/').map(encodeURIComponent).join('/');
    const apiUrl=githubApiBaseUrl()+'/repos/'+repository+'/contents/'+encodedPath;
    const headers={Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json'};
    const existing=await fetch(apiUrl+'?ref='+encodeURIComponent(targetBranch),{headers});
    let existingSha=null;
    if(existing.ok) { const current=await existing.json(); existingSha=current.sha; }
    else if(existing.status!==404) { const detail=await existing.text(); throw new Error('GitHub could not check the image file ('+existing.status+'). '+detail.slice(0,180)); }
    const payload={message:(existingSha?'Replace':'Add')+' cafe menu image: '+category+'/'+name,content:bytes.toString('base64'),branch:targetBranch};
    if(existingSha) payload.sha=existingSha;
    const response=await fetch(apiUrl,{method:'PUT',headers,body:JSON.stringify(payload)});
    const result=await response.json().catch(()=>({}));
    if(!response.ok) throw new Error(result.message||('GitHub image upload failed ('+response.status+').'));

    // Save the image-to-menu-item assignment before reporting success. This keeps
    // the admin UI from claiming completion when only the image file was uploaded.
    const mappingPath='public/menu-image-map.json';
    const mappingApiUrl=githubApiBaseUrl()+'/repos/'+repository+'/contents/'+mappingPath;
    const mappingRead=await fetch(mappingApiUrl+'?ref='+encodeURIComponent(targetBranch),{headers});
    let mappings={},mappingSha=null;
    if(mappingRead.ok){
      const current=await mappingRead.json();mappingSha=current.sha;
      try{mappings=JSON.parse(Buffer.from(current.content||'','base64').toString('utf8'))||{};}
      catch{throw new Error('The saved menu image mapping file contains invalid JSON. The photo was uploaded, but its menu assignment still needs to be retried.');}
    }else if(mappingRead.status!==404){
      throw new Error('The photo was uploaded, but GitHub could not read the menu image mapping file ('+mappingRead.status+').');
    }
    if(!mappings||typeof mappings!=='object'||Array.isArray(mappings))mappings={};
    const imageUrl='/images/All%20pictures/'+encodeURIComponent(category)+'/'+encodeURIComponent(name);
    mappings[itemKey]=imageUrl;
    const mappingPayload={message:'Assign uploaded cafe photo to menu item: '+itemKey,content:Buffer.from(JSON.stringify(mappings,null,2)+'\n').toString('base64'),branch:targetBranch};
    if(mappingSha)mappingPayload.sha=mappingSha;
    const mappingWrite=await fetch(mappingApiUrl,{method:'PUT',headers,body:JSON.stringify(mappingPayload)});
    const mappingResult=await mappingWrite.json().catch(()=>({}));
    if(!mappingWrite.ok)throw new Error('The photo was uploaded, but its menu assignment failed: '+(mappingResult.message||('GitHub HTTP '+mappingWrite.status+'.')));

    // Read both records back from the TEST branch before telling the admin that
    // replacement is complete. A successful PUT alone is not proof that the
    // intended image and its item assignment are both visible to subsequent reads.
    const [imageCheck,mappingCheck]=await Promise.all([
      fetch(apiUrl+'?ref='+encodeURIComponent(targetBranch),{headers}),
      fetch(mappingApiUrl+'?ref='+encodeURIComponent(targetBranch),{headers})
    ]);
    if(!imageCheck.ok)throw new Error('The image was uploaded, but GitHub could not verify the saved image yet (HTTP '+imageCheck.status+'). Please refresh the gallery before retrying.');
    const savedImage=await imageCheck.json().catch(()=>({}));
    if(!savedImage.sha||savedImage.sha!==(result.content&&result.content.sha))throw new Error('The image upload was accepted, but the saved file could not yet be verified as the latest version. Refresh the gallery before retrying.');
    if(!mappingCheck.ok)throw new Error('The image was uploaded, but GitHub could not verify its menu assignment yet (HTTP '+mappingCheck.status+'). Please refresh the gallery before retrying.');
    const savedMappingFile=await mappingCheck.json().catch(()=>({}));
    let savedMappings={};
    try{savedMappings=JSON.parse(Buffer.from(savedMappingFile.content||'','base64').toString('utf8'))||{};}
    catch{throw new Error('The image was uploaded, but the saved menu assignment could not be verified. Refresh the gallery before retrying.');}
    if(savedMappings[itemKey]!==imageUrl)throw new Error('The image was uploaded, but the TEST branch does not yet show the expected menu assignment. Refresh the gallery before retrying.');
    if(addedMenuItem){
      const updated=await pool.query("UPDATE admin_menu_items SET image_url=$2,updated_at=NOW() WHERE id=$1 AND deleted_at IS NULL RETURNING id",[addedMenuItem.id,imageUrl]);
      if(!updated.rowCount)throw new Error('The image was uploaded and mapped, but the new menu item could not be updated with its image. Please retry the image assignment.');
    }

    publicMenuImageManifestCache={at:0,images:[]};
    res.set('Cache-Control','no-store');
    res.json({success:true,verified:true,replaced:!!existingSha,sourceOfTruth:'github-test-branch',fileSha:savedImage.sha,commit:result.commit&&result.commit.sha,mappingCommit:mappingResult.commit&&mappingResult.commit.sha,itemKey,imageUrl});
  } catch(e) {
    console.error('image upload:',e.message);
    res.status(502).json({error:e.message||'Could not upload the image to the TEST repository.'});
  }
});

const menuImageMapPath=path.join(__dirname,'public','menu-image-map.json');
function readMenuImageMap(){
  try { const value=JSON.parse(fs.readFileSync(menuImageMapPath,'utf8')); return value&&typeof value==='object'&&!Array.isArray(value)?value:{}; }
  catch { return {}; }
}
app.get('/api/menu-image-map',async(_req,res)=>{
  try {
    const {token,repository,branch}=testGitHubConfig();
    const response=await fetch(githubContentsUrl(repository,'public/menu-image-map.json',branch),{headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
    if(response.status===404) return res.json({mappings:{}});
    if(!response.ok) throw new Error('GitHub image mapping read failed ('+response.status+').');
    const file=await response.json();
    const mappings=JSON.parse(Buffer.from(file.content||'','base64').toString('utf8'));
    res.set('Cache-Control','no-store, max-age=0, must-revalidate');
    res.json({mappings:mappings&&typeof mappings==='object'&&!Array.isArray(mappings)?mappings:{}});
  } catch(e) {
    console.error('menu image mapping load:',e.message);
    res.status(503).json({error:'Could not load menu image mappings from the TEST GitHub branch.'});
  }
});
app.put('/api/admin/menu-image-map',async(req,res)=>{
  if(!requireOwner(req,res)) return;
  const token=process.env.GITHUB_TOKEN||'';
  const repository=process.env.GITHUB_REPO||'minervacafe/minerva-cafe-ordering';
  const targetBranch=process.env.GITHUB_BRANCH||TEST_IMAGE_BRANCH;
  if(targetBranch!==TEST_IMAGE_BRANCH) return res.status(503).json({error:'Image mapping writes are restricted to the TEST branch admin-dashboard-phase-1.'});
  if(!token||repository!=='minervacafe/minerva-cafe-ordering') return res.status(503).json({error:'The approved TEST GitHub connection is not configured.'});
  try{
    const itemKey=String(req.body&&req.body.itemKey||'');
    const imageUrl=String(req.body&&req.body.imageUrl||'');
    const validItems=new Set(menuVisibilityCatalog.categories.flatMap(category=>category.items.map(item=>item.key)));
    if(!validItems.has(itemKey)) return res.status(400).json({error:'Choose a valid menu item.'});
    const encodedPrefix='/images/All%20pictures/';
    if(!imageUrl.startsWith(encodedPrefix)) return res.status(400).json({error:'Choose an image from the local menu gallery.'});
    let pathParts;
    try{pathParts=imageUrl.slice(encodedPrefix.length).split('/').map(part=>decodeURIComponent(part));}
    catch{return res.status(400).json({error:'The selected image path is invalid.'});}
    if(pathParts.length!==2||pathParts.some(part=>!part||part==='.'||part==='..'||part.includes('/')||part.includes('\\\\'))) return res.status(400).json({error:'The selected image path is invalid.'});
    const [imageCategory,imageName]=pathParts;
    if(!/\.(jpe?g|png|webp|gif)$/i.test(imageName)) return res.status(400).json({error:'The selected image is not available in the TEST gallery.'});
    const categoryEntries=await githubDirectory('public/images/All pictures');
    if(!categoryEntries.some(entry=>entry.type==='dir'&&entry.name===imageCategory)) return res.status(400).json({error:'The selected image category is not available in the TEST gallery.'});
    if(!(await githubImageExists(imageCategory,imageName))) return res.status(400).json({error:'The selected image is not available in the TEST gallery.'});
    const apiUrl='https://api.github.com/repos/'+repository+'/contents/public/menu-image-map.json';
    const headers={Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json'};
    const existing=await fetch(apiUrl+'?ref='+encodeURIComponent(targetBranch),{headers});
    let mappings={},fileSha=null;
    if(existing.ok){
      const current=await existing.json();fileSha=current.sha;
      try{mappings=JSON.parse(Buffer.from(current.content||'','base64').toString('utf8'))||{};}catch{throw new Error('The saved menu image mapping file contains invalid JSON.');}
    }else if(existing.status!==404){throw new Error('GitHub could not read the TEST image mapping file ('+existing.status+').');}
    if(!mappings||typeof mappings!=='object'||Array.isArray(mappings)) mappings={};
    mappings[itemKey]=imageUrl;
    const payload={message:'Assign gallery photo to menu item: '+itemKey,content:Buffer.from(JSON.stringify(mappings,null,2)+'\n').toString('base64'),branch:targetBranch};
    if(fileSha)payload.sha=fileSha;
    const write=await fetch(apiUrl,{method:'PUT',headers,body:JSON.stringify(payload)});
    const result=await write.json().catch(()=>({}));
    if(!write.ok)throw new Error(result.message||('GitHub image mapping save failed ('+write.status+').'));
    res.set('Cache-Control','no-store');
    res.json({success:true,itemKey,imageUrl,commit:result.commit&&result.commit.sha,mappings});
  }catch(error){
    console.error('menu image mapping save:',error.message);
    res.status(502).json({error:error.message||'Could not save the image mapping to the TEST branch.'});
  }
});

let publicMenuImageManifestCache={at:0,images:[]};
app.get('/api/menu-images', async (req, res) => {
  try {
    const forceRefresh=req.query.refresh==='1'||Boolean(req.query.refresh);
    if(!forceRefresh&&Date.now()-publicMenuImageManifestCache.at<30000) {
      res.set('Cache-Control','no-store'); return res.json({images:publicMenuImageManifestCache.images});
    }
    const categories=await githubDirectory('public/images/All pictures');
    const folders=categories.filter(entry=>entry.type==='dir');
    const listings=await Promise.all(folders.map(async category=>({category:category.name,files:await githubDirectory('public/images/All pictures/'+category.name)})));
    const images=[];
    for(const listing of listings) for(const file of listing.files) {
      if(file.type!=='file'||!/\.(jpe?g|png|webp|gif)$/i.test(file.name)) continue;
      images.push({name:file.name,category:listing.category,url:'/images/All%20pictures/'+encodeURIComponent(listing.category)+'/'+encodeURIComponent(file.name),sha:file.sha});
    }
    publicMenuImageManifestCache={at:Date.now(),images};
    res.set('Cache-Control','no-store'); res.json({images});
  } catch (e) {
    console.error('menu image manifest:', e.message);
    res.status(503).json({ error: 'Menu images are temporarily unavailable.' });
  }
});
app.get(/^\/images\/All%20pictures\/([^/]+)\/([^/]+)$/i, async (req,res) => {
  try {
    let category,name;
    try { category=decodeURIComponent(req.params[0]); name=decodeURIComponent(req.params[1]); }
    catch { return res.status(400).end(); }
    category=safeImageCategory(category);
    if(!category||!name||name==='.'||name==='..'||name.includes('/')||name.includes('\\')||!/\.(jpe?g|png|webp|gif)$/i.test(name)) return res.status(400).end();
    const {token,repository,branch}=testGitHubConfig();
    const relativePath='public/images/All pictures/'+category+'/'+name;
    const encodedPath=relativePath.split('/').map(encodeURIComponent).join('/');
    const upstream=await fetch('https://api.github.com/repos/'+repository+'/contents/'+encodedPath+'?ref='+encodeURIComponent(branch),{
      headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github.raw','X-GitHub-Api-Version':'2022-11-28'}
    });
    if(!upstream.ok) return res.status(upstream.status===404?404:502).end();
    const bytes=Buffer.from(await upstream.arrayBuffer());
    const ext=path.extname(name).toLowerCase();
    const mime={'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp','.gif':'image/gif'}[ext];
    res.set('Content-Type',mime);
    res.set('Content-Length',String(bytes.length));
    res.set('Cache-Control','no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('X-Content-Type-Options','nosniff');
    res.end(bytes);
  } catch(e) {
    console.error('GitHub image delivery:',e.message);
    if(!res.headersSent) res.status(502).end();
  }
});
app.get('/order-confirmation.html', (_req,res) => res.sendFile(path.join(__dirname,'public','order-confirmation.html')));
app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  setHeaders(res, filePath) {
    if (/\.(jpe?g|png|webp|gif|svg)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  }
}));
app.get('*', (req,res) => res.sendFile(path.join(__dirname,'public','index.html')));
app.use((err,_req,res,_next) => { console.error(err); res.status(500).json({ error: 'Unexpected server error.' }); });
app.listen(PORT, '0.0.0.0', () => console.log(`Minerva Cafe checkout listening on ${PORT}`));