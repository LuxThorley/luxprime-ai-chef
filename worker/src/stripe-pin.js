// Stripe account pin (MAOS-21, 2026-12-22): AIChef.food payments must only ever go into the Lux Sanctum account.
// STRIPE_EXPECTED_ACCOUNT (var) names the only account allowed. Before any Stripe call that creates a checkout,
// portal session, customer or subscription item, the Worker resolves which account STRIPE_SECRET_KEY belongs to
// and refuses ("payments paused") unless it is exactly the expected account. Fails closed: an unset pin, an
// unverifiable key or a Stripe error all pause payments rather than risk charging into the wrong account.
const PIN_CACHE = new Map();
const PIN_TTL_MS = 5 * 60 * 1000;

export function clearPinCache() { PIN_CACHE.clear(); }

async function getJson(key, path, fetchImpl) {
  const r = await fetchImpl(`https://api.stripe.com/v1/${path}`, { headers: { Authorization: `Bearer ${key}` } });
  let d = {}; try { d = await r.json(); } catch {}
  return { status: r.status, ok: r.ok, d };
}

export async function checkAccountPin(env, { fetchImpl = fetch, force = false } = {}) {
  const expected = String((env && env.STRIPE_EXPECTED_ACCOUNT) || '').trim();
  const key = String((env && env.STRIPE_SECRET_KEY) || '');
  if (!expected) return { pinned: false, expected: null, resolved: null, reason: 'pin_not_configured' };
  if (!key) return { pinned: false, expected, resolved: null, reason: 'stripe_not_configured' };
  const cacheKey = `${expected}|${key.slice(0, 12)}|${key.slice(-6)}`;
  const hit = !force && PIN_CACHE.get(cacheKey);
  if (hit && Date.now() - hit.at < PIN_TTL_MS) return hit.res;
  let res;
  try {
    const a = await getJson(key, 'account', fetchImpl);
    let resolved = null;
    if (a.ok && a.d && a.d.id) resolved = String(a.d.id);
    else if (a.status === 403 && a.d && a.d.error) {
      // Restricted key without account read: Stripe names the key's account in the permission error.
      // Cross-check by retrieving an account-scoped Lux Sanctum price, so the name alone is not trusted.
      const m = /on account '(acct_[A-Za-z0-9]+)'/.exec(String(a.d.error.message || ''));
      const probe = String(env.STRIPE_PIN_PROBE_PRICE || env.STRIPE_PRICE_CHEF_DE_PARTIE || '').trim();
      if (m && probe) {
        const p = await getJson(key, `prices/${encodeURIComponent(probe)}`, fetchImpl);
        if (p.ok && p.d && p.d.id === probe) resolved = m[1];
      }
    }
    const pinned = !!resolved && resolved === expected;
    res = { pinned, expected, resolved, reason: pinned ? 'verified' : resolved ? 'account_mismatch' : 'account_unverifiable' };
  } catch {
    return { pinned: false, expected, resolved: null, reason: 'verification_error' }; // not cached
  }
  PIN_CACHE.set(cacheKey, { at: Date.now(), res });
  return res;
}

// Webhook: direct-account events carry no `account` field; Connect events do. Reject any event naming another account.
export function webhookAccountOk(env, event) {
  const expected = String((env && env.STRIPE_EXPECTED_ACCOUNT) || '').trim();
  if (!expected) return false;
  return !(event && event.account) || String(event.account) === expected;
}
