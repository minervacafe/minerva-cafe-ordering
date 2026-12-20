'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const publicDir = path.resolve(__dirname, '..', 'public');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(publicDir, relative);
  if (!file.startsWith(publicDir + path.sep) && file !== path.join(publicDir, 'index.html')) {
    res.writeHead(403); return res.end('Forbidden');
  }
  fs.readFile(file, (error, data) => {
    if (error) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': mime[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
});

const razorpayStub = `
window.__razorpayInstances = [];
window.Razorpay = function(options) {
  this.options = options;
  this.handlers = {};
  this.overlay = null;
  this.closed = false;
  this.on = (name, callback) => { this.handlers[name] = callback; };
  this.open = () => {
    const overlay = document.createElement('div');
    overlay.className = 'razorpay-container';
    overlay.setAttribute('data-testid', 'mock-razorpay-overlay');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:#fff';
    const frame = document.createElement('iframe');
    frame.title = 'Mock Razorpay Checkout';
    overlay.appendChild(frame);
    document.body.appendChild(overlay);
    this.overlay = overlay;
  };
  this.close = () => {
    if (this.overlay) this.overlay.remove();
    this.closed = true;
  };
  window.__razorpayInstances.push(this);
};
`;

async function createPage(browser, mode) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addInitScript(() => {
    if (!localStorage.getItem('browserCartSeeded')) {
      localStorage.setItem('minervaCafeCart', JSON.stringify([
        { name: 'Browser Test Item', price: 100, qty: 1, priceKey: 'browser:test' }
      ]));
      localStorage.setItem('browserCartSeeded', 'yes');
    }
    window.addEventListener('beforeunload', () => {
      const modal = document.getElementById('minerva-checkout-modal');
      const overlay = document.querySelector('.razorpay-container');
      const cart = document.getElementById('minerva-cart-panel');
      const bar = document.getElementById('minerva-view-cart-bar');
      sessionStorage.setItem('browserCheckoutCleanup', JSON.stringify({
        checkoutHidden: !modal || modal.hidden || getComputedStyle(modal).display === 'none',
        razorpayOverlayPresent: !!overlay,
        cartPanelHidden: !cart || cart.hidden,
        cartBarHidden: !bar || bar.hidden || getComputedStyle(bar).display === 'none'
      }));
    });
  });
  const page = await context.newPage();
  await page.route('https://checkout.razorpay.com/v1/checkout.js', route =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: razorpayStub }));
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), pathname = url.pathname;
    if (pathname === '/api/checkout') {
      const payload = request.postDataJSON();
      if (payload.paymentMethod === 'razorpay') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
          orderId: 'MVC-browser-razorpay', paymentMethod: 'razorpay', keyId: 'rzp_test_browser',
          amount: 10000, currency: 'INR', razorpayOrderId: 'order_browser_test'
        }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        orderId: 'MVC-browser-pickup', paymentMethod: 'pickup'
      }) });
    }
    if (pathname === '/api/payment/verify') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        verified: true, orderId: 'MVC-browser-razorpay', status: 'paid',
        paymentDetails: { method: 'upi' }
      }) });
    }
    if (/^\/api\/orders\/[^/]+\/receipt$/.test(pathname)) {
      const isPaid = pathname.includes('MVC-browser-razorpay');
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        orderId: isPaid ? 'MVC-browser-razorpay' : 'MVC-browser-pickup',
        status: isPaid ? 'paid' : 'awaiting_payment',
        paymentMethod: isPaid ? 'razorpay' : 'pickup',
        paymentDetails: isPaid ? { method: 'upi' } : {},
        paymentStatus: isPaid ? 'Payment successful — captured and verified' : 'Payment due at pickup',
        orderType: 'pickup', fulfillmentStatus: 'order_delivered', total: 100,
        items: [{ name: 'Browser Test Item', price: 100, quantity: 1 }]
      }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
  });
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith('http://127.0.0.1:18767/')) return route.continue();
    if (url === 'https://checkout.razorpay.com/v1/checkout.js') return route.continue();
    return route.abort();
  });
  await page.goto('http://127.0.0.1:18767/');
  await page.waitForFunction(() => !!document.querySelector('#minerva-cart-checkout'));
  await page.evaluate(() => localStorage.setItem('minervaCafeCart', JSON.stringify([
    { name: 'Browser Test Item', price: 100, qty: 1, priceKey: 'browser:test' }
  ])));
  await page.reload();
  await page.waitForFunction(() => document.getElementById('minerva-cart-count')?.textContent === '1');
  const cartState = await page.evaluate(() => ({
    saved: localStorage.getItem('minervaCafeCart'),
    count: document.getElementById('minerva-cart-count')?.textContent
  }));
  assert.equal(cartState.count, '1', 'browser fixture cart should be restored before checkout');
  await page.evaluate(() => document.getElementById('minerva-cart-checkout').click());
  await page.locator('#minerva-checkout-modal').waitFor({ state: 'visible' });
  await page.locator('#mc-checkout-form [name="name"]').fill('Browser Test');
  await page.locator('#mc-checkout-form [name="phone"]').fill('9876543210');
  return { context, page };
}

