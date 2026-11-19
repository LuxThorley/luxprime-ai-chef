'use strict';
// Household invite + email verification, end to end through the real Worker (app.fetch) on SQLite with all migrations.
const test = require('node:test'); const assert = require('node:assert'); const path = require('path');
const { d1, kv, client } = require('./helpers/d1');
const realFetch = globalThis.fetch; let mails = [];
globalThis.fetch = async (url, o) => { if (String(url).startsWith('https://api.resend.com/')) { mails.push(JSON.parse(o.body)); return new Response(JSON.stringify({ id: 'm' + mails.length }), { status: 200, headers: { 'content-type': 'application/json' } }); } return realFetch(url, o); };
const appP = import(path.join(__dirname, '..', 'worker', 'src', 'index.js')).then(m => m.default);
async function rig({ mail = true, admin = '' } = {}) {
  mails = []; const app = await appP; const { db, DB } = d1(); const IMAGES = kv();
  const env = { DB, IMAGES, ADMIN_EMAILS: admin, TESTER_EMAILS: 'tester@x.test', RESEND_API_KEY: mail ? 'test-key-not-real' : '', APP_URL: 'https://aichef.food', STRIPE_SECRET_KEY: '' };
  const u = id => db.prepare('SELECT * FROM users WHERE id=?').get(id); const byEmail = e => db.prepare('SELECT * FROM users WHERE email=?').get(e);
  return { app, db, env, IMAGES, u, byEmail, cl: () => client(app, env) };
}
const PW = 'supersecret1';
async function owner(R, email = 'owner@x.test', plan = 'gastronomique') {
  const c = R.cl(); const r = await c('/api/auth/register', { method: 'POST', body: { email, password: PW } }); assert.equal(r.status, 201);
  R.db.prepare("UPDATE users SET plan=?, sub_status='active', email_verified=1 WHERE email=?").run(plan, email); return c;
}
const inviteLinkToken = r => r.body.link.split('invite=')[1];

test('emailed invite: sign-up from the link joins the household, verifies the email and sends no separate verify email', async () => {
  const R = await rig(); const o = await owner(R); mails = [];
  const inv = await o('/api/members/invite', { method: 'POST', body: { email: 'Lee@X.test' } }); assert.equal(inv.status, 200); assert.equal(inv.body.emailed, true);
  assert.equal(mails.length, 1); assert.match(mails[0].subject, /Gastronomique/); assert.ok(mails[0].text.includes(inv.body.link));
  const pm = R.db.prepare('SELECT * FROM plan_members').get(); assert.equal(await R.IMAGES.get(`hh-mailed/${pm.id}`), '1');
  mails = []; const lee = R.cl(); const r = await lee('/api/auth/register', { method: 'POST', body: { email: 'lee@x.test', password: PW, invite: inviteLinkToken(inv) } });
  assert.equal(r.status, 201); assert.equal(r.body.household, 'joined'); assert.equal(r.body.verification, 'verified');
  assert.equal(r.body.user.emailVerified, true); assert.equal(r.body.user.planName, 'Gastronomique'); assert.equal(r.body.user.household.role, 'member'); assert.equal(r.body.user.trial, null);
  assert.equal(mails.length, 0, 'no verify email needed');
  assert.equal(R.db.prepare('SELECT status FROM plan_members').get().status, 'active');
  assert.equal(R.db.prepare("SELECT COUNT(*) n FROM email_tokens WHERE purpose='verify' AND user_id=?").get(R.byEmail('lee@x.test').id).n, 0);
  const me = await lee('/api/me'); assert.equal(me.body.user.planName, 'Gastronomique'); assert.equal(me.body.user.premium, true);
  const list = await o('/api/members'); assert.equal(list.body.members[0].status, 'active');
});

test('old 403 is gone: an unverified account can accept a non-emailed invite (stays unverified), leave, and be removed', async () => {
  const R = await rig({ mail: false }); const o = await owner(R);
  const inv = await o('/api/members/invite', { method: 'POST', body: { email: 'kim@x.test' } }); assert.equal(inv.body.emailed, false);
  const kim = R.cl(); const reg = await kim('/api/auth/register', { method: 'POST', body: { email: 'kim@x.test', password: PW } }); assert.equal(reg.body.user.emailVerified, false);
  assert.equal(reg.body.user.planName, 'Head Chef (trial)');
  const a = await kim('/api/members/accept', { method: 'POST', body: { token: inviteLinkToken(inv) } }); assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(a.body.user.planName, 'Gastronomique'); assert.equal(a.body.user.trial, null); assert.equal(a.body.verified, false);
  const again = await kim('/api/members/accept', { method: 'POST', body: { token: inviteLinkToken(inv) } }); assert.equal(again.body.already, true);
  assert.equal((await kim('/api/members/me', { method: 'DELETE' })).body.ok, true); assert.equal((await kim('/api/me')).body.user.planName, 'Head Chef (trial)');
  const inv2 = await o('/api/members/invite', { method: 'POST', body: { email: 'kim@x.test' } }); await kim('/api/members/accept', { method: 'POST', body: { token: inviteLinkToken(inv2) } });
  const id = R.db.prepare('SELECT id FROM plan_members').get().id; assert.equal((await o('/api/members/' + id, { method: 'DELETE' })).body.ok, true);
  assert.equal((await kim('/api/me')).body.user.household, null);
});

