/**
 * Shared sign-in helpers (used by api/login, api/save-override, api/sync-stock).
 *
 * Credentials and env vars are unchanged:
 *   MANAGER_USER (default "manager")  MANAGER_PASSWORD
 *   SALES_USER   (default "sales")    SALES_PASSWORD
 *   AUTH_USERS_JSON (optional extra users)  AUTH_SECRET (optional token signing key)
 */
const crypto = require('crypto');

function usersFromEnv() {
  const list = [];
  const mu = (process.env.MANAGER_USER || 'manager').trim();
  const mp = process.env.MANAGER_PASSWORD || '';
  const su = (process.env.SALES_USER || 'sales').trim();
  const sp = process.env.SALES_PASSWORD || '';
  if (mp) list.push({ username: mu.toLowerCase(), password: mp, role: 'manager', name: 'Manager' });
  if (sp) list.push({ username: su.toLowerCase(), password: sp, role: 'sales', name: 'Sales' });
  try {
    const extra = JSON.parse(process.env.AUTH_USERS_JSON || '[]');
    if (Array.isArray(extra)) {
      for (const u of extra) {
        if (u && u.username && u.password && u.role) {
          list.push({
            username: String(u.username).toLowerCase().trim(),
            password: String(u.password),
            role: u.role === 'manager' ? 'manager' : 'sales',
            name: u.name || u.username,
          });
        }
      }
    }
  } catch (_) {}
  return list;
}

/**
 * Signing key. Same order as before (AUTH_SECRET, then MANAGER_PASSWORD) so
 * existing sign-ins stay valid. The old hard-coded fallback string is gone:
 * with no secret at all, no tokens are issued or accepted.
 */
function secret() {
  return process.env.AUTH_SECRET || process.env.MANAGER_PASSWORD || process.env.SALES_PASSWORD || process.env.AUTH_USERS_JSON || '';
}

/** Constant-time string comparison (avoids leaking how much of a value matched). */
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb) && String(a).length === String(b).length;
}

function findUser(username, password) {
  let match = null;
  for (const u of usersFromEnv()) {
    // Check every user so timing doesn't reveal which usernames exist.
    const ok = safeEqual(u.username, username) & safeEqual(u.password, password);
    if (ok && !match) match = u;
  }
  return match;
}

function signToken(payload) {
  const key = secret();
  if (!key) throw new Error('Login not configured');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', key).update(body).digest('base64url');
  return body + '.' + sig;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const key = secret();
  if (!key) return null;
  const [body, sig] = token.split('.');
  const expect = crypto.createHmac('sha256', key).update(body).digest('base64url');
  if (!safeEqual(sig || '', expect)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (data.exp && Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function bearer(req) {
  const auth = (req.headers && req.headers.authorization) || '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
}

/** Signed-in user from the request's Authorization header, or null. */
function userFromRequest(req) {
  return verifyToken(bearer(req));
}

module.exports = { usersFromEnv, findUser, signToken, verifyToken, userFromRequest, bearer, safeEqual };
