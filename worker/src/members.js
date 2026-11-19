// Gastronomique household seats. An associate's effective plan is derived at request time from the owner's live subscription.
import plansMod from '../../src/plans.js';
import giftMod from '../../src/gift.js';
import { randomId } from './crypto.js';
import verifyMod from '../../src/verify.js';
const { canOwnSeats, isPremium, seatCap } = plansMod;

// Returns the user with an in-memory Gastronomique plan if they are an active associate of an entitled owner (never written to D1).
export async function effectiveUser(DB, u0, KV) {
  // Prepaid gift grants (KV) apply first, then the site trial, then household seats.
  if (!u0) return u0; const u = plansMod.withTrial(KV ? await giftMod.grantFor(KV, u0).catch(() => u0) : u0);
  const m = await DB.prepare("SELECT o.* , m.id AS member_id FROM plan_members m JOIN users o ON o.id=m.owner_id WHERE m.user_id=? AND m.status='active'").bind(u.id).first();
  if (!m || !canOwnSeats(m)) return u;
  const grant = plansMod.associatePlan(m);
  const own = isPremium(u) && !u._trial && (grant === 'restaurant' ? u.plan === 'restaurant' : ['gastronomique', 'family', 'head', 'restaurant'].includes(u.plan));
  return own ? { ...u, _associateOf: m.id, _ownerName: m.name || m.email } : { ...u, plan: grant, sub_status: 'active', _trial: false, _associateOf: m.id, _ownerName: m.name || m.email, _ownPlan: u.plan };
}
export async function listMembers(DB, owner) {
  const { results } = await DB.prepare('SELECT m.id, m.email, m.status, m.created_at, m.joined_at, u.name FROM plan_members m LEFT JOIN users u ON u.id=m.user_id WHERE m.owner_id=? ORDER BY m.id').bind(owner.id).all();
  return { seats: seatCap(), used: 1 + results.length, members: results };
}
export async function invite(DB, owner, email) {
  if (!canOwnSeats(owner)) return { error: 'Household seats come with Gastronomique', status: 402 };
  if (email === String(owner.email).toLowerCase()) return { error: 'You already hold the owner seat', status: 400 };
  const { used } = await listMembers(DB, owner); if (used >= seatCap()) return { error: `All ${seatCap()} seats are in use — remove someone first`, status: 409 };
  const token = randomId(24);
  const r = await DB.prepare("INSERT INTO plan_members(owner_id,email,token) VALUES(?,?,?) ON CONFLICT(owner_id,email) DO NOTHING").bind(owner.id, email, token).run();
  if (!r.meta.changes) return { error: 'That person is already invited', status: 409 };
  const row = await DB.prepare('SELECT id FROM plan_members WHERE token=?').bind(token).first();
  return { token, id: row && row.id };
}
// An invite token that was delivered to the invited address proves control of that address (same proof as the verify email).
const MAILED = id => `hh-mailed/${id}`;
export const markMailed = (KV, id) => KV && id ? KV.put(MAILED(id), '1', { expirationTtl: 90 * 86400 }).catch(() => {}) : null;
const wasMailed = async (KV, id) => !!(KV && id && await KV.get(MAILED(id)).catch(() => null));
// Join a household from an invite token. The token (48 hex, secret) plus a matching account email are required; email
// verification is NOT a precondition (the old 403 left invited sign-ups stranded on the trial). If the invite was emailed,
// joining also marks the address verified and retires any outstanding verify link. Atomic: one D1 batch.
export async function accept(DB, u, token, KV) {
  const m = await DB.prepare('SELECT m.*, o.email AS owner_email FROM plan_members m JOIN users o ON o.id=m.owner_id WHERE m.token=?').bind(token).first();
  if (!m) return { error: 'This invite is no longer valid', status: 404 };
  if (m.owner_id === u.id) return { error: 'This is your own invite link', status: 400 };
  if (String(u.email).toLowerCase() !== String(m.email).toLowerCase()) return { error: `This invite was sent to ${m.email} — sign in with that address to accept`, status: 403 };
  if (m.status === 'active') return m.user_id === u.id ? { ok: true, already: true } : { error: 'This invite has already been used', status: 409 };
  const other = await DB.prepare("SELECT 1 FROM plan_members WHERE user_id=? AND status='active'").bind(u.id).first(); if (other) return { error: 'You are already a member of another household — leave it first', status: 409 };
  const verifyNow = !verifyMod.isVerified(u) && await wasMailed(KV, m.id);
  const joined = "EXISTS (SELECT 1 FROM plan_members WHERE id=? AND user_id=? AND status='active')";
  const stmts = [DB.prepare("UPDATE plan_members SET user_id=?, status='active', joined_at=CURRENT_TIMESTAMP WHERE id=? AND status='invited' AND NOT EXISTS (SELECT 1 FROM plan_members WHERE user_id=? AND status='active')").bind(u.id, m.id, u.id)];
  if (verifyNow) stmts.push(DB.prepare(`UPDATE users SET email_verified=1, verified_at=? WHERE id=? AND email_verified=0 AND ${joined}`).bind(Date.now(), u.id, m.id, u.id),
    DB.prepare(`DELETE FROM email_tokens WHERE user_id=? AND purpose='verify' AND ${joined}`).bind(u.id, m.id, u.id));
  let res; try { res = await DB.batch(stmts); } catch (e) { return { error: 'You are already a member of another household — leave it first', status: 409 }; }
  if (!res[0].meta.changes) return { error: 'This invite has just been used or you joined another household — refresh and try again', status: 409 };
  return { ok: true, verified: verifyNow };
}
// For a verified account: join the oldest pending invite addressed to its email from an owner who can hold seats.
// Called after sign-in, after email verification and from /api/me, so a verified invitee never has to find the link again.
export async function acceptPending(DB, u, KV) {
  if (!u || !verifyMod.isVerified(u) || u._associateOf) return null;
  const { results } = await DB.prepare("SELECT m.token, o.* FROM plan_members m JOIN users o ON o.id=m.owner_id WHERE m.email=? AND m.status='invited' AND m.owner_id<>? ORDER BY m.id LIMIT 5").bind(String(u.email).toLowerCase(), u.id).all();
  const pick = (results || []).find(o => canOwnSeats(o)); if (!pick) return null;
  return accept(DB, u, pick.token, KV);
}
export const remove = (DB, owner, id) => DB.prepare('DELETE FROM plan_members WHERE id=? AND owner_id=?').bind(id, owner.id).run();
export const leave = (DB, u) => DB.prepare('DELETE FROM plan_members WHERE user_id=?').bind(u.id).run();
