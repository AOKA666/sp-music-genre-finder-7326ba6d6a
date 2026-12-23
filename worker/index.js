/* Shipsite Worker for sp-music-genre-finder-7326ba6d6a.
   - Non-API requests pass through unchanged to the static assets binding (env.ASSETS).
   - POST /api/_site/events validates the measurement kit's {name, path, props, sid},
     sanitizes it (no raw URLs, query strings or visitor identifiers) and stores one row
     in the shipsite_events D1 table (binding DB) with an "evt_" + 16-hex id.
   - Server-only payment funnel names (checkout_*, purchase, refund, paid_task,
     payment_failed) are refused with HTTP 400 and never stored; only Worker code may
     write them, with "evs_" + 16-hex ids, via the single reportSiteEvent helper below.
   - DNT/GPC decline skips persistence. No cleanup or deletion trigger here: removing
     rows older than 90 days requires separate owner authorization. BILLING_DB and every
     unrelated binding are untouched. */

const NAME_RE = /^[a-z][a-z0-9_]{1,39}$/;
const SID_RE = /^[0-9a-f]{16}$/;
const UTM_RE = /^[A-Za-z0-9_.:-]{1,40}$/;
const CODE_RE = /^[a-z0-9_]{1,40}$/;
const VERSION_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

const UTM_KEYS = new Set(["utm_source", "utm_medium", "utm_campaign", "utm_content"]);
const NEXT_VALUES = new Set(["play", "download", "adjust", "retry", "another", "leave"]);
const OUTCOME_VALUES = new Set(["ok", "error", "stopped"]);
const LANE_VALUES = new Set(["device", "cloud"]);
// Only ever present on consented "session"-mode events; aggregate rows keep none of these.
const SESSION_ONLY_KEYS = new Set(["attempt_id", "ref", "sfr", "landing"]);

// Written only by Worker code (checkout/payment paths). A browser report of these
// names is never trusted: refused with HTTP 400, nothing stored.
const SERVER_ONLY_EVENTS = new Set([
  "checkout_started",
  "checkout_completed",
  "checkout_expired",
  "checkout_error",
  "payment_failed",
  "purchase",
  "refund",
  "paid_task"
]);

const MAX_PROPS = 16;
const MAX_VALUE_CHARS = 120;
const MAX_BODY_CHARS = 8192;
const RATE_LIMIT_PER_MINUTE = 60;
const RATE_WINDOW_MS = 60000;

const rateBuckets = new Map();

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

function newEventId(prefix) {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, "0");
  return prefix + hex;
}

