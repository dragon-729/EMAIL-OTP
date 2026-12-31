import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import pg from 'pg';
import nodemailer from 'nodemailer';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
const env = process.env;
for (const k of ['DATABASE_URL','OTP_SECRET','APP_URL','SENDER_EMAIL']) if (!env[k]) throw new Error('Missing ' + k);
const db = new pg.Pool({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 8000, ssl: env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false } });
db.on('error', e => console.error('db', e.message));
const q = async (s, p) => (await db.query(s, p)).rows;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const hmac = s => crypto.createHmac('sha256', env.OTP_SECRET).update(s).digest('hex');
const rand = () => crypto.randomBytes(32).toString('base64url');
const scrypt = promisify(crypto.scrypt);
const TTL = +env.OTP_TTL_SECONDS || 300;

class Fail extends Error { constructor(status, code, msg) { super(msg); this.status = status; this.code = code; } }
const reply = (res, status, message, data = null, error = null) =>
  res.status(status).json({ success: status < 400, message, request_id: res.locals.id, data, error });
const email = v => {
  if (typeof v !== 'string' || v.length > 254 || !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(v)) throw new Fail(400, 'invalid_email', 'Valid email required');
  return v.toLowerCase();
};
async function limit(k, max, secs) {
  const [r] = await q('insert into rate_limits(k,bucket) values($1,$2) on conflict(k,bucket) do update set n=rate_limits.n+1 returning n', [`${k}:${secs}`, Math.floor(Date.now() / 1000 / secs)]);
  if (r.n > max) throw new Fail(429, 'rate_limited', 'Too many requests. Try again later.');
}
async function mail(to, subject, html) {
  const name = env.SENDER_NAME || 'OTP';
  if (env.MAIL_PROVIDER === 'smtp') {
    const t = nodemailer.createTransport({ host: env.SMTP_HOST, port: +env.SMTP_PORT, secure: env.SMTP_PORT === '465', auth: { user: env.SMTP_USER, pass: env.SMTP_PASS }, connectionTimeout: 10000, socketTimeout: 10000 });
    const r = await t.sendMail({ from: { name, address: env.SENDER_EMAIL }, to, subject, html });
    if (!r.accepted.length) throw new Error('rejected');
  } else {
    const r = await fetch('https://api.brevo.com/v3/smtp/email', { method: 'POST', signal: AbortSignal.timeout(10000),
      headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ sender: { name, email: env.SENDER_EMAIL }, to: [{ email: to }], subject, htmlContent: html }) });
    if (!r.ok) { console.error('brevo', r.status, await r.text()); throw new Fail(502, 'delivery_failed', `Email could not be sent (provider ${r.status})`); }
  }
}

const app = express();
app.set('trust proxy', 1);
app.use(helmet(), express.json({ limit: '10kb' }), (req, res, next) => { res.locals.id = crypto.randomUUID(); next(); });
app.get('/health', async (req, res) => { await q('select 1'); reply(res, 200, 'ok'); });

