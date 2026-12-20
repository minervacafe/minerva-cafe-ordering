'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const session = require('express-session');
const adminAuth = require('./admin-auth');
const { Pool } = require('pg');

const router = express.Router();
const databaseUrl = process.env.DATABASE_URL || '';
const pool = databaseUrl ? new Pool({ connectionString: databaseUrl, ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined }) : null;
const sessionSecret = process.env.SESSION_SECRET || '';
const ready = (async () => {
  if (!pool) throw new Error('DATABASE_URL is required for customer accounts.');
  if (sessionSecret.length < 32) throw new Error('SESSION_SECRET must contain at least 32 characters.');
  await pool.query(`CREATE TABLE IF NOT EXISTS customer_accounts (
    id BIGSERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    phone TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS customer_accounts_active_idx ON customer_accounts(active)');
  await pool.query('ALTER TABLE customer_accounts ADD COLUMN IF NOT EXISTS google_sub TEXT');
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS customer_accounts_google_sub_idx ON customer_accounts(google_sub) WHERE google_sub IS NOT NULL');
  await pool.query(`CREATE TABLE IF NOT EXISTS customer_password_resets (
    id BIGSERIAL PRIMARY KEY,
    customer_id BIGINT NOT NULL REFERENCES customer_accounts(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS customer_password_resets_customer_idx ON customer_password_resets(customer_id,created_at DESC)');
})();
router.use(async (_req,res,next)=>{try{await ready;next()}catch(e){console.error('customer account initialization:',e.message);res.status(503).json({error:'Customer accounts are temporarily unavailable.'})}});
const sessionMiddleware=session({
  name:'minerva_customer',
  store:adminAuth.sessionStore,
  secret:sessionSecret,resave:false,saveUninitialized:false,
  cookie:{httpOnly:true,secure:process.env.NODE_ENV==='production',sameSite:'lax',maxAge:30*24*60*60*1000}
});
router.use(sessionMiddleware);
router.use(async(req,res,next)=>{
  if(!req.session.customer)return next();
  try{
    const r=await pool.query('SELECT id,name,email,phone,active FROM customer_accounts WHERE id=$1',[req.session.customer.id]);
    const u=r.rows[0];
    if(!u||!u.active)return req.session.destroy(()=>{res.clearCookie('minerva_customer',{httpOnly:true,sameSite:'lax',secure:process.env.NODE_ENV==='production'});res.status(401).json({error:'Your customer account is inactive.'})});
    req.session.customer={id:u.id,name:u.name,email:u.email,phone:u.phone};next();
  }catch(e){console.error('customer session check:',e.message);res.status(503).json({error:'Could not verify your customer account.'})}
});
function clean(v,max){return typeof v==='string'?v.trim().slice(0,max):''}
function tokenHash(token){return crypto.createHash('sha256').update(token).digest('hex')}
function baseUrl(){return (process.env.APP_BASE_URL||'https://minerva-cafe-test.onrender.com').replace(/\/+$/,'')}
async function sendReset(email,url){
  const key=process.env.RESEND_API_KEY||'', from=process.env.PASSWORD_RESET_FROM||'';
  if(!key||!from)throw new Error('Password recovery email is not configured. Set RESEND_API_KEY and PASSWORD_RESET_FROM on the TEST service.');
  const response=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({from,to:[email],subject:'Reset your Minerva Cafe password',html:'<p>We received a request to reset your Minerva Cafe password.</p><p><a href="'+url+'">Reset your password</a></p><p>This link expires in 30 minutes and can be used once. If you did not request this, you can ignore this email.</p>'})});
  if(!response.ok){const body=await response.text().catch(()=> '');throw new Error('Password reset email could not be sent: '+response.status+' '+body.slice(0,300))}
}
router.post('/register',async(req,res)=>{
  try{
    const name=clean(req.body?.name,120),email=clean(req.body?.email,254).toLowerCase(),phone=clean(req.body?.phone,30),password=String(req.body?.password||'');
    if(name.length<2||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||phone.replace(/\D/g,'').length<8)return res.status(400).json({error:'Enter a valid name, email address and phone number.'});
    if(password.length<12||password.length>200)return res.status(400).json({error:'Your password must be at least 12 characters.'});
    const hash=await bcrypt.hash(password,12);
    const result=await pool.query('INSERT INTO customer_accounts(name,email,phone,password_hash) VALUES($1,$2,$3,$4) RETURNING id,name,email,phone',[name,email,phone,hash]);
    const customer=result.rows[0];
    req.session.regenerate(err=>{if(err)return res.status(500).json({error:'Could not start a secure session.'});req.session.customer=customer;req.session.save(saveErr=>{if(saveErr)return res.status(500).json({error:'Could not save your sign-in session.'});res.status(201).json({customer})})});
  }catch(e){if(e.code==='23505')return res.status(409).json({error:'An account with that email already exists.'});console.error('customer register:',e.message);res.status(500).json({error:'Could not create your account.'})}
});
router.post('/login',async(req,res)=>{
  try{
    const email=clean(req.body?.email,254).toLowerCase(),password=String(req.body?.password||'');
    if(!email||!password||password.length>200)return res.status(400).json({error:'Enter your email and password.'});
    const r=await pool.query('SELECT id,name,email,phone,password_hash,active FROM customer_accounts WHERE email=$1',[email]),u=r.rows[0];
    if(!u||!u.active||!(await bcrypt.compare(password,u.password_hash)))return res.status(401).json({error:'Email or password is incorrect.'});
    const customer={id:u.id,name:u.name,email:u.email,phone:u.phone};
    req.session.regenerate(err=>{if(err)return res.status(500).json({error:'Could not start a secure session.'});req.session.customer=customer;req.session.save(saveErr=>{if(saveErr)return res.status(500).json({error:'Could not save your sign-in session.'});res.json({customer})})});
  }catch(e){console.error('customer login:',e.message);res.status(500).json({error:'Sign-in failed. Please try again.'})}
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
    let found = await pool.query('SELECT id,name,email,phone,active,google_sub FROM customer_accounts WHERE email=$1', [identity.email]);
    let customer = found.rows[0];
    if (customer && !customer.active) return res.status(403).json({ error: 'Your customer account is inactive. Please contact Minerva Cafe.' });
    if (customer && customer.google_sub && customer.google_sub !== identity.sub) return res.status(409).json({ error: 'This email is already linked to a different Google account. Please sign in using your existing method.' });
    if (!customer) {
      const generatedHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
      const displayName = identity.name.length >= 2 ? identity.name : identity.email.split('@')[0];
      try {
        const created = await pool.query('INSERT INTO customer_accounts(name,email,phone,password_hash,google_sub) VALUES($1,$2,$3,$4,$5) RETURNING id,name,email,phone', [displayName,identity.email,'',generatedHash,identity.sub]);
        customer = created.rows[0];
      } catch (insertError) {
        if (insertError.code !== '23505') throw insertError;
        found = await pool.query('SELECT id,name,email,phone,active,google_sub FROM customer_accounts WHERE email=$1', [identity.email]);
        customer = found.rows[0];
        if (!customer || !customer.active || (customer.google_sub && customer.google_sub !== identity.sub)) return res.status(409).json({ error: 'This Google account could not be linked to the existing customer account.' });
      }
    }
    if (!customer.google_sub) {
      const linked = await pool.query('UPDATE customer_accounts SET google_sub=$1,updated_at=NOW() WHERE id=$2 AND (google_sub IS NULL OR google_sub=$1) RETURNING id,name,email,phone', [identity.sub,customer.id]);
      if (!linked.rowCount) return res.status(409).json({ error: 'This customer account is already linked to another Google account.' });
      customer = linked.rows[0];
    }
    customer = { id: customer.id, name: customer.name, email: customer.email, phone: customer.phone || '' };
    req.session.regenerate(err => {
      if (err) return res.status(500).json({ error: 'Could not start a secure session.' });
      req.session.customer = customer;
      req.session.save(saveErr => saveErr ? res.status(500).json({ error: 'Could not save your sign-in session.' }) : res.json({ customer }));
    });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    console.error('customer Google sign-in:', e.message);
    res.status(503).json({ error: 'Google sign-in is temporarily unavailable. Please try again.' });
  }
});

