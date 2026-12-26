// The smallest Supabase client that does what Nextracker needs: email/password
// sign-in, a token that refreshes itself, and REST calls.
// No SDK, no build step: it is a plain ES module the page imports.
//
// Web app version of the extension's sb.js: the only change is storage. The
// extension kept the session and the connection settings in chrome.storage.local;
// a page keeps them in localStorage, so the two APIs are the same shape.
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";

const CFG_KEY = "nx.cfg";
const SESSION_KEY = "nx.session";

function readJSON(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || "null");
  } catch {
    return null;
  }
}

function writeJSON(key, value) {
  if (value == null) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify(value));
}

export async function getConfig() {
  const cfg = readJSON(CFG_KEY) || {};
  return {
    url: (cfg.url || SUPABASE_URL || "").replace(/\/+$/, ""),
    anon: cfg.anon || SUPABASE_ANON_KEY || "",
  };
}

export async function saveConfig(cfg) {
  writeJSON(CFG_KEY, cfg);
}

export async function getSession() {
  return readJSON(SESSION_KEY);
}

async function saveSession(session) {
  writeJSON(SESSION_KEY, session);
}

export async function signOut() {
  await saveSession(null);
}

function errorFrom(status, body) {
  let message = body && (body.msg || body.message || body.error_description || body.error);
  if (!message && typeof body === "string") message = body;
  if (status === 400 && /invalid.*grant|invalid login/i.test(message || "")) {
    message = "Wrong email or password";
  }
  if (status === 401 && !message) message = "Sign in again";
  return new Error(message || ("Request failed (" + status + ")"));
}

async function postAuth(path, payload) {
  const cfg = await getConfig();
  const res = await fetch(cfg.url + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: cfg.anon },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw errorFrom(res.status, body);
  return body;
}

export async function signIn(email, password) {
  const data = await postAuth("/auth/v1/token?grant_type=password",
    { email: email.trim(), password });
  const session = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Math.floor(Date.now() / 1000) + (data.expires_in || 3600),
    user_id: data.user && data.user.id,
    email: data.user && data.user.email,
  };
  await saveSession(session);
  return session;
}

async function refreshSession(session) {
  const data = await postAuth("/auth/v1/token?grant_type=refresh_token",
    { refresh_token: session.refresh_token });
  const next = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Math.floor(Date.now() / 1000) + (data.expires_in || 3600),
    user_id: data.user && data.user.id,
    email: data.user && data.user.email,
  };
  await saveSession(next);
  return next;
}

export async function token() {
  const session = await getSession();
  if (!session) throw new Error("Sign in first");
  if (session.expires_at - 60 > Math.floor(Date.now() / 1000)) return session.access_token;
  const next = await refreshSession(session);
  return next.access_token;
}

// One REST call. Retries once through a token refresh, which is what an expired
// session looks like after the browser has been closed overnight.
export async function request(path, options = {}) {
  const cfg = await getConfig();
  const send = async (bearer) => {
    const headers = Object.assign({
      apikey: cfg.anon,
      Authorization: "Bearer " + bearer,
      "Content-Type": "application/json",
    }, options.headers || {});
    if (options.prefer) headers.Prefer = options.prefer;
    return fetch(cfg.url + path, {
      method: options.method || "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  };

  let bearer = await token();
  let res = await send(bearer);
  if (res.status === 401) {
    const session = await getSession();
    if (!session) throw new Error("Sign in first");
    const next = await refreshSession(session);
    res = await send(next.access_token);
  }
  if (res.status === 204) return null;
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const err = errorFrom(res.status, body);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

const q = encodeURIComponent;

export const db = {
  select(table, filter = "", { order, limit } = {}) {
    let path = "/rest/v1/" + table + (filter ? "?" + filter : "");
    if (order) path += (filter ? "&" : "?") + "order=" + order;
    if (limit) path += "&limit=" + limit;
    return request(path);
  },
  insert(table, rows) {
    return request("/rest/v1/" + table, {
      method: "POST", body: rows, prefer: "return=representation",
    });
  },
  update(table, filter, patch) {
    return request("/rest/v1/" + table + "?" + filter, {
      method: "PATCH", body: patch, prefer: "return=representation",
    });
  },
  remove(table, filter) {
    return request("/rest/v1/" + table + "?" + filter, {
      method: "DELETE", prefer: "return=representation",
    });
  },
  eq(value) { return "eq." + q(value); },
};

export async function myAccount() {
  const session = await getSession();
  if (!session) return null;
  const rows = await db.select("accounts", "id=eq." + q(session.user_id) + "&select=*");
  return rows && rows[0] ? rows[0] : null;
}

export async function settings() {
  const rows = await db.select("settings", "select=key,value");
  const out = {};
  (rows || []).forEach((row) => {
    out[row.key] = row.value === true || row.value === false ? row.value : Number(row.value);
  });
  return out;
}