async function creds(req) {
  const e = email(req.body?.email), p = req.body?.password;
  await limit('auth:' + e, 8, 60); await limit('authip:' + req.ip, 50, 60);
  if (typeof p !== 'string' || p.length < 10 || p.length > 128) throw new Fail(400, 'weak_password', 'Password must be 10–128 characters');
  return [e, p];
}
app.post('/api/register', async (req, res) => {
  const [e, p] = await creds(req), salt = rand(), t = rand();
  const pass = salt + ':' + (await scrypt(p, salt, 64)).toString('hex');
  const rows = await q('insert into developers(email,pass,verify_hash) values($1,$2,$3) on conflict(email) do update set pass=$2,verify_hash=$3 where not developers.verified returning id', [e, pass, sha(t)]);
  if (rows.length) await mail(e, 'Verify your account', `<a href="${env.APP_URL}/api/verify?t=${t}">Verify your email</a>`);
  reply(res, 200, 'Check your email to verify your account');
});
app.get('/api/verify', async (req, res) => {
  const r = await q('update developers set verified=true,verify_hash=null where verify_hash=$1 returning id', [sha(String(req.query.t))]);
  res.redirect(env.APP_URL + (r.length ? '/#verified' : '/#badlink'));
});
app.post('/api/login', async (req, res) => {
  const [e, p] = await creds(req);
  const [d] = await q('select * from developers where email=$1 and verified', [e]);
  const [salt, hash] = d ? d.pass.split(':') : ['x', '00'.repeat(64)];
  if (!crypto.timingSafeEqual(await scrypt(p, salt, 64), Buffer.from(hash, 'hex')) || !d) throw new Fail(401, 'bad_login', 'Wrong email or password, or email not verified');
  const token = rand();
  await q("insert into sessions values($1,$2,now()+interval '7 days')", [sha(token), d.id]);
  reply(res, 200, 'Logged in', { token });
});
const bearer = req => (req.get('authorization') || '').replace(/^Bearer /, '');
async function session(req, res, next) {
  const [s] = await q('select developer_id from sessions where hash=$1 and expires_at>now()', [sha(bearer(req))]);
  if (!s) throw new Fail(401, 'unauthorized', 'Please log in');
  req.dev = s.developer_id; next();
}
app.post('/api/logout', session, async (req, res) => { await q('delete from sessions where hash=$1', [sha(bearer(req))]); reply(res, 200, 'Logged out'); });
app.get('/api/dashboard', session, async (req, res) => {
  const d = [req.dev];
  const [totals] = await q(`select count(*)::int as total,count(*) filter(where endpoint in('send','resend') and status=200)::int as sent,count(*) filter(where endpoint='verify' and status=200)::int as verified,count(*) filter(where endpoint='verify' and status=400)::int as failed,count(*) filter(where status=429)::int as limited,count(*) filter(where status=502)::int as delivery from logs where developer_id=$1`, d);
  const daily = await q("select to_char(created_at,'MM-DD') as day,count(*)::int as n,count(*) filter(where endpoint in('send','resend') and status=200)::int as sent,count(*) filter(where endpoint='verify' and status=200)::int as ok,count(*) filter(where endpoint='verify' and status=400)::int as bad from logs where developer_id=$1 and created_at>now()-interval '14 days' group by 1 order by 1", d);
  const recent = await q('select endpoint,status,ms,request_id,created_at from logs where developer_id=$1 order by id desc limit 20', d);
  const keys = await q('select id,name,prefix,created_at,last_used_at,revoked_at from api_keys where developer_id=$1 order by id desc', d);
  reply(res, 200, 'ok', { totals, daily, recent, keys });
});
app.post('/api/keys', session, async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 40) || 'Default', key = 'sk_' + rand();
  await q('insert into api_keys(developer_id,name,prefix,hash) values($1,$2,$3,$4)', [req.dev, name, key.slice(0, 9), sha(key)]);
  reply(res, 201, 'Copy this key now. It is shown only once.', { key });
});
app.delete('/api/keys/:id', session, async (req, res) => {
  await q('update api_keys set revoked_at=now() where id=$1 and developer_id=$2', [String(parseInt(req.params.id) || 0), req.dev]);
  reply(res, 200, 'Key revoked');
});

