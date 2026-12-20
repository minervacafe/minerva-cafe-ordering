'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const {chromium}=require('playwright');
const html=fs.readFileSync(path.join(__dirname,'..','public','admin.html'));
const server=http.createServer((req,res)=>{
 if(new URL(req.url,'http://127.0.0.1').pathname!=='/admin.html'){res.writeHead(404);return res.end('Not found')}
 res.writeHead(200,{'content-type':'text/html; charset=utf-8'});res.end(html);
});
const order=(role)=>({
 orderId:'MVC-admin-browser',status:'awaiting_payment',createdAt:'2026-12-20T10:00:00.000Z',
 customer:{name:'Private Customer',phone:role==='owner'?'9876543210':'98******10',email:role==='owner'?'private.customer@example.test':'p***@example.test'},
 deliveryAddress:role==='owner'?'12 Test Street, Warangal':'Hidden for staff',
 orderType:'delivery',paymentMethod:'cod',paymentStatus:'due_on_delivery',currency:'INR',amountPaise:12500,
 fulfillmentStatus:'order_received',items:[{name:'Test Muffin',quantity:1}]
});
async function makePage(browser,role){
 const context=await browser.newContext({viewport:{width:390,height:844}});
 const page=await context.newPage();
 await page.route('**/api/**',async route=>{
  const req=route.request(),url=new URL(req.url()),p=url.pathname;
  if(p==='/api/admin/me')return route.fulfill({status:401,contentType:'application/json',body:'{}'});
  if(p==='/api/admin/login')return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({user:{role,email:role+'@example.test'}})});
  let data={};
  if(p==='/api/admin/attendance/today')data=role==='staff'?{role,record:null}:{role,attendance:[]};
  else if(p==='/api/admin/leave-requests')data={role,requests:[]};
  else if(p==='/api/admin/orders')data={role,orders:[order(role)]};
  else if(p==='/api/admin/settings')data={closingTime:'20:00',paidLeaveAllowance:2};
  else if(p==='/api/admin/leave-balances')data={month:'December 2026',allowance:2,staff:[]};
  else if(p==='/api/admin/staff')data={staff:[]};
  else if(p==='/api/admin/github-connection')data={ok:true,repository:'minervacafe/minerva-cafe-ordering',branch:'admin-dashboard-phase-1'};
  else if(p==='/api/admin/menu-visibility')data={catalog:{categories:[{slug:'coffee',label:'Coffee',items:[{key:'coffee-dark-passion',name:'Dark Passion Coffee'}]}]},visibility:{categories:{},items:{},descriptions:{},names:{}}};
  else if(p==='/api/admin/menu-prices')data={catalog:[],prices:{}};
  else if(p==='/api/admin/images/categories')data={categories:['Coffee']};
  else if(p==='/api/menu-image-map')data={mappings:{}};
  else if(p==='/api/admin/logout')data={ok:true};
  return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(data)});
 });
 await page.goto('http://127.0.0.1:18769/admin.html');
 await page.locator('#loginPanel').waitFor({state:'visible'});
 await page.locator('#email').fill(role+'@example.test');
 await page.locator('#password').fill('Browser-Test-Password-2026!');
 await page.locator('#loginForm').evaluate(form=>form.requestSubmit());
 await page.locator('#orders .order').waitFor({state:'visible'});
 await page.waitForFunction(()=>document.querySelector('#status')?.textContent.includes('Showing'));
 return {context,page};
}
(async()=>{
 await new Promise(resolve=>server.listen(18769,'127.0.0.1',resolve));
 const browser=await chromium.launch({headless:true});
 try{
  {
   const {context,page}=await makePage(browser,'staff');
   assert.equal(await page.locator('#staffPanel').evaluate(el=>el.classList.contains('hidden')),true,'staff account management is owner-only');
   assert.equal(await page.locator('#menuVisibilityPanel').evaluate(el=>el.classList.contains('hidden')),true);
   assert.equal(await page.locator('#menuPricePanel').evaluate(el=>el.classList.contains('hidden')),true);
   assert.equal(await page.locator('#imagePanel').evaluate(el=>el.classList.contains('hidden')),true);
   assert.equal(await page.locator('#staffAttendanceControls').evaluate(el=>!el.classList.contains('hidden')),true,'staff can see attendance controls');
   assert.equal(await page.locator('#timeInButton').isDisabled(),false,'staff can time in');
   assert.equal(await page.locator('#timeOutButton').isDisabled(),true,'time out is unavailable before time in');
   assert.match(await page.locator('#orders').textContent(),/98\*\*\*\*\*\*10/);
   assert.doesNotMatch(await page.locator('#orders').textContent(),/9876543210|private\.customer@example\.test|12 Test Street/,'staff dashboard must not expose owner-only customer details');
   assert.equal(await page.locator('#orders select[aria-label^="Delivery progress"]').count(),0,'staff cannot change delivery status');
   assert.equal(await page.locator('#orders .order').evaluate(el=>el.scrollWidth<=el.clientWidth+1),true,'order card fits mobile width');
   await page.locator('#logoutButton').click();
   await page.locator('#loginPanel').waitFor({state:'visible'});
   assert.equal(await page.locator('#email').inputValue(),'','logout clears the email field');
   assert.equal(await page.locator('#password').inputValue(),'','logout clears the password field');
   await context.close();process.stdout.write('PASS Chromium admin: staff privacy, role restrictions, attendance controls, mobile layout and logout\n');
  }
  {
   const {context,page}=await makePage(browser,'owner');
   for(const id of ['staffPanel','menuVisibilityPanel','menuPricePanel','imagePanel'])
    assert.equal(await page.locator('#'+id).evaluate(el=>!el.classList.contains('hidden')),true,'owner can access '+id);
   assert.equal(await page.locator('#staffAttendanceControls').evaluate(el=>el.classList.contains('hidden')),true,'owner sees staff attendance summary, not staff controls');
   assert.match(await page.locator('#orders').textContent(),/9876543210/);
   assert.match(await page.locator('#orders').textContent(),/private\.customer@example\.test/);
   assert.match(await page.locator('#orders').textContent(),/12 Test Street, Warangal/);
   assert.equal(await page.locator('#orders select[aria-label="Delivery progress for MVC-admin-browser"]').count(),1,'owner can change delivery progress');
   const dimensions=await page.evaluate(()=>({width:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth}));
   assert.ok(dimensions.scroll<=dimensions.width,'owner dashboard must not overflow on mobile');
   await page.setViewportSize({width:1280,height:900});
   const desktop=await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth);
   assert.ok(desktop,'owner dashboard must not overflow on desktop');
   await context.close();process.stdout.write('PASS Chromium admin: owner permissions, customer details and responsive layout\n');
  }
 }finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
})().catch(error=>{console.error(error);process.exitCode=1;});