router.get('/me',(req,res)=>res.json({customer:req.session.customer||null}));
router.post('/logout',(req,res)=>req.session.destroy(err=>{if(err)return res.status(500).json({error:'Could not sign out.'});res.clearCookie('minerva_customer',{httpOnly:true,sameSite:'lax',secure:process.env.NODE_ENV==='production'});res.json({ok:true})}));
router.post('/forgot-password',async(req,res)=>{
  const email=clean(req.body?.email,254).toLowerCase();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return res.status(400).json({error:'Enter a valid email address.'});
  try{
    const r=await pool.query('SELECT id,email FROM customer_accounts WHERE email=$1 AND active=TRUE',[email]);
    if(r.rowCount){
      const token=crypto.randomBytes(32).toString('hex'),hash=tokenHash(token);
      await pool.query('UPDATE customer_password_resets SET used_at=NOW() WHERE customer_id=$1 AND used_at IS NULL',[r.rows[0].id]);
      await pool.query("INSERT INTO customer_password_resets(customer_id,token_hash,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 minutes')",[r.rows[0].id,hash]);
      await sendReset(email,baseUrl()+'/customer-reset.html?token='+encodeURIComponent(token));
    }
    res.json({message:'If an account exists for that email and recovery is enabled, reset instructions will be sent.'});
  }catch(e){console.error('customer password reset request:',e.message);res.status(503).json({error:'Password recovery email is not configured or could not be sent. Please contact Minerva Cafe.'})}
});
router.post('/reset-password',async(req,res)=>{
  try{
    const token=clean(req.body?.token,200),password=String(req.body?.password||'');
    if(!/^[a-f0-9]{64}$/.test(token))return res.status(400).json({error:'This password reset link is invalid or expired.'});
    if(password.length<12||password.length>200)return res.status(400).json({error:'Your password must be at least 12 characters.'});
    const hash=tokenHash(token),passwordHash=await bcrypt.hash(password,12),client=await pool.connect();
    let customerId;
    try{
      await client.query('BEGIN');
      const found=await client.query('SELECT customer_id FROM customer_password_resets WHERE token_hash=$1 AND used_at IS NULL AND expires_at>NOW() FOR UPDATE',[hash]);
      if(!found.rowCount){await client.query('ROLLBACK');return res.status(400).json({error:'This password reset link is invalid or expired.'});}
      customerId=found.rows[0].customer_id;
      const updated=await client.query('UPDATE customer_accounts SET password_hash=$1,updated_at=NOW() WHERE id=$2 AND active=TRUE RETURNING id',[passwordHash,customerId]);
      if(!updated.rowCount){await client.query('ROLLBACK');return res.status(400).json({error:'This password reset link is invalid or expired.'});}
      await client.query('UPDATE customer_password_resets SET used_at=NOW() WHERE customer_id=$1 AND used_at IS NULL',[customerId]);
      await client.query("DELETE FROM admin_sessions WHERE sess->'customer'->>'id'=$1",[String(customerId)]);
      await client.query('COMMIT');
    }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
    res.json({ok:true,message:'Password updated. You can now sign in.'});
  }catch(e){console.error('customer password reset:',e.message);res.status(500).json({error:'Could not reset your password.'})}
});
router.get('/orders',async(req,res)=>{
  if(!req.session.customer)return res.status(401).json({error:'Please sign in to view your bills.'});
  try{
    const r=await pool.query(`SELECT order_id AS id,created_at,order_type,status AS order_status,amount_paise,items,
      CASE WHEN status='paid' THEN 'paid' WHEN payment_method='pickup' THEN 'pay_at_pickup' WHEN payment_method='cod' THEN 'pay_on_delivery' ELSE 'pending' END AS payment_status
      FROM cafe_orders WHERE customer_account_id=$1 ORDER BY created_at DESC LIMIT 50`,[req.session.customer.id]);
    res.json(r.rows);
  }catch(e){console.error('customer orders:',e.message);res.status(503).json({error:'Could not load your bills.'})}
});
module.exports=router;
module.exports.sessionMiddleware=sessionMiddleware;let googleSigningKeys = { expiresAt: 0, keys: [] };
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
    let found = await pool.query('SELECT id,name,email,phone,active,google_sub FROM customer_accounts WHERE email=$1', [identity.email]);
    let customer = found.rows[0];
    if (customer && !customer.active) return res.status(403).json({ error: 'Your customer account is inactive. Please contact Minerva Cafe.' });
    if (customer && customer.google_sub && customer.google_sub !== identity.sub) return res.status(409).json({ error: 'This email is already linked to a different Google account. Please sign in using your existing method.' });
    if (!customer) {
      const generatedHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
      const displayName = identity.name.length >= 2 ? identity.name : identity.email.split('@')[0];
      try {
        const created = await pool.query('INSERT INTO customer_accounts(name,email,phone,password_hash,google_sub) VALUES($1,$2,$3,$4,$5) RETURNING id,name,email,phone', [displayName,identity.email,'',generatedHash,identity.sub]);
        customer = created.rows[0];
      } catch (insertError) {
        if (insertError.code !== '23505') throw insertError;
        found = await pool.query('SELECT id,name,email,phone,active,google_sub FROM customer_accounts WHERE email=$1', [identity.email]);
        customer = found.rows[0];
        if (!customer || !customer.active || (customer.google_sub && customer.google_sub !== identity.sub)) return res.status(409).json({ error: 'This Google account could not be linked to the existing customer account.' });
      }
    }
    if (!customer.google_sub) {
      const linked = await pool.query('UPDATE customer_accounts SET google_sub=$1,updated_at=NOW() WHERE id=$2 AND (google_sub IS NULL OR google_sub=$1) RETURNING id,name,email,phone', [identity.sub,customer.id]);
      if (!linked.rowCount) return res.status(409).json({ error: 'This customer account is already linked to another Google account.' });
      customer = linked.rows[0];
    }
    customer = { id: customer.id, name: customer.name, email: customer.email, phone: customer.phone || '' };
    req.session.regenerate(err => {
      if (err) return res.status(500).json({ error: 'Could not start a secure session.' });
      req.session.customer = customer;
      req.session.save(saveErr => saveErr ? res.status(500).json({ error: 'Could not save your sign-in session.' }) : res.json({ customer }));
    });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    console.error('customer Google sign-in:', e.message);
    res.status(503).json({ error: 'Google sign-in is temporarily unavailable. Please try again.' });
  }
});