async function apiKey(req, res, next) {
  const [k] = await q('update api_keys set last_used_at=now() where hash=$1 and revoked_at is null returning developer_id', [sha(bearer(req))]);
  if (!k) throw new Fail(401, 'invalid_key', 'Invalid API key');
  req.dev = k.developer_id;
  const start = Date.now(), endpoint = req.path.split('/').pop();
  res.on('finish', () => q('insert into logs(developer_id,endpoint,status,ms,request_id) values($1,$2,$3,$4,$5)', [req.dev, endpoint, res.statusCode, Date.now() - start, res.locals.id]).catch(e => console.error(e.message)));
  await limit('dev:' + req.dev, 30, 60); await limit('dev:' + req.dev, 300, 86400);
  next();
}
async function send(req, res) {
  const to = email(req.body?.email), idem = req.get('idempotency-key')?.slice(0, 100);
  const ref = [req.dev, idem], bodyHash = sha(req.path + to);
  if (idem) {
    await q("delete from idempotency where developer_id=$1 and k=$2 and created_at<now()-interval '24 hours'", ref);
    const fresh = await q('insert into idempotency(developer_id,k,body_hash) values($1,$2,$3) on conflict do nothing returning k', [...ref, bodyHash]);
    if (!fresh.length) {
      const [o] = await q('select * from idempotency where developer_id=$1 and k=$2', ref);
      if (!o || !o.response || o.body_hash !== bodyHash) throw new Fail(409, 'idempotency_conflict', 'Key is in progress or was used with a different request');
      return res.status(o.status).json(o.response);
    }
  }
  try {
    const cool = await q("insert into cooldowns values($1,now()) on conflict(k) do update set at=now() where cooldowns.at<now()-interval '30 seconds' returning k", [`${req.dev}:${to}`]);
    if (!cool.length) throw new Fail(429, 'cooldown', 'Wait 30 seconds before resending');
    await limit(`mail:${req.dev}:${to}`, 5, 60); await limit('to:' + to, 10, 60);
    const id = crypto.randomUUID(), otp = String(crypto.randomInt(1000000)).padStart(6, '0');
    await q('update otps set used_at=now() where developer_id=$1 and email=$2 and used_at is null', [req.dev, to]);
    await q("insert into otps(id,developer_id,email,hash,expires_at) values($1,$2,$3,$4,now()+$5*interval '1 second')", [id, req.dev, to, hmac(id + otp), TTL]);
    try { await mail(to, 'Your verification code', `<div style="font-family:sans-serif"><p>Your code is</p><h1 style="letter-spacing:8px">${otp}</h1><p>It expires in ${Math.round(TTL / 60)} minutes. Do not share it.</p></div>`); }
    catch (e) { console.error('mail', e.message); await q('update otps set used_at=now() where id=$1', [id]); throw new Fail(502, 'delivery_failed', 'Email could not be sent'); }
    const body = { success: true, message: 'OTP accepted by email provider', request_id: res.locals.id, data: { verification_id: id, expires_in: TTL }, error: null };
    if (idem) await q('update idempotency set status=200,response=$3 where developer_id=$1 and k=$2', [...ref, body]);
    res.json(body);
  } catch (e) {
    if (idem) await q('delete from idempotency where developer_id=$1 and k=$2', ref);
    throw e;
  }
}
app.post(['/api/v1/otp/send', '/api/v1/otp/resend'], apiKey, send);
app.post('/api/v1/otp/verify', apiKey, async (req, res) => {
  const { otp, verification_id: id } = req.body || {}, to = email(req.body?.email);
  if (!/^\d{6}$/.test(otp) || !/^[0-9a-f-]{36}$/.test(id)) throw new Fail(400, 'invalid_input', 'otp and verification_id required');
  const [o] = await q('update otps set attempts=attempts+1 where id=$1 and developer_id=$2 and email=$3 and used_at is null and expires_at>now() and attempts<5 returning hash', [id, req.dev, to]);
  const ok = o && crypto.timingSafeEqual(Buffer.from(o.hash), Buffer.from(hmac(id + otp)));
  const used = ok && await q('update otps set used_at=now() where id=$1 and used_at is null returning id', [id]);
  if (!used?.length) throw new Fail(400, 'invalid_otp', 'Invalid or expired code');
  reply(res, 200, 'Verified', { verified: true });
});
app.use((req, res) => reply(res, 404, 'Not found', null, { code: 'not_found' }));
app.use((e, req, res, next) => {
  const status = e.status || 500;
  if (status === 500) console.error(res.locals.id, e.message);
  const message = status === 500 ? `Server error (${e.code || e.name})` : e.message;
  reply(res, status, message, null, { code: e.code || 'error' });
});
app.listen(env.PORT || 3000);
