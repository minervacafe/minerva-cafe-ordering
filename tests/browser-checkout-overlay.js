'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const {chromium}=require('playwright');

const publicDir=path.resolve(__dirname,'..','public');
const sourceIndexHtml=fs.readFileSync(path.join(publicDir,'index.html'),'utf8');
const checkoutMarker="(()=>{\n const toggle=document.getElementById('minerva-cart-toggle')";
const checkoutMarkerIndex=sourceIndexHtml.indexOf(checkoutMarker);
if(checkoutMarkerIndex<0)throw new Error('Could not locate the real checkout script in public/index.html');
const checkoutScriptStart=sourceIndexHtml.lastIndexOf('<script>',checkoutMarkerIndex);
const checkoutScriptEnd=sourceIndexHtml.indexOf('</script>',checkoutMarkerIndex);
if(checkoutScriptStart<0||checkoutScriptEnd<0)throw new Error('Could not extract the real checkout script from public/index.html');
const checkoutScript=sourceIndexHtml.slice(checkoutScriptStart+8,checkoutScriptEnd);
const checkoutScriptBlock=sourceIndexHtml.slice(checkoutScriptStart,checkoutScriptEnd+9);
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.woff2':'font/woff2'};
const server=http.createServer((req,res)=>{
 const pathname=decodeURIComponent(new URL(req.url,'http://127.0.0.1').pathname);
 const relative=pathname==='/'?'index.html':pathname.replace(/^\/+/, '');
 const file=path.resolve(publicDir,relative);
 if(file!==publicDir&&!file.startsWith(publicDir+path.sep)){res.writeHead(403);return res.end('Forbidden')}
 fs.readFile(file,(error,data)=>{
  if(error){res.writeHead(404);return res.end('Not found')}
  res.writeHead(200,{'content-type':mime[path.extname(file).toLowerCase()]||'application/octet-stream'});
  if(path.basename(file)==='index.html'){
   let pageHtml=data.toString('utf8');
   // Serve the actual page markup without unrelated inline scripts; the real checkout IIFE is injected below.
   pageHtml=pageHtml.replace(/<script[\\s\\S]*?<\\/script>/gi,'');
   return res.end(pageHtml);
  }
  res.end(data);
 });
});
const razorpayStub=`
window.__razorpayInstances=[];
window.Razorpay=function(options){
 this.options=options;this.handlers={};this.overlay=null;this.closed=false;
 this.on=(name,callback)=>{this.handlers[name]=callback};
 this.open=()=>{
  const node=document.createElement('div');node.className='razorpay-container';
  node.setAttribute('data-testid','mock-razorpay-overlay');
  node.style.cssText='position:fixed;inset:0;z-index:2147483000;background:#fff';
  const frame=document.createElement('iframe');frame.title='Mock Razorpay Checkout';node.appendChild(frame);
  document.body.appendChild(node);this.overlay=node;
 };
 this.close=()=>{if(this.overlay)this.overlay.remove();this.closed=true};
 window.__razorpayInstances.push(this);
};
`;
async function createPage(browser){
 const context=await browser.newContext({viewport:{width:390,height:844}});
 await context.addInitScript(()=>{
  window.addEventListener('beforeunload',()=>{
   const modal=document.getElementById('minerva-checkout-modal');
   const overlay=document.querySelector('.razorpay-container');
   const cart=document.getElementById('minerva-cart-panel');
   const bar=document.getElementById('minerva-view-cart-bar');
   try{sessionStorage.setItem('browserCheckoutCleanup',JSON.stringify({
    checkoutHidden:!modal||modal.hidden||getComputedStyle(modal).display==='none',
    razorpayOverlayPresent:!!overlay,cartPanelHidden:!cart||cart.hidden,
    cartBarHidden:!bar||bar.hidden||getComputedStyle(bar).display==='none'
   }));}catch(error){}
  });
 });
 const page=await context.newPage();
 page.on('pageerror',error=>console.error('Checkout page script error:',error.stack||error.message));
 page.on('requestfailed',request=>console.error('Checkout page request failed:',request.url(),request.failure()?.errorText));
 page.on('console',message=>{if(message.type()==='error')console.error('Checkout page console error:',message.text())});
 // Keep the page offline except for its own static files and the mocked payment/API endpoints.
 await page.route('**/*',route=>{
  const url=route.request().url();
  if(url.startsWith('http://127.0.0.1:18768/'))return route.continue();
  if(url.startsWith('https://checkout.razorpay.com/'))return route.fulfill({status:200,contentType:'application/javascript',body:razorpayStub});
  return route.abort();
 });
 await page.route('**/api/menu-items/public',route=>route.fulfill({
  status:200,contentType:'application/json',
  body:JSON.stringify({items:[{id:'browser-added-item',category_slug:'breakfast',name:'Browser Test Item',description:'Browser checkout fixture',price:100,image_url:null}]})
 }));
 await page.route('**/api/checkout',route=>route.fulfill({
  status:200,contentType:'application/json',
  body:JSON.stringify({orderId:'MVC-browser-razorpay',paymentMethod:'razorpay',keyId:'rzp_test_browser',amount:10000,currency:'INR',razorpayOrderId:'order_browser_test'})
 }));
 await page.route('**/api/payment/verify',route=>route.fulfill({
  status:200,contentType:'application/json',
  body:JSON.stringify({verified:true,orderId:'MVC-browser-razorpay',status:'paid',paymentDetails:{method:'upi'}})
 }));
 await page.route('**/api/orders/**/receipt',route=>route.fulfill({
  status:200,contentType:'application/json',
  body:JSON.stringify({orderId:'MVC-browser-razorpay',status:'paid',paymentMethod:'razorpay',paymentDetails:{method:'upi'},paymentStatus:'Payment successful — captured and verified',orderType:'pickup',fulfillmentStatus:'order_received',total:100,items:[{name:'Browser Test Item',quantity:1,price:100}]})
 }));
 await page.goto('http://127.0.0.1:18768/');
 await page.waitForLoadState('load');
 await page.waitForFunction(()=>!!document.querySelector('#minerva-cart-checkout'));
 await page.waitForFunction(()=>!!document.getElementById('ic-size-cancel'));
 await page.addScriptTag({content:razorpayStub});
 await page.addScriptTag({content:checkoutScript+'\nwindow.__checkoutTestDebug={rows:document.querySelectorAll(\'.item-price-row\').length,addButtons:document.querySelectorAll(\'.mc-add\').length,pricedAddButtons:document.querySelectorAll(\'.mc-add[data-item-price]\').length,razorpay:typeof window.Razorpay};'});
 await page.waitForTimeout(500);
 const checkoutDebug=await page.evaluate(()=>window.__checkoutTestDebug);
 console.log('Checkout script DOM result:',JSON.stringify(checkoutDebug));
 await page.waitForFunction(()=>!!document.querySelector('.mc-add[data-item-price]'));
 const addedItem=await page.evaluate(()=>{
  const button=document.querySelector('.mc-add[data-item-price]');
  if(!button)return '';
  const name=button.dataset.itemName||'';
  button.click();
  return name;
 });
 assert.ok(addedItem,'actual menu should expose a priced Add button');
 await page.waitForFunction(()=>document.getElementById('minerva-cart-count')?.textContent==='1');
 await page.locator('#mvc-open-cart').click();
 await page.locator('#minerva-cart-checkout').click();
 await page.locator('#minerva-checkout-modal').waitFor({state:'visible'});
 await page.locator('#mc-checkout-form [name="name"]').fill('Browser Test');
 await page.locator('#mc-checkout-form [name="phone"]').fill('9876543210');
 await page.locator('#mc-checkout-form [name="paymentMethod"]').selectOption('razorpay');
 return {context,page};
}
async function startRazorpay(page){
 await page.locator('#mc-checkout-form').evaluate(form=>form.requestSubmit());
 await page.locator('.razorpay-container').waitFor({state:'visible'});
 await page.waitForFunction(()=>window.__razorpayInstances?.length===1);
}
(async()=>{
 await new Promise(resolve=>server.listen(18768,'127.0.0.1',resolve));
 const browser=await chromium.launch({headless:true});
 try{
  // Dismissal removes Razorpay's overlay and closes the Minerva checkout modal.
  {
   const {context,page}=await createPage(browser);
   await startRazorpay(page);
   assert.equal(await page.locator('#minerva-checkout-modal').evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)','Minerva backdrop must be transparent while Razorpay is open');
   await page.evaluate(()=>window.__razorpayInstances[0].options.modal.ondismiss());
   assert.equal(await page.locator('.razorpay-container').count(),0);
   assert.equal(await page.locator('#minerva-checkout-modal').evaluate(el=>el.hidden),true);
   assert.equal(await page.locator('#minerva-checkout-modal').evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(23, 15, 11, 0.78)');
   await context.close();process.stdout.write('PASS Chromium live page: Razorpay dismissal cleanup\\n');
  }
  // Payment failure removes the Razorpay layer but leaves the Minerva checkout available.
  {
   const {context,page}=await createPage(browser);
   await startRazorpay(page);
   await page.evaluate(()=>window.__razorpayInstances[0].handlers['payment.failed']({error:{description:'Mock payment failed',reason:'insufficient_funds'}}));
   assert.equal(await page.locator('.razorpay-container').count(),0);
   assert.equal(await page.locator('#minerva-checkout-modal').evaluate(el=>el.hidden),false);
   assert.equal(await page.locator('#minerva-checkout-modal').evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(23, 15, 11, 0.78)');
   assert.match(await page.locator('#mc-checkout-message').textContent(),/Mock payment failed/);
   assert.equal(await page.locator('#mc-pay-button').isDisabled(),false);
   await context.close();process.stdout.write('PASS Chromium live page: payment failure cleanup\\n');
  }
  // A successful callback closes both layers, clears the cart, verifies, and reaches the real receipt page.
  {
   const {context,page}=await createPage(browser);
   await startRazorpay(page);
   await page.evaluate(()=>window.__razorpayInstances[0].options.handler({
    razorpay_order_id:'order_browser_test',razorpay_payment_id:'pay_browser_test',razorpay_signature:'browser-test-signature'
   }));
   await page.waitForURL(url=>url.pathname==='/order-confirmation.html'&&url.searchParams.get('order')==='MVC-browser-razorpay');
   const cleanup=await page.evaluate(()=>JSON.parse(sessionStorage.getItem('browserCheckoutCleanup')||'null'));
   assert.ok(cleanup,'navigation should capture checkout cleanup state');
   assert.equal(cleanup.checkoutHidden,true,'Minerva checkout modal must close before navigation');
   assert.equal(cleanup.razorpayOverlayPresent,false,'Razorpay overlay must be removed before navigation');
   assert.equal(cleanup.cartPanelHidden,true,'cart panel must be closed before navigation');
   assert.equal(cleanup.cartBarHidden,true,'cart bar must be hidden before navigation');
   assert.equal(await page.evaluate(()=>localStorage.getItem('minervaCafeCart')),'[]');
   assert.equal(await page.locator('#payment-status').textContent(),'Payment received');
   const pending=await page.evaluate(()=>sessionStorage.getItem('minervaPendingPaymentVerification'));
   assert.equal(pending,null,'pending payment verification should be cleared after verified confirmation');
   await context.close();process.stdout.write('PASS Chromium live page: successful payment cleanup and confirmation handoff\\n');
  }
 }finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
})().catch(error=>{console.error(error);process.exitCode=1;});
