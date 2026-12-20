'use strict';
const assert=require('node:assert/strict');
const http=require('node:http');
const {chromium}=require('playwright');
const cleanupCode="function openCheckout(){if(!cart.length){checkoutMessage.textContent='Your cart is empty.';return}document.getElementById('mc-checkout-total').textContent='Order total: '+money(cart.reduce((sum,item)=>sum+item.price*item.qty,0));checkoutMessage.textContent='Guest checkout: no account or sign-in required. Enter your name and phone number to continue.';checkoutModal.hidden=false;checkoutModal.style.display='flex';showCart(false);if(window.minervaCustomer){['name','phone','email'].forEach(k=>{const el=checkoutForm.querySelector('[name='+k+']');if(el&&window.minervaCustomer[k])el.value=window.minervaCustomer[k];})}}\n const checkoutBackdropColor='rgba(23,15,11,.78)';\n function setCheckoutBackdropSuppressed(suppressed){if(!checkoutModal)return;checkoutModal.style.background=suppressed?'transparent':checkoutBackdropColor}\n function closeCheckout(){setCheckoutBackdropSuppressed(false);checkoutModal.hidden=true;checkoutModal.style.display='none'}\n \n ";
const handlerCode="checkoutForm.addEventListener('submit',async e=>{e.preventDefault();if(!cart.length){checkoutMessage.textContent='Your cart is empty.';return}payButton.disabled=true;checkoutMessage.textContent='Creating your order…';try{const fd=new FormData(checkoutForm);const payload={customer:{name:fd.get('name'),phone:fd.get('phone'),email:fd.get('email')},orderType:fd.get('orderType'),address:fd.get('address'),paymentMethod:fd.get('paymentMethod'),items:cart.map(x=>({name:x.name,price:x.price,quantity:x.qty,priceKey:x.priceKey}))};let response;try{response=await fetch('/api/checkout',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});}catch(networkError){throw new Error('Cannot connect to the Minerva Cafe ordering server. Please check your connection and try again in a moment. If the problem continues, contact Minerva Cafe before placing another order.');}const raw=await response.text();let data;try{data=raw?JSON.parse(raw):{};}catch(parseError){throw new Error('The ordering server returned a webpage instead of checkout data. Please check the Render deployment.');}if(!response.ok)throw new Error(data.error||'Could not start checkout.');if(data.paymentMethod==='pickup'||data.paymentMethod==='cod'){const confirmation={orderId:data.orderId,paymentMethod:data.paymentMethod,orderType:payload.orderType,paymentStatus:'Payment due '+(data.paymentMethod==='cod'?'on delivery':'at pickup'),items:cart.map(x=>({name:x.name,price:x.price,quantity:x.qty})),total:cartTotal()};try{sessionStorage.setItem('minervaLastOrderConfirmation',JSON.stringify(confirmation));}catch(storageError){}cart.splice(0,cart.length);render();showCart(false);const cartBar=document.getElementById('minerva-view-cart-bar');if(cartBar)cartBar.style.display='none';checkoutForm.reset();closeCheckout();window.location.replace('/order-confirmation.html?order='+encodeURIComponent(data.orderId));return}if(!window.Razorpay)throw new Error('Razorpay Checkout did not load. Please refresh and try again.');let paymentFailed=false,sessionFinished=false,rzp=null;\nconst finishPaymentSession=(outcome)=>{if(sessionFinished)return false;sessionFinished=true;if(rzp){try{rzp.close()}catch(closeError){console.warn('Razorpay close during guest checkout cleanup:',closeError)}}setCheckoutBackdropSuppressed(false);if(outcome==='dismissed'&&!paymentFailed)closeCheckout();return true};\nrzp=new window.Razorpay({key:data.keyId,amount:data.amount,currency:'INR',name:'Minerva Cafe',description:'Cafe order '+data.orderId,order_id:data.razorpayOrderId,config:{display:{hide:[{method:'upi',flows:['collect']}] }},modal:{ondismiss:function(){finishPaymentSession('dismissed')}},prefill:{name:fd.get('name'),email:fd.get('email'),contact:fd.get('phone')},theme:{color:'#754a2b'},handler:async function(payment){if(!finishPaymentSession('success'))return;closeCheckout();showCart(false);const verification={orderId:data.orderId,payment,orderType:payload.orderType,items:cart.map(x=>({name:x.name,price:x.price,quantity:x.qty})),total:cartTotal()};try{sessionStorage.setItem('minervaPendingPaymentVerification',JSON.stringify(verification))}catch(storageError){checkoutMessage.textContent='Payment was submitted, but this browser could not securely continue verification. Keep order '+data.orderId+' and contact Minerva Cafe before retrying.';return}cart.splice(0,cart.length);try{localStorage.setItem('minervaCafeCart','[]')}catch(storageError){}const cartBar=document.getElementById('minerva-view-cart-bar');if(cartBar){cartBar.style.display='none';cartBar.hidden=true}checkoutForm.reset();window.location.replace('/verifying-payment.html?order='+encodeURIComponent(data.orderId))}});\nrzp.on('payment.failed',function(response){if(sessionFinished)return;paymentFailed=true;finishPaymentSession('failed');const failure=response&&response.error||{};const details=[failure.description,failure.reason].filter(Boolean).join(' — ');checkoutMessage.textContent=(details||'The payment attempt did not complete.')+' Check your UPI or bank app before doing anything else. If any amount was debited, do not retry payment or place another order; contact Minerva Cafe with your order number so the payment can be checked.';console.warn('Razorpay payment failed',{code:failure.code,description:failure.description,source:failure.source,step:failure.step,reason:failure.reason})});\nsetCheckoutBackdropSuppressed(true);try{rzp.open();checkoutMessage.textContent='Complete payment in the secure Razorpay window.'}catch(openError){finishPaymentSession('open-error');closeCheckout();throw openError}}catch(err){setCheckoutBackdropSuppressed(false);checkoutMessage.textContent=err.message}finally{payButton.disabled=false}});";
const showCartCode="function showCart(open){panel.hidden=!open;toggle.setAttribute('aria-expanded',String(open));if(open)close.focus()}\n ";
const fixture=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>[hidden]{display:none!important}#minerva-checkout-modal{position:fixed;inset:0;z-index:10020;background:rgba(23,15,11,.78);display:flex;align-items:center;justify-content:center}</style></head><body>
<button id="minerva-cart-toggle" type="button">Cart</button>
<section id="minerva-cart-panel" hidden><button id="minerva-cart-close" type="button">Close cart</button><div id="minerva-cart-count">1</div><div id="minerva-cart-items"></div><div id="minerva-cart-total"></div><button id="minerva-cart-checkout" type="button">Checkout</button></section>
<div id="minerva-view-cart-bar" style="display:flex"><button id="mvc-open-cart">View cart</button></div>
<div id="minerva-checkout-modal" role="dialog" aria-modal="true" hidden><div><p id="mc-checkout-total"></p><form id="mc-checkout-form">
<input name="name" value="Browser Test" required><input name="phone" value="9876543210" required><input name="email" type="email" value="browser@example.test">
<select name="orderType"><option value="pickup" selected>Pickup</option><option value="delivery">Delivery</option></select><textarea name="address"></textarea>
<select name="paymentMethod"><option value="razorpay" selected>Online</option><option value="pickup">Pickup</option><option value="cod">COD</option></select>
<p id="mc-checkout-message"></p><button id="mc-pay-button" type="submit">Pay online</button></form></div></div>
<script>
const toggle=document.getElementById('minerva-cart-toggle'),panel=document.getElementById('minerva-cart-panel'),close=document.getElementById('minerva-cart-close');
const count=document.getElementById('minerva-cart-count'),itemsBox=document.getElementById('minerva-cart-items'),totalBox=document.getElementById('minerva-cart-total');
const checkout=document.getElementById('minerva-cart-checkout'),checkoutModal=document.getElementById('minerva-checkout-modal');
const checkoutForm=document.getElementById('mc-checkout-form'),checkoutMessage=document.getElementById('mc-checkout-message'),payButton=document.getElementById('mc-pay-button');
const cart=[{name:'Browser Test Item',price:100,qty:1,priceKey:'browser:test'}];
const money=n=>'₹'+Number(n||0).toLocaleString('en-IN',{maximumFractionDigits:2});
const cartTotal=()=>cart.reduce((n,item)=>n+item.price*item.qty,0);
function render(){localStorage.setItem('minervaCafeCart',JSON.stringify(cart));count.textContent=cart.reduce((n,item)=>n+item.qty,0);}
${showCartCode}
${cleanupCode}
window.__razorpayInstances=[];
window.Razorpay=function(options){
 this.options=options;this.handlers={};this.overlay=null;this.closed=false;
 this.on=(name,callback)=>{this.handlers[name]=callback;};
 this.open=()=>{const node=document.createElement('div');node.className='razorpay-container';node.style.cssText='position:fixed;inset:0;z-index:2147483000;background:white';document.body.appendChild(node);this.overlay=node;};
 this.close=()=>{if(this.overlay)this.overlay.remove();this.closed=true;};
 window.__razorpayInstances.push(this);
};
window.addEventListener('beforeunload',()=>{
 const modal=document.getElementById('minerva-checkout-modal'),overlay=document.querySelector('.razorpay-container');
 const cartPanel=document.getElementById('minerva-cart-panel'),bar=document.getElementById('minerva-view-cart-bar');
 sessionStorage.setItem('browserCheckoutCleanup',JSON.stringify({
  checkoutHidden:!modal||modal.hidden||getComputedStyle(modal).display==='none',
  razorpayOverlayPresent:!!overlay,cartPanelHidden:!cartPanel||cartPanel.hidden,
  cartBarHidden:!bar||bar.hidden||getComputedStyle(bar).display==='none'
 }));
});
${handlerCode}
openCheckout();
</script></body></html>`;
const server=http.createServer((req,res)=>{
 const pathname=new URL(req.url,'http://127.0.0.1').pathname;
 if(pathname==='/checkout-test.html'){res.writeHead(200,{'content-type':'text/html; charset=utf-8'});return res.end(fixture);}
 if(pathname==='/verifying-payment.html'){res.writeHead(200,{'content-type':'text/html; charset=utf-8'});return res.end('<!doctype html><title>Verification handoff</title><p id="handoff">Verification handoff reached</p>');}
 res.writeHead(404);res.end('Not found');
});
async function openPage(browser){
 const context=await browser.newContext({viewport:{width:390,height:844}}),page=await context.newPage();
 await page.route('**/api/checkout',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({
  orderId:'MVC-browser-razorpay',paymentMethod:'razorpay',keyId:'rzp_test_browser',amount:10000,currency:'INR',razorpayOrderId:'order_browser_test'
 })}));
 await page.goto('http://127.0.0.1:18768/checkout-test.html');
 await page.locator('#minerva-checkout-modal').waitFor({state:'visible'});
 return {context,page};
}
(async()=>{
 await new Promise(resolve=>server.listen(18768,'127.0.0.1',resolve));
 const browser=await chromium.launch({headless:true});
 try{
  {
   const {context,page}=await openPage(browser);
   await page.locator('#mc-checkout-form').evaluate(form=>form.requestSubmit());
   await page.locator('.razorpay-container').waitFor({state:'visible'});
   assert.equal(await page.locator('#minerva-checkout-modal').evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)');
   await page.evaluate(()=>window.__razorpayInstances.at(-1).options.modal.ondismiss());
   assert.equal(await page.locator('.razorpay-container').count(),0);
   assert.equal(await page.locator('#minerva-checkout-modal').evaluate(el=>el.hidden),true);
   assert.equal(await page.locator('#minerva-checkout-modal').evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(23, 15, 11, 0.78)');
   await context.close();process.stdout.write('PASS Chromium checkout: Razorpay dismissal cleanup\\n');
  }
  {
   const {context,page}=await openPage(browser);
   await page.locator('#mc-checkout-form').evaluate(form=>form.requestSubmit());
   await page.locator('.razorpay-container').waitFor({state:'visible'});
   await page.evaluate(()=>window.__razorpayInstances.at(-1).handlers['payment.failed']({error:{description:'Mock payment failed',reason:'insufficient_funds'}}));
   assert.equal(await page.locator('.razorpay-container').count(),0);
   assert.equal(await page.locator('#minerva-checkout-modal').evaluate(el=>el.hidden),false);
   assert.equal(await page.locator('#minerva-checkout-modal').evaluate(el=>el.style.background),'rgba(23, 15, 11, 0.78)');
   assert.match(await page.locator('#mc-checkout-message').textContent(),/Mock payment failed/);
   assert.equal(await page.locator('#mc-pay-button').isDisabled(),false);
   await context.close();process.stdout.write('PASS Chromium checkout: payment failure cleanup\\n');
  }
  {
   const {context,page}=await openPage(browser);
   await page.locator('#mc-checkout-form').evaluate(form=>form.requestSubmit());
   await page.locator('.razorpay-container').waitFor({state:'visible'});
   await page.evaluate(()=>window.__razorpayInstances.at(-1).options.handler({
    razorpay_order_id:'order_browser_test',razorpay_payment_id:'pay_browser_test',razorpay_signature:'browser-test-signature'
   }));
   await page.waitForURL(url=>url.pathname==='/verifying-payment.html'&&url.searchParams.get('order')==='MVC-browser-razorpay');
   const cleanup=await page.evaluate(()=>JSON.parse(sessionStorage.getItem('browserCheckoutCleanup')||'null'));
   assert.ok(cleanup,'navigation should capture checkout cleanup state');
   assert.equal(cleanup.checkoutHidden,true,'Minerva checkout modal must close before verification navigation');
   assert.equal(cleanup.razorpayOverlayPresent,false,'Razorpay overlay must be removed before verification navigation');
   assert.equal(cleanup.cartPanelHidden,true,'cart panel must be closed before verification navigation');
   assert.equal(cleanup.cartBarHidden,true,'cart bar must be hidden before verification navigation');
   assert.equal(await page.evaluate(()=>localStorage.getItem('minervaCafeCart')),'[]');
   const pending=await page.evaluate(()=>JSON.parse(sessionStorage.getItem('minervaPendingPaymentVerification')||'null'));
   assert.equal(pending.payment.razorpay_payment_id,'pay_browser_test');
   await context.close();process.stdout.write('PASS Chromium checkout: successful payment overlay and modal cleanup\\n');
  }
 }finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
})().catch(error=>{console.error(error);process.exitCode=1;});
