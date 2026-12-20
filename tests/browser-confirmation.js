'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'order-confirmation.html'));
const server = http.createServer((req, res) => {
  if (req.url.split('?')[0] !== '/order-confirmation.html') {
    res.writeHead(404); return res.end('Not found');
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
});

(async () => {
  await new Promise(resolve => server.listen(18766, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true });
  try {
    const cases = [
      {
        name: 'pickup due state',
        receipt: { orderId: 'MVC-browser-pickup', status: 'awaiting_payment', paymentMethod: 'pickup',
          paymentStatus: 'Payment due at pickup', orderType: 'pickup', fulfillmentStatus: 'order_delivered',
          total: 125, items: [{ name: 'Test Muffin', quantity: 2, price: 62.5 }] },
        status: 'Payment due at pickup', type: 'Pay at Pickup', intro: /due at pickup/
      },
      {
        name: 'failed COD state',
        receipt: { orderId: 'MVC-browser-failed', status: 'payment_failed', paymentMethod: 'cod',
          paymentStatus: 'Payment failed', orderType: 'delivery', fulfillmentStatus: 'order_delivered',
          total: 125, items: [] },
        status: 'Payment failed', type: 'Cash on Delivery (COD)', intro: /could not be confirmed/
      },
      {
        name: 'cancelled COD state',
        receipt: { orderId: 'MVC-browser-cancelled', status: 'cancelled', paymentMethod: 'cod',
          paymentStatus: 'Payment cancelled', orderType: 'delivery', fulfillmentStatus: 'order_delivered',
          total: 125, items: [] },
        status: 'Payment cancelled', type: 'Cash on Delivery (COD)', intro: /payment was cancelled/
      },
      {
        name: 'captured card state',
        receipt: { orderId: 'MVC-browser-paid', status: 'paid', paymentMethod: 'razorpay',
          paymentDetails: { method: 'card', card: { network: 'Visa', type: 'credit' } },
          paymentStatus: 'Payment successful — captured and verified', orderType: 'pickup',
          fulfillmentStatus: 'order_delivered', total: 125, items: [{ name: '<img src=x onerror=alert(1)>', quantity: 1, price: 125 }] },
        status: 'Payment received', type: 'Card – Visa credit', intro: /payment has been verified/
      }
    ];

    for (const testCase of cases) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      await page.addInitScript(() => localStorage.setItem('minervaCafeCart', '[{"name":"stale cart item"}]'));
      await page.route('**/api/orders/**/receipt', route => route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify(testCase.receipt)
      }));
      await page.goto('http://127.0.0.1:18766/order-confirmation.html?order=' + encodeURIComponent(testCase.receipt.orderId));
      await page.waitForFunction(() => document.querySelector('#payment-status')?.textContent);
      assert.equal(await page.locator('#payment-status').textContent(), testCase.status, testCase.name + ': payment status');
      assert.equal(await page.locator('#payment-type').textContent(), testCase.type, testCase.name + ': payment method');
      assert.match(await page.locator('#intro').textContent(), testCase.intro, testCase.name + ': customer message');
      assert.equal(await page.evaluate(() => localStorage.getItem('minervaCafeCart')), '[]', testCase.name + ': cart cleared');
      assert.ok(await page.evaluate(() => !!sessionStorage.getItem('minervaLastOrderConfirmation')),
        testCase.name + ': receipt snapshot stored');
      assert.equal(await page.locator('#items img').count(), 0, testCase.name + ': item names are not interpreted as HTML');
      if (testCase.name === 'captured card state') {
        assert.equal(await page.locator('#items .item span').textContent(), '<img src=x onerror=alert(1)> × 1');
      }
      const dimensions = await page.evaluate(() => ({
        viewport: document.documentElement.clientWidth,
        content: document.documentElement.scrollWidth
      }));
      assert.ok(dimensions.content <= dimensions.viewport, testCase.name + ': no horizontal overflow on mobile');
      await context.close();
      process.stdout.write('PASS Chromium confirmation: ' + testCase.name + '\n');
    }

    const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await desktop.route('**/api/orders/**/receipt', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ orderId: 'MVC-desktop', status: 'awaiting_payment', paymentMethod: 'pickup',
        paymentStatus: 'Payment due at pickup', orderType: 'pickup', fulfillmentStatus: 'order_delivered',
        total: 0, items: [] })
    }));
    await desktop.goto('http://127.0.0.1:18766/order-confirmation.html?order=MVC-desktop');
    await desktop.waitForFunction(() => document.querySelector('#payment-status')?.textContent);
    const desktopWidth = await desktop.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
    assert.ok(desktopWidth, 'confirmation page should not overflow at desktop width');
    process.stdout.write('PASS Chromium confirmation: desktop layout\n');
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