test('verify link auto-joins a pending invite; sign-in and /api/me auto-join for verified emails', async () => {
  const R = await rig(); const o = await owner(R);
  const ann = R.cl(); await ann('/api/auth/register', { method: 'POST', body: { email: 'ann@x.test', password: PW } });
  const raw = mails.filter(m => m.to[0] === 'ann@x.test').map(m => m.text).join('\n').match(/verify=([0-9a-f]{64})/)[1]; // the real verification email
  await o('/api/members/invite', { method: 'POST', body: { email: 'ann@x.test' } });
  const v = await R.cl()('/api/auth/verify', { method: 'POST', body: { token: raw } }); assert.equal(v.status, 200, JSON.stringify(v.body) + JSON.stringify(R.db.prepare('SELECT * FROM plan_members').all())); assert.equal(v.body.household, 'joined', JSON.stringify(v.body)+JSON.stringify(R.db.prepare('SELECT * FROM plan_members').all())); assert.equal(v.body.user.planName, 'Gastronomique');
  // sign-in path
  const bob = R.cl(); await bob('/api/auth/register', { method: 'POST', body: { email: 'bob@x.test', password: PW } }); R.db.prepare("UPDATE users SET email_verified=1 WHERE email='bob@x.test'").run();
  await o('/api/members/invite', { method: 'POST', body: { email: 'bob@x.test' } });
  const l = await R.cl()('/api/auth/login', { method: 'POST', body: { email: 'bob@x.test', password: PW } }); assert.equal(l.body.household, 'joined'); assert.equal(l.body.user.planName, 'Gastronomique');
  // /api/me path (already signed in)
  const cat = R.cl(); await cat('/api/auth/register', { method: 'POST', body: { email: 'cat@x.test', password: PW } }); R.db.prepare("UPDATE users SET email_verified=1 WHERE email='cat@x.test'").run();
  await o('/api/members/invite', { method: 'POST', body: { email: 'cat@x.test' } });
  assert.equal((await cat('/api/me')).body.user.planName, 'Gastronomique');
});

test('unverified account is NOT auto-joined without the invite token; email mismatch and one-household rules hold', async () => {
  const R = await rig({ mail: false }); const o = await owner(R); const o2 = await owner(R, 'owner2@x.test');
  const dan = R.cl(); await dan('/api/auth/register', { method: 'POST', body: { email: 'dan@x.test', password: PW } });
  const inv = await o('/api/members/invite', { method: 'POST', body: { email: 'dan@x.test' } });
  assert.equal((await dan('/api/me')).body.user.household, null, 'unverified: no silent join');
  const eve = R.cl(); await eve('/api/auth/register', { method: 'POST', body: { email: 'eve@x.test', password: PW } });
  const mis = await eve('/api/members/accept', { method: 'POST', body: { token: inviteLinkToken(inv) } }); assert.equal(mis.status, 403);
  const reg = await R.cl()('/api/auth/register', { method: 'POST', body: { email: 'mallory@x.test', password: PW, invite: inviteLinkToken(inv) } });
  assert.equal(reg.status, 201); assert.equal(reg.body.household, null); assert.match(reg.body.inviteError, /sent to dan@x.test/);
  assert.equal((await dan('/api/members/accept', { method: 'POST', body: { token: inviteLinkToken(inv) } })).status, 200);
  const inv2 = await o2('/api/members/invite', { method: 'POST', body: { email: 'dan@x.test' } });
  assert.equal((await dan('/api/members/accept', { method: 'POST', body: { token: inviteLinkToken(inv2) } })).status, 409);
  const bad = await R.cl()('/api/auth/login', { method: 'POST', body: { email: 'dan@x.test', password: PW, invite: 'nope' } }); assert.equal(bad.status, 200, 'malformed invite never breaks sign-in');
});

test('gifted Restauranteur keeps Restauranteur in a Gastronomique household; admin-owned household gives Restauranteur even during the trial', async () => {
  const R = await rig({ admin: 'boss@x.test' }); const o = await owner(R);
  const lee = R.cl(); await lee('/api/auth/register', { method: 'POST', body: { email: 'lee@x.test', password: PW } }); const id = R.byEmail('lee@x.test').id;
  await R.IMAGES.put(`grant/${id}`, JSON.stringify({ member: [{ plan: 'restaurant', months: 12, code8: 'TESTCODE' }] }));
  assert.equal((await lee('/api/me')).body.user.planName, 'Restauranteur');
  const inv = await o('/api/members/invite', { method: 'POST', body: { email: 'lee@x.test' } });
  const a = await lee('/api/members/accept', { method: 'POST', body: { token: inviteLinkToken(inv) } }); assert.equal(a.status, 200);
  assert.equal(a.body.user.planName, 'Restauranteur'); assert.equal(a.body.user.restaurateur, true); assert.equal(a.body.user.household.role, 'member'); assert.ok(a.body.user.gift);
  // admin owner: associate gets Restauranteur; a brand-new trial account must not be held back by the trial flag
  const boss = await owner(R, 'boss@x.test', 'free'); const inv2 = await boss('/api/members/invite', { method: 'POST', body: { email: 'new@x.test' } });
  assert.match(mails[mails.length - 1].subject, /Restauranteur household/);
  const nw = await R.cl()('/api/auth/register', { method: 'POST', body: { email: 'new@x.test', password: PW, invite: inviteLinkToken(inv2) } });
  assert.equal(nw.body.household, 'joined'); assert.equal(nw.body.user.planName, 'Restauranteur'); assert.equal(nw.body.user.restaurateur, true); assert.equal(nw.body.user.trial, null);
});