function cleanPath(value) {
  let p = typeof value === "string" ? value : "";
  if (/:\/\//.test(p)) {
    try {
      p = new URL(p).pathname;
    } catch (e) {
      return "/";
    }
  }
  const cut = p.search(/[?#]/);
  if (cut >= 0) p = p.slice(0, cut); // never a query string
  if (!p.startsWith("/")) p = "/" + p;
  return p.slice(0, 200) || "/";
}

function isFreeTextOrLink(value) {
  return (
    /:\/\//.test(value) ||
    value.startsWith("www.") ||
    value.includes("?") ||
    value.includes("@") ||
    /\s/.test(value)
  );
}

function sanitizeProps(rawProps, sid) {
  const out = {};
  if (!rawProps || typeof rawProps !== "object" || Array.isArray(rawProps)) return out;
  let kept = 0;
  for (const entry of Object.entries(rawProps)) {
    if (kept >= MAX_PROPS) break;
    const key = typeof entry[0] === "string" ? entry[0] : "";
    if (!CODE_RE.test(key)) continue;
    if (key === "sid" || /email|phone|address|token|secret|apikey|user_?id|session/.test(key)) continue;
    if (SESSION_ONLY_KEYS.has(key) && !sid) continue; // aggregate mode keeps no identifiers
    const value = entry[1];
    if (typeof value === "boolean") {
      out[key] = value;
      kept++;
      continue;
    }
    if (typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 1e15) {
      out[key] = value;
      kept++;
      continue;
    }
    if (typeof value !== "string") continue;
    const v = value.trim().slice(0, MAX_VALUE_CHARS);
    if (!v || isFreeTextOrLink(v)) continue;
    if (key.startsWith("utm_")) {
      if (UTM_KEYS.has(key) && UTM_RE.test(v)) {
        out[key] = v;
        kept++;
      }
      continue;
    }
    if (key === "reason" && !CODE_RE.test(v)) continue; // a short code, never the error's text
    if (key === "next" && !NEXT_VALUES.has(v)) continue;
    if (key === "outcome" && !OUTCOME_VALUES.has(v)) continue;
    if (key === "lane" && !LANE_VALUES.has(v)) continue;
    out[key] = v;
    kept++;
  }
  return out;
}

function rateLimited(key) {
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    if (rateBuckets.size > 1000) {
      for (const [k, v] of rateBuckets) if (v.resetAt <= now) rateBuckets.delete(k);
    }
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return false;
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT_PER_MINUTE;
}

// The one shipsite_events write path: browser events get "evt_" ids, Worker-only
// payment funnel events (options.server) get "evs_" ids. Never logs request data.
async function reportSiteEvent(env, input, options) {
  const server = !!(options && options.server);
  const raw = input && typeof input === "object" ? input : {};
  const name = typeof raw.name === "string" ? raw.name : "";
  if (!NAME_RE.test(name)) return null;
  if (!server && SERVER_ONLY_EVENTS.has(name)) return null;
  const sid = SID_RE.test(typeof raw.sid === "string" ? raw.sid : "") ? raw.sid : "";
  const props = sanitizeProps(raw.props, sid);
  if (props.probe) props.probe = 1;
  else delete props.probe;
  if (options && options.probe) props.probe = 1;
  if (
    server &&
    name === "checkout_started" &&
    typeof env.SHIPSITE_EVENT_VERSION === "string" &&
    VERSION_RE.test(env.SHIPSITE_EVENT_VERSION)
  ) {
    props.site_version_id = env.SHIPSITE_EVENT_VERSION; // server-created only, never a browser claim
  }
  const row = {
    id: newEventId(server && SERVER_ONLY_EVENTS.has(name) ? "evs_" : "evt_"),
    name,
    path: cleanPath(raw.path),
    props: Object.keys(props).length ? JSON.stringify(props) : null,
    occurred_at: new Date().toISOString(),
    sid
  };
  const stored = await insertEventRow(env, row);
  return { row, stored };
}

async function insertEventRow(env, row) {
  const db = env.DB; // the event D1 database the Worker already binds in wrangler.json
  if (!db || typeof db.prepare !== "function") return false;
  await db
    .prepare("INSERT INTO shipsite_events (id, name, path, props, occurred_at, sid) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .bind(row.id, row.name, row.path, row.props, row.occurred_at, row.sid)
    .run();
  return true;
}

async function handleSiteEvents(request, env) {
  if (request.method !== "POST") {
    const res = jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
    res.headers.set("allow", "POST");
    return res;
  }
  // Declined measurement (DNT / Global Privacy Control): answer, persist nothing.
  if (request.headers.get("dnt") === "1" || request.headers.get("sec-gpc") === "1") {
    return jsonResponse({ ok: true, stored: false, reason: "privacy_opt_out" }, 200);
  }
  const text = await request.text();
  if (text.length > MAX_BODY_CHARS) return jsonResponse({ ok: false, error: "invalid_body" }, 400);
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return jsonResponse({ ok: false, error: "invalid_json" }, 400);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return jsonResponse({ ok: false, error: "invalid_body" }, 400);
  }
  const name = typeof raw.name === "string" ? raw.name : "";
  if (!NAME_RE.test(name)) return jsonResponse({ ok: false, error: "invalid_name" }, 400);
  if (SERVER_ONLY_EVENTS.has(name)) {
    // e.g. run_qa_checks posting checkout_completed expects this 400; nothing is stored.
    return jsonResponse({ ok: false, error: "reserved_name" }, 400);
  }
  const sid = SID_RE.test(typeof raw.sid === "string" ? raw.sid : "") ? raw.sid : "";
  const probeHeader = request.headers.get("x-shipsite-probe") || request.headers.get("x-shipsite-qa-visit");
  if (rateLimited(sid || request.headers.get("cf-connecting-ip") || "unknown")) {
    return jsonResponse({ ok: false, error: "rate_limited" }, 429);
  }
  try {
    const result = await reportSiteEvent(
      env,
      { name, path: raw.path, props: raw.props, sid },
      { probe: !!probeHeader }
    );
    if (!result) return jsonResponse({ ok: false, error: "invalid_event" }, 400);
    return jsonResponse({ ok: true, stored: result.stored, id: result.row.id }, 200);
  } catch (e) {
    return jsonResponse({ ok: false, error: "storage_failed" }, 500);
  }
}

export default {
  async fetch(request, env) {
    let pathname = "/";
    try {
      pathname = new URL(request.url).pathname;
    } catch (e) {
      /* fall through to assets */
    }
    const route = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
    if (route === "/api/_site/events") return handleSiteEvents(request, env);
    // Everything else is the static site, served unchanged from ./public.
    try {
      return await env.ASSETS.fetch(request);
    } catch (e) {
      return new Response("Not found", { status: 404 });
    }
  }
};
