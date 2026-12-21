/**
 * POST /api/login — { username, password } → { ok, role, name, token }
 * GET  /api/login — check a token (Authorization: Bearer …)
 * Env (set in Vercel):
 *   MANAGER_USER (default manager)  MANAGER_PASSWORD
 *   SALES_USER   (default sales)    SALES_PASSWORD
 *   AUTH_SECRET  (optional, for token signing)
 */
const { usersFromEnv, findUser, signToken, verifyToken, bearer } = require('../lib/auth');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();

  if (req.method === 'GET') {
    const token = bearer(req) || (req.query && req.query.token);
    const data = verifyToken(token);
    if (!data) return res.status(401).json({ ok: false, error: 'Not signed in' });
    return res.status(200).json({ ok: true, role: data.role, name: data.name, username: data.u });
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { return res.status(400).json({ error: 'Invalid JSON' }); }
  }
  body = body || {};
  const username = String(body.username || '').toLowerCase().trim();
  const password = String(body.password || '');
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });

  if (!usersFromEnv().length) {
    return res.status(503).json({
      ok: false,
      error: 'Login not configured. Set MANAGER_PASSWORD and SALES_PASSWORD in Vercel env.',
    });
  }

  const match = findUser(username, password);
  if (!match) return res.status(401).json({ ok: false, error: 'Invalid username or password' });

  const exp = Date.now() + 12 * 60 * 60 * 1000;
  const token = signToken({ u: match.username, role: match.role, name: match.name, exp });
  return res.status(200).json({
    ok: true,
    role: match.role,
    name: match.name,
    username: match.username,
    token,
    exp,
  });
};

module.exports.verifyToken = verifyToken;
