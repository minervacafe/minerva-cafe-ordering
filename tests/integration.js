/* Integration tests run against a disposable PostgreSQL database and a local Minerva server. */
'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Pool } = require('pg');

const port = Number(process.env.TEST_PORT || 18765);
const base = `http://127.0.0.1:${port}`;
const priceCatalog = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'menu-price-catalog.json'), 'utf8'));
const visibilityCatalog = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'menu-visibility-catalog.json'), 'utf8'));
const firstPriceRecord = priceCatalog.items[0];
const itemName = firstPriceRecord.name;
const itemPrice = Number(firstPriceRecord.fields[0].default);
const itemPriceKey = firstPriceRecord.id;
const ownerEmail = 'integration-owner@example.test';
const ownerPassword = 'Integration-Owner-Password-2026!';
let server;
let githubMockServer;
let testPool;
const githubMockFiles = new Map();
let ownerCookie = '';
let staffCookie = '';
let createdOrderId = '';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function request(route, options = {}, cookie = '') {
  const headers = { ...(options.headers || {}) };
  if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  return fetch(base + route, { ...options, headers });
}
async function json(response) { return response.json(); }
async function renderConfirmation(receipt) {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'order-confirmation.html'), 'utf8');
  const match = html.match(/<script>([\s\S]*?)<\/script>/i);
  assert.ok(match, 'confirmation page should contain its receipt renderer');
  const nodes = new Map();
  const makeNode = () => ({
    textContent: '', children: [], className: '',
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; }
  });
  const document = {
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, makeNode()); return nodes.get(id); },
    createElement() { return makeNode(); }
  };
  const session = new Map(), local = new Map();
  const context = {
    document, URLSearchParams, window: { location: { search: '?order=' + encodeURIComponent(receipt.orderId) } },
    fetch: async () => ({ ok: true, json: async () => receipt }),
    localStorage: { setItem: (k,v) => local.set(k,v) },
    sessionStorage: { setItem: (k,v) => session.set(k,v), removeItem: k => session.delete(k) },
    setInterval: () => 1, clearInterval: () => {}, console
  };
  vm.runInNewContext(match[1], context, { timeout: 1000 });
  await new Promise(resolve => setImmediate(resolve));
  return { nodes, session, local };
}
async function login(email, password) {
  const response = await request('/api/admin/login', { method: 'POST', body: JSON.stringify({ email, password }) });
  assert.equal(response.status, 200, 'admin login should succeed');
  const cookie = response.headers.get('set-cookie') || '';
  assert.match(cookie, /minerva_admin=/, 'login should issue the admin session cookie');
  return cookie.split(';')[0];
}
function startGitHubMock() {
  const categoryFolders = visibilityCatalog.categories.map(category => ({ name: category.label, type: 'dir' }));
  githubMockServer = http.createServer(async (req, res) => {
    const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    const prefix = '/repos/minervacafe/minerva-cafe-ordering/contents/';
    if (!pathname.startsWith(prefix)) return send(404, { message: 'Not found' });
    const relativePath = pathname.slice(prefix.length);
    if (req.method === 'GET' && relativePath === 'public/images/All pictures') return send(200, categoryFolders);
    if (req.method === 'GET' && visibilityCatalog.categories.some(category => relativePath === 'public/images/All pictures/' + category.label)) return send(200, []);
    if (req.method === 'GET') {
      const saved = githubMockFiles.get(relativePath);
      return saved ? send(200, { name: relativePath.split('/').pop(), type: 'file', sha: saved.sha, content: saved.content, encoding: 'base64' }) : send(404, { message: 'Not found' });
    }
    if (req.method === 'PUT') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body || '{}');
      const sha = 'integration-sha-' + Buffer.from(relativePath).toString('hex').slice(0, 24);
      githubMockFiles.set(relativePath, { sha, content: payload.content });
      return send(200, { content: { name: relativePath.split('/').pop(), sha }, commit: { sha: 'integration-commit-' + sha } });
    }
    return send(405, { message: 'Method not allowed' });
  });
  return new Promise(resolve => githubMockServer.listen(18766, '127.0.0.1', resolve));
}
async function run() {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL must point to the disposable test database');
  await startGitHubMock();
  server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: 'test',
      GITHUB_TOKEN: 'integration-test-github-token',
      GITHUB_API_BASE_URL: 'http://127.0.0.1:18766',
      RAZORPAY_KEY_ID: 'rzp_test_integration_key',
      RAZORPAY_KEY_SECRET: 'integration-test-secret',
      SESSION_SECRET: 'integration-test-session-secret-at-least-32-characters',
      OWNER_ADMIN_EMAIL: ownerEmail,
      OWNER_ADMIN_PASSWORD: ownerPassword
    },
    stdio: 'inherit'
  });
  let ready = false;
  for (let i = 0; i < 60; i++) {
    if (server.exitCode !== null) throw new Error('Server exited before becoming ready');
    try {
      const response = await request('/api/health');
      if (response.ok) { ready = true; break; }
    } catch {}
    await sleep(1000);
  }
  assert.ok(ready, 'server should become healthy with PostgreSQL connected');

  let response = await request('/api/health');
  let body = await json(response);
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.database, 'connected');
  assert.equal(body.paymentMode, 'test');

  testPool = new Pool({ connectionString: process.env.DATABASE_URL });
  const customerEmail = 'integration-customer@example.test';
  const customerPassword = 'Integration-Customer-Password-2026!';
  response = await request('/api/customer/register', {
    method: 'POST',
    body: JSON.stringify({ name: 'Integration Customer', phone: '9876543210', email: customerEmail, password: customerPassword })
  });
  assert.equal(response.status, 201, 'customer registration should create a PostgreSQL account');
  body = await json(response);
  assert.equal(body.customer.email, customerEmail);
  assert.ok(body.customer.id, 'registered customer should receive an account ID');
  assert.equal(Object.hasOwn(body.customer, 'password_hash'), false, 'customer API must not expose password hashes');
  const customerCookie = (response.headers.get('set-cookie') || '').split(';')[0];
  assert.match(customerCookie, /minerva_customer=/, 'customer registration should create a persistent session');
  const storedCustomer = await testPool.query('SELECT name,email,phone,password_hash,active FROM customer_accounts WHERE email=$1', [customerEmail]);
  assert.equal(storedCustomer.rowCount, 1, 'customer details should be persisted in PostgreSQL');
  assert.notEqual(storedCustomer.rows[0].password_hash, customerPassword, 'customer passwords must never be stored in plaintext');
  assert.match(storedCustomer.rows[0].password_hash, /^\$2[aby]\$/, 'customer password should be bcrypt hashed');
  response = await request('/api/customer/me', {}, customerCookie);
  assert.equal(response.status, 200, 'customer session should survive across requests');
  body = await json(response);
  assert.equal(body.customer.email, customerEmail);
  response = await request('/api/customer/orders', {}, customerCookie);
  assert.equal(response.status, 200, 'signed-in customer should be able to view their own orders');
  assert.deepEqual(await json(response), [], 'new customer should initially have no orders');
  response = await request('/api/customer/logout', { method: 'POST', body: '{}' }, customerCookie);
  assert.equal(response.status, 200, 'customer logout should succeed');
  response = await request('/api/customer/me', {}, customerCookie);
  assert.equal(response.status, 200, 'logged-out customer should receive an anonymous account state');
  assert.equal((await json(response)).customer, null);
  response = await request('/api/customer/login', {
    method: 'POST', body: JSON.stringify({ email: customerEmail, password: customerPassword })
  });
  assert.equal(response.status, 200, 'customer login should authenticate the stored password hash');
  const customerLoginCookie = (response.headers.get('set-cookie') || '').split(';')[0];
  assert.match(customerLoginCookie, /minerva_customer=/);
  response = await request('/api/customer/login', {
    method: 'POST', body: JSON.stringify({ email: customerEmail, password: 'incorrect-password' })
  });
  assert.equal(response.status, 401, 'customer login should reject an incorrect password');
  response = await request('/api/customer/register', {
    method: 'POST',
    body: JSON.stringify({ name: 'Duplicate Customer', phone: '9876543210', email: customerEmail, password: customerPassword })
  });
  assert.equal(response.status, 409, 'duplicate customer email should be rejected');
  response = await request('/api/customer/reset-password', {
    method: 'POST', body: JSON.stringify({ token: 'invalid', password: customerPassword })
  });
  assert.equal(response.status, 400, 'invalid customer reset tokens should be rejected');

  for (const route of ['/', '/admin.html', '/order-confirmation.html', '/verifying-payment.html']) {
    response = await request(route);
    assert.equal(response.status, 200, route + ' should be served');
    assert.match(response.headers.get('content-type') || '', /text\/html/);
  }

  for (const route of ['/api/menu-visibility/public', '/api/menu-prices/public', '/api/menu-item-descriptions/public']) {
    response = await request(route);
    assert.equal(response.status, 200, route + ' should return public menu data');
    body = await json(response);
    assert.ok(body && typeof body === 'object');
  }

  response = await request('/api/checkout', { method: 'POST', body: JSON.stringify({}) });
  assert.equal(response.status, 400, 'empty checkout must be rejected');

  const pickupOrder = {
    customer: { name: 'Integration Test', phone: '9876543210', email: 'integration@example.test' },
    orderType: 'pickup',
    paymentMethod: 'pickup',
    items: [{ name: itemName, price: itemPrice, priceKey: itemPriceKey, quantity: 1 }]
  };
  response = await request('/api/checkout', { method: 'POST', body: JSON.stringify(pickupOrder) });
  assert.equal(response.status, 200, 'valid pickup checkout should create an order');
  body = await json(response);
  assert.match(body.orderId, /^MVC-[0-9a-f-]{36}$/i);
  assert.equal(body.paymentMethod, 'pickup');
  const pickupId = body.orderId;

  response = await request('/api/orders/' + pickupId + '/receipt');
  assert.equal(response.status, 200, 'new order receipt should be readable');
  body = await json(response);
  assert.equal(body.orderId, pickupId);
  assert.equal(body.status, 'awaiting_payment');
  assert.equal(body.paymentMethod, 'pickup');
  assert.equal(body.total, itemPrice);
  assert.equal(body.paymentStatus, 'Payment due at pickup');
  let pickupConfirmation = await renderConfirmation({
    orderId: pickupId, status: 'awaiting_payment', paymentMethod: 'pickup',
    paymentStatus: body.paymentStatus, orderType: 'pickup', fulfillmentStatus: 'order_received',
    total: itemPrice, items: [{ name: itemName, quantity: 1, price: itemPrice }]
  });
  assert.equal(pickupConfirmation.nodes.get('payment-status').textContent, 'Payment due at pickup');
  assert.match(pickupConfirmation.nodes.get('intro').textContent, /due at pickup/);
  assert.equal(pickupConfirmation.local.get('minervaCafeCart'), '[]',
    'confirmation page must clear the persisted cart');
  assert.ok(pickupConfirmation.session.has('minervaLastOrderConfirmation'),
    'confirmation page must save the receipt snapshot');

  const paidConfirmation = await renderConfirmation({
    orderId: pickupId, status: 'paid', paymentMethod: 'razorpay',
    paymentDetails: { method: 'card', card: { network: 'Visa', type: 'credit' } },
    paymentStatus: 'Payment successful — captured and verified',
    orderType: 'pickup', fulfillmentStatus: 'order_received', total: itemPrice, items: []
  });
  assert.equal(paidConfirmation.nodes.get('payment-status').textContent, 'Payment received');
  assert.equal(paidConfirmation.nodes.get('payment-type').textContent, 'Card – Visa credit');
  assert.match(paidConfirmation.nodes.get('intro').textContent, /payment has been verified/);

  response = await request('/api/orders/not-an-order/receipt');
  assert.equal(response.status, 400, 'malformed receipt IDs must be rejected');
  response = await request('/api/payment/verify', { method: 'POST', body: JSON.stringify({}) });
  assert.equal(response.status, 400, 'payment verification must reject missing fields');

  // Payment-method and order-type combinations must be rejected before order creation.
  response = await request('/api/checkout', { method: 'POST', body: JSON.stringify({
    ...pickupOrder, paymentMethod: 'cod'
  }) });
  assert.equal(response.status, 400, 'COD must not be available for pickup orders');
  response = await request('/api/checkout', { method: 'POST', body: JSON.stringify({
    ...pickupOrder, paymentMethod: 'not-a-payment-method'
  }) });
  assert.equal(response.status, 400, 'unknown payment methods must be rejected');
  response = await request('/api/checkout', { method: 'POST', body: JSON.stringify({
    ...pickupOrder, customer: { ...pickupOrder.customer, email: 'not-an-email' }
  }) });
  assert.equal(response.status, 400, 'invalid customer email must be rejected');

  // A bad Razorpay signature must never mark an order as paid or call Razorpay.
  const { Client: PaymentTestClient } = require('pg');
  const paymentTestDb = new PaymentTestClient({ connectionString: process.env.DATABASE_URL });
  await paymentTestDb.connect();
  try {
    await paymentTestDb.query(
      "UPDATE cafe_orders SET status='payment_pending',payment_method='razorpay',razorpay_order_id='order_test_signature_guard' WHERE order_id=$1",
      [pickupId]
    );
    response = await request('/api/payment/verify', { method: 'POST', body: JSON.stringify({
      orderId: pickupId, razorpay_order_id: 'order_test_signature_guard',
      razorpay_payment_id: 'pay_test_unverified', razorpay_signature: 'invalid-signature'
    }) });
    assert.equal(response.status, 400, 'invalid Razorpay signatures must be rejected');
    body = await json(response);
    assert.match(body.error, /signature verification failed/i);
    const unchanged = await paymentTestDb.query('SELECT status FROM cafe_orders WHERE order_id=$1', [pickupId]);
    assert.equal(unchanged.rows[0].status, 'payment_pending', 'invalid signature must not mark the order paid');
  } finally {
    await paymentTestDb.end();
  }

  response = await request('/api/admin/me');
  assert.equal(response.status, 401, 'admin session endpoint must reject anonymous users');
  response = await request('/api/admin/orders');
  assert.equal(response.status, 401, 'orders endpoint must reject anonymous users');

  ownerCookie = await login(ownerEmail, ownerPassword);
  response = await request('/api/admin/settings', {}, ownerCookie);
  assert.equal(response.status, 200, 'owner should load settings');
  body = await json(response);
  assert.equal(body.closingTime, '20:00');
  assert.equal(body.paidLeaveAllowance, 2);

  response = await request('/api/admin/settings', { method: 'PUT', body: JSON.stringify({ closingTime: '25:99', paidLeaveAllowance: 99 }) }, ownerCookie);
  assert.equal(response.status, 400, 'invalid admin settings must be rejected');

  // Owner-only menu price editing validates every size and persists to the TEST database.
  response = await request('/api/admin/menu-prices', {}, ownerCookie);
  assert.equal(response.status, 200, 'owner should load the menu price catalog');
  body = await json(response);
  assert.ok(body.catalog.length > 0, 'menu price catalog should contain editable items');
  const firstPriceItem = body.catalog.find(item => item.category === 'ice creams' && Number(item.index) <= 34 && item.fields.length > 1);
  assert.ok(firstPriceItem, 'menu price catalog should expose editable multi-size Ice Cream entries');
  const originalFields = firstPriceItem.fields.map(field => ({ label: field.label }));
  const originalPrice = body.prices[firstPriceItem.id] || firstPriceItem.fields.map(field => field.default);
  const updatedFields = originalFields.map((field, index) => ({ label: index === 0 ? 'Test 100 ml' : field.label }));
  const updatedPrice = originalPrice.map((value, index) => index === 0 ? Number(value) + 1.25 : value);
  response = await request('/api/admin/menu-prices/' + encodeURIComponent(firstPriceItem.id), {
    method: 'PUT', body: JSON.stringify({ fields: updatedFields, prices: updatedPrice })
  }, ownerCookie);
  assert.equal(response.status, 200, 'owner should save editable Ice Cream size labels and prices');
  body = await json(response);
  assert.deepEqual(body.prices, updatedPrice, 'menu price API should confirm the saved values');
  assert.deepEqual(body.fields.map(field => field.label), updatedFields.map(field => field.label), 'menu price API should confirm saved size labels');
  response = await request('/api/admin/menu-prices', {}, ownerCookie);
  body = await json(response);
  assert.deepEqual(body.prices[firstPriceItem.id], updatedPrice, 'saved menu prices should persist after reload');
  assert.deepEqual(body.catalog.find(item => item.id === firstPriceItem.id).fields.map(field => field.label), updatedFields.map(field => field.label), 'saved size labels should persist after reload');
  response = await request('/api/menu-prices/public');
  body = await json(response);
  assert.deepEqual(body.catalog.find(item => item.id === firstPriceItem.id).fields.map(field => field.label), updatedFields.map(field => field.label), 'customer menu should receive the saved size labels');
  response = await request('/api/admin/menu-prices/' + encodeURIComponent(firstPriceItem.id), {
    method: 'PUT', body: JSON.stringify({ fields: updatedFields, prices: updatedPrice.map((value, index) => index === 0 ? 0 : value) })
  }, ownerCookie);
  assert.equal(response.status, 400, 'zero or negative menu prices must be rejected');
  response = await request('/api/admin/menu-prices/not-a-menu-item', {
    method: 'PUT', body: JSON.stringify({ fields: [{ label: 'Price' }], prices: [100] })
  }, ownerCookie);
  assert.equal(response.status, 400, 'unknown menu price records must be rejected');
  response = await request('/api/admin/menu-prices', {}, ownerCookie);
  body = await json(response);
  const fixedPriceItem = body.catalog.find(item => item.category !== 'ice creams' && item.category !== 'desserts');
  assert.ok(fixedPriceItem, 'catalog should include fixed-price entries outside Ice Cream and the configured Cake entries');
  response = await request('/api/admin/menu-prices/' + encodeURIComponent(fixedPriceItem.id), {
    method: 'PUT', body: JSON.stringify({ fields: [{ label: 'Regular' }, { label: 'Large' }], prices: [100, 150] })
  }, ownerCookie);
  assert.equal(response.status, 400, 'multiple sizes must be rejected for categories outside the configured Ice Cream and Cake entries');
  await request('/api/admin/menu-prices/' + encodeURIComponent(firstPriceItem.id), {
    method: 'PUT', body: JSON.stringify({ fields: originalFields, prices: originalPrice })
  }, ownerCookie);

  // Owner menu controls persist availability and item descriptions to public APIs.
  response = await request('/api/admin/menu-visibility', {}, ownerCookie);
  assert.equal(response.status, 200, 'owner should load the menu visibility catalog');
  body = await json(response);
  const firstMenuCategory = body.catalog.categories[0];
  const iceCreamMenuCategory = body.catalog.categories.find(category => category.slug === 'ice creams');
  assert.ok(iceCreamMenuCategory, 'menu visibility catalog should include Ice Cream');
  const firstMenuItem = firstMenuCategory.items[0];
  const visibilityUpdate = {
    categories: { [firstMenuCategory.slug]: false },
    items: { [firstMenuItem.key]: false },
    descriptions: { [firstMenuItem.key]: 'Integration test description' },
    names: {}
  };
  response = await request('/api/admin/menu-visibility', {
    method: 'PUT', body: JSON.stringify(visibilityUpdate)
  }, ownerCookie);
  assert.equal(response.status, 200, 'owner should save menu availability and descriptions');
  response = await request('/api/menu-visibility/public');
  assert.equal(response.status, 200);
  body = await json(response);
  assert.equal(body.categories[firstMenuCategory.slug], false, 'public menu should reflect hidden category');
  assert.equal(body.items[firstMenuItem.key], false, 'public menu should reflect hidden item');
  response = await request('/api/menu-item-descriptions/public');
  assert.equal(response.status, 200);
  body = await json(response);
  assert.equal(body.descriptions[firstMenuItem.key], 'Integration test description', 'public menu should expose updated description');
  response = await request('/api/admin/menu-visibility', {
    method: 'PUT', body: JSON.stringify({ categories: { unknown: false }, items: {}, descriptions: {}, names: {} })
  }, ownerCookie);
  assert.equal(response.status, 400, 'unknown menu category keys must be rejected');
  response = await request('/api/admin/menu-visibility', {
    method: 'PUT',
    body: JSON.stringify({
      categories: { [firstMenuCategory.slug]: true },
      items: { [firstMenuItem.key]: true },
      descriptions: { [firstMenuItem.key]: 'Integration test description' },
      names: {}
    })
  }, ownerCookie);
  assert.equal(response.status, 200, 'owner should be able to restore menu availability');

  response = await request('/api/admin/staff', {
    method: 'POST',
    body: JSON.stringify({ email: 'integration-staff@example.test', password: 'Integration-Staff-Password-2026!' })
  }, ownerCookie);
  assert.equal(response.status, 201, 'owner should be able to create a staff account');
  body = await json(response);
  const staffId = body.staff.id;

  staffCookie = await login('integration-staff@example.test', 'Integration-Staff-Password-2026!');
  response = await request('/api/admin/settings', {}, staffCookie);
  assert.equal(response.status, 403, 'staff must not access owner-only settings');
  response = await request('/api/admin/staff', {}, staffCookie);
  assert.equal(response.status, 403, 'staff must not access owner-only staff management');

  response = await request('/api/admin/menu-prices', {}, staffCookie);
  assert.equal(response.status, 403, 'staff must not access owner-only menu price editing');

  // Owner-managed menu items: creation, pricing, availability, soft deletion and checkout validation.
  const addedMenuItemName = 'Integration Added Item ' + Date.now();
  response = await request('/api/admin/menu-items', {
    method: 'POST',
    body: JSON.stringify({ categorySlug: iceCreamMenuCategory.slug, name: addedMenuItemName, description: 'Temporary integration menu item', subcategory: 'Icecream no sugar added', sizes: [{ label: 'Regular', price: 123.45 }, { label: 'Large', price: 180 }], isAvailable: true })
  }, staffCookie);
  assert.equal(response.status, 403, 'staff must not create menu items');
  response = await request('/api/admin/menu-items', {
    method: 'POST',
    body: JSON.stringify({ categorySlug: iceCreamMenuCategory.slug, name: addedMenuItemName, description: 'Temporary integration menu item', subcategory: 'Icecream no sugar added', sizes: [{ label: 'Regular', price: 123.45 }, { label: 'Large', price: 180 }], isAvailable: true })
  }, ownerCookie);
  assert.equal(response.status, 201, 'owner should create a menu item');
  body = await json(response);
  const addedMenuItem = body.item;
  response = await request('/api/admin/menu-items', {
    method: 'POST',
    body: JSON.stringify({ categorySlug: firstMenuCategory.slug, name: 'Non Ice Cream Multi Size ' + Date.now(), sizes: [{ label: 'Regular', price: 100 }, { label: 'Large', price: 150 }], isAvailable: true })
  }, ownerCookie);
  assert.equal(response.status, 400, 'new menu items outside Ice Cream must not accept multiple sizes');
  assert.ok(addedMenuItem.id);
  assert.equal(addedMenuItem.name, addedMenuItemName);
  assert.equal(addedMenuItem.price, 123.45);
  assert.deepEqual(addedMenuItem.size_options, [{ label: 'Regular', price: 123.45 }, { label: 'Large', price: 180 }]);
  response = await request('/api/admin/menu-items', {}, staffCookie);
  assert.equal(response.status, 403, 'staff must not list owner-managed menu items');
  response = await request('/api/admin/menu-items', {}, ownerCookie);
  assert.equal(response.status, 200);
  body = await json(response);
  assert.ok(body.items.some(item => item.id === addedMenuItem.id), 'owner menu list should include the new item');
  response = await request('/api/menu-items/public');
  assert.equal(response.status, 200);
  body = await json(response);
  assert.ok(body.items.some(item => item.id === addedMenuItem.id), 'available added items should appear on the public menu');
  response = await request('/api/admin/images/upload', {
    method: 'POST',
    body: JSON.stringify({
      category: iceCreamMenuCategory.slug,
      itemKey: 'new:' + addedMenuItem.id,
      name: 'integration-added-item.png',
      mime: 'image/png',
      contentBase64: Buffer.from('integration image bytes').toString('base64')
    })
  }, staffCookie);
  assert.equal(response.status, 403, 'staff must not upload menu images');
  response = await request('/api/admin/images/upload', {
    method: 'POST',
    body: JSON.stringify({
      category: iceCreamMenuCategory.slug,
      itemKey: 'new:' + addedMenuItem.id,
      name: 'integration-added-item.png',
      mime: 'image/png',
      contentBase64: Buffer.from('integration image bytes').toString('base64')
    })
  }, ownerCookie);
  assert.equal(response.status, 200, 'owner should upload and map an image for the new menu item');
  body = await json(response);
  assert.equal(body.verified, true, 'GitHub image and item mapping should be read back and verified');
  response = await request('/api/admin/menu-items', {}, ownerCookie);
  body = await json(response);
  assert.match(body.items.find(item => item.id === addedMenuItem.id).image_url, /integration-added-item\.png$/, 'database item should retain the uploaded image URL');
  response = await request('/api/menu-items/public');
  body = await json(response);
  assert.match(body.items.find(item => item.id === addedMenuItem.id).image_url, /integration-added-item\.png$/, 'customer menu should expose the assigned image URL');

  // Mobile file pickers may leave the category field blank. The selected menu
  // item's own catalog/DB category must still resolve the correct TEST image folder.
  response = await request('/api/admin/images/upload', {
    method: 'POST',
    body: JSON.stringify({
      category: '',
      itemKey: 'new:' + addedMenuItem.id,
      name: 'integration-category-fallback.png',
      mime: 'image/png',
      contentBase64: Buffer.from('integration category fallback bytes').toString('base64')
    })
  }, ownerCookie);
  assert.equal(response.status, 200, 'image upload should resolve category from the selected added menu item when browser category metadata is blank');
  body = await json(response);
  assert.equal(body.verified, true, 'category fallback upload should verify GitHub image and mapping');
  assert.equal(body.itemKey, 'new:' + addedMenuItem.id, 'category fallback must retain the selected menu item');
  assert.match(body.imageUrl, /integration-category-fallback\.png$/, 'category fallback should save the selected image filename');

  response = await request('/api/admin/menu-items', {
    method: 'POST',
    body: JSON.stringify({ categorySlug: iceCreamMenuCategory.slug, name: addedMenuItemName.toUpperCase(), subcategory: 'Icecream no sugar added', sizes: [{ label: 'Regular', price: 99 }], isAvailable: true })
  }, ownerCookie);
  assert.equal(response.status, 409, 'normalized duplicate menu item names must be rejected');
  response = await request('/api/admin/menu-items', {
    method: 'POST',
    body: JSON.stringify({ categorySlug: iceCreamMenuCategory.slug, name: 'Invalid Price Item', sizes: [{ label: 'Regular', price: 0 }], isAvailable: true })
  }, ownerCookie);
  assert.equal(response.status, 400, 'zero-priced menu items must be rejected');
  response = await request('/api/admin/menu-items', {
    method: 'POST',
    body: JSON.stringify({ categorySlug: 'not-a-real-category', name: 'Invalid Category Item', sizes: [{ label: 'Regular', price: 100 }], isAvailable: true })
  }, ownerCookie);
  assert.equal(response.status, 400, 'new menu items must use an existing category');
  response = await request('/api/admin/menu-items', {
    method: 'POST',
    body: JSON.stringify({ categorySlug: iceCreamMenuCategory.slug, name: 'Duplicate Size Item', sizes: [{ label: 'Regular', price: 100 }, { label: ' regular ', price: 120 }], isAvailable: true })
  }, ownerCookie);
  assert.equal(response.status, 400, 'new menu items must reject duplicate size labels');
  response = await request('/api/admin/menu-items/not-a-real-id', {
    method: 'PUT', body: JSON.stringify({ price: 150, isAvailable: true })
  }, staffCookie);
  assert.equal(response.status, 403, 'staff must not edit added menu items');

  response = await request('/api/admin/menu-items/' + encodeURIComponent(addedMenuItem.id), {
    method: 'PUT', body: JSON.stringify({ sizes: [{ label: 'Regular', price: 145.67 }, { label: 'Large', price: 199.99 }], isAvailable: false })
  }, ownerCookie);
  assert.equal(response.status, 200, 'owner should update price and availability');
  response = await request('/api/menu-items/public');
  body = await json(response);
  assert.ok(!body.items.some(item => item.id === addedMenuItem.id), 'unavailable added items must be hidden from the public menu');
  response = await request('/api/admin/menu-items/' + encodeURIComponent(addedMenuItem.id), {
    method: 'PUT', body: JSON.stringify({ sizes: [{ label: 'Regular', price: 145.67 }, { label: 'Large', price: 199.99 }], isAvailable: true })
  }, ownerCookie);
  assert.equal(response.status, 200, 'owner should reactivate an added menu item');
  response = await request('/api/menu-items/public');
  body = await json(response);
  assert.equal(body.items.find(item => item.id === addedMenuItem.id).price, 145.67, 'public menu should show the owner-saved base price');
  assert.deepEqual(body.items.find(item => item.id === addedMenuItem.id).size_options, [{ label: 'Regular', price: 145.67 }, { label: 'Large', price: 199.99 }]);

  const addedItemCheckout = {
    customer: { name: 'Added Menu Test', phone: '9876543210' },
    orderType: 'pickup', paymentMethod: 'pickup',
    items: [{ name: addedMenuItemName + ' (Large)', price: 199.99, quantity: 1, priceKey: 'new:' + addedMenuItem.id }]
  };
  response = await request('/api/checkout', { method: 'POST', body: JSON.stringify(addedItemCheckout) });
  assert.equal(response.status, 200, 'checkout should accept a currently available owner-managed item at its saved price');
  const addedItemOrderId = (await json(response)).orderId;
  response = await request('/api/admin/menu-items/' + encodeURIComponent(addedMenuItem.id), {
    method: 'PUT', body: JSON.stringify({ sizes: [{ label: 'Regular', price: 146.67 }, { label: 'Large', price: 200.99 }], isAvailable: true })
  }, ownerCookie);
  assert.equal(response.status, 200);
  response = await request('/api/checkout', { method: 'POST', body: JSON.stringify(addedItemCheckout) });
  assert.equal(response.status, 400, 'checkout must reject a stale client price for an owner-managed item');
  const invalidSizeCheckout = { ...addedItemCheckout, items: [{ name: addedMenuItemName + ' (Family)', price: 199.99, quantity: 1, priceKey: 'new:' + addedMenuItem.id }] };
  response = await request('/api/checkout', { method: 'POST', body: JSON.stringify(invalidSizeCheckout) });
  assert.equal(response.status, 400, 'checkout must reject a size label not configured by the owner');
  response = await request('/api/admin/menu-items/' + encodeURIComponent(addedMenuItem.id), {
    method: 'DELETE'
  }, staffCookie);
  assert.equal(response.status, 403, 'staff must not delete menu items');
  response = await request('/api/admin/menu-items/' + encodeURIComponent(addedMenuItem.id), {
    method: 'DELETE'
  }, ownerCookie);
  assert.equal(response.status, 200, 'owner should soft-delete a menu item');
  body = await json(response);
  assert.equal(body.deleted, true);
  response = await request('/api/menu-items/public');
  body = await json(response);
  assert.ok(!body.items.some(item => item.id === addedMenuItem.id), 'soft-deleted items must never appear on the public menu');
  response = await request('/api/checkout', { method: 'POST', body: JSON.stringify(addedItemCheckout) });
  assert.equal(response.status, 400, 'checkout must reject a soft-deleted menu item');
  response = await request('/api/admin/menu-items/' + encodeURIComponent(addedMenuItem.id), {
    method: 'DELETE'
  }, ownerCookie);
  assert.equal(response.status, 404, 'soft deletion must not be applied twice');
  assert.ok(addedItemOrderId, 'the valid checkout order should be created before the menu item is deleted');
  response = await request('/api/orders/' + encodeURIComponent(addedItemOrderId) + '/receipt');
  assert.equal(response.status, 200, 'historical receipt must remain available after menu item deletion');
  body = await json(response);
  assert.ok(body.items.some(item => item.name === addedMenuItemName + ' (Large)'), 'historical order must retain the deleted menu item name and size');

  const deliveryOrder = {
    customer: { name: 'Private Customer', phone: '9876543210', email: 'private.customer@example.test' },
    orderType: 'delivery',
    paymentMethod: 'cod',
    address: '12 Test Street, Warangal',
    items: [{ name: itemName, price: itemPrice, priceKey: itemPriceKey, quantity: 1 }]
  };
  response = await request('/api/checkout', { method: 'POST', body: JSON.stringify(deliveryOrder) });
  assert.equal(response.status, 200, 'valid delivery checkout should create an order');
  body = await json(response);
  createdOrderId = body.orderId;

  response = await request('/api/admin/orders', {}, staffCookie);
  assert.equal(response.status, 200);
  response = await request('/api/admin/orders/' + createdOrderId + '/status', {
    method: 'PUT', body: JSON.stringify({ fulfillmentStatus: 'heading_to_restaurant' })
  }, staffCookie);
  assert.equal(response.status, 403, 'staff order access must remain view-only');
  body = await json(await request('/api/admin/orders', {}, staffCookie));
  assert.equal(body.role, 'staff');
  const staffOrder = body.orders.find(order => order.orderId === createdOrderId);
  assert.ok(staffOrder, 'staff should see the new order');
  assert.notEqual(staffOrder.customer.phone, '9876543210', 'staff phone number must be masked');
  assert.notEqual(staffOrder.customer.email, 'private.customer@example.test', 'staff email must be masked');
  assert.equal(staffOrder.deliveryAddress, 'Hidden for staff', 'staff delivery address must be hidden');

  response = await request('/api/admin/orders', {}, ownerCookie);
  assert.equal(response.status, 200);
  body = await json(response);
  assert.equal(body.role, 'owner');
  const ownerOrder = body.orders.find(order => order.orderId === createdOrderId);
  assert.equal(ownerOrder.customer.phone, '9876543210', 'owner should see full phone number');
  assert.equal(ownerOrder.customer.email, 'private.customer@example.test', 'owner should see full email');
  assert.equal(ownerOrder.deliveryAddress, '12 Test Street, Warangal', 'owner should see full delivery address');
  assert.equal(ownerOrder.paymentStatus, 'due_on_delivery', 'COD orders should show payment due on delivery');

  // Failed/cancelled payment states must take precedence over COD/pickup due labels.
  const { Client } = require('pg');
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    await db.query("UPDATE cafe_orders SET status='payment_failed' WHERE order_id=$1", [createdOrderId]);
    response = await request('/api/admin/orders', {}, ownerCookie);
    assert.equal(response.status, 200);
    body = await json(response);
    assert.equal(body.orders.find(order => order.orderId === createdOrderId).paymentStatus, 'failed',
      'failed COD payment must not be displayed as due on delivery');
    response = await request('/api/orders/' + createdOrderId + '/receipt');
    assert.equal(response.status, 200);
    body = await json(response);
    assert.equal(body.paymentStatus, 'Payment failed', 'failed COD receipt must show payment failure, not payment due');
    let confirmation = await renderConfirmation({
      orderId: createdOrderId, status: 'payment_failed', paymentMethod: 'cod',
      paymentStatus: body.paymentStatus, orderType: 'delivery', fulfillmentStatus: 'order_received',
      total: itemPrice, items: [{ name: '<script>not markup</script>', quantity: 1, price: itemPrice }]
    });
    assert.equal(confirmation.nodes.get('payment-status').textContent, 'Payment failed',
      'confirmation page must display failed COD payment accurately');
    assert.match(confirmation.nodes.get('intro').textContent, /could not be confirmed/,
      'failed COD must not be described as payable on delivery');
    assert.equal(confirmation.nodes.get('items').children[0].children[0].textContent,
      '<script>not markup</script> × 1', 'receipt item names must be rendered as text, not HTML');

    await db.query("UPDATE cafe_orders SET status='cancelled' WHERE order_id=$1", [createdOrderId]);
    response = await request('/api/admin/orders', {}, ownerCookie);
    assert.equal(response.status, 200);
    body = await json(response);
    assert.equal(body.orders.find(order => order.orderId === createdOrderId).paymentStatus, 'cancelled',
      'cancelled COD payment must not be displayed as due on delivery');
    response = await request('/api/orders/' + createdOrderId + '/receipt');
    assert.equal(response.status, 200);
    body = await json(response);
    assert.equal(body.paymentStatus, 'Payment cancelled', 'cancelled COD receipt must show cancellation, not payment due');
    confirmation = await renderConfirmation({
      orderId: createdOrderId, status: 'cancelled', paymentMethod: 'cod',
      paymentStatus: body.paymentStatus, orderType: 'delivery', fulfillmentStatus: 'order_received',
      total: itemPrice, items: []
    });
    assert.equal(confirmation.nodes.get('payment-status').textContent, 'Payment cancelled');
    assert.match(confirmation.nodes.get('intro').textContent, /payment was cancelled/);
  } finally {
    await db.end();
  }

  response = await request('/api/admin/orders/' + createdOrderId + '/status', {
    method: 'PUT', body: JSON.stringify({ fulfillmentStatus: 'out_for_delivery' })
  }, ownerCookie);
  assert.equal(response.status, 409, 'order progress must not skip required delivery stages');
  response = await request('/api/admin/orders/' + createdOrderId + '/status', {
    method: 'PUT', body: JSON.stringify({ fulfillmentStatus: 'heading_to_restaurant' })
  }, ownerCookie);
  assert.equal(response.status, 200, 'owner should advance an order by exactly one delivery stage');
  body = await json(response);
  assert.equal(body.fulfillmentStatus, 'heading_to_restaurant');
  response = await request('/api/orders/' + createdOrderId + '/receipt');
  assert.equal(response.status, 200);
  body = await json(response);
  assert.equal(body.fulfillmentStatus, 'heading_to_restaurant', 'receipt should expose the updated delivery stage');

  // Attendance is restricted to one time-in and one time-out per IST work date.
  response = await request('/api/admin/attendance/today', {}, staffCookie);
  assert.equal(response.status, 200);
  assert.equal((await json(response)).role, 'staff');
  response = await request('/api/admin/attendance/time-out', { method: 'POST' }, staffCookie);
  assert.equal(response.status, 409, 'time-out before time-in must be rejected');
  response = await request('/api/admin/attendance/time-in', { method: 'POST' }, staffCookie);
  assert.equal(response.status, 201, 'staff should be able to time in');
  response = await request('/api/admin/attendance/time-in', { method: 'POST' }, staffCookie);
  assert.equal(response.status, 409, 'duplicate time-in must be rejected');
  response = await request('/api/admin/attendance/time-out', { method: 'POST' }, staffCookie);
  assert.equal(response.status, 200, 'staff should be able to time out after time-in');
  response = await request('/api/admin/attendance/time-out', { method: 'POST' }, staffCookie);
  assert.equal(response.status, 409, 'duplicate time-out must be rejected');
  response = await request('/api/admin/attendance/today', {}, ownerCookie);
  assert.equal(response.status, 200, 'owner should see all staff attendance');
  body = await json(response);
  assert.equal(body.role, 'owner');
  const attendanceRow = body.attendance.find(person => person.email === 'integration-staff@example.test');
  assert.equal(attendanceRow.status, 'present', 'owner attendance view should show staff present');

  // Future leave requests longer than two days must be flagged for special review.
  const leaveStart = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
  const leaveEnd = new Date(Date.now() + 12 * 86400000).toISOString().slice(0, 10);
  response = await request('/api/admin/leave-requests', {
    method: 'POST', body: JSON.stringify({ startDate: leaveStart, endDate: leaveEnd, reason: 'Integration test leave' })
  }, staffCookie);
  assert.equal(response.status, 201, 'staff should be able to submit a future leave request');
  body = await json(response);
  const leaveRequestId = body.request.id;
  assert.equal(body.request.special_review, true, 'leave exceeding two days must require special review');
  response = await request('/api/admin/leave-requests', {
    method: 'POST', body: JSON.stringify({ startDate: leaveStart, endDate: leaveEnd, reason: 'Duplicate overlapping request' })
  }, staffCookie);
  assert.equal(response.status, 409, 'overlapping leave requests must be rejected');
  response = await request('/api/admin/leave-requests/' + leaveRequestId + '/review', {
    method: 'POST', body: JSON.stringify({ decision: 'approved' })
  }, staffCookie);
  assert.equal(response.status, 403, 'staff must not approve leave requests');
  response = await request('/api/admin/leave-requests/' + leaveRequestId + '/review', {
    method: 'POST', body: JSON.stringify({ decision: 'approved' })
  }, ownerCookie);
  assert.equal(response.status, 200, 'owner should approve a leave request');
  body = await json(response);
  assert.equal(body.status, 'approved');
  response = await request('/api/admin/leave-requests/' + leaveRequestId + '/review', {
    method: 'POST', body: JSON.stringify({ decision: 'rejected' })
  }, ownerCookie);
  assert.equal(response.status, 409, 'a reviewed leave request must not be reviewed twice');
  response = await request('/api/admin/leave-balances', {}, ownerCookie);
  assert.equal(response.status, 200, 'owner should see leave balances');
  body = await json(response);
  assert.equal(body.allowance, 2);
  assert.ok(body.staff.some(person => person.email === 'integration-staff@example.test'));

  response = await request('/api/admin/logout', { method: 'POST' }, staffCookie);
  assert.equal(response.status, 200, 'staff logout should succeed');
  response = await request('/api/admin/me', {}, staffCookie);
  assert.equal(response.status, 401, 'logged-out staff session must no longer be authorized');

  // Owner can deactivate staff; an inactive account must no longer authenticate.
  response = await request('/api/admin/staff/' + staffId + '/status', {
    method: 'POST', body: JSON.stringify({ active: false })
  }, ownerCookie);
  assert.equal(response.status, 200, 'owner should be able to deactivate staff');
  body = await json(response);
  assert.equal(body.staff.active, false);
  response = await request('/api/admin/login', {
    method: 'POST', body: JSON.stringify({ email: 'integration-staff@example.test', password: 'Integration-Staff-Password-2026!' })
  });
  assert.equal(response.status, 401, 'inactive staff must not be able to log in');



  console.log('Integration tests passed: PostgreSQL customer registration, login, session persistence, logout, duplicate-account rejection, password hashing and reset-token validation, health, static pages, public menu APIs, checkout validation and creation, receipt recovery, payment validation, admin authentication, owner/staff authorization, staff privacy masking, attendance and leave workflows, menu availability/description persistence, size-based menu item creation and validation, GitHub image upload/mapping/read-back verification, customer-menu image assignment, checkout price/size validation, soft deletion, and historical order retention.');
}
run().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  if (server && server.exitCode === null) server.kill('SIGTERM');
  if (testPool) await testPool.end();
  if (githubMockServer) await new Promise(resolve => githubMockServer.close(resolve));
});