(async () => {
  await new Promise(resolve => server.listen(18767, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true });
  try {
    // Razorpay dismissal must remove its injected overlay and close the Minerva modal.
    {
      const { context, page } = await createPage(browser);
      await page.locator('#mc-checkout-form').evaluate(form => form.requestSubmit());
      await page.locator('.razorpay-container').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#minerva-checkout-modal').evaluate(el => el.style.background), 'transparent');
      await page.evaluate(() => window.__razorpayInstances.at(-1).options.modal.ondismiss());
      assert.equal(await page.locator('.razorpay-container').count(), 0);
      assert.equal(await page.locator('#minerva-checkout-modal').evaluate(el => el.hidden), true);
      assert.equal(await page.locator('#minerva-checkout-modal').evaluate(el => el.style.background), 'rgba(23, 15, 11, 0.78)');
      await context.close();
      process.stdout.write('PASS Chromium checkout: Razorpay dismissal cleanup\n');
    }

    // A payment failure removes Razorpay's layer but leaves Minerva checkout available for support messaging.
    {
      const { context, page } = await createPage(browser);
      await page.locator('#mc-checkout-form').evaluate(form => form.requestSubmit());
      await page.locator('.razorpay-container').waitFor({ state: 'visible' });
      await page.evaluate(() => window.__razorpayInstances.at(-1).handlers['payment.failed']({
        error: { description: 'Mock payment failed', reason: 'insufficient_funds' }
      }));
      assert.equal(await page.locator('.razorpay-container').count(), 0);
      assert.equal(await page.locator('#minerva-checkout-modal').evaluate(el => el.hidden), false);
      assert.equal(await page.locator('#minerva-checkout-modal').evaluate(el => el.style.background), 'rgba(23, 15, 11, 0.78)');
      assert.match(await page.locator('#mc-checkout-message').textContent(), /Mock payment failed/);
      assert.equal(await page.locator('#mc-pay-button').isDisabled(), false);
      await context.close();
      process.stdout.write('PASS Chromium checkout: payment failure cleanup\n');
    }

    // Successful Razorpay callback closes both layers, clears the cart, verifies, then reaches confirmation.
    {
      const { context, page } = await createPage(browser);
      await page.locator('#mc-checkout-form').evaluate(form => form.requestSubmit());
      await page.locator('.razorpay-container').waitFor({ state: 'visible' });
      await page.evaluate(() => window.__razorpayInstances.at(-1).options.handler({
        razorpay_order_id: 'order_browser_test',
        razorpay_payment_id: 'pay_browser_test',
        razorpay_signature: 'browser-test-signature'
      }));
      await page.waitForURL(url => url.pathname === '/order-confirmation.html' && url.searchParams.get('order') === 'MVC-browser-razorpay');
      assert.equal(await page.locator('#payment-status').textContent(), 'Payment received');
      const cleanup = await page.evaluate(() => JSON.parse(sessionStorage.getItem('browserCheckoutCleanup') || 'null'));
      assert.ok(cleanup, 'navigation should capture checkout cleanup state');
      assert.equal(cleanup.checkoutHidden, true, 'Minerva checkout modal must be closed before navigation');
      assert.equal(cleanup.razorpayOverlayPresent, false, 'Razorpay overlay must be removed before navigation');
      assert.equal(cleanup.cartPanelHidden, true, 'cart panel must be closed before navigation');
      assert.equal(await page.evaluate(() => localStorage.getItem('minervaCafeCart')), '[]');
      await context.close();
      process.stdout.write('PASS Chromium checkout: successful payment overlay and modal cleanup\n');
    }
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
