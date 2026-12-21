/**
 * Minimal GitHub REST helpers for the data files in this repo.
 * Env: GITHUB_TOKEN (contents read/write on the repo).
 */
const OWNER = '100492107';
const REPO = 'dealer-stock-burton';
const BRANCH = 'main';
const GH_TIMEOUT_MS = 15000;

async function gh(path, { raw = false, ...opts } = {}) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN not set on Vercel');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), GH_TIMEOUT_MS);
  try {
    const res = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/${path}`, {
      ...opts,
      signal: ctrl.signal,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        ...(opts.headers || {}),
      },
    });
    const text = await res.text();
    let data = text;
    if (!raw) { try { data = JSON.parse(text); } catch { data = { raw: text }; } }
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read a file on main. Returns { exists, text, sha }.
 * Works past GitHub's 1 MB limit for inline content (falls back to the raw
 * media type, good to 100 MB). Throws on any error other than "not found",
 * so callers never mistake a failed read for an empty file.
 */
async function readFile(path, ref = BRANCH) {
  const meta = await gh(`contents/${path}?ref=${encodeURIComponent(ref)}`);
  if (meta.status === 404) return { exists: false, text: '', sha: null };
  if (meta.status !== 200) throw new Error(`GitHub read ${path} failed (HTTP ${meta.status})`);
  const d = meta.data || {};
  if (d.encoding === 'base64' && typeof d.content === 'string' && (d.content.length || !d.size)) {
    return { exists: true, text: Buffer.from(d.content, 'base64').toString('utf8'), sha: d.sha };
  }
  // Large file: inline content is empty — fetch the raw bytes instead.
  const raw = await gh(`contents/${path}?ref=${encodeURIComponent(ref)}`, {
    raw: true,
    headers: { Accept: 'application/vnd.github.raw' },
  });
  if (raw.status !== 200) throw new Error(`GitHub raw read ${path} failed (HTTP ${raw.status})`);
  return { exists: true, text: raw.data, sha: d.sha };
}

/** Read and parse a JSON file. Missing → fallback. Unparseable → throws (never silently empty). */
async function readJson(path, fallback, ref) {
  const f = await readFile(path, ref);
  if (!f.exists || !f.text.trim()) return { data: fallback, sha: f.sha, text: f.text, exists: f.exists };
  try {
    return { data: JSON.parse(f.text), sha: f.sha, text: f.text, exists: true };
  } catch (e) {
    throw new Error(`${path} is not valid JSON — refusing to continue (${e.message})`);
  }
}

/**
 * Read-modify-write one JSON file with retries when someone else saved first.
 * mutate(current) returns the new object (or throws to abort).
 */
async function updateJsonFile(path, fallback, mutate, message, { attempts = 4, space = 2 } = {}) {
  let lastStatus = 0, lastData = null;
  for (let i = 0; i < attempts; i++) {
    const cur = await readJson(path, fallback);
    const next = mutate(cur.data);
    const content = Buffer.from(JSON.stringify(next, null, space), 'utf8').toString('base64');
    const put = await gh(`contents/${path}`, {
      method: 'PUT',
      body: JSON.stringify({ message, content, branch: BRANCH, ...(cur.sha ? { sha: cur.sha } : {}) }),
    });
    if (put.status === 200 || put.status === 201) return { ok: true, value: next };
    lastStatus = put.status; lastData = put.data;
    // 409 = sha out of date; 422 can mean the same when the file changed under us.
    if (put.status !== 409 && put.status !== 422) break;
    await new Promise(r => setTimeout(r, 250 * (i + 1) + Math.random() * 250));
  }
  return { ok: false, status: lastStatus, detail: lastData };
}

/** Current commit sha at the tip of main. */
async function headSha() {
  const ref = await gh(`git/ref/heads/${BRANCH}`);
  if (ref.status !== 200) throw new Error(`GitHub ref read failed (HTTP ${ref.status})`);
  return ref.data.object.sha;
}

/** Blob sha of a file at a commit (null if it doesn't exist there). */
async function blobShaAt(path, ref) {
  const r = await gh(`contents/${path}?ref=${encodeURIComponent(ref)}`, { headers: { Accept: 'application/vnd.github.object+json' } });
  if (r.status === 404) return null;
  if (r.status !== 200) throw new Error(`GitHub read ${path} failed (HTTP ${r.status})`);
  return r.data.sha;
}

class ConflictError extends Error {}

/**
 * Write several files to main in ONE commit (one Vercel redeploy).
 * files: { 'path.json': 'text content', ... }
 * baseRef: the commit the new content was computed from. If any of these files changed on main
 * since then (e.g. another sync finished first), nothing is written and a ConflictError is thrown.
 */
async function commitFiles(files, message, { attempts = 4, baseRef = null } = {}) {
  const blobs = {};
  for (const [path, text] of Object.entries(files)) {
    const b = await gh('git/blobs', {
      method: 'POST',
      body: JSON.stringify({ content: Buffer.from(text, 'utf8').toString('base64'), encoding: 'base64' }),
    });
    if (b.status !== 201) throw new Error(`GitHub blob for ${path} failed (HTTP ${b.status})`);
    blobs[path] = b.data.sha;
  }
  let lastErr = '';
  for (let i = 0; i < attempts; i++) {
    const parent = await headSha();
    if (baseRef && parent !== baseRef) {
      for (const path of Object.keys(files)) {
        const [a, b] = await Promise.all([blobShaAt(path, baseRef), blobShaAt(path, parent)]);
        if (a !== b) throw new ConflictError(`${path} was updated by another sync while this one was running`);
      }
    }
    const parentCommit = await gh(`git/commits/${parent}`);
    if (parentCommit.status !== 200) throw new Error(`GitHub commit read failed (HTTP ${parentCommit.status})`);
    const tree = await gh('git/trees', {
      method: 'POST',
      body: JSON.stringify({
        base_tree: parentCommit.data.tree.sha,
        tree: Object.entries(blobs).map(([path, sha]) => ({ path, mode: '100644', type: 'blob', sha })),
      }),
    });
    if (tree.status !== 201) throw new Error(`GitHub tree failed (HTTP ${tree.status})`);
    const commit = await gh('git/commits', {
      method: 'POST',
      body: JSON.stringify({ message, tree: tree.data.sha, parents: [parent] }),
    });
    if (commit.status !== 201) throw new Error(`GitHub commit failed (HTTP ${commit.status})`);
    // Fast-forward only: if someone (e.g. a team edit) committed meanwhile, rebuild on top of it.
    const upd = await gh(`git/refs/heads/${BRANCH}`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.data.sha, force: false }),
    });
    if (upd.status === 200) return { ok: true, commit: commit.data.sha };
    lastErr = `HTTP ${upd.status}`;
    await new Promise(r => setTimeout(r, 300 * (i + 1)));
  }
  throw new Error('GitHub branch update failed after retries: ' + lastErr);
}

module.exports = { gh, readFile, readJson, updateJsonFile, commitFiles, headSha, ConflictError, OWNER, REPO, BRANCH };
