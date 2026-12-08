// Cubers accounts: thin client for the Supabase functions (see sql/accounts.sql).
// The database does the password checking and lockouts; this file only forwards calls and caches a little.
// The key below is a *publishable* key (safe to ship; the tables themselves are locked).
const URL_BASE = (process.env.SUPABASE_URL || 'https://ppgjtietrsqhejukfnxc.supabase.co').replace(/\/$/, '');
const KEY = process.env.SUPABASE_KEY || 'sb_publishable_Qw9JHfN2YX_-uvm2XGwk9w_s3oUbHAM';

async function rpc(fn, args) {
  try {
    const r = await fetch(URL_BASE + '/rest/v1/rpc/' + fn, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: KEY, Authorization: 'Bearer ' + KEY },
      body: JSON.stringify(args || {}),
      signal: AbortSignal.timeout(6000)
    });
    if (!r.ok) return { ok: false, err: 'down' };
    return await r.json();
  } catch (e) { return { ok: false, err: 'down' }; }
}

// token -> { name, color, until }  (verified tokens are trusted for a minute)
const verified = new Map();
const takenCache = new Map();    // lower name -> { v, until }

async function verify(token) {
  token = String(token || '').slice(0, 80);
  if (!token) return { ok: false };
  const c = verified.get(token);
  if (c && c.until > Date.now()) return { ok: true, name: c.name, color: c.color, admin: c.admin };
  const r = await rpc('cubers_verify', { p_token: token });
  if (r && r.ok) verified.set(token, { name: r.name, color: r.color, admin: !!r.admin, until: Date.now() + 60000 });
  else verified.delete(token);
  return r || { ok: false };
}
async function nameTaken(name) {
  const k = String(name || '').trim().toLowerCase();
  const c = takenCache.get(k);
  if (c && c.until > Date.now()) return c.v;
  const r = await rpc('cubers_name_taken', { p_name: name });
  const v = r === true;                                   // if the database is down, treat names as free
  if (r === true || r === false) takenCache.set(k, { v, until: Date.now() + 30000 });
  if (takenCache.size > 2000) takenCache.clear();
  return v;
}
const signup = async (name, pass, color) => { const r = await rpc('cubers_signup', { p_name: name, p_pass: pass, p_color: color }); if (r.ok) takenCache.delete(String(name).trim().toLowerCase()); return r; };
const login = (name, pass) => rpc('cubers_login', { p_name: name, p_pass: pass });
const logout = (token) => { verified.delete(token); return rpc('cubers_logout', { p_token: token }); };
const changePass = async (token, oldp, newp) => { verified.delete(token); const r = await rpc('cubers_change_pass', { p_token: token, p_old: oldp, p_new: newp }); return r; };
const setColor = (token, color) => { verified.delete(token); return rpc('cubers_set_color', { p_token: token, p_color: color }); };
const friends = (token) => rpc('cubers_friends', { p_token: token });
const friendRequest = (token, name) => rpc('cubers_friend_request', { p_token: token, p_name: name });
const friendRespond = (token, name, accept) => rpc('cubers_friend_respond', { p_token: token, p_name: name, p_accept: !!accept });
const friendRemove = (token, name) => rpc('cubers_friend_remove', { p_token: token, p_name: name });

const forget = (name) => { const k = String(name).toLowerCase(); for (const [t, c] of verified) if (c.name.toLowerCase() === k) verified.delete(t); };
const ban = async (token, name, on, reason) => { const r = await rpc('cubers_admin_ban', { p_token: token, p_name: name, p_ban: !!on, p_reason: reason || '' }); if (r && r.ok) forget(name); return r; };

module.exports = { forget, ban, verify, nameTaken, signup, login, logout, changePass, setColor, friends, friendRequest, friendRespond, friendRemove };