router.get('/me',(req,res)=>res.json({customer:req.session.customer||null}));
router.post('/logout',(req,res)=>req.session.destroy(err=>{if(err)return res.status(500).json({error:'Could not sign out.'});res.clearCookie('minerva_customer',{httpOnly:true,sameSite:'lax',secure:process.env.NODE_ENV==='production'});res.json({ok:true})}));
router.post('/forgot-password',async(req,res)=>{
  const email=clean(req.body?.email,254).toLowerCase();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return res.status(400).json({error:'Enter a valid email address.'});
  try{
    const r=await pool.query('SELECT id,email FROM customer_accounts WHERE email=$1 AND active=TRUE',[email]);
    if(r.rowCount){
      const token=crypto.randomBytes(32).toString('hex'),hash=tokenHash(token);
      await pool.query('UPDATE customer_password_resets SET used_at=NOW() WHERE customer_id=$1 AND used_at IS NULL',[r.rows[0].id]);
      await pool.query("INSERT INTO customer_password_resets(customer_id,token_hash,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 minutes')",[r.rows[0].id,hash]);
      await sendReset(email,baseUrl()+'/customer-reset.html?token='+encodeURIComponent(token));
    }
    res.json({message:'If an account exists for that email and recovery is enabled, reset instructions will be sent.'});
  }catch(e){console.error('customer password reset request:',e.message);res.status(503).json({error:'Password recovery email is not configured or could not be sent. Please contact Minerva Cafe.'})}
});
router.post('/reset-password',async(req,res)=>{
  try{
    const token=clean(req.body?.token,200),password=String(req.body?.password||'');
    if(!/^[a-f0-9]{64}$/.test(token))return res.status(400).json({error:'This password reset link is invalid or expired.'});
    if(password.length<12||password.length>200)return res.status(400).json({error:'Your password must be at least 12 characters.'});
    const hash=tokenHash(token),passwordHash=await bcrypt.hash(password,12),client=await pool.connect();
    let customerId;
    try{
      await client.query('BEGIN');
      const found=await client.query('SELECT customer_id FROM customer_password_resets WHERE token_hash=$1 AND used_at IS NULL AND expires_at>NOW() FOR UPDATE',[hash]);
      if(!found.rowCount){await client.query('ROLLBACK');return res.status(400).json({error:'This password reset link is invalid or expired.'});}
      customerId=found.rows[0].customer_id;
      const updated=await client.query('UPDATE customer_accounts SET password_hash=$1,updated_at=NOW() WHERE id=$2 AND active=TRUE RETURNING id',[passwordHash,customerId]);
      if(!updated.rowCount){await client.query('ROLLBACK');return res.status(400).json({error:'This password reset link is invalid or expired.'});}
      await client.query('UPDATE customer_password_resets SET used_at=NOW() WHERE customer_id=$1 AND used_at IS NULL',[customerId]);
      await client.query("DELETE FROM admin_sessions WHERE sess->'customer'->>'id'=$1",[String(customerId)]);
      await client.query('COMMIT');
    }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
    res.json({ok:true,message:'Password updated. You can now sign in.'});
  }catch(e){console.error('customer password reset:',e.message);res.status(500).json({error:'Could not reset your password.'})}
});
router.get('/orders',async(req,res)=>{
  if(!req.session.customer)return res.status(401).json({error:'Please sign in to view your bills.'});
  try{
    const r=await pool.query(`SELECT order_id AS id,created_at,order_type,status AS order_status,amount_paise,items,
      CASE WHEN status='paid' THEN 'paid' WHEN payment_method='pickup' THEN 'pay_at_pickup' WHEN payment_method='cod' THEN 'pay_on_delivery' ELSE 'pending' END AS payment_status
      FROM cafe_orders WHERE customer_account_id=$1 ORDER BY created_at DESC LIMIT 50`,[req.session.customer.id]);
    res.json(r.rows);
  }catch(e){console.error('customer orders:',e.message);res.status(503).json({error:'Could not load your bills.'})}
});
module.exports=router;
module.exports.sessionMiddleware=sessionMiddleware;
