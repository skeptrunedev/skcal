import { Hono } from "hono";
import type { Context } from "hono";
import { drizzle } from "drizzle-orm/d1";
import { summarizeWeightHistory } from "./weight-history";
import { buildUserQuery, buildUserWrite, USER_SQL_MAX_ROWS, USER_SQL_SCHEMA, USER_SQL_WRITE_RULES } from "./user-sql";
import { aiCreate, aiStream, type AiContentPart, type AiImagePart, type AiMessage, type AiTool } from "./ai";
import { and, asc, desc, eq, gte, inArray, like, lt, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPTransport } from "@hono/mcp";
import { z } from "zod";
import * as schema from "../db/schema";
import { isValidTimeZone, localDayInTz, localTimeLineInTz, nextFireAt, offsetMinutesToTz, parseDays, zonedTimeToUtc } from "./reminders";
import { getAuth, SMS_ONLY_MESSAGE, smsAllowed, twilioVerify } from "./auth";
import { jsonResponse, trainingRoutes } from "./training-routes";
import { endPhaseForUser, estimateTdee, listPhasesForUser, phaseLine, phaseProgress, startPhaseForUser, updatePhaseForUser, type PhaseOut } from "./phases";
import {
  addDayForUser,
  addSetForUser,
  addSlotForUser,
  completeSessionForUser,
  uncompleteSessionForUser,
  createMesocycleForUser,
  currentSessionForUser,
  deleteDayForUser,
  deleteMesocycleForUser,
  deleteSetForUser,
  deleteSlotForUser,
  getMesocycleForUser,
  getSessionForUser,
  listExercisesForUser,
  listMesocyclesForUser,
  logSetsForUser,
  setFeedbackForUser,
  swapExerciseForUser,
  trainingLines,
  updateDayForUser,
  updateMesocycleForUser,
  updateSetForUser,
} from "./training-store";
import { MUSCLES, TEMPLATES } from "./training-data";
import { FEEDBACK_SCALES } from "./training";
import {
  APPLE_BUNDLE_ID,
  APPLE_PRODUCT_IDS,
  appleBillingState,
  appleGetSubscriptionState,
  appleGetTransaction,
  appleIapConfigured,
  billingRowActive,
  decodeJwsPayload,
  type AppleNotificationPayload,
  type AppleTransactionInfo,
} from "./apple";
import { oAuthDiscoveryMetadata, oAuthProtectedResourceMetadata } from "better-auth/plugins";
import type { DashboardData, Targets } from "../shared/types";
import { lbToKg, inToCm, MEASUREMENT_SITES, API_SCOPES } from "../shared/types";
// Generated from the @openapi JSDoc comments by scripts/gen-openapi.mjs
// (runs as the build's prebuild step). Served verbatim at /openapi.json and
// lazy-loaded there so normal API isolates don't parse the 145 KB JSON at boot.
let openapiDocCache: Record<string, unknown> | null = null;

type Bindings = {
  ASSETS: Fetcher;
  DB: D1Database;
  PHOTOS: R2Bucket;
  INGEST_TOKEN?: string;
  INGEST_USER_EMAIL?: string;
  MORPH_API_KEY?: string;
  // ---- Better Auth (self-hosted auth, replacing Cloudflare Access) ----
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  SMTP_FROM?: string;
  // When set (local dev + tests), unauthenticated requests fall back to a dev
  // identity instead of being rejected. Unset in production ⇒ 401.
  AUTH_DEV_BYPASS?: string;
  // ---- Stripe billing (dormant: skcal is free; see "Stripe billing" below) ----
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  // ---- Apple in-app purchase (StoreKit 2 + App Store Server API) ----
  // An App Store Connect "In-App Purchase" key (NOT the App Store Connect API
  // key used for submissions). Unset today, so /api/apple/* answers 503 with
  // code "iap_not_configured" until they are set.
  APPLE_IAP_KEY_ID?: string;
  APPLE_IAP_ISSUER_ID?: string;
  APPLE_IAP_PRIVATE_KEY?: string;
  // ---- Linked channels (phone verification) + messaging-agent service auth ----
  TWILIO_API_KEY_SID?: string;
  TWILIO_API_KEY_SECRET?: string;
  TWILIO_VERIFY_SERVICE_SID?: string;
  // Shared secret for the iMessage/Telegram agent daemon: lets it act on behalf
  // of the account a channel resolves to (Authorization: Bearer <this> +
  // x-skcal-channel header).
  AGENT_SERVICE_TOKEN?: string;
  PHOTON_PROJECT_ID?: string;
  PHOTON_ACCESS_TOKEN?: string;
  AI?: { run: (model: string, inputs: Record<string, unknown>) => Promise<unknown> };
};

type Variables = { email: string };

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
// One drizzle client per D1 binding per isolate; avoids rebuilding the query
// builder proxy on every request.
const makeDb = (d1: D1Database) => drizzle(d1, { schema });
const dbCache = new WeakMap<D1Database, ReturnType<typeof makeDb>>();
const db = (c: { env: Bindings }) => {
  let d = dbCache.get(c.env.DB);
  if (!d) {
    d = makeDb(c.env.DB);
    dbCache.set(c.env.DB, d);
  }
  return d;
};

// A self-destructing service worker for retired origins (telemetry.* and
// skcal.skeptrune.com). Old visitors have a PWA service worker registered there
// that could serve a cached shell; the browser still fetches /sw.js from the
// network to check for SW updates (that request bypasses the SW), so serving
// this lets the old worker update to one that unregisters itself, drops its
// caches, and reloads every client — after which navigations hit the network
// and get redirected to the canonical host.
const KILL_SERVICE_WORKER = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    try { await self.registration.unregister(); } catch (e) {}
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    } catch (e) {}
    const clients = await self.clients.matchAll({ type: "window" });
    for (const client of clients) client.navigate(client.url);
  })());
});
`;

// The app lives at app.skcal.fit; the old brand hosts permanently redirect
// (first middleware so it beats auth + the session guard). Machine surfaces —
// the API (CLI + API keys + scale ingest), the MCP endpoint, and OAuth
// discovery — are still SERVED on the old hosts rather than redirected, so
// existing tokens, installed connectors, and the scale listener keep working
// (many HTTP clients won't replay a POST body across a 301).
const CANONICAL_ORIGIN = "https://app.skcal.fit";
const LEGACY_HOSTS = new Set(["telemetry.skeptrune.com", "skcal.skeptrune.com"]);

app.use("*", async (c, next) => {
  const url = new URL(c.req.url);
  if (url.hostname === "admin.skcal.fit") {
    const path = url.pathname;
    if (!path.startsWith("/api/") && path !== "/favicon.svg") {
      return new Response(ADMIN_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
    }
  }
  if (LEGACY_HOSTS.has(url.hostname)) {
    // Don't redirect the SW script — serve the kill-switch so stale installs
    // can tear themselves down (a redirected /sw.js just fails the update).
    if (url.pathname === "/sw.js") {
      return new Response(KILL_SERVICE_WORKER, {
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-cache, no-store, must-revalidate",
        },
      });
    }
    if (url.pathname.startsWith("/api/") || url.pathname === "/mcp" || url.pathname.startsWith("/.well-known/")) {
      return next();
    }
    return c.redirect(`${CANONICAL_ORIGIN}${url.pathname}${url.search}`, 301);
  }
  return next();
});

// Standalone admin dashboard served at admin.skcal.fit. Self-contained HTML +
// vanilla JS against /api/admin/* — same worker, same session cookie
// (.skcal.fit scope), no SPA build involved.
const ADMIN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>skcal admin</title>
<link rel="icon" href="https://app.skcal.fit/favicon.svg">
<style>
  :root { --bg:#141517; --card:#1c1d20; --line:#2c2e31; --fg:#ececec; --muted:#a3a5aa; --amber:#f59e0b; --red:#c9482f; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace; }
  .wrap { max-width:880px; margin:0 auto; padding:28px 18px 60px; }
  h1 { font-size:17px; letter-spacing:.14em; margin:0 0 4px; }
  h2 { font-size:13px; text-transform:uppercase; letter-spacing:.1em; color:var(--muted); margin:30px 0 10px; }
  .meta { color:var(--muted); font-size:12.5px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px 16px; }
  input[type=tel] { flex:1; min-width:0; background:var(--bg); border:1px solid var(--line); border-radius:9px; color:var(--fg); font:inherit; padding:9px 12px; }
  input[type=tel]:focus { outline:none; border-color:var(--amber); }
  button { font:inherit; border:0; border-radius:9px; padding:9px 16px; cursor:pointer; background:var(--amber); color:#1a1205; font-weight:600; }
  button.danger { background:var(--red); color:#fff; }
  button.ghost { background:transparent; color:var(--muted); border:1px solid var(--line); }
  button:disabled { opacity:.5; cursor:default; }
  .row { display:flex; gap:10px; margin:10px 0; }
  table { width:100%; border-collapse:collapse; font-size:12.5px; }
  th { text-align:left; color:var(--muted); font-weight:500; padding:6px 8px; border-bottom:1px solid var(--line); }
  td { padding:7px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
  tr:last-child td { border-bottom:0; }
  .pill { display:inline-block; padding:1px 8px; border-radius:99px; font-size:11px; border:1px solid var(--line); color:var(--muted); }
  .pill.temp { border-color:var(--amber); color:var(--amber); }
  ul.report { margin:10px 0 0; padding-left:18px; }
  #err { color:#ff8a70; }
  a { color:var(--amber); }
  label { display:flex; align-items:center; gap:8px; font-size:12.5px; color:var(--muted); margin:8px 0; }
  .danger-zone { border:1px solid var(--red); border-radius:12px; padding:12px 14px; margin-top:14px; }
  .dz-label { color:var(--red); text-transform:uppercase; letter-spacing:.12em; font-size:11px; font-weight:600; margin:0 0 6px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>skcal admin</h1>
  <p class="meta" id="who">checking session…</p>
  <div id="gate" style="display:none">
    <p>No admin session. <a href="https://app.skcal.fit">Sign in at app.skcal.fit</a> with your phone number, then come back.</p>
  </div>
  <div id="dash" style="display:none">
    <h2>Reset a number</h2>
    <div class="card">
      <p class="meta">Kills a phone number everywhere — Photon registration (releases the line mapping), linked channel, phone sign-in, onboarding queue — so onboarding can be tested again from scratch.</p>
      <div class="row">
        <input type="tel" id="phone" placeholder="(415) 555-0132">
        <button id="inspect">Inspect</button>
      </div>
      <div id="info" style="display:none">
        <ul id="infolist" class="report"></ul>
        <div class="row"><button id="reset">Reset number (keep account)</button></div>
        <p class="meta" id="realnote" style="display:none">real account — wipe unavailable; reset only detaches the number</p>
        <div id="dangerzone" class="danger-zone" style="display:none">
          <p class="dz-label">danger zone</p>
          <p class="meta">Deletes the temp account and all its data, then resets the number. Type <b id="dzphone"></b> to confirm.</p>
          <div class="row">
            <input type="tel" id="confirmphone" placeholder="type the phone number" autocomplete="off">
            <button class="danger" id="wipebtn" disabled>Wipe temp account + reset number</button>
          </div>
        </div>
      </div>
      <ul id="report" class="report" style="display:none"></ul>
      <p id="err"></p>
    </div>
    <h2>Accounts</h2>
    <div class="card"><table id="users"><thead><tr><th>email</th><th>phone</th><th>channels</th><th>created</th><th></th></tr></thead><tbody></tbody></table></div>
    <h2>Photon-only numbers <span class="meta" style="text-transform:none;letter-spacing:0">(texted in, no skcal account)</span></h2>
    <div class="card"><table id="photononly"><thead><tr><th>phone</th><th>line</th><th></th></tr></thead><tbody></tbody></table></div>
    <h2>Onboarding queue (latest 20)</h2>
    <div class="card"><table id="queue"><thead><tr><th>phone</th><th>status</th><th>when</th></tr></thead><tbody></tbody></table></div>
  </div>
</div>
<script>
const $ = (id) => document.getElementById(id);
const fmt = (ms) => new Date(ms).toLocaleString();
async function j(url, init) {
  const r = await fetch(url, init);
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(b.error || (url + " → " + r.status));
  return b;
}
async function loadUsers() {
  const d = await j("/api/admin/users");
  $("users").tBodies[0].innerHTML = d.users.map((u) =>
    "<tr><td>" + u.email + (u.temp ? ' <span class=\\"pill temp\\">temp</span>' : "") + "</td><td>" + (u.phone || "—") +
    "</td><td>" + (u.channels.join("<br>") || "—") + "</td><td>" + fmt(u.createdAt) +
    "</td><td>" + (u.phone || u.channels[0] ? '<button class=\\"ghost\\" onclick=\\"prefill(&quot;' + (u.phone || u.channels[0]) + '&quot;)\\">reset…</button>' : "") + "</td></tr>"
  ).join("");
  $("photononly").tBodies[0].innerHTML = (d.photonOnly || []).map((u) =>
    "<tr><td>" + u.phone + "</td><td>" + (u.assignedNumber || "—") +
    '</td><td><button class="ghost" onclick="prefill(&quot;' + u.phone + '&quot;)">reset…</button></td></tr>'
  ).join("") || "<tr><td colspan=3 class=meta>" + (d.photonError ? "photon: " + d.photonError : "none") + "</td></tr>";
  $("queue").tBodies[0].innerHTML = d.queue.map((q) =>
    "<tr><td>" + q.phone + "</td><td>" + q.status + "</td><td>" + fmt(q.createdAt) + "</td></tr>"
  ).join("") || "<tr><td colspan=3 class=meta>empty</td></tr>";
}
function prefill(p) { $("phone").value = p; $("inspect").click(); window.scrollTo({ top: 0, behavior: "smooth" }); }
$("inspect").onclick = async () => {
  $("err").textContent = ""; $("report").style.display = "none";
  try {
    const d = await j("/api/admin/phone?number=" + encodeURIComponent($("phone").value.trim()));
    $("infolist").innerHTML =
      "<li>linked channel: " + (d.linkedChannel ? d.linkedChannel.userEmail + (d.linkedChannel.verified ? " (verified)" : "") : "none") + "</li>" +
      "<li>phone sign-in: " + (d.authUser ? d.authUser.email + (d.authUser.tempAccount ? " (temp)" : "") : "none") + "</li>" +
      "<li>photon: " + (d.photon ? "registered → " + (d.photon.assignedNumber || "?") : (d.photonError || "not registered")) + "</li>" +
      "<li>queue rows: " + d.pendingTextMe + "</li>" +
      "<li>conversation history: " + (d.thread && d.thread.exists ? d.thread.messageCount + " messages" : "none") + "</li>" +
      (d.counts ? "<li>data (" + d.accountEmail + "): " + d.counts.weights + " weights · " + d.counts.meals + " meals · " + d.counts.workouts + " workouts · " + d.counts.measurements + " measurements · " + d.counts.memories + " memories</li>" : "");
    $("info").style.display = "block";
    $("info").dataset.phone = d.phone;
    var isTemp = !!(d.authUser && d.authUser.tempAccount) || /@phone\\.skcal\\.fit$/.test(d.accountEmail || "");
    var hasAccount = !!d.accountEmail;
    $("dangerzone").style.display = hasAccount && isTemp ? "block" : "none";
    $("realnote").style.display = hasAccount && !isTemp ? "block" : "none";
    $("dzphone").textContent = d.phone;
    $("confirmphone").value = "";
    $("wipebtn").disabled = true;
  } catch (e) { $("err").textContent = String(e.message || e); $("info").style.display = "none"; }
};
$("confirmphone").oninput = () => {
  $("wipebtn").disabled = $("confirmphone").value.trim() !== $("info").dataset.phone;
};
async function doReset(body, confirmMsg) {
  if (!confirm(confirmMsg)) return;
  $("err").textContent = "";
  try {
    const d = await j("/api/admin/phone/reset", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    $("report").innerHTML = d.report.map((l) => "<li>" + l + "</li>").join("");
    $("report").style.display = "block";
    $("info").style.display = "none";
    loadUsers().catch(() => {});
  } catch (e) { $("err").textContent = String(e.message || e); }
}
$("reset").onclick = () => {
  const phone = $("info").dataset.phone;
  doReset({ phone }, "Reset " + phone + " everywhere? The account is kept.");
};
$("wipebtn").onclick = () => {
  const phone = $("info").dataset.phone;
  const confirmPhone = $("confirmphone").value.trim();
  if (confirmPhone !== phone) return;
  doReset(
    { phone, wipeAccount: true, confirmPhone },
    "WIPE the temp account for " + phone + " (all data, sessions, account) and reset the number?",
  );
};
(async () => {
  try {
    await j("/api/admin/users");
    const me = await j("/api/whoami").catch(() => null);
    $("who").textContent = me && me.email ? "signed in as " + me.email : "signed in";
    $("dash").style.display = "block";
    loadUsers().catch((e) => { $("err").textContent = String(e.message || e); });
  } catch {
    $("who").textContent = "";
    $("gate").style.display = "block";
  }
})();
</script>
</body>
</html>`;

const DEV_EMAIL = "dev@local";

// Identity = the Better Auth session's user email. Resolves the session from the
// request cookies/headers; returns null when there is no valid session.
//
// AUTH_DEV_BYPASS (set in local dev + the test env) makes an absent session fall
// back to a dev identity so the app + integration tests run unauthenticated. In
// bypass mode a `cf-access-authenticated-user-email` header, if present, is
// honored as the identity — the integration tests use it to exercise per-user
// data scoping without a real session; otherwise it's `dev@local`. In production
// the flag is unset, so a missing session yields null and the data-route guard
// turns that into a 401.
async function userEmail(c: {
  env: Bindings;
  req: { raw: Request; header: (k: string) => string | undefined };
}): Promise<string | null> {
  try {
    // The bearer plugin's Authorization→cookie conversion only runs inside
    // better-auth's own HTTP handler, so direct api.getSession() calls never
    // see mobile bearer tokens. Synthesize the session cookie ourselves
    // (both names — prod uses the __Secure- prefix, local dev doesn't).
    let headers = c.req.raw.headers;
    const authz = headers.get("authorization");
    if (authz?.startsWith("Bearer ") && !headers.get("cookie")?.includes("session_token")) {
      const tok = encodeURIComponent(authz.slice(7).trim());
      headers = new Headers(headers);
      headers.set(
        "cookie",
        [
          headers.get("cookie"),
          `better-auth.session_token=${tok}`,
          `__Secure-better-auth.session_token=${tok}`,
        ]
          .filter(Boolean)
          .join("; "),
      );
    }
    const session = await getAuth(c.env).api.getSession({ headers });
    const email = session?.user?.email?.toLowerCase().trim();
    if (email) return email;
  } catch {
    // fall through to the bypass / null path
  }
  if (!c.env.AUTH_DEV_BYPASS) return null;
  return c.req.header("cf-access-authenticated-user-email")?.toLowerCase().trim() || DEV_EMAIL;
}

// Mobile apps send their Better Auth session token as an Authorization bearer.
// Resolving it goes through Better Auth (a D1 session lookup) on every request,
// so cache verified bearer session tokens briefly in this isolate. Negative
// results aren't cached, account deletion / API-key management bypass the
// cache, and sign-out drops the token.
type BearerEmailEntry = { email: string; exp: number };
const BEARER_EMAIL_TTL_MS = 60_000;
const BEARER_EMAIL_CACHE_MAX = 2000;
const bearerEmailCache = new Map<string, BearerEmailEntry>();

function bearerCacheGet(token: string): string | null {
  const hit = bearerEmailCache.get(token);
  if (!hit) return null;
  if (hit.exp <= Date.now()) {
    bearerEmailCache.delete(token);
    return null;
  }
  return hit.email;
}

function bearerCacheSet(token: string, email: string): void {
  if (!bearerEmailCache.has(token) && bearerEmailCache.size >= BEARER_EMAIL_CACHE_MAX) {
    const now = Date.now();
    for (const [k, v] of bearerEmailCache) if (v.exp <= now) bearerEmailCache.delete(k);
    while (bearerEmailCache.size >= BEARER_EMAIL_CACHE_MAX) {
      const oldest = bearerEmailCache.keys().next().value;
      if (oldest === undefined) break;
      bearerEmailCache.delete(oldest);
    }
  }
  bearerEmailCache.set(token, { email, exp: Date.now() + BEARER_EMAIL_TTL_MS });
}

function bearerCacheDelete(token: string | null | undefined): void {
  if (token) bearerEmailCache.delete(token);
}

const DAY_MS = 86_400_000;

// DeepSeek Fast reasons before answering and its reasoning counts against
// max_tokens, so the structured-output helpers get room to think before the JSON.
const EXTRACT_MAX_TOKENS = 4096;

// ---- API keys --------------------------------------------------------------
async function sha256hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
// A new bearer token + its display prefix. Format: skcal_<random>.
function generateApiKey(): { token: string; prefix: string } {
  const token = `skcal_${b64url(crypto.getRandomValues(new Uint8Array(24)))}`;
  return { token, prefix: `${token.slice(0, 14)}…` };
}
// The scope a request requires, from method + path. null = not reachable by a
// scoped API key (only keys with "*" can hit it).
function scopeForRequest(method: string, path: string): string | null {
  const read = method === "GET";
  if (path.startsWith("/api/weight")) return read ? "weight:read" : "weight:write";
  if (path.startsWith("/api/measurements")) return read ? "measurements:read" : "measurements:write";
  if (path.startsWith("/api/nutrition")) return read ? "nutrition:read" : "nutrition:write";
  if (path.startsWith("/api/targets") || path.startsWith("/api/phases")) return read ? "targets:read" : "targets:write";
  if (path.startsWith("/api/training")) return read ? "training:read" : "training:write";
  if (path.startsWith("/api/dashboard") || path === "/api/whoami") return "dashboard:read";
  if (path.startsWith("/api/agent")) return read ? "agent:read" : "agent:write";
  return null;
}
// Resolve a `skcal_…` bearer token to its owner + granted scopes (or null).
async function resolveApiKey(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  token: string,
): Promise<{ email: string; scopes: string[] } | null> {
  const hash = await sha256hex(token);
  const row = (await db(c).select().from(schema.apiKeys).where(eq(schema.apiKeys.tokenHash, hash)).limit(1))[0];
  if (!row) return null;
  // Throttle last-used writes to once an hour per key (or on first use).
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60 * 60 * 1000) {
    try {
      c.executionCtx.waitUntil(
        db(c).update(schema.apiKeys).set({ lastUsedAt: new Date() }).where(eq(schema.apiKeys.id, row.id)),
      );
    } catch {
      /* executionCtx not always available (e.g. tests) — skip last-used tracking */
    }
  }
  let scopes: string[];
  try {
    scopes = JSON.parse(row.scopes);
  } catch {
    scopes = ["*"];
  }
  return { email: row.userEmail, scopes };
}

// ---- Stripe billing (dormant) ----------------------------------------------
// skcal is free, so nothing here gates access and nothing sells a plan. The
// webhook still mirrors subscriptions that were bought before into `billing`,
// so those subscribers can manage or cancel them and account deletion still
// cancels them.
/** A non-2xx Stripe response, keeping the HTTP status and Stripe's error code. */
class StripeApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super(message);
  }
}

async function stripeApi(
  env: Bindings,
  path: string,
  params?: Record<string, string>,
  method: "GET" | "POST" | "DELETE" = params ? "POST" : "GET",
): Promise<Record<string, unknown>> {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: {
      authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      ...(params ? { "content-type": "application/x-www-form-urlencoded" } : {}),
    },
    body: params ? new URLSearchParams(params).toString() : undefined,
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    const error = json.error as { message?: string; code?: string } | undefined;
    throw new StripeApiError(error?.message ?? `stripe ${path} → ${res.status}`, res.status, error?.code);
  }
  return json;
}

/** Every store row for one account (at most one per source). */
async function billingRows(c: Context<{ Bindings: Bindings; Variables: Variables }>, email: string) {
  return db(c).select().from(schema.billing).where(eq(schema.billing.userEmail, email));
}

/** The Stripe row specifically — customer ids and the portal only exist there. */
async function stripeBillingRow(c: Context<{ Bindings: Bindings; Variables: Variables }>, email: string) {
  return (
    await db(c)
      .select()
      .from(schema.billing)
      .where(and(eq(schema.billing.userEmail, email), eq(schema.billing.source, "stripe")))
      .limit(1)
  )[0];
}

function bufToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

const MACRO_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          kcal: { type: "integer" },
          protein_g: { type: "number" },
        },
        required: ["name", "kcal", "protein_g"],
        additionalProperties: false,
      },
    },
    total_kcal: { type: "integer" },
    total_protein_g: { type: "number" },
    note: { type: "string" },
  },
  required: ["items", "total_kcal", "total_protein_g", "note"],
  additionalProperties: false,
};

const VISION_PROMPT =
  "The image(s) show ONE meal, possibly from multiple angles. Identify each distinct food or drink and estimate its calories (kcal) and protein (grams) for the portion actually shown. Be realistic about portion size. Sum them into total_kcal and total_protein_g. In `note`, give one short sentence on key assumptions or uncertainty.";

// The meal parser occasionally emits a "Total" summary row as an item, which
// double-counts the whole meal in the day totals. Belt to the prompt's ban.
function dropSummaryRows<T extends { name: string }>(items: T[]): T[] {
  const named = items.filter((it) => it.name.trim().length > 0);
  if (named.length < 2) return named;
  return named.filter((it) => !/^(total|subtotal|sum|overall|combined)\b/i.test(it.name.trim()));
}

const DESCRIBE_PROMPT =
  "The user describes a meal they ate, in their own words. Estimate each distinct food or drink they ACTUALLY ate — respect stated quantities, sides and sauces, and EXCLUDE anything they say they skipped, ignored, or left over. Give kcal and protein (grams) for each item's described portion, sum into total_kcal and total_protein_g, and in `note` state the main assumptions (portion sizes, restaurant defaults). `items` must contain individual foods ONLY — never add a Total, Subtotal, or summary row as an item; totals belong exclusively in total_kcal/total_protein_g.";

// Normalized workout activity types — the same vocabulary future Apple Health /
// Garmin / Strava imports will map onto.
const WORKOUT_ACTIVITY_TYPES = [
  "run",
  "ride",
  "swim",
  "walk",
  "hike",
  "strength_training",
  "yoga",
  "rowing",
  "elliptical",
  "crossfit",
  "other",
] as const;

const WORKOUT_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    activity_type: { type: "string", enum: [...WORKOUT_ACTIVITY_TYPES] },
    duration_s: { type: ["integer", "null"] },
    moving_duration_s: { type: ["integer", "null"] },
    distance_m: { type: ["number", "null"] },
    elevation_gain_m: { type: ["number", "null"] },
    energy_kcal: { type: ["number", "null"] },
    avg_hr: { type: ["integer", "null"] },
    max_hr: { type: ["integer", "null"] },
    avg_power_w: { type: ["number", "null"] },
    avg_cadence: { type: ["number", "null"] },
    exercises: {
      type: "array",
      items: {
        type: "object",
        properties: {
          exercise: { type: "string" },
          sets: { type: ["integer", "null"] },
          reps: { type: ["integer", "null"] },
          weight_lb: { type: ["number", "null"] },
          duration_s: { type: ["integer", "null"] },
          distance_m: { type: ["number", "null"] },
          notes: { type: ["string", "null"] },
        },
        required: ["exercise", "sets", "reps", "weight_lb", "duration_s", "distance_m", "notes"],
        additionalProperties: false,
      },
    },
  },
  required: [
    "summary",
    "activity_type",
    "duration_s",
    "moving_duration_s",
    "distance_m",
    "elevation_gain_m",
    "energy_kcal",
    "avg_hr",
    "max_hr",
    "avg_power_w",
    "avg_cadence",
    "exercises",
  ],
  additionalProperties: false,
};

const WORKOUT_PROMPT =
  "The user describes a workout they did, in their own words. Produce a short `summary` title (3–8 words, e.g. '5k run + pullups'), pick the closest `activity_type` from the enum ('strength_training' for lifting; 'other' if nothing fits), and fill the metric fields ONLY where stated or clearly implied — null when unknown. Convert to storage units: distance in METERS, durations in SECONDS, energy in kcal, heart rate in bpm, power in watts (so '5k' → 5000, '45 min' → 2700, '3 miles' → 4828). For lifting/strength work, break it into `exercises` — one entry per exercise with sets, reps, and weight_lb (weight in POUNDS) where given. Never invent numbers the user didn't give.";

const PHOTO_KIND_SCHEMA = {
  type: "object",
  properties: { kind: { type: "string", enum: ["food", "workout", "weight", "measurement", "other"] } },
  required: ["kind"],
  additionalProperties: false,
};

const PHOTO_KIND_PROMPT =
  "Classify what these image(s) show so the right logger runs. `food`: a meal, snack, drink, plate, packaging, or menu item the user consumed. `workout`: exercise evidence — a treadmill/bike/erg console, a fitness-app or watch summary screenshot (Strava, Garmin, Apple Fitness), a whiteboard WOD, or gym equipment mid-session. `weight`: a body-weight reading — a bathroom scale display or a smart-scale/weight-app screenshot. `measurement`: a body measurement being taken — a tape measure around a body part, calipers, or a measuring-app screenshot. `other`: anything else. If the user's caption contradicts the pixels, trust the caption.";

const WEIGHT_VISION_SCHEMA = {
  type: "object",
  properties: {
    weight: { type: "number" },
    unit: { type: "string", enum: ["lb", "kg"] },
    body_fat_pct: { type: ["number", "null"] },
    note: { type: "string" },
  },
  required: ["weight", "unit", "body_fat_pct", "note"],
  additionalProperties: false,
};

const WEIGHT_VISION_PROMPT =
  "The image(s) show a body-weight reading (bathroom scale display or weight-app screenshot). Read the displayed weight and its unit exactly; include body_fat_pct only if the display shows one. In `note`, one short line on what was read (device, any ambiguity). Trust the user's caption over the pixels.";

const MEASURE_VISION_PROMPT =
  "The image(s) show a body measurement being taken (tape measure, calipers, or a measuring-app screenshot). Read the measured value and its unit exactly, and identify which body site is being measured if the image or caption makes it clear — otherwise 'unknown'. Trust the user's caption over the pixels.";

const WORKOUT_VISION_PROMPT =
  "The image(s) show evidence of a workout the user did — typically a cardio-machine console, a fitness app or watch summary screenshot, or a whiteboard. Read only the metrics actually visible and fill the same fields as for a described workout — null anything not shown. `summary` must be a SHORT title (3–8 words, e.g. 'treadmill 5k'), not a sentence.";

type WorkoutExercise = {
  exercise: string;
  sets: number | null;
  reps: number | null;
  weight_lb: number | null;
  duration_s: number | null;
  distance_m: number | null;
  notes: string | null;
};

type WorkoutMetrics = {
  duration_s?: number | null;
  moving_duration_s?: number | null;
  distance_m?: number | null;
  elevation_gain_m?: number | null;
  energy_kcal?: number | null;
  avg_hr?: number | null;
  max_hr?: number | null;
  avg_power_w?: number | null;
  avg_cadence?: number | null;
};

// Exercises as returned by the API (camelCase mirror of the stored details).
type WorkoutExerciseOut = {
  exercise: string;
  sets: number | null;
  reps: number | null;
  weightLb: number | null;
  durationS: number | null;
  distanceM: number | null;
  notes: string | null;
};

// One logged workout as returned by the API (camelCase mirror of the row).
type WorkoutOut = {
  id: string;
  source: string;
  activityType: string | null;
  summary: string;
  description: string;
  startedAt: number;
  durationS: number | null;
  movingDurationS: number | null;
  distanceM: number | null;
  elevationGainM: number | null;
  energyKcal: number | null;
  avgHr: number | null;
  maxHr: number | null;
  avgPowerW: number | null;
  avgCadence: number | null;
  exercises: WorkoutExerciseOut[];
  createdAt: number;
};

function workoutOut(r: typeof schema.workouts.$inferSelect): WorkoutOut {
  return {
    id: r.id,
    source: r.source,
    activityType: r.activityType,
    summary: r.summary,
    description: r.description,
    startedAt: r.startedAt.getTime(),
    durationS: r.durationS,
    movingDurationS: r.movingDurationS,
    distanceM: r.distanceM,
    elevationGainM: r.elevationGainM,
    energyKcal: r.energyKcal,
    avgHr: r.avgHr,
    maxHr: r.maxHr,
    avgPowerW: r.avgPowerW,
    avgCadence: r.avgCadence,
    exercises: r.details
      ? (JSON.parse(r.details) as WorkoutExercise[]).map((e) => ({
          exercise: e.exercise,
          sets: e.sets,
          reps: e.reps,
          weightLb: e.weight_lb,
          durationS: e.duration_s,
          distanceM: e.distance_m,
          notes: e.notes,
        }))
      : [],
    createdAt: r.createdAt.getTime(),
  };
}

// Shared by the HTTP route, the coach tool, and the MCP tool: parse a freeform
// workout description into a summary + normalized metrics via DeepSeek and store
// the row. Throws if the model call fails; callers map that to their error shape.
async function logDescribedWorkout(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  email: string,
  text: string,
  startedAt: Date,
  images?: AiImagePart[],
): Promise<WorkoutOut> {
  const content: string | AiContentPart[] = images?.length
    ? [...images, { type: "text", text: `${WORKOUT_VISION_PROMPT}${text ? `\n\nUser's caption: ${text}` : ""}` }]
    : `${WORKOUT_PROMPT}\n\nWorkout: ${text}`;
  const msg = await aiCreate(c.env, {
    max_tokens: EXTRACT_MAX_TOKENS,
    json_schema: { name: "workout", schema: WORKOUT_SCHEMA },
    messages: [{ role: "user", content }],
  });
  const parsed = JSON.parse(msg.text) as (WorkoutMetrics & { summary?: string; activity_type?: string; exercises?: WorkoutExercise[] });
  const num = (v: number | null | undefined) => (typeof v === "number" && isFinite(v) && v >= 0 ? v : null);
  const int = (v: number | null | undefined) => {
    const n = num(v);
    return n != null ? Math.round(n) : null;
  };
  const summary = String(parsed.summary ?? "").trim().slice(0, 120) || text.slice(0, 120);
  const activityType = (WORKOUT_ACTIVITY_TYPES as readonly string[]).includes(parsed.activity_type ?? "")
    ? String(parsed.activity_type)
    : "other";
  const exercises = Array.isArray(parsed.exercises) ? parsed.exercises.slice(0, 30) : [];
  const row = (
    await db(c)
      .insert(schema.workouts)
      .values({
        id: crypto.randomUUID(),
        userEmail: email,
        source: "manual",
        activityType,
        summary,
        description: text || summary,
        startedAt,
        durationS: int(parsed.duration_s),
        movingDurationS: int(parsed.moving_duration_s),
        distanceM: num(parsed.distance_m),
        elevationGainM: num(parsed.elevation_gain_m),
        energyKcal: num(parsed.energy_kcal),
        avgHr: int(parsed.avg_hr),
        maxHr: int(parsed.max_hr),
        avgPowerW: num(parsed.avg_power_w),
        avgCadence: num(parsed.avg_cadence),
        details: exercises.length ? JSON.stringify(exercises) : null,
      })
      .returning()
  )[0];
  return workoutOut(row);
}

// Resolve a workout start time from an optional YYYY-MM-DD day + tz offset
// (minutes, as from getTimezoneOffset). No day ⇒ now; a day ⇒ local noon, so
// day-bounded queries with the same tz find it.
function workoutTs(date: string | undefined, tzMin: number): Date {
  if (!date) return new Date();
  return new Date(Date.parse(`${date}T12:00:00Z`) + tzMin * 60_000);
}

// nutrition_days totals are derived from nutrition_items (SUM per user+date).
async function recomputeDay(c: { env: Bindings }, email: string, date: string) {
  const [agg, targets] = await Promise.all([
    c.env.DB.prepare(
      "SELECT count(*) AS n, coalesce(sum(kcal), 0) AS kcal, coalesce(sum(protein_g), 0) AS protein FROM nutrition_items WHERE user_email = ?1 AND date = ?2",
    )
      .bind(email, date)
      .first<{ n: number; kcal: number; protein: number }>(),
    getTargets(c, email),
  ]);
  const count = Number(agg?.n ?? 0);
  const kcal = count ? Number(agg?.kcal ?? 0) : null;
  const proteinG = count ? Math.round(Number(agg?.protein ?? 0)) : null;
  // Against the user's own protein target; unknown until they have one.
  const proteinTarget = targets.proteinTargetG;
  const hitProtein = proteinG != null && proteinTarget != null ? proteinG >= proteinTarget : null;
  await db(c)
    .insert(schema.nutritionDays)
    .values({ userEmail: email, date, kcal, proteinG, hitProtein, adherence: null })
    .onConflictDoUpdate({
      target: [schema.nutritionDays.userEmail, schema.nutritionDays.date],
      set: { kcal, proteinG, hitProtein },
    });
}

/**
 * @openapi
 * /api/health:
 *   get:
 *     tags: [Service]
 *     summary: Liveness probe
 *     description: Returns a static payload confirming the Worker is up. Unauthenticated; used for uptime checks.
 *     operationId: getHealth
 *     security: []
 *     responses:
 *       '200':
 *         description: The service is healthy.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Health'
 */
// ---- Better Auth handler ---------------------------------------------------
// Mounted BEFORE the data routes + the guard + the SPA fallback so the auth
// endpoints (sign-in/social, magic-link, callback, get-session, sign-out, …)
// are served directly by Better Auth and never gated by our own session guard.
// The July 2026 move to Domain=.skcal.fit session cookies left older browsers
// holding a host-only cookie under the SAME name. Browsers send both; the
// stale (signed-out) one wins the parse, so sessions look dead right after a
// successful sign-in. Self-heal: whenever an auth response mints a domain
// cookie, or a session lookup comes back empty while a session cookie was
// presented, expire the host-only variant alongside.
const SESSION_COOKIE_RE = /(__Secure-)?better-auth\.session_token=/;
// The native apps authenticate with the bearer token alone, but the OS HTTP
// stack (NSURLSession / OkHttp) keeps the session cookie /verify sets and
// replays it with no Origin header. Better Auth rejects any cookie-bearing
// request without an Origin (403 MISSING_OR_NULL_ORIGIN), so anyone who signed
// out could never get a new code. A cross-site page can't send x-skcal-client
// without a CORS preflight we never grant, so dropping cookies for it keeps
// the CSRF guarantee.
function isNativeClient(req: Request): boolean {
  const client = req.headers.get("x-skcal-client");
  return client === "ios" || client === "android";
}
app.on(["GET", "POST"], "/api/auth/*", async (c) => {
  const authPath = new URL(c.req.url).pathname;
  const clearSignOutCache = () => {
    if (!authPath.endsWith("/sign-out")) return;
    const authz = c.req.header("authorization");
    if (authz?.startsWith("Bearer ")) bearerCacheDelete(authz.slice(7).trim());
    const cookie = c.req.header("cookie") ?? "";
    const m = /(?:__Secure-)?better-auth\.session_token=([^;]+)/.exec(cookie);
    if (m) {
      let tok = m[1];
      try {
        tok = decodeURIComponent(tok);
      } catch {
        /* keep raw cookie value */
      }
      bearerCacheDelete(tok);
    }
  };
  if (isNativeClient(c.req.raw)) {
    const headers = new Headers(c.req.raw.headers);
    headers.delete("cookie");
    const res = await getAuth(c.env).handler(new Request(c.req.raw, { headers }));
    clearSignOutCache();
    return res;
  }
  const res = await getAuth(c.env).handler(c.req.raw);
  clearSignOutCache();
  const reqCookies = c.req.header("cookie") ?? "";
  if (!SESSION_COOKIE_RE.test(reqCookies)) return res;
  const setCookieHeader = res.headers.get("set-cookie") ?? "";
  const mintsDomainCookie = /session_token=/.test(setCookieHeader) && /Domain=/i.test(setCookieHeader);
  const isNullSession =
    c.req.method === "GET" &&
    new URL(c.req.url).pathname.endsWith("/get-session") &&
    (res.headers.get("content-type") ?? "").includes("json") &&
    res.status === 200;
  let sessionEmpty = false;
  let out = res;
  if (isNullSession && !mintsDomainCookie) {
    const body = await res.text();
    sessionEmpty = body === "null" || body === "";
    out = new Response(body, res);
  }
  if (mintsDomainCookie || sessionEmpty) {
    if (out === res) out = new Response(res.body, res);
    const secure = new URL(c.req.url).protocol === "https:" ? "__Secure-" : "";
    out.headers.append(
      "set-cookie",
      `${secure}better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`,
    );
  }
  return out;
});

// ---- session guard ---------------------------------------------------------
// Every /api/* data route (i.e. everything except /api/auth/* handled above and
// /api/health) requires a signed-in identity. We resolve it once here, 401 when
// there's no session (and no dev bypass), and stash the email so handlers read
// it synchronously via c.get("email"). The scale-ingest route authenticates
// with its own bearer token, so it's excluded from the session requirement.
app.use("/api/*", async (c, next) => {
  const path = c.req.path;
  if (
    path === "/api/health" ||
    path.startsWith("/api/auth/") ||
    path === "/api/ingest/weight" ||
    path === "/api/stripe/webhook" ||
    // App Store Server Notifications: Apple posts these with no credential of
    // ours. The handler treats the whole body as untrusted and re-fetches from
    // Apple before touching `billing`.
    path === "/api/apple/notifications" ||
    path.startsWith("/api/onboard/") ||
    path === "/api/agent-thread" // service-token auth in the handler
  ) {
    return next();
  }

  // Identity resolved. skcal is free, so a signed-in identity is all a route needs.
  const finish = (email: string) => {
    c.set("email", email);
    return next();
  };

  const authz = c.req.header("authorization");

  // Messaging-agent service auth: the trusted agent daemon acts on behalf of
  // whichever account the sender's channel (phone/telegram) is linked to.
  if (c.env.AGENT_SERVICE_TOKEN && authz === `Bearer ${c.env.AGENT_SERVICE_TOKEN}`) {
    const channel = c.req.header("x-skcal-channel") ?? ""; // e.g. "phone:+14155551234"
    const sep = channel.indexOf(":");
    const kind = sep > 0 ? channel.slice(0, sep) : "";
    const value = sep > 0 ? channel.slice(sep + 1).trim() : "";
    if (kind !== "phone" && kind !== "telegram") return c.json({ error: "bad x-skcal-channel" }, 400);
    const row = (
      await db(c)
        .select()
        .from(schema.linkedChannels)
        .where(and(eq(schema.linkedChannels.kind, kind), eq(schema.linkedChannels.value, value)))
        .limit(1)
    )[0];
    if (!row?.verifiedAt) return c.json({ error: "channel not linked", code: "unlinked" }, 404);
    if (
      path.startsWith("/api/keys") ||
      path.startsWith("/api/channels") ||
      path.startsWith("/api/admin") ||
      path === "/api/account"
    ) {
      return c.json({ error: "agent cannot manage keys, channels, account, or admin" }, 403);
    }
    return finish(row.userEmail);
  }

  // Bearer API key (skcal_…): resolve owner + scopes and enforce fine-grained
  // access. Keys can't manage keys, and "*" grants everything.
  if (authz?.startsWith("Bearer skcal_")) {
    const key = await resolveApiKey(c, authz.slice("Bearer ".length).trim());
    if (!key) return c.json({ error: "invalid API key" }, 401);
    if (path.startsWith("/api/keys")) return c.json({ error: "API keys cannot manage API keys" }, 403);
    if (path === "/api/account") return c.json({ error: "API keys cannot delete the account" }, 403);
    if (!key.scopes.includes("*")) {
      const need = scopeForRequest(c.req.method, path);
      if (!need || !key.scopes.includes(need)) {
        return c.json({ error: need ? `insufficient scope: '${need}' required` : "insufficient scope" }, 403);
      }
    }
    return finish(key.email);
  }

  // OAuth 2.1 access token (from the CLI / other OAuth clients, issued by the
  // MCP OAuth server) or a mobile better-auth session token sent as a bearer.
  // OAuth tokens are 32 letters; signed session tokens contain a "." and are
  // tried as sessions first so the common mobile path skips the MCP lookup.
  if (authz?.startsWith("Bearer ")) {
    const token = authz.slice("Bearer ".length).trim();
    const oauthShaped = /^[A-Za-z]{32}$/.test(token);
    const cacheable = !path.startsWith("/api/account") && !path.startsWith("/api/keys");

    const resolveBearerSession = async (): Promise<string | null> => {
      if (cacheable) {
        const cached = bearerCacheGet(token);
        if (cached) return cached;
      }
      const email = await userEmail(c);
      if (email && cacheable) bearerCacheSet(token, email);
      return email;
    };
    const resolveOAuth = async (): Promise<
      { status: "ok"; email: string } | { status: "unknown" } | { status: "miss" }
    > => {
      const mcpApi = getAuth(c.env).api as unknown as {
        getMcpSession: (a: { headers: Headers }) => Promise<{ userId: string } | null>;
      };
      const session = await mcpApi.getMcpSession({ headers: c.req.raw.headers }).catch(() => null);
      if (!session) return { status: "miss" };
      const row = (
        await db(c).select({ email: schema.user.email }).from(schema.user).where(eq(schema.user.id, session.userId)).limit(1)
      )[0];
      return row ? { status: "ok", email: row.email } : { status: "unknown" };
    };

    if (oauthShaped) {
      const oauth = await resolveOAuth();
      if (oauth.status === "ok") return finish(oauth.email);
      if (oauth.status === "unknown") return c.json({ error: "unknown user" }, 401);
      const email = await resolveBearerSession();
      if (!email) return c.json({ error: "invalid token" }, 401);
      return finish(email);
    }

    const email = await resolveBearerSession();
    if (email) return finish(email);
    const oauth = await resolveOAuth();
    if (oauth.status === "ok") return finish(oauth.email);
    if (oauth.status === "unknown") return c.json({ error: "unknown user" }, 401);
    return c.json({ error: "invalid token" }, 401);
  }

  // Otherwise fall back to the session cookie (or dev bypass) — full access.
  const email = await userEmail(c);
  if (!email) return c.json({ error: "unauthorized" }, 401);
  return finish(email);
});

app.get("/api/health", (c) => c.json({ ok: true, service: "skcal", ts: new Date().toISOString() }));

/**
 * @openapi
 * /api/whoami:
 *   get:
 *     tags: [Service]
 *     summary: Resolve the current identity
 *     description: Returns the signed-in account email backing this session.
 *     operationId: whoami
 *     responses:
 *       '200':
 *         description: The resolved identity.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/WhoAmI'
 */
app.get("/api/whoami", (c) => c.json({ email: c.get("email") }));

// ---- weight ----------------------------------------------------------------
/**
 * @openapi
 * /api/weight:
 *   get:
 *     tags: [Weight]
 *     summary: List weigh-ins
 *     description: Returns up to 365 of the caller's most recent weight readings, newest first.
 *     operationId: listWeight
 *     responses:
 *       '200':
 *         description: Weight readings, newest first.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/WeightReading'
 */
app.get("/api/weight", async (c) => {
  const email = c.get("email");
  const rows = await db(c)
    .select()
    .from(schema.weightReadings)
    .where(eq(schema.weightReadings.userEmail, email))
    .orderBy(desc(schema.weightReadings.ts), desc(schema.weightReadings.id))
    .limit(365);
  return c.json(rows.map((r) => ({ id: r.id, ts: r.ts.getTime(), weightKg: r.weightKg, bodyFatPct: r.bodyFatPct, note: r.note, source: r.source })));
});

/**
 * @openapi
 * /api/weight:
 *   post:
 *     tags: [Weight]
 *     summary: Log a weigh-in
 *     description: Records a manual body-weight reading for the caller.
 *     operationId: addWeight
 *     requestBody:
 *       required: true
 *       description: The weigh-in to record.
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/NewWeight'
 *     responses:
 *       '200':
 *         description: The reading was stored.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Ok'
 *       '400':
 *         $ref: '#/components/responses/BadRequest'
 */
app.post("/api/weight", async (c) => {
  const email = c.get("email");
  const body = await c.req.json<{ weightKg?: number; bodyFatPct?: number | null; note?: string }>();
  if (typeof body.weightKg !== "number" || !isFinite(body.weightKg) || body.weightKg < 9 || body.weightKg > 320) {
    return c.json({ error: "weightKg must be 9–320 kg" }, 400);
  }
  if (body.bodyFatPct != null && (body.bodyFatPct < 1 || body.bodyFatPct > 80)) {
    return c.json({ error: "bodyFatPct must be 1–80" }, 400);
  }
  await db(c).insert(schema.weightReadings).values({
    userEmail: email,
    weightKg: body.weightKg,
    bodyFatPct: body.bodyFatPct ?? null,
    note: body.note ? String(body.note).slice(0, 500) : null,
    source: "manual",
  });
  return c.json({ ok: true });
});

// Edit the note on any past weigh-in (scoped to the user).
/**
 * @openapi
 * /api/weight/{id}:
 *   patch:
 *     tags: [Weight]
 *     summary: Edit a weigh-in note
 *     description: Updates or clears the note on one of the caller's past readings.
 *     operationId: updateWeightNote
 *     parameters:
 *       - name: id
 *         in: path
 *         required: true
 *         description: Weight-reading identifier.
 *         schema:
 *           type: integer
 *     requestBody:
 *       required: true
 *       description: The new note value, or null to clear it.
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/WeightNote'
 *     responses:
 *       '200':
 *         description: The note was updated.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Ok'
 *       '400':
 *         $ref: '#/components/responses/BadRequest'
 *       '404':
 *         $ref: '#/components/responses/NotFound'
 */
app.patch("/api/weight/:id", async (c) => {
  const email = c.get("email");
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.json({ error: "bad id" }, 400);
  const b = await c.req.json<{ note?: string | null }>();
  const note = b.note ? String(b.note).slice(0, 500) : null;
  const updated = await db(c)
    .update(schema.weightReadings)
    .set({ note })
    .where(and(eq(schema.weightReadings.id, id), eq(schema.weightReadings.userEmail, email)))
    .returning({ id: schema.weightReadings.id });
  if (!updated.length) return c.json({ error: "not found" }, 404);
  return c.json({ ok: true });
});

// ---- measurements ----------------------------------------------------------
/**
 * @openapi
 * /api/measurements:
 *   get:
 *     tags: [Measurements]
 *     summary: List measurements
 *     description: Returns up to 500 of the caller's measurements, newest first.
 *     operationId: listMeasurements
 *     responses:
 *       '200':
 *         description: Measurements, newest first.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Measurement'
 */
app.get("/api/measurements", async (c) => {
  const email = c.get("email");
  const rows = await db(c)
    .select()
    .from(schema.measurements)
    .where(eq(schema.measurements.userEmail, email))
    .orderBy(desc(schema.measurements.ts), desc(schema.measurements.id))
    .limit(500);
  return c.json(rows.map((r) => ({ id: r.id, ts: r.ts.getTime(), site: r.site, valueCm: r.valueCm, source: r.source })));
});

/**
 * @openapi
 * /api/measurements:
 *   post:
 *     tags: [Measurements]
 *     summary: Record a measurement
 *     description: Stores a body-part circumference measurement for the caller.
 *     operationId: addMeasurement
 *     requestBody:
 *       required: true
 *       description: The measurement to record.
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/NewMeasurement'
 *     responses:
 *       '200':
 *         description: The measurement was stored.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Ok'
 *       '400':
 *         $ref: '#/components/responses/BadRequest'
 */
app.post("/api/measurements", async (c) => {
  const email = c.get("email");
  const body = await c.req.json<{ site?: string; valueCm?: number }>();
  if (!body.site || typeof body.valueCm !== "number" || !isFinite(body.valueCm) || body.valueCm < 1 || body.valueCm > 300) {
    return c.json({ error: "site + valueCm (1–300 cm) required" }, 400);
  }
  await db(c).insert(schema.measurements).values({ userEmail: email, site: body.site, valueCm: body.valueCm, source: "manual" });
  return c.json({ ok: true });
});

// ---- nutrition (per-day upsert) --------------------------------------------
/**
 * @openapi
 * /api/nutrition:
 *   get:
 *     tags: [Nutrition]
 *     summary: List daily totals
 *     description: Returns up to 60 of the caller's most recent daily nutrition roll-ups, newest first.
 *     operationId: listNutritionDays
 *     responses:
 *       '200':
 *         description: Daily nutrition totals, newest first.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/NutritionDay'
 */
app.get("/api/nutrition", async (c) => {
  const email = c.get("email");
  const rows = await db(c)
    .select()
    .from(schema.nutritionDays)
    .where(eq(schema.nutritionDays.userEmail, email))
    .orderBy(desc(schema.nutritionDays.date))
    .limit(60);
  return c.json(rows);
});

/**
 * @openapi
 * /api/nutrition:
 *   put:
 *     tags: [Nutrition]
 *     summary: Upsert a day's totals
 *     description: Directly sets the calorie and protein totals for one calendar day, replacing any existing roll-up.
 *     operationId: upsertNutritionDay
 *     requestBody:
 *       required: true
 *       description: The day's totals to store.
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/NutritionDayInput'
 *     responses:
 *       '200':
 *         description: The day's totals were stored.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Ok'
 *       '400':
 *         $ref: '#/components/responses/BadRequest'
 */
app.put("/api/nutrition", async (c) => {
  const email = c.get("email");
  const b = await c.req.json<{ date?: string; kcal?: number | null; proteinG?: number | null; hitProtein?: boolean | null; adherence?: "under" | "on" | "over" | null }>();
  if (!b.date || !/^\d{4}-\d{2}-\d{2}$/.test(b.date)) return c.json({ error: "date (YYYY-MM-DD) required" }, 400);
  if (b.kcal != null && (b.kcal < 0 || b.kcal > 20000)) return c.json({ error: "kcal must be 0–20000" }, 400);
  if (b.proteinG != null && (b.proteinG < 0 || b.proteinG > 1000)) return c.json({ error: "proteinG must be 0–1000" }, 400);
  const values = { userEmail: email, date: b.date, kcal: b.kcal ?? null, proteinG: b.proteinG ?? null, hitProtein: b.hitProtein ?? null, adherence: b.adherence ?? null };
  await db(c)
    .insert(schema.nutritionDays)
    .values(values)
    .onConflictDoUpdate({ target: [schema.nutritionDays.userEmail, schema.nutritionDays.date], set: values });
  return c.json({ ok: true });
});

// ---- targets (one row per user) --------------------------------------------
// Read-only: a missing row is answered with in-memory defaults (a new account
// has no goals until onboarding or the user sets them: null, not the column
// defaults). Writes use upserts so a GET never mutates D1.
async function getTargets(c: { env: Bindings }, email: string): Promise<Targets & { id: number }> {
  const existing = (await db(c).select().from(schema.targets).where(eq(schema.targets.userEmail, email)).limit(1))[0];
  return targetsOut(existing);
}

function targetsOut(existing: typeof schema.targets.$inferSelect | undefined): Targets & { id: number } {
  if (existing) {
    return {
      id: existing.id,
      goalWeightKg: existing.goalWeightKg,
      startWeightKg: existing.startWeightKg,
      targetDate: existing.targetDate ? existing.targetDate.getTime() : null,
      startDate: existing.startDate ? existing.startDate.getTime() : null,
      dailyKcalTarget: existing.dailyKcalTarget,
      proteinTargetG: existing.proteinTargetG,
      heightCm: existing.heightCm,
      sex: existing.sex,
      birthYear: existing.birthYear,
    };
  }
  return {
    id: 0,
    goalWeightKg: null,
    startWeightKg: null,
    targetDate: null,
    startDate: null,
    dailyKcalTarget: null,
    proteinTargetG: null,
    heightCm: null,
    sex: null,
    birthYear: null,
  };
}

// One activity-level memory per user: replace any existing "Activity level"
// row instead of piling up duplicates, so both agents always see exactly one.
async function setActivityMemory(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  email: string,
  activity: string,
): Promise<void> {
  const d = db(c);
  await d.batch([
    d
      .delete(schema.agentMemories)
      .where(and(eq(schema.agentMemories.userEmail, email), like(schema.agentMemories.content, "Activity level%"))),
    d
      .insert(schema.agentMemories)
      .values({ id: crypto.randomUUID(), userEmail: email, content: `Activity level: ${activity}` }),
  ]);
}

/**
 * @openapi
 * /api/targets:
 *   get:
 *     tags: [Targets]
 *     summary: Get goals
 *     description: Returns the caller's targets, creating a default row on first access.
 *     operationId: getTargets
 *     responses:
 *       '200':
 *         description: The caller's targets.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Targets'
 */
app.get("/api/targets", async (c) => c.json(await getTargets(c, c.get("email"))));

/**
 * @openapi
 * /api/targets:
 *   put:
 *     tags: [Targets]
 *     summary: Update goals
 *     description: Partially updates the caller's targets; omitted fields are left unchanged.
 *     operationId: updateTargets
 *     requestBody:
 *       required: true
 *       description: The fields to change; omitted fields are left unchanged.
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/TargetsInput'
 *     responses:
 *       '200':
 *         description: The targets were updated.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Ok'
 */
app.put("/api/targets", async (c) => {
  const email = c.get("email");
  const b = await c.req.json<Partial<Targets> & { activity?: string; reason?: string }>();
  const current = await getTargets(c, email);
  const set = {
    goalWeightKg: b.goalWeightKg ?? current.goalWeightKg,
    startWeightKg: b.startWeightKg ?? current.startWeightKg,
    dailyKcalTarget: b.dailyKcalTarget ?? current.dailyKcalTarget,
    proteinTargetG: b.proteinTargetG ?? current.proteinTargetG,
    ...(b.targetDate ? { targetDate: new Date(b.targetDate) } : {}),
  };
  await db(c)
    .insert(schema.targets)
    .values({ userEmail: email, startDate: new Date(), ...set })
    .onConflictDoUpdate({ target: schema.targets.userEmail, set });
  const activity = typeof b.activity === "string" ? b.activity.trim().slice(0, 200) : "";
  if (activity) await setActivityMemory(c, email, activity);
  return c.json({ ok: true });
});

// ---- settings: account-wide app preferences ----------------------------------
async function getSettingsFor(c: EnvCtx, email: string): Promise<{ mode: schema.AppMode; onboarded: boolean }> {
  const row = (await db(c).select().from(schema.userSettings).where(eq(schema.userSettings.userEmail, email)).limit(1))[0];
  // No row = an account created after onboarding shipped that hasn't finished it.
  return { mode: row?.mode ?? "full", onboarded: row?.onboardedAt != null };
}

async function getAppMode(c: EnvCtx, email: string): Promise<schema.AppMode> {
  return (await getSettingsFor(c, email)).mode;
}

/** Finish (or skip) first-run onboarding, optionally switching the app mode. */
async function markOnboarded(c: EnvCtx, email: string, mode?: schema.AppMode) {
  const now = new Date();
  const set = { onboardedAt: now, updatedAt: now, ...(mode ? { mode } : {}) };
  await db(c)
    .insert(schema.userSettings)
    .values({ userEmail: email, ...set })
    .onConflictDoUpdate({ target: schema.userSettings.userEmail, set });
}

/**
 * @openapi
 * /api/settings:
 *   get:
 *     tags: [Account]
 *     summary: Get app settings
 *     description: Returns the caller's app preferences, which every client on the account follows.
 *     operationId: getSettings
 *     responses:
 *       '200':
 *         description: The caller's settings.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Settings'
 */
app.get("/api/settings", async (c) =>
  c.json(await getSettingsFor(c, c.get("email")), 200, {
    "cache-control": "private, max-age=60, stale-while-revalidate=300",
  }),
);

/**
 * @openapi
 * /api/settings:
 *   put:
 *     tags: [Account]
 *     summary: Update app settings
 *     description: Changes the caller's app preferences on every platform at once; omitted fields are left unchanged.
 *     operationId: updateSettings
 *     requestBody:
 *       required: true
 *       description: The settings to change.
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/SettingsInput'
 *     responses:
 *       '200':
 *         description: The settings after the change.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Settings'
 *       '400':
 *         $ref: '#/components/responses/BadRequest'
 */
app.put("/api/settings", async (c) => {
  const email = c.get("email");
  const b = await c.req.json<{ mode?: unknown; onboarded?: unknown }>().catch(() => ({}) as { mode?: unknown; onboarded?: unknown });
  if (b.onboarded !== undefined && b.onboarded !== true) return c.json({ error: "onboarded can only be set to true" }, 400);
  const d = db(c);
  const now = new Date();
  const writes: BatchItem<"sqlite">[] = [];
  if (b.mode !== undefined) {
    if (!schema.APP_MODES.includes(b.mode as schema.AppMode)) {
      return c.json({ error: `mode must be one of ${schema.APP_MODES.join(", ")}` }, 400);
    }
    const mode = b.mode as schema.AppMode;
    const set = { mode, updatedAt: now };
    writes.push(
      d
        .insert(schema.userSettings)
        .values({ userEmail: email, ...set })
        .onConflictDoUpdate({ target: schema.userSettings.userEmail, set }),
    );
  }
  if (b.onboarded === true) {
    const set = { onboardedAt: now, updatedAt: now };
    writes.push(
      d
        .insert(schema.userSettings)
        .values({ userEmail: email, ...set })
        .onConflictDoUpdate({ target: schema.userSettings.userEmail, set }),
    );
  }
  if (writes.length) await d.batch(writes as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  return c.json(await getSettingsFor(c, email));
});

// ---- dashboard aggregate ---------------------------------------------------
type LatestMeasurementRow = { site: string; valueCm: number; ts: number; id: number };

/**
 * The newest measurement for each body site in one SQL query (ROW_NUMBER
 * partitioned by site), so D1 sends back ~10 rows instead of hundreds. When
 * `beforeMs` is given, only readings before that cutoff are considered.
 */
async function latestMeasurementsForUser(
  c: { env: { DB: D1Database } },
  email: string,
  beforeMs?: number,
): Promise<LatestMeasurementRow[]> {
  const stmt = c.env.DB.prepare(
    `SELECT site, value_cm AS valueCm, ts, id FROM (
       SELECT site, value_cm, ts, id,
              ROW_NUMBER() OVER (PARTITION BY site ORDER BY ts DESC, id DESC) AS rn
       FROM measurements
       WHERE user_email = ?1${beforeMs != null ? " AND ts < ?2" : ""}
     ) WHERE rn = 1 ORDER BY ts DESC, id DESC`,
  );
  const res =
    beforeMs != null
      ? await stmt.bind(email, beforeMs).all<LatestMeasurementRow>()
      : await stmt.bind(email).all<LatestMeasurementRow>();
  return res.results ?? [];
}
/**
 * @openapi
 * /api/dashboard:
 *   get:
 *     tags: [Dashboard]
 *     summary: Home-screen snapshot
 *     description: Returns the weight summary, targets, latest measurements, shoulder-to-waist ratio, and the given day's nutrition in one response.
 *     operationId: getDashboard
 *     parameters:
 *       - name: date
 *         in: query
 *         required: false
 *         description: Day to report nutrition for (YYYY-MM-DD). Defaults to the server's current UTC date.
 *         schema:
 *           type: string
 *           format: date
 *     responses:
 *       '200':
 *         description: The dashboard snapshot.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/DashboardData'
 */
app.get("/api/dashboard", async (c) => {
  const email = c.get("email");
  const today = c.req.query("date") ?? new Date().toISOString().slice(0, 10);
  // Everything is reported "as of" the requested day: weight, measurements, and
  // averages only consider readings up to that day's local end (tz = the
  // client's getTimezoneOffset() minutes; defaults to UTC).
  const tzMin = Number(c.req.query("tz") ?? "0") || 0;
  const parsed = Date.parse(`${today}T00:00:00Z`);
  const cutoffMs = Number.isFinite(parsed) ? parsed + DAY_MS + tzMin * 60_000 : Date.now();
  const cutoff = new Date(Math.min(cutoffMs, Date.now() + DAY_MS));
  const include = new Set(
    (c.req.query("include") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const wantMeals = include.has("meals");
  const wantWorkouts = include.has("workouts");
  const wantReminders = include.has("reminders");
  const wantWeights = include.has("weights");
  const wantSettings = include.has("settings");
  const wantUser = include.has("user");

  const d = db(c);
  const stmts: BatchItem<"sqlite">[] = [];
  const add = (stmt: BatchItem<"sqlite">) => {
    stmts.push(stmt);
    return stmts.length - 1;
  };

  // Every independent Drizzle SELECT below rides one D1 batch (one HTTP
  // subrequest); only the raw-SQL measurements query runs alongside it.
  const weightIdx = add(
    d
      .select()
      .from(schema.weightReadings)
      .where(and(eq(schema.weightReadings.userEmail, email), lt(schema.weightReadings.ts, cutoff)))
      .orderBy(desc(schema.weightReadings.ts), desc(schema.weightReadings.id))
      .limit(120),
  );
  const nutritionIdx = add(
    d
      .select()
      .from(schema.nutritionDays)
      .where(and(eq(schema.nutritionDays.userEmail, email), eq(schema.nutritionDays.date, today)))
      .limit(1),
  );
  const targetsIdx = add(d.select().from(schema.targets).where(eq(schema.targets.userEmail, email)).limit(1));
  const phasesIdx = add(
    d
      .select()
      .from(schema.phases)
      .where(eq(schema.phases.userEmail, email))
      .orderBy(desc(schema.phases.startDate)),
  );
  const phaseSinceMs = Date.parse(`${today}T00:00:00Z`) - 28 * DAY_MS;
  const phaseSince = new Date(phaseSinceMs).toISOString().slice(0, 10);
  const intakeIdx = add(
    d
      .select({ date: schema.nutritionDays.date, kcal: schema.nutritionDays.kcal })
      .from(schema.nutritionDays)
      .where(and(eq(schema.nutritionDays.userEmail, email), gte(schema.nutritionDays.date, phaseSince))),
  );
  let mealsIdx = -1;
  let itemsIdx = -1;
  if (wantMeals) {
    mealsIdx = add(
      d
        .select()
        .from(schema.meals)
        .where(and(eq(schema.meals.userEmail, email), eq(schema.meals.date, today)))
        .orderBy(desc(schema.meals.createdAt)),
    );
    itemsIdx = add(
      d
        .select()
        .from(schema.nutritionItems)
        .where(and(eq(schema.nutritionItems.userEmail, email), eq(schema.nutritionItems.date, today))),
    );
  }
  let workoutsIdx = -1;
  if (wantWorkouts) {
    workoutsIdx = add(
      d
        .select()
        .from(schema.workouts)
        .where(
          and(
            eq(schema.workouts.userEmail, email),
            gte(schema.workouts.startedAt, new Date((Number.isFinite(parsed) ? parsed : Date.now()) + tzMin * 60_000)),
            lt(schema.workouts.startedAt, new Date((Number.isFinite(parsed) ? parsed : Date.now()) + DAY_MS + tzMin * 60_000)),
          ),
        )
        .orderBy(desc(schema.workouts.startedAt), desc(schema.workouts.createdAt)),
    );
  }
  let remindersIdx = -1;
  let phonesIdx = -1;
  if (wantReminders) {
    remindersIdx = add(
      d
        .select()
        .from(schema.reminders)
        .where(eq(schema.reminders.userEmail, email))
        .orderBy(desc(schema.reminders.createdAt)),
    );
    phonesIdx = add(
      d
        .select({ value: schema.linkedChannels.value, verifiedAt: schema.linkedChannels.verifiedAt })
        .from(schema.linkedChannels)
        .where(and(eq(schema.linkedChannels.userEmail, email), eq(schema.linkedChannels.kind, "phone")))
        .orderBy(desc(schema.linkedChannels.createdAt)),
    );
  }
  const settingsIdx = wantSettings
    ? add(d.select().from(schema.userSettings).where(eq(schema.userSettings.userEmail, email)).limit(1))
    : -1;
  const userIdx = wantUser
    ? add(
        d
          .select({ email: schema.user.email, image: schema.user.image })
          .from(schema.user)
          .where(eq(schema.user.email, email))
          .limit(1),
      )
    : -1;

  const [mRows, batchRows] = await Promise.all([
    latestMeasurementsForUser(c, email, cutoff.getTime()),
    d.batch(stmts as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]),
  ]);
  const br = batchRows as unknown as unknown[][];
  const weightRows = br[weightIdx] as (typeof schema.weightReadings.$inferSelect)[];
  const nutToday = br[nutritionIdx] as (typeof schema.nutritionDays.$inferSelect)[];
  const targets = targetsOut((br[targetsIdx] as (typeof schema.targets.$inferSelect)[])[0]);

  // Phase progress uses the weights already fetched above when they reach back
  // far enough; otherwise fall back to one full scan for older phases.
  const phaseRows = br[phasesIdx] as (typeof schema.phases.$inferSelect)[];
  const intakeRows = br[intakeIdx] as { date: string; kcal: number | null }[];
  const prefetchedWeights = weightRows.map((r) => ({ t: r.ts.getTime(), kg: r.weightKg })).reverse();
  const earliestStartMs = phaseRows.reduce<number | null>((min, p) => {
    const ms = Date.parse(`${p.startDate}T00:00:00Z`);
    return min == null || ms < min ? ms : min;
  }, null);
  const scanSinceMs = earliestStartMs != null ? Math.min(phaseSinceMs, earliestStartMs) : phaseSinceMs;
  let phaseWeights = prefetchedWeights;
  if (!(prefetchedWeights.length < 120 || prefetchedWeights[0].t <= scanSinceMs)) {
    const rows = await d
      .select({ ts: schema.weightReadings.ts, kg: schema.weightReadings.weightKg })
      .from(schema.weightReadings)
      .where(and(eq(schema.weightReadings.userEmail, email), gte(schema.weightReadings.ts, new Date(scanSinceMs))))
      .orderBy(asc(schema.weightReadings.ts));
    phaseWeights = rows.map((r) => ({ t: r.ts.getTime(), kg: r.kg }));
  }
  const phases: PhaseOut[] = phaseRows.map((p) => ({
    id: p.id,
    kind: p.kind,
    startDate: p.startDate,
    plannedEndDate: p.plannedEndDate,
    endedDate: p.endedDate,
    active: p.endedDate == null,
    startWeightLb: p.startWeightKg != null ? Math.round(p.startWeightKg * LB_PER_KG * 10) / 10 : null,
    goalWeightLb: p.goalWeightKg != null ? Math.round(p.goalWeightKg * LB_PER_KG * 10) / 10 : null,
    ratePctPerWeek: p.ratePctPerWeek,
    dailyKcalTarget: p.dailyKcalTarget,
    proteinTargetG: p.proteinTargetG,
    note: p.note,
    progress: phaseProgress(p, phaseWeights, today),
  }));
  const phaseState = {
    active: phases.find((p) => p.active) ?? null,
    phases,
    maintenance: estimateTdee(
      intakeRows.filter((r) => r.date < today),
      phaseWeights.filter((w) => w.t >= phaseSinceMs),
    ),
  };

  const meals = wantMeals
    ? (() => {
        const mealRows = br[mealsIdx] as (typeof schema.meals.$inferSelect)[];
        const itemRows = br[itemsIdx] as (typeof schema.nutritionItems.$inferSelect)[];
        return mealRows.map((m) => ({
          id: m.id,
          note: m.note,
          createdAt: m.createdAt.getTime(),
          photoKeys: m.photoKeys ? (JSON.parse(m.photoKeys) as string[]) : [],
          items: itemRows.filter((i) => i.mealId === m.id).map((i) => ({ id: i.id, name: i.name, kcal: i.kcal, proteinG: i.proteinG })),
        }));
      })()
    : null;
  const workoutRows = wantWorkouts ? (br[workoutsIdx] as (typeof schema.workouts.$inferSelect)[]) : null;
  const reminders = wantReminders
    ? (() => {
        const rows = br[remindersIdx] as (typeof schema.reminders.$inferSelect)[];
        const phones = br[phonesIdx] as { value: string; verifiedAt: Date | null }[];
        const phone = phones.find((p) => p.verifiedAt)?.value ?? null;
        return { reminders: rows.map(reminderOut), phoneLinked: !!phone };
      })()
    : null;
  const settings = wantSettings
    ? (() => {
        const row = (br[settingsIdx] as (typeof schema.userSettings.$inferSelect)[])[0];
        return { mode: (row?.mode ?? "full") as schema.AppMode, onboarded: row?.onboardedAt != null };
      })()
    : null;
  const userRows = wantUser ? (br[userIdx] as { email: string; image: string | null }[]) : null;
  const trend = weightRows.map((r) => ({ ts: r.ts.getTime(), kg: r.weightKg })).reverse();
  const latest = weightRows[0] ?? null;
  const weekCut = cutoff.getTime() - 7 * DAY_MS;
  const lastWeek = weightRows.filter((r) => r.ts.getTime() >= weekCut);
  const weeklyAvgKg = lastWeek.length ? lastWeek.reduce((s, r) => s + r.weightKg, 0) / lastWeek.length : null;

  const measurementsLatest: { site: string; valueCm: number; ts: number }[] = mRows.map((m) => ({
    site: m.site,
    valueCm: m.valueCm,
    ts: m.ts,
  }));
  const shoulders = measurementsLatest.find((m) => m.site === "shoulders")?.valueCm;
  const waist = measurementsLatest.find((m) => m.site === "waist")?.valueCm;
  const shoulderToWaist = shoulders && waist ? shoulders / waist : null;

  const data: DashboardData & Record<string, unknown> = {
    weight: { latestKg: latest?.weightKg ?? null, weeklyAvgKg, bodyFatPct: latest?.bodyFatPct ?? null, note: latest?.note ?? null, trend },
    targets,
    measurementsLatest,
    shoulderToWaist,
    nutritionToday: nutToday[0] ?? null,
    phase: phaseState.active,
  };
  if (wantMeals) data.meals = meals ?? [];
  if (wantWorkouts) data.workouts = (workoutRows ?? []).map(workoutOut);
  if (wantReminders) data.reminders = reminders ?? { reminders: [], phoneLinked: false };
  if (wantWeights) {
    data.weights = weightRows.map((r) => ({
      id: r.id,
      ts: r.ts.getTime(),
      weightKg: r.weightKg,
      bodyFatPct: r.bodyFatPct,
      note: r.note,
      source: r.source,
    }));
  }
  if (wantSettings) data.settings = settings ?? { mode: "full" as schema.AppMode, onboarded: false };
  if (wantUser) {
    const u = userRows?.[0];
    data.user = { email: u?.email ?? email, image: u?.image ?? null };
  }
  return jsonResponse(c, data);
});

// ---- scale ingest (token-auth; attributed to a configured user) ------------
/**
 * @openapi
 * /api/ingest/weight:
 *   post:
 *     tags: [Ingest]
 *     summary: Ingest a scale reading
 *     description: Machine endpoint for the Bluetooth scale listener. Authenticated with the ingest bearer token and attributed to a configured owner rather than the Access identity.
 *     operationId: ingestWeight
 *     security:
 *       - ingestToken: []
 *     requestBody:
 *       required: true
 *       description: The scale reading to ingest.
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/IngestWeight'
 *     responses:
 *       '200':
 *         description: The scale reading was ingested and stored.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Ok'
 *       '400':
 *         $ref: '#/components/responses/BadRequest'
 *       '401':
 *         $ref: '#/components/responses/Unauthorized'
 *       '503':
 *         $ref: '#/components/responses/ServiceUnavailable'
 */
app.post("/api/ingest/weight", async (c) => {
  const token = c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
  if (!c.env.INGEST_TOKEN) return c.json({ error: "ingest not configured" }, 503);
  if (token !== c.env.INGEST_TOKEN) return c.json({ error: "unauthorized" }, 401);
  const b = await c.req.json<{ weightKg?: number; bodyFatPct?: number | null; userEmail?: string; raw?: unknown }>();
  const owner = (b.userEmail ?? c.env.INGEST_USER_EMAIL)?.toLowerCase().trim();
  if (!owner) return c.json({ error: "no ingest user configured" }, 503);
  if (typeof b.weightKg !== "number" || !isFinite(b.weightKg) || b.weightKg < 9 || b.weightKg > 320) {
    return c.json({ error: "weightKg out of range" }, 400);
  }
  await db(c).insert(schema.weightReadings).values({
    userEmail: owner,
    weightKg: b.weightKg,
    bodyFatPct: b.bodyFatPct ?? null,
    source: "scale",
    rawPayload: b.raw ? JSON.stringify(b.raw) : null,
  });
  return c.json({ ok: true });
});

// ---- nutrition: photo -> DeepSeek vision -> macros -------------------------
/**
 * @openapi
 * /api/nutrition/analyze:
 *   post:
 *     tags: [Nutrition]
 *     summary: Log a meal from photos
 *     description: Uploads 1–5 photos of a single meal, sends them to DeepSeek vision for per-item calorie and protein estimates, stores the photos plus a meal, and returns the analysis.
 *     operationId: analyzeMeal
 *     parameters:
 *       - name: date
 *         in: query
 *         required: false
 *         description: Day to log against (YYYY-MM-DD). Defaults to the server's current UTC date.
 *         schema:
 *           type: string
 *           format: date
 *     requestBody:
 *       required: true
 *       description: The meal photos (multipart field `photos`), plus an optional `note` caption for context.
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [photos]
 *             properties:
 *               photos:
 *                 type: array
 *                 description: 1–5 photos of a single meal, possibly from multiple angles (JPEG, PNG, WebP, or GIF; max 8MB each).
 *                 example: ["@plate.jpg", "@plate-side.jpg"]
 *                 items:
 *                   type: string
 *                   format: binary
 *                   example: "@plate.jpg"
 *               note:
 *                 type: string
 *                 maxLength: 2000
 *                 description: Optional caption to disambiguate the photo; passed to the model and stored as the meal note.
 *                 example: the white sauce is toum, and that's a 12oz steak
 *     responses:
 *       '200':
 *         description: The meal was analyzed and logged.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MealAnalysis'
 *       '400':
 *         $ref: '#/components/responses/BadRequest'
 *       '502':
 *         $ref: '#/components/responses/BadGateway'
 *       '503':
 *         $ref: '#/components/responses/ServiceUnavailable'
 */
app.post("/api/nutrition/analyze", async (c) => {
  const email = c.get("email");
  const today = c.req.query("date") ?? new Date().toISOString().slice(0, 10);

  const form = await c.req.formData();
  type UploadFile = { type: string; arrayBuffer: () => Promise<ArrayBuffer> };
  const isFile = (f: unknown): f is UploadFile =>
    typeof f === "object" && f !== null && typeof (f as UploadFile).arrayBuffer === "function";
  const files = (form.getAll("photos") as unknown[]).filter(isFile);
  if (!files.length) return c.json({ error: "no photos uploaded" }, 400);
  if (files.length > 5) return c.json({ error: "max 5 photos per meal" }, 400);
  // Optional caption to disambiguate the photo (e.g. the sauce, the portion).
  const noteRaw = form.get("note");
  const note = typeof noteRaw === "string" ? noteRaw.trim().slice(0, 2000) : "";
  // Validate types/sizes before we touch R2 or the model.
  const bufs: { mt: string; buf: ArrayBuffer }[] = [];
  for (const file of files) {
    const mt = file.type || "image/jpeg";
    if (!/^image\/(jpeg|png|webp|gif)$/.test(mt)) return c.json({ error: `unsupported image type ${mt}` }, 400);
    const buf = await file.arrayBuffer();
    if (buf.byteLength > 8_000_000) return c.json({ error: "image too large (max 8MB)" }, 400);
    bufs.push({ mt, buf });
  }
  if (!c.env.MORPH_API_KEY) return c.json({ error: "vision not configured" }, 503);

  try {
    return c.json(await analyzeMealPhotos(c, email, bufs, note, today));
  } catch (e) {
    return c.json({ error: "analysis failed", detail: String(e) }, 502);
  }
});

// Shared by /api/nutrition/analyze and the classify-and-route /api/log/analyze:
// stores the photos, runs the vision estimate, and logs the meal.
async function analyzeMealPhotos(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  email: string,
  bufs: { mt: string; buf: ArrayBuffer }[],
  note: string,
  today: string,
) {
  const uploaded = bufs.map(({ mt, buf }) => ({ mt, buf, key: `${email}/${today}/${crypto.randomUUID()}` }));
  await Promise.all(
    uploaded.map(({ key, mt, buf }) => c.env.PHOTOS.put(key, buf, { httpMetadata: { contentType: mt } })),
  );
  const photoKeys = uploaded.map((u) => u.key);
  const imageBlocks: AiImagePart[] = uploaded.map(({ mt, buf }) => ({
    type: "image",
    mediaType: mt,
    data: bufToBase64(buf),
  }));

  type Macro = { items: { name: string; kcal: number; protein_g: number }[]; total_kcal: number; total_protein_g: number; note: string };
  const msg = await aiCreate(c.env, {
    max_tokens: EXTRACT_MAX_TOKENS,
    json_schema: { name: "meal_macros", schema: MACRO_SCHEMA },
    messages: [
      {
        role: "user",
        content: [
          ...imageBlocks,
          {
            type: "text",
            text: note
              ? `${VISION_PROMPT}\n\nContext the user gave about this meal (trust it to disambiguate what's shown): ${note}`
              : VISION_PROMPT,
          },
        ],
      },
    ],
  });
  const parsed: Macro = JSON.parse(msg.text);

  const mealId = crypto.randomUUID();
  const d = db(c);
  const items = dropSummaryRows(parsed.items ?? []).slice(0, 30).map((it) => ({
    userEmail: email, mealId, date: today,
    name: String(it.name).slice(0, 120),
    kcal: Math.max(0, Math.round(Number(it.kcal) || 0)),
    proteinG: Math.max(0, Number(it.protein_g) || 0),
    source: "ai" as const,
  }));
  await d.batch([
    d.insert(schema.meals).values({
      id: mealId, userEmail: email, date: today, note: note || parsed.note || null, photoKeys: JSON.stringify(photoKeys),
    }),
    ...(items.length ? [d.insert(schema.nutritionItems).values(items)] : []),
  ]);
  await recomputeDay(c, email, today);

  return {
    ok: true,
    mealId,
    items: items.map((i) => ({ name: i.name, kcal: i.kcal, proteinG: i.proteinG })),
    totalKcal: items.reduce((s, i) => s + i.kcal, 0),
    totalProteinG: Math.round(items.reduce((s, i) => s + i.proteinG, 0)),
    note: parsed.note,
    photoKeys,
  };
}

// ---- photo -> classify -> meal or workout -----------------------------------
/**
 * @openapi
 * /api/log/analyze:
 *   post:
 *     tags: [Nutrition]
 *     summary: Log a meal or workout from photos
 *     description: Uploads 1–5 photos, classifies what they show — food, workout evidence (machine console, app/watch summary, whiteboard), a scale readout, or a tape-measure/measuring-app reading — and logs the matching entry (meal, workout, weigh-in, or body measurement). Returns the classification in `kind`.
 *     operationId: analyzeAny
 *     parameters:
 *       - name: date
 *         in: query
 *         required: false
 *         description: Day to log against (YYYY-MM-DD). Defaults to today.
 *         schema:
 *           type: string
 *           format: date
 *       - name: tz
 *         in: query
 *         required: false
 *         description: Timezone offset in minutes (as from getTimezoneOffset), used to anchor a dated workout.
 *         schema:
 *           type: integer
 *     requestBody:
 *       required: true
 *       description: The photos (multipart field `photos`), plus an optional `note` caption for context.
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [photos]
 *             properties:
 *               photos:
 *                 type: array
 *                 description: 1–5 photos of one meal or one workout (JPEG, PNG, WebP, or GIF; max 8MB each).
 *                 example: ["@treadmill.jpg"]
 *                 items:
 *                   type: string
 *                   format: binary
 *                   example: "@treadmill.jpg"
 *               note:
 *                 type: string
 *                 maxLength: 2000
 *                 description: Optional caption; trusted over the pixels when they disagree.
 *                 example: today's treadmill session
 *     responses:
 *       '200':
 *         description: The photos were classified and, unless `kind` is `other`, logged.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AnyAnalysis'
 *       '400':
 *         $ref: '#/components/responses/BadRequest'
 *       '502':
 *         $ref: '#/components/responses/BadGateway'
 *       '503':
 *         $ref: '#/components/responses/ServiceUnavailable'
 */
app.post("/api/log/analyze", async (c) => {
  const email = c.get("email");
  const date = c.req.query("date");
  const today = date ?? new Date().toISOString().slice(0, 10);
  const tzMin = Number(c.req.query("tz") ?? "0") || 0;

  const form = await c.req.formData();
  type UploadFile = { type: string; arrayBuffer: () => Promise<ArrayBuffer> };
  const isFile = (f: unknown): f is UploadFile =>
    typeof f === "object" && f !== null && typeof (f as UploadFile).arrayBuffer === "function";
  const files = (form.getAll("photos") as unknown[]).filter(isFile);
  if (!files.length) return c.json({ error: "no photos uploaded" }, 400);
  if (files.length > 5) return c.json({ error: "max 5 photos" }, 400);
  const noteRaw = form.get("note");
  const note = typeof noteRaw === "string" ? noteRaw.trim().slice(0, 2000) : "";
  const bufs: { mt: string; buf: ArrayBuffer }[] = [];
  for (const file of files) {
    const mt = file.type || "image/jpeg";
    if (!/^image\/(jpeg|png|webp|gif)$/.test(mt)) return c.json({ error: `unsupported image type ${mt}` }, 400);
    const buf = await file.arrayBuffer();
    if (buf.byteLength > 8_000_000) return c.json({ error: "image too large (max 8MB)" }, 400);
    bufs.push({ mt, buf });
  }
  if (!c.env.MORPH_API_KEY) return c.json({ error: "vision not configured" }, 503);

  const imageBlocks: AiImagePart[] = bufs.map(({ mt, buf }) => ({
    type: "image",
    mediaType: mt,
    data: bufToBase64(buf),
  }));

  let kind: string;
  try {
    const msg = await aiCreate(c.env, {
      max_tokens: EXTRACT_MAX_TOKENS,
      json_schema: { name: "photo_kind", schema: PHOTO_KIND_SCHEMA },
      messages: [
        {
          role: "user",
          content: [
            ...imageBlocks,
            { type: "text", text: note ? `${PHOTO_KIND_PROMPT}\n\nUser's caption: ${note}` : PHOTO_KIND_PROMPT },
          ],
        },
      ],
    });
    kind = String((JSON.parse(msg.text) as { kind: string }).kind);
  } catch (e) {
    return c.json({ error: "classification failed", detail: String(e) }, 502);
  }

  const extract = async (schemaDef: Record<string, unknown>, prompt: string) => {
    const msg = await aiCreate(c.env, {
      max_tokens: EXTRACT_MAX_TOKENS,
      json_schema: { name: "photo_extract", schema: schemaDef },
      messages: [
        {
          role: "user",
          content: [...imageBlocks, { type: "text", text: note ? `${prompt}\n\nUser's caption: ${note}` : prompt }],
        },
      ],
    });
    return JSON.parse(msg.text);
  };

  try {
    if (kind === "food") return c.json({ kind, ...(await analyzeMealPhotos(c, email, bufs, note, today)) });
    if (kind === "workout") {
      const workout = await logDescribedWorkout(c, email, note, workoutTs(date, tzMin), imageBlocks);
      return c.json({ kind, ok: true, workout });
    }
    if (kind === "weight") {
      const r = (await extract(WEIGHT_VISION_SCHEMA, WEIGHT_VISION_PROMPT)) as {
        weight: number; unit: "lb" | "kg"; body_fat_pct: number | null; note: string;
      };
      const weightKg = r.unit === "kg" ? r.weight : lbToKg(r.weight);
      if (!(weightKg >= 9 && weightKg <= 320)) return c.json({ kind, ok: false, error: "couldn't read a plausible weight" });
      const bodyFatPct = r.body_fat_pct != null && r.body_fat_pct >= 1 && r.body_fat_pct <= 80 ? r.body_fat_pct : null;
      await db(c).insert(schema.weightReadings).values({
        userEmail: email, weightKg, bodyFatPct,
        note: (note || r.note || "logged from photo").slice(0, 500),
        source: "manual",
      });
      return c.json({ kind, ok: true, pounds: Math.round(kgToLb(weightKg) * 10) / 10, weightKg, bodyFatPct });
    }
    if (kind === "measurement") {
      const measureSchema = {
        type: "object",
        properties: {
          site: { type: "string", enum: [...MEASUREMENT_SITES, "unknown"] },
          value: { type: "number" },
          unit: { type: "string", enum: ["in", "cm"] },
        },
        required: ["site", "value", "unit"],
        additionalProperties: false,
      };
      const r = (await extract(measureSchema, MEASURE_VISION_PROMPT)) as {
        site: string; value: number; unit: "in" | "cm";
      };
      const inches = r.unit === "in" ? r.value : r.value / 2.54;
      if (!(inches >= 1 && inches <= 120)) return c.json({ kind, ok: false, error: "couldn't read a plausible measurement" });
      if (!r.site || !(MEASUREMENT_SITES as readonly string[]).includes(r.site)) {
        return c.json({ kind, ok: false, needSite: true, inches: Math.round(inches * 10) / 10 });
      }
      await db(c).insert(schema.measurements).values({ userEmail: email, site: r.site, valueCm: inToCm(inches), source: "manual" });
      return c.json({ kind, ok: true, site: r.site, inches: Math.round(inches * 10) / 10 });
    }
  } catch (e) {
    return c.json({ error: "analysis failed", detail: String(e) }, 502);
  }
  return c.json({ kind: "other", ok: false });
});

// ---- nutrition: text description -> DeepSeek -> macros ----------------------
/**
 * @openapi
 * /api/nutrition/describe:
 *   post:
 *     tags: [Nutrition]
 *     summary: Log a meal from a description
 *     description: Sends a freeform meal description to DeepSeek for per-item calorie and protein estimates, respecting stated portions and excluding anything the user says they skipped, then stores it as a meal.
 *     operationId: describeMeal
 *     parameters:
 *       - name: date
 *         in: query
 *         required: false
 *         description: Day to log the described meal against (YYYY-MM-DD). Defaults to the server's current UTC date.
 *         schema:
 *           type: string
 *           format: date
 *     requestBody:
 *       required: true
 *       description: The freeform meal description to analyze.
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/DescribeMeal'
 *     responses:
 *       '200':
 *         description: The meal description was analyzed and logged.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MealAnalysis'
 *       '400':
 *         $ref: '#/components/responses/BadRequest'
 *       '502':
 *         $ref: '#/components/responses/BadGateway'
 *       '503':
 *         $ref: '#/components/responses/ServiceUnavailable'
 */
// Shared by /api/nutrition/describe and the web coach's log_meal tool: parse
// a plain-text meal description into items and log it.
async function logDescribedMeal(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  email: string,
  text: string,
  today: string,
) {
  type Macro = { items: { name: string; kcal: number; protein_g: number }[]; total_kcal: number; total_protein_g: number; note: string };
  const msg = await aiCreate(c.env, {
    max_tokens: EXTRACT_MAX_TOKENS,
    json_schema: { name: "meal_macros", schema: MACRO_SCHEMA },
    messages: [{ role: "user", content: `${DESCRIBE_PROMPT}\n\nMeal: ${text}` }],
  });
  const parsed: Macro = JSON.parse(msg.text);
  return saveMealItems(c, email, text, today, parsed.items ?? [], parsed.note);
}

type MealItemEstimate = { name: string; kcal: number; protein_g: number };

// Writes one meal and its food items, then refreshes the day's totals. Used by
// the AI estimator above and by the coach's log_meal, which passes its own
// per-item estimates so logging a meal takes no extra model call.
async function saveMealItems(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  email: string,
  text: string,
  day: string,
  estimates: MealItemEstimate[],
  note?: string,
) {
  const mealId = crypto.randomUUID();
  const d = db(c);
  const items = dropSummaryRows(estimates).slice(0, 30).map((it) => ({
    userEmail: email, mealId, date: day,
    name: String(it.name).slice(0, 120),
    kcal: Math.max(0, Math.round(Number(it.kcal) || 0)),
    proteinG: Math.max(0, Number(it.protein_g) || 0),
    source: "ai" as const,
  }));
  await d.batch([
    d.insert(schema.meals).values({ id: mealId, userEmail: email, date: day, note: text, photoKeys: null }),
    ...(items.length ? [d.insert(schema.nutritionItems).values(items)] : []),
  ]);
  await recomputeDay(c, email, day);

  return {
    ok: true,
    mealId,
    items: items.map((i) => ({ name: i.name, kcal: i.kcal, proteinG: i.proteinG })),
    totalKcal: items.reduce((s, i) => s + i.kcal, 0),
    totalProteinG: Math.round(items.reduce((s, i) => s + i.proteinG, 0)),
    note,
  };
}

/** The coach's per-item estimates for log_meal, or null if missing or malformed. */
function parseMealItemEstimates(raw: unknown): MealItemEstimate[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 30) return null;
  const items: MealItemEstimate[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") return null;
    const { name, kcal, protein_g } = r as Record<string, unknown>;
    if (typeof name !== "string" || !name.trim()) return null;
    if (typeof kcal !== "number" || !(kcal >= 0 && kcal <= 5000)) return null;
    if (typeof protein_g !== "number" || !(protein_g >= 0 && protein_g <= 500)) return null;
    items.push({ name: name.trim(), kcal, protein_g });
  }
  return items;
}

app.post("/api/nutrition/describe", async (c) => {
  const email = c.get("email");
  if (!c.env.MORPH_API_KEY) return c.json({ error: "ai not configured" }, 503);
  const today = c.req.query("date") ?? new Date().toISOString().slice(0, 10);
  const b = await c.req.json<{ text?: string }>();
  const text = (b.text ?? "").trim().slice(0, 2000);
  if (!text) return c.json({ error: "describe what you ate" }, 400);
  try {
    return c.json(await logDescribedMeal(c, email, text, today));
  } catch (e) {
    return c.json({ error: "analysis failed", detail: String(e) }, 502);
  }
});

/**
 * @openapi
 * /api/nutrition/meals:
 *   get:
 *     tags: [Nutrition]
 *     summary: List meals for a day
 *     description: Returns the caller's logged meals for a day, each with its food items, newest first.
 *     operationId: listMeals
 *     parameters:
 *       - name: date
 *         in: query
 *         required: false
 *         description: Day to list (YYYY-MM-DD). Defaults to the server's current UTC date.
 *         schema:
 *           type: string
 *           format: date
 *     responses:
 *       '200':
 *         description: Meals for the day, newest first.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Meal'
 */
app.get("/api/nutrition/meals", async (c) => {
  const email = c.get("email");
  const date = c.req.query("date") ?? new Date().toISOString().slice(0, 10);
  const mealRows = await db(c)
    .select()
    .from(schema.meals)
    .where(and(eq(schema.meals.userEmail, email), eq(schema.meals.date, date)))
    .orderBy(desc(schema.meals.createdAt));
  const itemRows = await db(c)
    .select()
    .from(schema.nutritionItems)
    .where(and(eq(schema.nutritionItems.userEmail, email), eq(schema.nutritionItems.date, date)));
  return c.json(
    mealRows.map((m) => ({
      id: m.id,
      note: m.note,
      createdAt: m.createdAt.getTime(),
      photoKeys: m.photoKeys ? (JSON.parse(m.photoKeys) as string[]) : [],
      items: itemRows.filter((i) => i.mealId === m.id).map((i) => ({ id: i.id, name: i.name, kcal: i.kcal, proteinG: i.proteinG })),
    })),
  );
});

/**
 * @openapi
 * /api/nutrition/meals/{id}:
 *   delete:
 *     tags: [Nutrition]
 *     summary: Delete a meal
 *     description: Removes one of the caller's meals, its food items, and any stored photos, then recomputes the day's totals.
 *     operationId: deleteMeal
 *     parameters:
 *       - name: id
 *         in: path
 *         required: true
 *         description: Meal identifier (UUID).
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       '200':
 *         description: The meal was deleted.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Ok'
 *       '404':
 *         $ref: '#/components/responses/NotFound'
 */
// Shared by the REST routes and the coach's food-cleanup tools.
async function deleteMealForUser(c: EnvCtx, email: string, id: string): Promise<boolean> {
  const rows = await db(c).select().from(schema.meals).where(and(eq(schema.meals.id, id), eq(schema.meals.userEmail, email))).limit(1);
  if (!rows.length) return false;
  const keys: string[] = rows[0].photoKeys ? JSON.parse(rows[0].photoKeys) : [];
  await Promise.all(keys.map((k) => c.env.PHOTOS.delete(k).catch(() => {})));
  const d = db(c);
  await d.batch([
    d.delete(schema.nutritionItems).where(and(eq(schema.nutritionItems.mealId, id), eq(schema.nutritionItems.userEmail, email))),
    d.delete(schema.meals).where(and(eq(schema.meals.id, id), eq(schema.meals.userEmail, email))),
  ]);
  await recomputeDay(c, email, rows[0].date);
  return true;
}

async function deleteFoodItemForUser(c: EnvCtx, email: string, id: number): Promise<boolean> {
  const deleted = await db(c)
    .delete(schema.nutritionItems)
    .where(and(eq(schema.nutritionItems.id, id), eq(schema.nutritionItems.userEmail, email)))
    .returning({ date: schema.nutritionItems.date });
  if (!deleted.length) return false;
  await recomputeDay(c, email, deleted[0].date);
  return true;
}

// Partial edit of a logged food item ("that was actually 600 kcal") — any
// change recomputes the day's totals.
async function editFoodItemForUser(
  c: EnvCtx,
  email: string,
  id: number,
  input: { name?: unknown; kcal?: unknown; proteinG?: unknown },
): Promise<{ ok: true; item: { id: number; name: string; kcal: number; proteinG: number; date: string } } | { error: string }> {
  const rows = await db(c).select().from(schema.nutritionItems).where(and(eq(schema.nutritionItems.id, id), eq(schema.nutritionItems.userEmail, email))).limit(1);
  if (!rows.length) return { error: "no food item with that id" };
  const patch: Partial<typeof schema.nutritionItems.$inferInsert> = {};
  if (input.name !== undefined) {
    const name = String(input.name ?? "").trim().slice(0, 120);
    if (!name) return { error: "name cannot be empty" };
    patch.name = name;
  }
  if (input.kcal !== undefined) {
    const kcal = Math.round(Number(input.kcal));
    if (!Number.isFinite(kcal) || kcal < 0 || kcal > 5000) return { error: "kcal must be 0-5000" };
    patch.kcal = kcal;
  }
  if (input.proteinG !== undefined) {
    const proteinG = Number(input.proteinG);
    if (!Number.isFinite(proteinG) || proteinG < 0 || proteinG > 500) return { error: "protein_g must be 0-500" };
    patch.proteinG = proteinG;
  }
  if (!Object.keys(patch).length) return { error: "nothing to change" };
  patch.source = "manual"; // a human correction outranks the AI estimate
  const updated = (await db(c).update(schema.nutritionItems).set(patch).where(eq(schema.nutritionItems.id, id)).returning())[0];
  await recomputeDay(c, email, updated.date);
  return { ok: true, item: { id: updated.id, name: updated.name, kcal: updated.kcal, proteinG: updated.proteinG, date: updated.date } };
}

app.delete("/api/nutrition/meals/:id", async (c) => {
  const ok = await deleteMealForUser(c, c.get("email"), c.req.param("id"));
  if (!ok) return c.json({ error: "not found" }, 404);
  return c.json({ ok: true });
});

// Remove a single logged food item.
/**
 * @openapi
 * /api/nutrition/items/{id}:
 *   delete:
 *     tags: [Nutrition]
 *     summary: Delete a food item
 *     description: Removes a single logged food item and recomputes the affected day's totals.
 *     operationId: deleteItem
 *     parameters:
 *       - name: id
 *         in: path
 *         required: true
 *         description: Food-item identifier.
 *         schema:
 *           type: integer
 *     responses:
 *       '200':
 *         description: The item was deleted.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Ok'
 *       '400':
 *         $ref: '#/components/responses/BadRequest'
 *       '404':
 *         $ref: '#/components/responses/NotFound'
 */
app.delete("/api/nutrition/items/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.json({ error: "bad id" }, 400);
  const ok = await deleteFoodItemForUser(c, c.get("email"), id);
  if (!ok) return c.json({ error: "not found" }, 404);
  return c.json({ ok: true });
});

// Edit a logged food item in place (name / kcal / protein).
app.patch("/api/nutrition/items/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.json({ error: "bad id" }, 400);
  const b = await c.req.json<{ name?: string; kcal?: number; proteinG?: number; protein_g?: number }>().catch(() => ({}) as Record<string, never>);
  const res = await editFoodItemForUser(c, c.get("email"), id, { name: b.name, kcal: b.kcal, proteinG: b.proteinG ?? b.protein_g });
  if ("error" in res) return c.json(res, res.error === "no food item with that id" ? 404 : 400);
  return c.json(res);
});

// Immutable R2 objects: serve with a stable ETag and honor If-None-Match with
// a bodyless 304, letting R2 skip the read via a conditional get.
const PHOTO_CACHE_CONTROL = "private, max-age=31536000, immutable";
const PHOTO_EDGE_CACHE_ORIGIN = "https://photos-cache.internal";
function etagMatchesHeader(header: string, obj: R2Object): boolean {
  return header.split(",").some((part) => {
    const v = part.trim().replace(/^W\//, "");
    return v === "*" || v === obj.httpEtag || v === obj.etag || v === `"${obj.etag}"`;
  });
}
function etagHeaderMatches(header: string, etag: string): boolean {
  const norm = (v: string) => v.trim().replace(/^W\//, "").replace(/^"|"$/g, "");
  const want = norm(etag);
  return header.split(",").some((part) => {
    const v = part.trim();
    return v === "*" || norm(v) === want;
  });
}
function photoResponse(obj: R2ObjectBody): Response {
  return new Response(obj.body, {
    headers: {
      "content-type": obj.httpMetadata?.contentType ?? "image/jpeg",
      "cache-control": PHOTO_CACHE_CONTROL,
      etag: obj.httpEtag,
    },
  });
}
async function servePhoto(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  key: string,
): Promise<Response> {
  const ifNoneMatch = c.req.header("if-none-match");
  const owner = c.get("email") ?? "";
  // R2 objects are immutable per key, so an edge cache hit avoids R2 latency.
  // Guard for runtimes (Miniflare/tests) where caches.default isn't available.
  const edgeCache = typeof caches !== "undefined" && caches.default ? caches.default : null;
  const cacheKey = edgeCache
    ? new Request(`${PHOTO_EDGE_CACHE_ORIGIN}/${encodeURIComponent(owner)}/${encodeURIComponent(key)}`, { method: "GET" })
    : null;
  if (edgeCache && cacheKey) {
    try {
      const cached = await edgeCache.match(cacheKey);
      if (cached) {
        const etag = cached.headers.get("etag");
        if (ifNoneMatch && etag && etagHeaderMatches(ifNoneMatch, etag)) {
          return new Response(null, {
            status: 304,
            headers: { etag, "cache-control": PHOTO_CACHE_CONTROL },
          });
        }
        return cached;
      }
    } catch {
      /* cache unavailable — fall through to R2 */
    }
  }

  const fromR2 = async (): Promise<Response> => {
    if (ifNoneMatch) {
      let conditional: R2ObjectBody | R2Object | null = null;
      try {
        conditional = await c.env.PHOTOS.get(key, { onlyIf: { etagMatches: ifNoneMatch } });
      } catch {
        conditional = null;
      }
      if (conditional && etagMatchesHeader(ifNoneMatch, conditional)) {
        return new Response(null, {
          status: 304,
          headers: { etag: conditional.httpEtag, "cache-control": PHOTO_CACHE_CONTROL },
        });
      }
      if (conditional && "body" in conditional) return photoResponse(conditional);
      const obj = await c.env.PHOTOS.get(key);
      if (!obj) return c.notFound();
      if (etagMatchesHeader(ifNoneMatch, obj)) {
        return new Response(null, {
          status: 304,
          headers: { etag: obj.httpEtag, "cache-control": PHOTO_CACHE_CONTROL },
        });
      }
      return photoResponse(obj);
    }
    const obj = await c.env.PHOTOS.get(key);
    if (!obj) return c.notFound();
    return photoResponse(obj);
  };

  const res = await fromR2();
  if (res.status === 200 && edgeCache && cacheKey) {
    try {
      c.executionCtx?.waitUntil(
        edgeCache.put(cacheKey, res.clone()).catch(() => {
          /* best-effort cache write */
        }),
      );
    } catch {
      /* executionCtx not available (e.g. tests) — skip caching */
    }
  }
  return res;
}

// Serve a meal photo from R2, scoped to the requesting user's own keys.
/**
 * @openapi
 * /api/nutrition/photo/{key}:
 *   get:
 *     tags: [Nutrition]
 *     summary: Fetch a meal photo
 *     description: Streams a stored meal photo from object storage. The key is owner-prefixed, so callers can only read their own photos. Note that the key contains slashes.
 *     operationId: getMealPhoto
 *     parameters:
 *       - name: key
 *         in: path
 *         required: true
 *         description: Owner-prefixed object key, e.g. `user@example.com/2026-06-29/<uuid>`.
 *         schema:
 *           type: string
 *     responses:
 *       '200':
 *         description: The image bytes.
 *         content:
 *           image/jpeg:
 *             schema:
 *               type: string
 *               format: binary
 *       '403':
 *         $ref: '#/components/responses/Forbidden'
 *       '404':
 *         description: No photo exists at that key.
 */
app.get("/api/nutrition/photo/*", async (c) => {
  const email = c.get("email");
  const key = decodeURIComponent(c.req.path.replace(/^\/api\/nutrition\/photo\//, ""));
  if (!key.startsWith(`${email}/`)) return c.json({ error: "forbidden" }, 403);
  return servePhoto(c, key);
});

// ---- workouts: text description -> DeepSeek parse -> log --------------------
/**
 * @openapi
 * /api/workouts/describe:
 *   post:
 *     tags: [Workouts]
 *     summary: Log a workout from a description
 *     description: Parses a freeform description of a workout into a normalized row (activity type, duration, distance, heart rate, strength exercises) and logs it.
 *     operationId: describeWorkout
 *     requestBody:
 *       required: true
 *       description: The workout description and optional local day.
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/DescribeWorkout'
 *     responses:
 *       '200':
 *         description: The workout was parsed and logged.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Workout'
 *       '400':
 *         $ref: '#/components/responses/BadRequest'
 *       '502':
 *         $ref: '#/components/responses/BadGateway'
 *       '503':
 *         $ref: '#/components/responses/ServiceUnavailable'
 */
app.post("/api/workouts/describe", async (c) => {
  const email = c.get("email");
  if (!c.env.MORPH_API_KEY) return c.json({ error: "ai not configured" }, 503);
  const b = await c.req.json<{ text?: string; date?: string; tz?: number }>();
  const text = (b.text ?? "").trim().slice(0, 2000);
  if (!text) return c.json({ error: "describe your workout" }, 400);
  if (b.date && !/^\d{4}-\d{2}-\d{2}$/.test(b.date)) return c.json({ error: "date must be YYYY-MM-DD" }, 400);
  const startedAt = workoutTs(b.date, Number(b.tz ?? 0) || 0);
  try {
    return c.json({ ok: true, ...(await logDescribedWorkout(c, email, text, startedAt)) });
  } catch (e) {
    return c.json({ error: "analysis failed", detail: String(e) }, 502);
  }
});

// The given local day's workouts (tz = the client's getTimezoneOffset() minutes).
/**
 * @openapi
 * /api/workouts:
 *   get:
 *     tags: [Workouts]
 *     summary: List a day's workouts
 *     description: Returns the caller's workouts whose start time falls on the given local day, newest first.
 *     operationId: listWorkouts
 *     parameters:
 *       - name: date
 *         in: query
 *         required: false
 *         description: Local day (YYYY-MM-DD). Defaults to today.
 *         schema:
 *           type: string
 *           format: date
 *       - name: tz
 *         in: query
 *         required: false
 *         description: Client timezone offset in minutes (getTimezoneOffset) used to bound the local day.
 *         schema:
 *           type: integer
 *     responses:
 *       '200':
 *         description: The day's workouts.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               description: Workouts started on the requested local day.
 *               items:
 *                 $ref: '#/components/schemas/Workout'
 *       '400':
 *         $ref: '#/components/responses/BadRequest'
 */
app.get("/api/workouts", async (c) => {
  const email = c.get("email");
  const date = c.req.query("date") ?? new Date().toISOString().slice(0, 10);
  const tzMin = Number(c.req.query("tz") ?? "0") || 0;
  const startMs = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(startMs)) return c.json({ error: "date must be YYYY-MM-DD" }, 400);
  const start = new Date(startMs + tzMin * 60_000);
  const end = new Date(startMs + DAY_MS + tzMin * 60_000);
  const rows = await db(c)
    .select()
    .from(schema.workouts)
    .where(and(eq(schema.workouts.userEmail, email), gte(schema.workouts.startedAt, start), lt(schema.workouts.startedAt, end)))
    .orderBy(desc(schema.workouts.startedAt), desc(schema.workouts.createdAt));
  return c.json(rows.map(workoutOut));
});

/**
 * @openapi
 * /api/workouts/{id}:
 *   delete:
 *     tags: [Workouts]
 *     summary: Delete a workout
 *     description: Removes one of the caller's workouts.
 *     operationId: deleteWorkout
 *     parameters:
 *       - name: id
 *         in: path
 *         required: true
 *         description: Workout identifier (UUID).
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       '200':
 *         description: The workout was deleted.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Ok'
 *       '404':
 *         $ref: '#/components/responses/NotFound'
 */
app.delete("/api/workouts/:id", async (c) => {
  const email = c.get("email");
  const id = c.req.param("id");
  const deleted = await db(c)
    .delete(schema.workouts)
    .where(and(eq(schema.workouts.id, id), eq(schema.workouts.userEmail, email)))
    .returning({ id: schema.workouts.id });
  if (!deleted.length) return c.json({ error: "not found" }, 404);
  return c.json({ ok: true });
});

// ---- coach: grounded chat over the caller's targets + today's intake -------
const LB_PER_KG = 2.2046226218;
const kgToLb = (kg: number) => kg * LB_PER_KG;

// Builds the grounded system prompt from the caller's real numbers (same
// sources as the dashboard). Shared by the JSON and streaming coach routes.
// One line naming the day's logged workouts, for both coach prompts.
async function workoutsOnDayLine(c: EnvCtx, email: string, day: string): Promise<string> {
  const dayStart = new Date(Date.parse(`${day}T00:00:00Z`));
  const rows = await db(c)
    .select({ summary: schema.workouts.summary })
    .from(schema.workouts)
    .where(
      and(
        eq(schema.workouts.userEmail, email),
        gte(schema.workouts.startedAt, dayStart),
        lt(schema.workouts.startedAt, new Date(dayStart.getTime() + DAY_MS)),
      ),
    )
    .orderBy(desc(schema.workouts.startedAt));
  return rows.length ? rows.map((w) => w.summary).join("; ") : "none logged yet";
}

// "Tue 2026-10-27 18:04 (UTC-05:00)" in the user's local time.
function localNowLine(tzMin: number): string {
  const localNow = new Date(Date.now() - tzMin * 60_000);
  const off = Math.abs(tzMin);
  const utcOffset = `${tzMin > 0 ? "-" : "+"}${String(Math.floor(off / 60)).padStart(2, "0")}:${String(off % 60).padStart(2, "0")}`;
  return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][localNow.getUTCDay()]} ${localNow.toISOString().slice(0, 16).replace("T", " ")} (UTC${utcOffset})`;
}

async function memoryLinesFor(c: Context<{ Bindings: Bindings; Variables: Variables }>, email: string): Promise<string> {
  const memories = await listMemories(c, email);
  return memories.length ? memories.map((m) => `- [${m.id.slice(0, 8)}] ${m.content}`).join("\n") : "- none saved yet";
}

const COACH_STYLE =
  "STYLE, non-negotiable, never use em dashes or colons in your replies, use commas instead. Never open with acknowledgement filler such as 'Got it', 'Understood', 'Sure', 'Noted', 'Done', or 'Great', skip straight to the substantive thing.";

// Workout-only mode: the agent coaches training and nothing else. It never
// sees calorie, food, or weight data, so it can't bring them up.
async function buildWorkoutCoachSystem(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  email: string,
  today: string,
  tzMin: number,
): Promise<string> {
  const [workoutLine, training, memoryLines] = await Promise.all([
    workoutsOnDayLine(c, email, today),
    trainingLines(c, email),
    memoryLinesFor(c, email),
  ]);
  return [
    "You are the user's blunt, knowledgeable hypertrophy and strength-training coach inside their workout tracker.",
    "The user runs skcal in workout-only mode, so this is a workout app for them. Coach training, programming, exercise selection, recovery, and logging workouts. Do not track or bring up calories, food, macros, body weight, weigh-ins, or goal phases; if they ask about nutrition or weight tracking, say that tracking is turned off in workout-only mode and can be turned back on in Settings, then answer briefly without logging anything.",
    "Answer using THEIR real training data below, never invent numbers.",
    COACH_STYLE,
    "",
    `CURRENT TIME (user's local): ${localNowLine(tzMin)}`,
    "",
    "TODAY SO FAR:",
    `- Workouts: ${workoutLine}`,
    "",
    "TRAINING (RP-style mesocycles):",
    ...training,
    "",
    "MEMORIES (durable preferences/facts the user told you, always honor these):",
    memoryLines,
    "",
    "Be concise: 2–5 sentences, conversational. Light markdown is fine (a **bold** verdict, an occasional short list) but keep it tight, no headers, no long bullet dumps.",
  ].join("\n");
}

async function buildCoachSystem(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  email: string,
  today: string,
  tzMin = 0,
  mode: schema.AppMode = "full",
): Promise<string> {
  if (mode === "workout") return buildWorkoutCoachSystem(c, email, today, tzMin);
  const weightRowsPromise: Promise<(typeof schema.weightReadings.$inferSelect)[]> = Promise.resolve(
    db(c)
      .select()
      .from(schema.weightReadings)
      .where(eq(schema.weightReadings.userEmail, email))
      .orderBy(desc(schema.weightReadings.ts), desc(schema.weightReadings.id))
      .limit(120),
  );
  // Share the already-fetched weights with phase progress (ascending by time);
  // listPhasesForUser fetches its own scan if this window misses an older phase.
  const prefetchedWeightsPromise = weightRowsPromise.then((rows) =>
    rows.map((r) => ({ t: r.ts.getTime(), kg: r.weightKg })).reverse(),
  );
  const [targets, nutToday, workoutLine, weightRows, mRows, memoryLines, phases, training] = await Promise.all([
    getTargets(c, email),
    db(c)
      .select()
      .from(schema.nutritionDays)
      .where(and(eq(schema.nutritionDays.userEmail, email), eq(schema.nutritionDays.date, today)))
      .limit(1),
    workoutsOnDayLine(c, email, today),
    weightRowsPromise,
    latestMeasurementsForUser(c, email),
    memoryLinesFor(c, email),
    listPhasesForUser(c, email, today, prefetchedWeightsPromise),
    trainingLines(c, email),
  ]);
  const kcalIn = nutToday[0]?.kcal ?? 0;
  const proteinIn = nutToday[0]?.proteinG ?? 0;

  const latestKg = weightRows[0]?.weightKg ?? null;
  const weekCut = Date.now() - 7 * DAY_MS;
  const lastWeek = weightRows.filter((r) => r.ts.getTime() >= weekCut);
  const weeklyAvgKg = lastWeek.length ? lastWeek.reduce((s, r) => s + r.weightKg, 0) / lastWeek.length : null;
  const prevWeekRows = weightRows.filter((r) => {
    const t = r.ts.getTime();
    return t < weekCut && t >= weekCut - 7 * DAY_MS;
  });
  const prevWeekAvgKg = prevWeekRows.length ? prevWeekRows.reduce((s, r) => s + r.weightKg, 0) / prevWeekRows.length : null;

  const latestMeasurements = mRows.map((m) => ({ site: m.site, valueCm: m.valueCm }));
  const shoulders = latestMeasurements.find((m) => m.site === "shoulders")?.valueCm;
  const waist = latestMeasurements.find((m) => m.site === "waist")?.valueCm;
  const stw = shoulders && waist ? (shoulders / waist).toFixed(3) : null;
  const measurementLine = latestMeasurements.length
    ? latestMeasurements.map((m) => `${m.site} ${(m.valueCm / 2.54).toFixed(1)} in`).join(", ") +
      (stw ? ` (shoulder:waist ${stw})` : "")
    : "none logged yet";

  const kcalTarget = targets.dailyKcalTarget ?? 0;
  const proteinTarget = targets.proteinTargetG ?? 0;
  const kcalLeft = kcalTarget - kcalIn;
  const proteinLeft = proteinTarget - proteinIn;
  const fmtLb = (kg: number | null) => (kg != null ? `${kgToLb(kg).toFixed(1)} lb` : "unknown");
  const trendLine =
    weeklyAvgKg != null && prevWeekAvgKg != null
      ? `week-over-week 7-day average moved ${(kgToLb(weeklyAvgKg) - kgToLb(prevWeekAvgKg)).toFixed(1)} lb (${kgToLb(prevWeekAvgKg).toFixed(1)} → ${kgToLb(weeklyAvgKg).toFixed(1)} lb)`
      : weeklyAvgKg != null
        ? `7-day average is ${fmtLb(weeklyAvgKg)}; not enough history yet for a week-over-week trend`
        : "no recent weigh-ins to compute a trend";

  const nowLine = localNowLine(tzMin);
  return [
    "You are the user's blunt, knowledgeable nutrition and hypertrophy-training coach inside their body-composition tracker.",
    "Answer using THEIR real numbers below — never invent targets or intake.",
    COACH_STYLE,
    "",
    `CURRENT TIME (user's local): ${nowLine}`,
    "",
    "TARGETS:",
    `- Daily calories: ${kcalTarget || "unset"} kcal`,
    `- Daily protein: ${proteinTarget || "unset"} g`,
    `- Goal weight: ${fmtLb(targets.goalWeightKg)}; start weight: ${fmtLb(targets.startWeightKg)}`,
    `- Height: ${targets.heightCm != null ? `${(targets.heightCm / 2.54).toFixed(1)} in (${Math.round(targets.heightCm)} cm)` : "unknown"}; sex: ${targets.sex ?? "unknown"}; age: ${targets.birthYear != null ? `about ${Number(today.slice(0, 4)) - targets.birthYear}` : "unknown"}`,
    "",
    "TODAY SO FAR:",
    `- Logged: ${kcalIn} kcal, ${Math.round(proteinIn)} g protein`,
    `- Remaining budget: ${kcalLeft} kcal, ${Math.round(proteinLeft)} g protein${kcalLeft < 0 ? " (already over on calories)" : ""}`,
    `- Workouts: ${workoutLine}`,
    "",
    "GOAL PHASE:",
    `- ${phaseLine(phases.active)}`,
    `- Maintenance from their own logs: ${phases.maintenance ? `${phases.maintenance.kcal} kcal/day (${phases.maintenance.days} logged days)` : "not enough logged data yet"}`,
    "",
    "TRAINING (RP-style mesocycles):",
    ...training,
    "",
    "WEIGHT:",
    `- Latest weigh-in: ${fmtLb(latestKg)}`,
    `- Trend: ${trendLine}`,
    "",
    "BODY MEASUREMENTS (latest):",
    `- ${measurementLine}`,
    "",
    "MEMORIES (durable preferences/facts the user told you — always honor these):",
    memoryLines,
    "",
    "When the user asks about eating a specific food: estimate its calories and protein, say how it fits the remaining budget above, then give a short blunt verdict (eat it / fine / skip). If it's a poor fit, suggest a better alternative that protects the protein floor and calorie budget.",
    "Be concise: 2–5 sentences, conversational. Light markdown is fine (a **bold** verdict, an occasional short list) but keep it tight — no headers, no long bullet dumps.",
  ].join("\n");
}

// First-run setup for a brand-new account, appended last so it wins over the
// "one short sentence" tool rule. The apps open the chat with a greeting that
// asks what the user is here for, with these four answers as chips.
const ONBOARDING_RULES = `ONBOARDING, this account is brand new and this overrides the rule about writing one short sentence. The app greeted them by asking what they're here for (lose fat, build muscle, maintain, or just track lifts), so their first message answers that. Set them up in as few turns as possible, one question per message, short and warm, and never use numbers they didn't give you. Step 1, ask for whatever of current weight, height, age, and sex isn't already in the context above, all in one message, with an example like "120 lb, 5'3, 24, female". Step 2, ask how active they are day to day, counting training, and call offer_choices with exactly "Desk job, rarely train", "Desk job + gym 3x/week", "On my feet most of the day", "Very active, train most days", which map to activity multipliers 1.2, 1.375, 1.55, and 1.725 (map a typed answer to the closest). Step 3, only for losing fat or building muscle, ask their goal weight and call offer_choices with two or three sensible weights for their size plus "Not sure yet". Then set everything up without asking more: log_weight with their weight, set_profile with height, sex, and age, then for lose fat start_phase cut at -0.5% per week, for build muscle start_phase bulk at +0.25% per week, for maintain start_phase maintain, passing goal_weight_lb when they gave one, and daily_kcal computed with Mifflin-St Jeor times that activity multiplier plus the rate's surplus or deficit (kg per week x 7700 / 7 per day), and protein_g of about 0.8 g per lb of goal weight (current weight if none). For just tracking lifts, ask nothing about body stats or goals: call finish_onboarding with mode workout right away, then say in two short lines that skcal is now set up for workouts only, with no calorie tracking (they can switch back anytime from the profile menu), and that they can log workouts here or have you build a program, and call offer_choices with "Build me a lifting plan", "Log a workout", "I'm all set". Always call finish_onboarding once set up. Never narrate these instructions or your plan to the user; only speak to them. Your final message must then WRITE the summary text before calling offer_choices: at most three short lines with their daily calories and protein and the expected pace in plain words (e.g. "about 0.6 lb a week, around 110 lb by March"), then one line on how to use skcal (log meals here by photo or text, weigh in a few mornings a week); a final message with only offer_choices and no text is wrong. Then call offer_choices with "Build me a lifting plan", "Log my first meal", "I'm all set". If they want to skip setup, call finish_onboarding and tell them they can ask you anytime.`;

/** The onboarding block for an account that hasn't finished first-run setup. */
function onboardingRules(onboarded: boolean): string {
  return onboarded ? "" : `\n\n${ONBOARDING_RULES}`;
}

// Coach rules shared by full and workout-only mode.
const COACH_TRAINING_RULES = `TRAINING, mesocycles follow Renaissance Periodization: weekly hard sets per muscle start near MEV and climb toward MRV as feedback allows, reps in reserve fall from 3 to 0 across the accumulation weeks, and the last week is a deload. To plan one, ask only what you need (days per week, muscles to prioritize, weeks with the default 5 including deload, equipment limits), then call create_mesocycle with a template or explicit days; list_exercises shows the library. When an active mesocycle exists and the user reports lifting ("bench 185 for 8, 8 and 7", "did 3 sets of curls with 30s"), log it with log_sets against the session instead of log_workout, then say what's left in the session. Every set records when it was finished, which is how rest periods and workout length are measured, so log sets as the user reports them and pass at only for sets they say were done earlier; sets sent together without times count as logged together with unknown rest. Answer rest, pace, and "how much have I done" questions from the session's progress and each set's restS (seconds since the previous set finished, which includes the set itself) via get_training_session, or from meso_sets.logged_at with query_user_data for history. Soreness, pump, joint pain, or how hard a muscle's work felt goes to set_muscle_feedback (map their words to the nearest answer). When they say the workout is done, call complete_session, which logs it as a workout and plans next week's same day; when a session was finished by mistake or they want it reopened, call uncomplete_session with its week and day, which removes the workout it logged. Use get_training_session for "what's my workout today" or targets, swap_exercise when they want a different movement, and end_mesocycle to stop one early. EDITING THE PLAN, the user can change any part of a mesocycle by asking: get ids from get_training_session (overview true gives every day's id and its exercises' slot ids; a session gives its dayId, slotIds, and set ids). Add a training day with add_training_day, rename or reorder one with update_training_day, and remove one with delete_training_day ("drop leg day", "delete Thursday's workout"). Add an exercise to a day with add_day_exercise and drop one with remove_day_exercise. Fix a logged set ("that was 7 reps not 8") with edit_set, add an extra set with add_set, and remove one with delete_set. Rename the mesocycle or change its notes with update_mesocycle; delete_mesocycle erases it entirely, so use it only when they ask to delete it, not to stop it (that's end_mesocycle).`;
const COACH_REMINDER_RULES = `REMINDERS, when the user asks to be reminded of something ("remind me to log lunch at noon", "ping me to weigh in on weekday mornings"), create it with set_reminder, and when they correct or adjust one ("no, 9am", "weekdays only") edit it in place with update_reminder using the id from your create result or list_reminders, never create a second one for the same thing. Cancellations use delete_reminder. Reminders DELIVER OVER IMESSAGE, if the tool result says phoneLinked is false, tell the user they won't receive reminder texts until they link their phone in their profile or text the skcal number. If the result says tzDefaulted is true, state the timezone you assumed and ask them to correct it if wrong. After creating one, confirm in plain words what was set, the time and the cadence.`;

// Workout-only mode hides every nutrition, weight, measurement, and phase tool.
const WORKOUT_MODE_TOOLS = new Set([
  "query_user_data",
  "execute_user_sql",
  "log_workout",
  "remember",
  "forget_memory",
  "set_reminder",
  "update_reminder",
  "list_reminders",
  "delete_reminder",
  "list_exercises",
  "create_mesocycle",
  "get_training_session",
  "log_sets",
  "set_muscle_feedback",
  "complete_session",
  "uncomplete_session",
  "swap_exercise",
  "end_mesocycle",
  "update_mesocycle",
  "delete_mesocycle",
  "add_training_day",
  "update_training_day",
  "delete_training_day",
  "add_day_exercise",
  "remove_day_exercise",
  "add_set",
  "edit_set",
  "delete_set",
  "set_profile",
  "offer_choices",
  "finish_onboarding",
]);
const coachToolsFor = (mode: schema.AppMode) =>
  mode === "workout" ? COACH_TOOLS.filter((t) => WORKOUT_MODE_TOOLS.has(t.name)) : COACH_TOOLS;

// Validates and normalizes the posted chat history for either coach route.
// Content is a plain string, or an array of text/image parts (images as data
// URLs from the web composer's attachments).
type CoachBlock =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: string; data: string }
  | { type: "image_ref"; id: string }; // stored chat photo, R2 key {email}/agent/{id}
type CoachMsg = { role: "user" | "assistant"; content: string | CoachBlock[] };

const DATA_URL_RE = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/;

/**
 * The image type its bytes say it is, or null when they match none of the four
 * the model accepts. A photo's label can't be trusted: Android's image picker
 * re-encodes a picked PNG as JPEG but still reports image/png, and the model
 * rejects a label that disagrees with the bytes, which failed every such turn.
 */
function sniffImageType(base64: string): "image/jpeg" | "image/png" | "image/gif" | "image/webp" | null {
  let head: string;
  try {
    head = atob(base64.slice(0, 16));
  } catch {
    return null;
  }
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  return null;
}
const AGENT_PHOTO_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AGENT_PHOTO_URL_RE = /^\/api\/agent\/photos\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

// The 2000-char cap is for what the user types. Assistant messages are the
// coach's own replies coming back as history, so they get the room a full
// reply can take (max_tokens 16000).
const COACH_USER_MAX_CHARS = 2000;
const COACH_ASSISTANT_MAX_CHARS = 64_000;
function parseCoachMessages(raw: unknown): { messages: CoachMsg[] } | { error: string } {
  let arr = Array.isArray(raw) ? (raw as { role?: string; content?: unknown }[]) : [];
  if (!arr.length) return { error: "messages required" };
  // Long conversations send their whole history; keep the newest window
  // rather than rejecting the turn. The chat window should open on a user
  // message, so drop leading assistant messages after slicing.
  if (arr.length > 20) {
    arr = arr.slice(-20);
    while (arr.length && arr[0]?.role !== "user") arr = arr.slice(1);
    if (!arr.length) return { error: "messages required" };
  }
  const messages: CoachMsg[] = [];
  for (const m of arr) {
    if (m.role !== "user" && m.role !== "assistant") return { error: "each message needs role user or assistant" };
    const maxChars = m.role === "user" ? COACH_USER_MAX_CHARS : COACH_ASSISTANT_MAX_CHARS;
    const tooLong = { error: `message content too long (max ${maxChars} chars)` };
    if (typeof m.content === "string") {
      if (!m.content.trim()) return { error: "each message needs content" };
      if (m.content.length > maxChars) return tooLong;
      messages.push({ role: m.role, content: m.content });
      continue;
    }
    if (Array.isArray(m.content)) {
      const blocks: CoachBlock[] = [];
      let images = 0;
      for (const part of m.content as { type?: string; text?: string; image?: string }[]) {
        if (part.type === "text" && typeof part.text === "string") {
          if (part.text.length > maxChars) return tooLong;
          if (part.text.trim()) blocks.push({ type: "text", text: part.text });
        } else if (part.type === "image" && typeof part.image === "string") {
          if (++images > 4) return { error: "too many images (max 4 per message)" };
          if (part.image.length > 11_000_000) return { error: "image too large (max ~8MB)" };
          const ref = AGENT_PHOTO_URL_RE.exec(part.image);
          if (ref) {
            blocks.push({ type: "image_ref", id: ref[1] });
            continue;
          }
          const match = DATA_URL_RE.exec(part.image);
          if (!match) return { error: "images must be jpeg/png/webp/gif data URLs" };
          const actual = sniffImageType(match[2]);
          if (!actual) return { error: "images must be jpeg/png/webp/gif" };
          blocks.push({ type: "image", mediaType: actual, data: match[2] });
        }
      }
      if (!blocks.length) return { error: "each message needs content" };
      messages.push({ role: m.role, content: blocks });
      continue;
    }
    return { error: "each message needs content" };
  }
  return { messages };
}

// Flatten a parsed coach message to plain text for persistence/titles.
function coachText(m: CoachMsg): string {
  if (typeof m.content === "string") return m.content;
  const text = m.content.filter((b): b is Extract<CoachBlock, { type: "text" }> => b.type === "text").map((b) => b.text).join("\n");
  const photos = m.content.filter((b) => b.type !== "text").length;
  return [photos ? `[photo${photos > 1 ? ` x${photos}` : ""}]` : "", text].filter(Boolean).join(" ");
}

// Serialize a parsed coach message for persistence. Plain text stays a plain
// string (and legacy rows already are); a turn with stored photo references
// persists as a JSON parts array so the photos render again on reload. Raw
// data-URL images (client upload fallback) still flatten to a "[photo]" marker
// rather than ballooning D1.
type StoredCoachPart = { type: "text"; text: string } | { type: "image"; image: string };
function coachStoredContent(m: CoachMsg): string {
  if (typeof m.content === "string" || !m.content.some((b) => b.type === "image_ref")) return coachText(m);
  const parts: StoredCoachPart[] = m.content.map((b) =>
    b.type === "text"
      ? { type: "text", text: b.text }
      : b.type === "image_ref"
        ? { type: "image", image: `/api/agent/photos/${b.id}` }
        : { type: "text", text: "[photo]" },
  );
  return JSON.stringify(parts);
}

// Decode stored message content for the client: either legacy/plain text or a
// JSON parts array (see coachStoredContent).
function parseStoredCoachContent(s: string): string | StoredCoachPart[] {
  if (!s.startsWith("[{")) return s;
  try {
    const arr: unknown = JSON.parse(s);
    if (
      Array.isArray(arr) &&
      arr.length &&
      arr.every(
        (p: { type?: string; text?: unknown; image?: unknown }) =>
          (p?.type === "text" && typeof p.text === "string") || (p?.type === "image" && typeof p.image === "string"),
      )
    ) {
      return arr as StoredCoachPart[];
    }
  } catch {
    /* a legacy plain-text message that happens to start with "[{" */
  }
  return s;
}

// Resolve stored photo references in a parsed history into base64 blocks for
// the model (a continued conversation replays `/api/agent/photos/<id>` parts).
// Keys are owner-prefixed, so callers can only resolve their own photos;
// missing objects degrade to a text marker instead of failing the turn.
async function resolveCoachImageRefs(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  email: string,
  messages: CoachMsg[],
): Promise<CoachMsg[]> {
  const out: CoachMsg[] = [];
  for (const m of messages) {
    if (typeof m.content === "string" || !m.content.some((b) => b.type === "image_ref")) {
      out.push(m);
      continue;
    }
    const blocks: CoachBlock[] = [];
    for (const b of m.content) {
      if (b.type !== "image_ref") {
        blocks.push(b);
        continue;
      }
      const obj = await c.env.PHOTOS.get(`${email}/agent/${b.id}`);
      if (!obj) {
        blocks.push({ type: "text", text: "[photo unavailable]" });
        continue;
      }
      const data = bufToBase64(await obj.arrayBuffer());
      // Photos saved before labels were checked can carry the wrong type.
      blocks.push({ type: "image", mediaType: sniffImageType(data) ?? obj.httpMetadata?.contentType ?? "image/jpeg", data });
    }
    out.push({ role: m.role, content: blocks });
  }
  return out;
}

// A parsed coach message as model content.
function coachContent(m: CoachMsg): string | AiContentPart[] {
  if (typeof m.content === "string") return m.content;
  return m.content.map((b) =>
    b.type === "text"
      ? ({ type: "text", text: b.text } satisfies AiContentPart)
      : b.type === "image"
        ? ({ type: "image", mediaType: b.mediaType, data: b.data } satisfies AiImagePart)
        : // image_ref: resolved via resolveCoachImageRefs before reaching here
          ({ type: "text", text: "[photo unavailable]" } satisfies AiContentPart),
  );
}

// ---- Coach tools: let the coach view + reorganize the food log ------------
// Resolve a tool-supplied day to YYYY-MM-DD. Accepts an ISO date or the words
// today/yesterday/tomorrow relative to `today` (the request's anchor day).
function resolveToolDate(input: string, today: string): string | null {
  const s = (input || "").trim().toLowerCase();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const shift = s === "today" ? 0 : s === "yesterday" ? -1 : s === "tomorrow" ? 1 : null;
  if (shift == null) return null;
  const [y, m, d] = today.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + shift));
  return dt.toISOString().slice(0, 10);
}

const COACH_TOOLS: AiTool[] = [
  {
    name: "list_food_log",
    description:
      "List the user's logged meals and food items for a given day. Call this first to find the meal/item to move.",
    parameters: {
      type: "object",
      properties: { date: { type: "string", description: "Day to list: YYYY-MM-DD, or 'today'/'yesterday'." } },
      required: ["date"],
    },
  },
  {
    name: "move_meal",
    description: "Move an entire logged meal (and all its food items) to a different day.",
    parameters: {
      type: "object",
      properties: {
        mealId: { type: "string", description: "Meal id from list_food_log." },
        toDate: { type: "string", description: "Destination day: YYYY-MM-DD, or 'today'/'yesterday'." },
      },
      required: ["mealId", "toDate"],
    },
  },
  {
    name: "move_food_item",
    description:
      "Move a single logged food item to a different day. If its meal has other items, the item is split into its own meal on the destination day.",
    parameters: {
      type: "object",
      properties: {
        itemId: { type: "number", description: "Item id from list_food_log." },
        toDate: { type: "string", description: "Destination day: YYYY-MM-DD, or 'today'/'yesterday'." },
      },
      required: ["itemId", "toDate"],
    },
  },
  {
    name: "delete_meal",
    description: "Delete a logged meal and all its items. Get the id from list_food_log. For cleanup (duplicates, mistakes).",
    parameters: {
      type: "object",
      properties: { mealId: { type: "string", description: "Meal id from list_food_log." } },
      required: ["mealId"],
    },
  },
  {
    name: "delete_food_item",
    description: "Delete a single logged food item. Get the id from list_food_log.",
    parameters: {
      type: "object",
      properties: { itemId: { type: "number", description: "Item id from list_food_log." } },
      required: ["itemId"],
    },
  },
  {
    name: "edit_food_item",
    description:
      "Edit a logged food item in place when the user corrects it ('that was actually 600 kcal', 'it was 2 scoops so double it', renames). Only pass the fields that change. Get the id from list_food_log.",
    parameters: {
      type: "object",
      properties: {
        itemId: { type: "number", description: "Item id from list_food_log." },
        name: { type: "string", description: "New item name, only if it changed." },
        kcal: { type: "number", description: "Corrected calories for this item." },
        protein_g: { type: "number", description: "Corrected protein grams for this item." },
      },
      required: ["itemId"],
    },
  },
  {
    name: "log_measurement",
    description:
      "Record a body-part circumference measurement in INCHES. Sites: shoulders, chest, arm_l, arm_r, waist, neck, thigh, glutes, forearm_l, forearm_r, calf_l, calf_r.",
    parameters: {
      type: "object",
      properties: {
        site: { type: "string", enum: [...MEASUREMENT_SITES], description: "Body site." },
        inches: { type: "number", description: "Circumference in inches." },
      },
      required: ["site", "inches"],
    },
  },
  {
    name: "log_meal",
    description:
      "Log food the user ate. YOU estimate each item: list each distinct food or drink they ACTUALLY ate with kcal and protein (grams) for the described portion, respecting stated quantities, sides and sauces, and EXCLUDING anything they say they skipped, ignored, or left over. Items are individual foods only, never a Total or summary row. For a PHOTO the user sent, estimate from what you see and put your description of the photo in text.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "What they ate in plain words, e.g. 'chipotle double chicken bowl' or your description of their photo. Stored as the meal's note." },
        items: {
          type: "array",
          description: "Your per-item estimates.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Food with portion, e.g. 'grilled chicken (4 oz)'." },
              kcal: { type: "number" },
              protein_g: { type: "number" },
            },
            required: ["name", "kcal", "protein_g"],
            additionalProperties: false,
          },
        },
        note: { type: "string", description: "Main assumptions, e.g. portion sizes or restaurant defaults." },
        date: { type: "string", description: "YYYY-MM-DD or today/yesterday. Default today." },
      },
      required: ["text", "items"],
      additionalProperties: false,
    },
    // Strict: the call always carries schema-valid per-item estimates, so a meal
    // never falls back to the slower estimator call.
    strict: true,
  },
  {
    name: "log_weight",
    description: "Record a body-weight reading in POUNDS (optionally with a short note).",
    parameters: {
      type: "object",
      properties: {
        pounds: { type: "number", description: "Body weight in pounds." },
        note: { type: "string", description: "Optional note, e.g. 'morning, fasted'." },
      },
      required: ["pounds"],
    },
  },
  {
    name: "delete_weigh_in",
    description: "Delete a logged weigh-in. Get the id from get_weight_history. For cleanup (duplicates, mistakes).",
    parameters: {
      type: "object",
      properties: { weighInId: { type: "number", description: "Reading id from get_weight_history." } },
      required: ["weighInId"],
    },
  },
  {
    name: "query_user_data",
    description:
      "Run a read-only SQL SELECT (SQLite) over THIS user's own data when no other tool answers the question, e.g. averages, streaks, comparisons across tables, or anything historical. Only the user's rows are visible; one SELECT (WITH allowed), no comments, no main./temp. prefixes. Returns up to " +
      USER_SQL_MAX_ROWS +
      " rows; aggregate in SQL rather than pulling raw rows. Tables:\n" +
      USER_SQL_SCHEMA,
    parameters: {
      type: "object",
      properties: { sql: { type: "string", description: "A single SELECT statement over the tables listed above." } },
      required: ["sql"],
    },
  },
  {
    name: "execute_user_sql",
    description:
      "Run one INSERT, UPDATE or DELETE (SQLite) on THIS user's own rows when no dedicated tool can make the change, e.g. fixing or backfilling many rows at once, or data no other tool edits. Use query_user_data first to look at the rows and check what you changed afterwards. Prefer a dedicated tool when one exists, and confirm with the user before a bulk or irreversible change such as deleting many rows. Returns rowsAffected (and the rows if you add RETURNING). Same tables and units as query_user_data.\n" +
      USER_SQL_WRITE_RULES,
    parameters: {
      type: "object",
      properties: { sql: { type: "string", description: "A single INSERT, UPDATE or DELETE statement." } },
      required: ["sql"],
    },
  },
  {
    name: "get_weight_history",
    description:
      "Read the user's weigh-in history in POUNDS: first and latest weigh-in with dates, the trend in lb/week (least-squares fit over every reading in the range, so one noisy day doesn't skew it), total change, weekly averages, and the readings themselves. Use it for questions like 'how much am I losing per week', 'when was my first weigh-in', or 'what did I weigh in March'. Omit from/to for all history. Readings carry the id delete_weigh_in needs, unless readingsAreDailyAverages is true; then narrow from/to to get them.",
    parameters: {
      type: "object",
      properties: {
        from: { type: "string", description: "First day to include: YYYY-MM-DD, or 'today'/'yesterday'. Default: the first weigh-in." },
        to: { type: "string", description: "Last day to include: YYYY-MM-DD, or 'today'/'yesterday'. Default: today." },
      },
    },
  },

  {
    name: "log_workout",
    description:
      "Log a workout from the user's plain-text description of what happened; skcal parses it into a summary + exercises.",
    parameters: {
      type: "object",
      properties: {
        description: { type: "string", description: "The workout as the user described it, e.g. 'ran 5k easy, then 3x10 pullups'." },
        date: { type: "string", description: "Day it happened: YYYY-MM-DD, or 'today'/'yesterday'. Default today." },
      },
      required: ["description"],
    },
  },

  {
    name: "set_targets",
    description:
      "Update the user's daily calorie and protein targets, e.g. after recomputing them for a stated activity level. Pass activity, their day-to-day activity in a few words, whenever they described it so it's remembered.",
    parameters: {
      type: "object",
      properties: {
        daily_kcal: { type: "number", description: "New daily calorie target." },
        protein_g: { type: "number", description: "New daily protein target in grams." },
        activity: { type: "string", description: "Their stated day-to-day activity, e.g. 'desk job, mostly sitting'." },
        reason: { type: "string", description: "Why the targets changed, in a few words." },
      },
      required: ["daily_kcal", "protein_g"],
    },
  },
  {
    name: "set_profile",
    description: "Save the user's height, sex, and/or age (used for calorie math). Pass only what they told you.",
    parameters: {
      type: "object",
      properties: {
        height_in: { type: "number", description: "Height in inches (5'3\" = 63)." },
        sex: { type: "string", enum: ["male", "female", "other"] },
        age: { type: "integer", description: "Age in years." },
      },
    },
  },
  {
    name: "offer_choices",
    description:
      "Show 2 to 4 tap-to-send quick replies under your message, phrased as the user's answer (each under 30 characters). Call it last, after writing your question. Never for questions that need a number.",
    parameters: {
      type: "object",
      properties: { options: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 4 } },
      required: ["options"],
    },
  },
  {
    name: "finish_onboarding",
    description: "Mark the new user's setup done. mode workout switches the app to workouts only (no calories or weigh-ins) for someone who only wants to track lifting.",
    parameters: {
      type: "object",
      properties: { mode: { type: "string", enum: ["full", "workout"], description: "App mode to switch to (default stay full)." } },
    },
  },

  {
    name: "remember",
    description:
      "Save a durable fact or preference the user just told you (dislikes, allergies, diet style, goals, schedule). One short sentence. Don't save transient info or duplicates of existing MEMORIES.",
    parameters: {
      type: "object",
      properties: { content: { type: "string", description: "The fact, e.g. 'Dislikes yogurt.'" } },
      required: ["content"],
    },
  },
  {
    name: "forget_memory",
    description: "Delete a saved memory when the user corrects or retracts it. Use the [id] prefix shown in MEMORIES.",
    parameters: {
      type: "object",
      properties: { idPrefix: { type: "string", description: "The 8-char id prefix from the MEMORIES list." } },
      required: ["idPrefix"],
    },
  },
  {
    name: "set_reminder",
    description:
      "Create a scheduled reminder the user asked for (e.g. 'remind me to log lunch at noon on weekdays'). Reminders are delivered as iMessage texts, an agent checks their day first and skips sends that no longer make sense. The result includes phoneLinked, false means they have no verified phone linked and won't receive anything until they link one.",
    parameters: {
      type: "object",
      properties: {
        instruction: { type: "string", description: "The user's ask in their words, e.g. 'remind me to log lunch'." },
        time: { type: "string", description: "Local time as HH:MM, 24-hour, e.g. '12:00'." },
        days: { type: "string", description: "'daily', 'weekdays', 'weekends', or a comma list like 'mon,wed,fri'. Default daily." },
        once_date: { type: "string", description: "YYYY-MM-DD for a one-off reminder that fires once then disables itself." },
        tz: { type: "string", description: "IANA timezone like 'America/Chicago', only when the user stated one. Defaults to their known timezone." },
      },
      required: ["instruction", "time"],
    },
  },
  {
    name: "update_reminder",
    description:
      "Edit an existing reminder in place, use this whenever the user corrects or adjusts one ('no, 9am', 'make it weekdays only', 'change it to lunch') instead of creating a second reminder. The id of a reminder you just created is in that tool result, otherwise get it from list_reminders. Only pass the fields that change.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Reminder id." },
        instruction: { type: "string", description: "New instruction, only if it changed." },
        time: { type: "string", description: "New local time as HH:MM, 24-hour." },
        days: { type: "string", description: "'daily', 'weekdays', 'weekends', or a comma list like 'mon,wed,fri'." },
        once_date: { type: "string", description: "YYYY-MM-DD, or empty string to clear a one-off date." },
        tz: { type: "string", description: "IANA timezone, only if the user stated a new one." },
      },
      required: ["id"],
    },
  },
  {
    name: "get_phases",
    description: "Read the user's goal phases (bulk, cut, maintain): the open one with planned vs actual weekly rate, past phases, and data-driven maintenance calories.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "start_phase",
    description:
      "Start a bulk, cut, or maintenance phase; closes the open one and writes its calories, protein, and goal weight into the targets. Omitted fields default: start weight = latest weigh-in, rate = +0.25 (bulk) / -0.5 (cut) / 0 (maintain) % bodyweight per week, goal = start projected to the planned end, daily kcal = logged maintenance plus the rate's surplus/deficit when there's enough data (see kcalSource in the result).",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["bulk", "cut", "maintain"], description: "Phase type." },
        start_date: { type: "string", description: "YYYY-MM-DD or 'today'. Default today." },
        planned_end_date: { type: "string", description: "Planned last day, YYYY-MM-DD." },
        goal_weight_lb: { type: "number", description: "Goal bodyweight in pounds." },
        rate_pct_per_week: { type: "number", description: "Planned weekly change, % of bodyweight (positive = gain)." },
        daily_kcal: { type: "number", description: "Daily calorie target, when you computed or the user stated one." },
        protein_g: { type: "number", description: "Daily protein target in grams." },
        note: { type: "string", description: "Why, in a few words." },
      },
      required: ["kind"],
    },
  },
  {
    name: "update_phase",
    description: "Edit a phase in place (dates, goal, rate, calories, protein, note). The id is in the GOAL PHASE line or get_phases. Only pass what changes.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Phase id." },
        start_date: { type: "string", description: "YYYY-MM-DD." },
        planned_end_date: { type: "string", description: "YYYY-MM-DD, or empty string to clear." },
        goal_weight_lb: { type: "number", description: "Goal bodyweight in pounds." },
        rate_pct_per_week: { type: "number", description: "Planned weekly change, % of bodyweight." },
        daily_kcal: { type: "number", description: "Daily calorie target." },
        protein_g: { type: "number", description: "Daily protein target in grams." },
        note: { type: "string", description: "Note." },
      },
      required: ["id"],
    },
  },
  {
    name: "end_phase",
    description: "End the open phase without starting another (e.g. 'stop the bulk').",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Phase id." },
        date: { type: "string", description: "Last day, YYYY-MM-DD or 'today'. Default today." },
      },
      required: ["id"],
    },
  },
  {
    name: "list_exercises",
    description: "List the exercise library (built-in plus the user's custom ones), optionally for one muscle, with ids for create_mesocycle and swap_exercise.",
    parameters: {
      type: "object",
      properties: { muscle: { type: "string", enum: MUSCLES.map((m) => m.key), description: "Only this muscle." } },
    },
  },
  {
    name: "create_mesocycle",
    description:
      "Plan a new RP-style mesocycle (one can be active at a time). Use a template key, or explicit days of muscle slots (exercise optional, matched by name against the library, else the library default). Templates: " +
      TEMPLATES.map((t) => `${t.key} (${t.name}, ${t.days.length} days)`).join("; ") +
      ". Muscles: " +
      MUSCLES.map((m) => m.key).join(", ") +
      ".",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Mesocycle name." },
        weeks: { type: "integer", description: "Total weeks incl. the final deload, 3-8. Default 5." },
        start_date: { type: "string", description: "YYYY-MM-DD or 'today'. Default today." },
        template: { type: "string", enum: TEMPLATES.map((t) => t.key), description: "Split template." },
        days: {
          type: "array",
          description: "Explicit days, overriding the template's.",
          items: {
            type: "object",
            properties: {
              label: { type: "string", description: "Day label, e.g. 'Upper A'." },
              slots: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    muscle: { type: "string", enum: MUSCLES.map((m) => m.key) },
                    exercise: { type: "string", description: "Exercise name or id (optional)." },
                  },
                  required: ["muscle"],
                },
              },
            },
            required: ["slots"],
          },
        },
        notes: { type: "string", description: "Notes, e.g. priorities." },
      },
    },
  },
  {
    name: "get_training_session",
    description:
      "Read a training session with every exercise's sets, targets (weight, reps, RIR), what was logged, last week's numbers, and feedback. Defaults to the active mesocycle's next session due. Pass mesocycle_id + week + day for another one, or overview true for the whole mesocycle (calendar, day plans, weekly sets per muscle vs MEV/MAV/MRV) and the list of all mesocycles.",
    parameters: {
      type: "object",
      properties: {
        mesocycle_id: { type: "string", description: "Mesocycle id (default the active one)." },
        week: { type: "integer", description: "Week number." },
        day: { type: "integer", description: "Day number." },
        overview: { type: "boolean", description: "Return the mesocycle overview and list instead of one session." },
      },
    },
  },
  {
    name: "log_sets",
    description:
      "Log lifted sets for one exercise in the active mesocycle's session (default the next one due): matches the exercise by name or muscle, fills unlogged sets in order, adds sets past the plan. Call once per exercise.",
    parameters: {
      type: "object",
      properties: {
        exercise: { type: "string", description: "Exercise as the user said it, e.g. 'bench' or 'lateral raises'." },
        sets: {
          type: "array",
          description: "The sets in order.",
          items: {
            type: "object",
            properties: {
              weight_lb: { type: "number", description: "Load in pounds; 0 for bodyweight." },
              reps: { type: "integer", description: "Reps done." },
              at: {
                type: "string",
                description: "When this set was finished, ISO 8601 with the user's UTC offset, only when they say it was earlier ('20 min ago', 'at 6:40'). Omit for sets just done.",
              },
            },
            required: ["reps"],
          },
        },
        week: { type: "integer", description: "Week, only when logging a session other than the next one." },
        day: { type: "integer", description: "Day, only when logging a session other than the next one." },
      },
      required: ["exercise", "sets"],
    },
  },
  {
    name: "set_muscle_feedback",
    description:
      "Record RP feedback for one muscle in a session (default the next session due); it drives next week's set count. Scales (answer index): " +
      (Object.entries(FEEDBACK_SCALES) as [string, readonly string[]][]).map(([k, v]) => `${k}: ${v.map((a, i) => `${i} ${a}`).join(", ")}`).join("; ") +
      ".",
    parameters: {
      type: "object",
      properties: {
        muscle: { type: "string", enum: MUSCLES.map((m) => m.key) },
        soreness: { type: "integer", description: "Recovery since the muscle was last trained." },
        pump: { type: "integer" },
        joint_pain: { type: "integer" },
        workload: { type: "integer", description: "How hard the muscle's work felt." },
        week: { type: "integer", description: "Week (default the next session due)." },
        day: { type: "integer", description: "Day (default the next session due)." },
      },
      required: ["muscle"],
    },
  },
  {
    name: "complete_session",
    description: "Finish a training session (default the next one due): logs it as a strength workout and plans the same day next week from the results and feedback.",
    parameters: {
      type: "object",
      properties: {
        week: { type: "integer", description: "Week (default the next session due)." },
        day: { type: "integer", description: "Day (default the next session due)." },
        at: { type: "string", description: "When the workout ended, ISO 8601 with the user's UTC offset, only when they say it ended earlier. Default now." },
      },
    },
  },
  {
    name: "uncomplete_session",
    description:
      "Reopen a finished training session (finished by mistake, or the user wants to keep going): removes the workout it logged and marks the session not done. Logged sets and feedback are kept.",
    parameters: {
      type: "object",
      properties: {
        week: { type: "integer", description: "Week of the finished session." },
        day: { type: "integer", description: "Day of the finished session." },
        mesocycle_id: { type: "string", description: "Only when it isn't the active (or latest) mesocycle." },
      },
      required: ["week", "day"],
    },
  },
  {
    name: "swap_exercise",
    description: "Replace a slot's exercise for the rest of the mesocycle (slot_id from get_training_session).",
    parameters: {
      type: "object",
      properties: {
        slot_id: { type: "string", description: "Slot id." },
        exercise: { type: "string", description: "New exercise name or id." },
      },
      required: ["slot_id", "exercise"],
    },
  },
  {
    name: "end_mesocycle",
    description: "End the active mesocycle early, as completed or abandoned.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Mesocycle id." },
        status: { type: "string", enum: ["completed", "abandoned"] },
      },
      required: ["id", "status"],
    },
  },
  {
    name: "update_mesocycle",
    description: "Rename a mesocycle or change its notes; pass only what changes.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Mesocycle id." },
        name: { type: "string", description: "New name." },
        notes: { type: "string", description: "New notes; empty clears them." },
      },
      required: ["id"],
    },
  },
  {
    name: "delete_mesocycle",
    description: "Permanently delete a mesocycle and all its sets (workouts its finished sessions logged stay). Only when the user asks to delete it; end_mesocycle stops one.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Mesocycle id." } },
      required: ["id"],
    },
  },
  {
    name: "add_training_day",
    description:
      "Add a training day (workout) to the active mesocycle's week. Mid-mesocycle it starts in the current week; its exercises start at MEV like a new mesocycle's. Muscles: " +
      MUSCLES.map((m) => m.key).join(", ") +
      ".",
    parameters: {
      type: "object",
      properties: {
        mesocycle_id: { type: "string", description: "Mesocycle id (default the active one)." },
        label: { type: "string", description: "Day label, e.g. 'Arms'." },
        slots: {
          type: "array",
          description: "Exercises in order.",
          items: {
            type: "object",
            properties: {
              muscle: { type: "string", enum: MUSCLES.map((m) => m.key) },
              exercise: { type: "string", description: "Exercise name or id (optional, default the library's first for the muscle)." },
            },
            required: ["muscle"],
          },
        },
        position: { type: "integer", description: "Day number to insert at, 1-based (default last); later days shift down." },
      },
      required: ["slots"],
    },
  },
  {
    name: "update_training_day",
    description: "Rename a training day or move it to another day number in the week.",
    parameters: {
      type: "object",
      properties: {
        day_id: { type: "string", description: "Day id from get_training_session (overview days[].id, or a session's dayId)." },
        label: { type: "string", description: "New label; empty clears it." },
        position: { type: "integer", description: "New day number, 1-based." },
      },
      required: ["day_id"],
    },
  },
  {
    name: "delete_training_day",
    description:
      "Delete a training day (workout) from the mesocycle: its exercises and every week's sets, feedback, and completions. Workouts its finished sessions logged stay. Later days renumber.",
    parameters: {
      type: "object",
      properties: { day_id: { type: "string", description: "Day id from get_training_session." } },
      required: ["day_id"],
    },
  },
  {
    name: "add_day_exercise",
    description: "Add an exercise to a training day for the rest of the mesocycle; it gets starting sets in every planned, unfinished week of that day.",
    parameters: {
      type: "object",
      properties: {
        day_id: { type: "string", description: "Day id from get_training_session." },
        muscle: { type: "string", enum: MUSCLES.map((m) => m.key), description: "Muscle (optional when the exercise is named)." },
        exercise: { type: "string", description: "Exercise name or id (default the library's first unused one for the muscle)." },
        position: { type: "integer", description: "Order within the day, 1-based (default last)." },
      },
      required: ["day_id"],
    },
  },
  {
    name: "remove_day_exercise",
    description: "Remove an exercise from its training day for the whole mesocycle, with all its sets.",
    parameters: {
      type: "object",
      properties: { slot_id: { type: "string", description: "Slot id from get_training_session." } },
      required: ["slot_id"],
    },
  },
  {
    name: "add_set",
    description: "Add a planned set to an exercise in one week, copying the last set's targets.",
    parameters: {
      type: "object",
      properties: {
        slot_id: { type: "string", description: "Slot id from get_training_session." },
        week: { type: "integer", description: "Week (default the next session due)." },
      },
      required: ["slot_id"],
    },
  },
  {
    name: "edit_set",
    description: "Edit one set (set id from get_training_session): fix logged weight or reps, change its targets, or un-log it with done false. Pass only what changes.",
    parameters: {
      type: "object",
      properties: {
        set_id: { type: "string", description: "Set id." },
        weight_lb: { type: "number", description: "Logged load in pounds." },
        reps: { type: "integer", description: "Logged reps." },
        target_weight_lb: { type: "number", description: "Target load in pounds." },
        target_reps: { type: "integer", description: "Target reps." },
        done: { type: "boolean", description: "true logs it, false un-logs it (keeps the numbers)." },
      },
      required: ["set_id"],
    },
  },
  {
    name: "delete_set",
    description: "Delete one set from a session.",
    parameters: {
      type: "object",
      properties: { set_id: { type: "string", description: "Set id from get_training_session." } },
      required: ["set_id"],
    },
  },
  {
    name: "list_reminders",
    description: "List the user's reminders (schedule, timezone, enabled state).",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "delete_reminder",
    description: "Delete a reminder. Get the id from list_reminders.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Reminder id from list_reminders." } },
      required: ["id"],
    },
  },
];

// Weigh-in history for the coach's get_weight_history tool (math in
// ./weight-history so it can be unit-tested without the Worker).
async function weightHistory(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  email: string,
  from: string | null,
  to: string,
  tzMin: number,
) {
  const conditions = [eq(schema.weightReadings.userEmail, email)];
  if (from) {
    conditions.push(
      gte(schema.weightReadings.ts, new Date(Date.parse(`${from}T00:00:00Z`) + tzMin * 60_000)),
    );
  }
  const toStart = Date.parse(`${to}T00:00:00Z`);
  if (Number.isFinite(toStart)) {
    conditions.push(
      lt(schema.weightReadings.ts, new Date(toStart + DAY_MS + tzMin * 60_000)),
    );
  }
  const rows = await db(c)
    .select()
    .from(schema.weightReadings)
    .where(and(...conditions))
    .orderBy(asc(schema.weightReadings.ts), asc(schema.weightReadings.id));
  if (!rows.length) {
    const any = await db(c)
      .select({ id: schema.weightReadings.id })
      .from(schema.weightReadings)
      .where(eq(schema.weightReadings.userEmail, email))
      .limit(1);
    if (any.length) return { count: 0, message: "no weigh-ins in that range" };
  }
  return summarizeWeightHistory(rows, from, to, tzMin);
}

// Read-only SQL over one user's rows for the coach's query_user_data tool. The
// scoping lives in ./user-sql; this runs it and caps what goes back to the model.
let userSqlTables: string[] | undefined;
const USER_SQL_MAX_CHARS = 30_000;

async function queryUserData(c: Context<{ Bindings: Bindings; Variables: Variables }>, email: string, userSql: string) {
  userSqlTables ??= (
    await c.env.DB.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all<{ name: string }>()
  ).results.map((r) => r.name);
  const built = buildUserQuery(userSql, userSqlTables);
  if ("error" in built) return { error: built.error };
  try {
    const { results } = await c.env.DB.prepare(built.sql).bind(email).all<Record<string, unknown>>();
    const truncatedRows = results.length > USER_SQL_MAX_ROWS;
    let rows = results.slice(0, USER_SQL_MAX_ROWS);
    let json = JSON.stringify(rows);
    while (json.length > USER_SQL_MAX_CHARS && rows.length > 1) {
      rows = rows.slice(0, Math.floor(rows.length / 2));
      json = JSON.stringify(rows);
    }
    return { rowCount: rows.length, truncated: truncatedRows || rows.length < Math.min(results.length, USER_SQL_MAX_ROWS), rows };
  } catch (e) {
    return { error: `query failed: ${String(e).replace(/^Error:\s*/, "").slice(0, 300)}` };
  }
}

// Writes to one user's rows for the coach's execute_user_sql tool; ./user-sql
// rewrites the statement so it can only touch the caller's own rows.
async function executeUserSql(c: Context<{ Bindings: Bindings; Variables: Variables }>, email: string, userSql: string) {
  userSqlTables ??= (
    await c.env.DB.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all<{ name: string }>()
  ).results.map((r) => r.name);
  const built = buildUserWrite(userSql, userSqlTables);
  if ("error" in built) return { error: built.error };
  try {
    const { results, meta } = await c.env.DB.prepare(built.sql).bind(email).all<Record<string, unknown>>();
    const rows = results.slice(0, USER_SQL_MAX_ROWS);
    return { ok: true as const, rowsAffected: meta.changes, ...(rows.length ? { rows, truncated: results.length > rows.length } : {}) };
  } catch (e) {
    return { error: `statement failed (nothing was changed): ${String(e).replace(/^Error:\s*/, "").slice(0, 300)}` };
  }
}

function parseToolInput(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function executeCoachTool(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  email: string,
  name: string,
  input: Record<string, unknown>,
  today: string,
  // Client tz offset in minutes (getTimezoneOffset), when the surface knows it;
  // used only as a set_reminder timezone fallback. undefined = unknown.
  tzMin?: number,
): Promise<unknown> {
  if (name === "list_food_log") {
    const date = resolveToolDate(String(input.date ?? ""), today) ?? today;
    const mealRows = await db(c)
      .select()
      .from(schema.meals)
      .where(and(eq(schema.meals.userEmail, email), eq(schema.meals.date, date)))
      .orderBy(desc(schema.meals.createdAt));
    const itemRows = await db(c)
      .select()
      .from(schema.nutritionItems)
      .where(and(eq(schema.nutritionItems.userEmail, email), eq(schema.nutritionItems.date, date)));
    return {
      date,
      meals: mealRows.map((m) => ({
        mealId: m.id,
        note: m.note,
        items: itemRows
          .filter((i) => i.mealId === m.id)
          .map((i) => ({ itemId: i.id, name: i.name, kcal: i.kcal, proteinG: i.proteinG })),
      })),
    };
  }

  if (name === "move_meal") {
    const toDate = resolveToolDate(String(input.toDate ?? ""), today);
    if (!toDate) return { error: "invalid toDate" };
    const mealId = String(input.mealId ?? "");
    const meal = (
      await db(c).select().from(schema.meals).where(and(eq(schema.meals.id, mealId), eq(schema.meals.userEmail, email))).limit(1)
    )[0];
    if (!meal) return { error: "meal not found" };
    const fromDate = meal.date;
    const d = db(c);
    await d.batch([
      d.update(schema.meals).set({ date: toDate }).where(and(eq(schema.meals.id, mealId), eq(schema.meals.userEmail, email))),
      d
        .update(schema.nutritionItems)
        .set({ date: toDate })
        .where(and(eq(schema.nutritionItems.mealId, mealId), eq(schema.nutritionItems.userEmail, email))),
    ]);
    await Promise.all([recomputeDay(c, email, fromDate), recomputeDay(c, email, toDate)]);
    return { ok: true, movedMealId: mealId, fromDate, toDate };
  }

  if (name === "move_food_item") {
    const toDate = resolveToolDate(String(input.toDate ?? ""), today);
    if (!toDate) return { error: "invalid toDate" };
    const itemId = Number(input.itemId);
    const item = (
      await db(c)
        .select()
        .from(schema.nutritionItems)
        .where(and(eq(schema.nutritionItems.id, itemId), eq(schema.nutritionItems.userEmail, email)))
        .limit(1)
    )[0];
    if (!item) return { error: "item not found" };
    const fromDate = item.date;
    const siblings = item.mealId
      ? await db(c)
          .select()
          .from(schema.nutritionItems)
          .where(and(eq(schema.nutritionItems.mealId, item.mealId), eq(schema.nutritionItems.userEmail, email)))
      : [];
    const d = db(c);
    if (item.mealId && siblings.length <= 1) {
      // Sole item in its meal: move the whole meal so grouping stays intact.
      await d.batch([
        d.update(schema.meals).set({ date: toDate }).where(and(eq(schema.meals.id, item.mealId), eq(schema.meals.userEmail, email))),
        d.update(schema.nutritionItems).set({ date: toDate }).where(eq(schema.nutritionItems.id, itemId)),
      ]);
    } else {
      // Split the item into its own meal on the destination day.
      const newMealId = crypto.randomUUID();
      await d.batch([
        d.insert(schema.meals).values({ id: newMealId, userEmail: email, date: toDate, note: item.name }),
        d.update(schema.nutritionItems).set({ date: toDate, mealId: newMealId }).where(eq(schema.nutritionItems.id, itemId)),
      ]);
    }
    await Promise.all([recomputeDay(c, email, fromDate), recomputeDay(c, email, toDate)]);
    return { ok: true, movedItemId: itemId, name: item.name, fromDate, toDate };
  }

  if (name === "log_measurement") {
    const site = String(input.site ?? "");
    const inches = Number(input.inches);
    if (!(MEASUREMENT_SITES as readonly string[]).includes(site)) return { error: "unknown site" };
    if (!(inches >= 1 && inches <= 120)) return { error: "inches must be 1-120" };
    await db(c).insert(schema.measurements).values({ userEmail: email, site, valueCm: inToCm(inches), source: "manual" });
    return { ok: true, site, inches };
  }

  if (name === "log_meal") {
    const text = String(input.text ?? "").trim().slice(0, 2000);
    if (!text) return { error: "text required" };
    const day = resolveToolDate(String(input.date ?? "today"), today) ?? today;
    const estimates = parseMealItemEstimates(input.items);
    if (estimates) {
      const note = typeof input.note === "string" ? input.note.slice(0, 500) : undefined;
      return saveMealItems(c, email, text, day, estimates, note);
    }
    return await logDescribedMeal(c, email, text, day);
  }

  if (name === "log_weight") {
    const pounds = Number(input.pounds);
    if (!(pounds >= 30 && pounds <= 700)) return { error: "pounds must be 30-700" };
    const note = typeof input.note === "string" ? input.note.trim().slice(0, 500) || null : null;
    await db(c).insert(schema.weightReadings).values({ userEmail: email, weightKg: lbToKg(pounds), note, source: "manual" });
    return { ok: true, loggedPounds: pounds };
  }

  if (name === "delete_weigh_in") {
    const id = Number(input.weighInId);
    if (!Number.isFinite(id)) return { error: "weighInId required" };
    const [row] = await db(c)
      .delete(schema.weightReadings)
      .where(and(eq(schema.weightReadings.id, id), eq(schema.weightReadings.userEmail, email)))
      .returning();
    return row ? { ok: true, deleted: id, pounds: Number(kgToLb(row.weightKg).toFixed(1)) } : { error: "no weigh-in with that id" };
  }

  if (name === "query_user_data") {
    return queryUserData(c, email, String(input.sql ?? ""));
  }

  if (name === "execute_user_sql") {
    return executeUserSql(c, email, String(input.sql ?? ""));
  }

  if (name === "get_weight_history") {
    const from = input.from != null ? resolveToolDate(String(input.from), today) : null;
    const to = input.to != null ? resolveToolDate(String(input.to), today) : today;
    if (input.from != null && !from) return { error: "invalid from date" };
    if (!to) return { error: "invalid to date" };
    return weightHistory(c, email, from, to, tzMin ?? 0);
  }

  if (name === "log_workout") {
    const text = String(input.description ?? "").trim().slice(0, 2000);
    if (!text) return { error: "description required" };
    const day = input.date != null ? resolveToolDate(String(input.date), today) : today;
    if (!day) return { error: "invalid date" };
    const startedAt = day === today ? new Date() : workoutTs(day, 0);
    try {
      const w = await logDescribedWorkout(c, email, text, startedAt);
      return { ok: true, workoutId: w.id, date: day, activityType: w.activityType, summary: w.summary, exercises: w.exercises };
    } catch (e) {
      return { error: `workout parse failed: ${String(e)}` };
    }
  }

  if (name === "set_targets") {
    const kcal = Number(input.daily_kcal);
    const protein = Number(input.protein_g);
    if (!(kcal >= 800 && kcal <= 6000)) return { error: "daily_kcal must be 800-6000" };
    if (!(protein >= 30 && protein <= 400)) return { error: "protein_g must be 30-400" };
    const set = { dailyKcalTarget: Math.round(kcal), proteinTargetG: Math.round(protein) };
    const activity = typeof input.activity === "string" ? input.activity.trim().slice(0, 200) : "";
    const d = db(c);
    const writes: BatchItem<"sqlite">[] = [
      d
        .insert(schema.targets)
        .values({ userEmail: email, ...set })
        .onConflictDoUpdate({ target: schema.targets.userEmail, set }),
    ];
    if (activity) {
      writes.push(
        d
          .delete(schema.agentMemories)
          .where(and(eq(schema.agentMemories.userEmail, email), like(schema.agentMemories.content, "Activity level%"))),
        d
          .insert(schema.agentMemories)
          .values({ id: crypto.randomUUID(), userEmail: email, content: `Activity level: ${activity}` }),
      );
    }
    await d.batch(writes as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
    return { ok: true, ...set };
  }

  if (name === "remember") {
    const content = String(input.content ?? "").trim().slice(0, 500);
    if (!content) return { error: "content required" };
    const existing = await listMemories(c, email);
    if (existing.some((m) => m.content.toLowerCase() === content.toLowerCase())) return { ok: true, duplicate: true };
    const id = crypto.randomUUID();
    await db(c).insert(schema.agentMemories).values({ id, userEmail: email, content });
    return { ok: true, remembered: content };
  }

  if (name === "forget_memory") {
    const prefix = String(input.idPrefix ?? "").trim();
    if (prefix.length < 4) return { error: "idPrefix too short" };
    const deleted = await db(c)
      .delete(schema.agentMemories)
      .where(and(eq(schema.agentMemories.userEmail, email), sql`${schema.agentMemories.id} LIKE ${prefix} || '%'`))
      .returning({ content: schema.agentMemories.content });
    if (!deleted.length) return { error: "no memory with that id" };
    return { ok: true, forgot: deleted[0].content };
  }

  if (name === "set_reminder") {
    // No explicit IANA zone from the model: fall back to the client's fixed
    // UTC offset (when the surface sent one) before the server-side defaults.
    const tz =
      typeof input.tz === "string" && isValidTimeZone(input.tz)
        ? input.tz
        : tzMin !== undefined
          ? (offsetMinutesToTz(tzMin) ?? undefined)
          : undefined;
    return await createReminderForUser(c, email, {
      instruction: input.instruction,
      time: input.time,
      days: input.days,
      onceDate: input.once_date,
      tz,
    });
  }

  if (name === "update_reminder") {
    const id = String(input.id ?? "").trim();
    if (!id) return { error: "id required" };
    return await updateReminderForUser(c, email, id, {
      instruction: input.instruction,
      time: input.time,
      days: input.days,
      onceDate: input.once_date,
      tz: input.tz,
    });
  }

  if (name === "delete_meal") {
    const id = String(input.mealId ?? "").trim();
    if (!id) return { error: "mealId required" };
    const ok = await deleteMealForUser(c, email, id);
    return ok ? { ok: true, deleted: id } : { error: "no meal with that id" };
  }

  if (name === "delete_food_item") {
    const id = Number(input.itemId);
    if (!Number.isFinite(id)) return { error: "itemId required" };
    const ok = await deleteFoodItemForUser(c, email, id);
    return ok ? { ok: true, deleted: id } : { error: "no food item with that id" };
  }

  if (name === "edit_food_item") {
    const id = Number(input.itemId);
    if (!Number.isFinite(id)) return { error: "itemId required" };
    return await editFoodItemForUser(c, email, id, { name: input.name, kcal: input.kcal, proteinG: input.protein_g });
  }

  if (name === "list_reminders") {
    return await listRemindersForUser(c, email);
  }

  if (name === "get_phases") return await listPhasesForUser(c, email, today);

  if (name === "start_phase" || name === "update_phase") {
    const day = (v: unknown) => (typeof v === "string" && v ? (resolveToolDate(v, today) ?? v) : v);
    const fields = {
      startDate: day(input.start_date),
      plannedEndDate: day(input.planned_end_date),
      goalWeightLb: input.goal_weight_lb,
      ratePctPerWeek: input.rate_pct_per_week,
      dailyKcal: input.daily_kcal,
      proteinG: input.protein_g,
      note: input.note,
    };
    if (name === "start_phase") return await startPhaseForUser(c, email, { kind: input.kind, ...fields }, today);
    const id = String(input.id ?? "").trim();
    if (!id) return { error: "id required" };
    return await updatePhaseForUser(c, email, id, fields, today);
  }

  if (name === "end_phase") {
    const id = String(input.id ?? "").trim();
    if (!id) return { error: "id required" };
    const date = input.date != null ? resolveToolDate(String(input.date), today) : today;
    if (!date) return { error: "invalid date" };
    return await endPhaseForUser(c, email, id, date);
  }

  if (name === "list_exercises") {
    const muscle = typeof input.muscle === "string" ? input.muscle : undefined;
    return { exercises: (await listExercisesForUser(c, email, muscle)).map((e) => ({ id: e.id, name: e.name, muscle: e.muscle, equipment: e.equipment })) };
  }

  if (name === "create_mesocycle") {
    const startDate = typeof input.start_date === "string" ? (resolveToolDate(input.start_date, today) ?? input.start_date) : undefined;
    const days = Array.isArray(input.days)
      ? (input.days as { label?: unknown; slots?: { muscle?: unknown; exercise?: unknown }[] }[]).map((d) => ({
          label: d.label,
          slots: (Array.isArray(d.slots) ? d.slots : []).map((sl) => ({ muscle: sl.muscle, exerciseName: sl.exercise, exerciseId: sl.exercise })),
        }))
      : undefined;
    return await createMesocycleForUser(c, email, { name: input.name, weeks: input.weeks, startDate, template: input.template, days, notes: input.notes }, today);
  }

  if (name === "get_training_session") {
    if (input.overview) {
      const list = await listMesocyclesForUser(c, email);
      const id = typeof input.mesocycle_id === "string" && input.mesocycle_id ? input.mesocycle_id : list.active?.id;
      return { mesocycles: list.mesocycles.map((m) => ({ id: m.id, name: m.name, status: m.status, startDate: m.startDate, sessionsDone: m.sessionsDone, sessionsTotal: m.sessionsTotal })), detail: id ? await getMesocycleForUser(c, email, id) : null };
    }
    if (typeof input.mesocycle_id === "string" && input.mesocycle_id) {
      return await getSessionForUser(c, email, input.mesocycle_id, input.week != null ? Number(input.week) : undefined, input.day != null ? Number(input.day) : undefined);
    }
    const cur = await currentSessionForUser(c, email);
    if (!cur.active) return { active: false, message: "no active mesocycle" };
    if (input.week != null || input.day != null)
      return await getSessionForUser(c, email, cur.session.meso.id, input.week != null ? Number(input.week) : undefined, input.day != null ? Number(input.day) : undefined);
    const { feedbackScales: _scales, ...session } = cur.session;
    return session;
  }

  if (name === "log_sets") return await logSetsForUser(c, email, { exercise: input.exercise, sets: input.sets, week: input.week, day: input.day });

  if (name === "uncomplete_session") {
    if (input.week == null || input.day == null) return { error: "give the week and day of the session to reopen (the overview from get_training_session shows which are done)" };
    // Default to the active mesocycle, else the latest one: finishing the last session completes it.
    const list = await listMesocyclesForUser(c, email);
    const mesoId = typeof input.mesocycle_id === "string" && input.mesocycle_id ? input.mesocycle_id : (list.active ?? list.mesocycles[0])?.id;
    if (!mesoId) return { error: "no mesocycle" };
    return await uncompleteSessionForUser(c, email, mesoId, Number(input.week), Number(input.day));
  }

  if (name === "set_muscle_feedback" || name === "complete_session") {
    const cur = await currentSessionForUser(c, email);
    if (!cur.active) return { error: "no active mesocycle" };
    const week = input.week != null ? Number(input.week) : cur.session.week;
    const day = input.day != null ? Number(input.day) : cur.session.day;
    if (name === "complete_session") return await completeSessionForUser(c, email, cur.session.meso.id, week, day, input.at);
    return await setFeedbackForUser(c, email, cur.session.meso.id, {
      week,
      day,
      muscle: input.muscle,
      soreness: input.soreness,
      pump: input.pump,
      jointPain: input.joint_pain,
      workload: input.workload,
    });
  }

  if (name === "swap_exercise") {
    const slotId = String(input.slot_id ?? "").trim();
    if (!slotId) return { error: "slot_id required" };
    return await swapExerciseForUser(c, email, slotId, { exerciseId: input.exercise, exerciseName: input.exercise });
  }

  if (name === "end_mesocycle") {
    const id = String(input.id ?? "").trim();
    if (!id) return { error: "id required" };
    return await updateMesocycleForUser(c, email, id, { status: input.status });
  }

  if (name === "update_mesocycle" || name === "delete_mesocycle") {
    const id = String(input.id ?? "").trim();
    if (!id) return { error: "id required" };
    if (name === "update_mesocycle") return await updateMesocycleForUser(c, email, id, { name: input.name, notes: input.notes });
    return (await deleteMesocycleForUser(c, email, id)) ? { ok: true, deleted: id } : { error: "no mesocycle with that id" };
  }

  if (name === "add_training_day") {
    const mesoId = typeof input.mesocycle_id === "string" && input.mesocycle_id ? input.mesocycle_id : (await listMesocyclesForUser(c, email)).active?.id;
    if (!mesoId) return { error: "no active mesocycle" };
    const slots = (Array.isArray(input.slots) ? (input.slots as { muscle?: unknown; exercise?: unknown }[]) : []).map((sl) => ({
      muscle: sl.muscle,
      exerciseName: sl.exercise,
      exerciseId: sl.exercise,
    }));
    return await addDayForUser(c, email, mesoId, { label: input.label, slots, position: input.position });
  }

  if (name === "update_training_day" || name === "delete_training_day" || name === "add_day_exercise") {
    const dayId = String(input.day_id ?? "").trim();
    if (!dayId) return { error: "day_id required" };
    if (name === "update_training_day") return await updateDayForUser(c, email, dayId, { label: input.label, position: input.position });
    if (name === "delete_training_day") return await deleteDayForUser(c, email, dayId);
    return await addSlotForUser(c, email, dayId, { muscle: input.muscle, exerciseId: input.exercise, exerciseName: input.exercise, position: input.position });
  }

  if (name === "remove_day_exercise" || name === "add_set") {
    const slotId = String(input.slot_id ?? "").trim();
    if (!slotId) return { error: "slot_id required" };
    if (name === "remove_day_exercise") return await deleteSlotForUser(c, email, slotId);
    let week = input.week != null ? Number(input.week) : undefined;
    if (week == null) {
      const cur = await currentSessionForUser(c, email);
      if (!cur.active) return { error: "week required" };
      week = cur.session.week;
    }
    return await addSetForUser(c, email, slotId, week);
  }

  if (name === "edit_set" || name === "delete_set") {
    const setId = String(input.set_id ?? "").trim();
    if (!setId) return { error: "set_id required" };
    if (name === "delete_set") return (await deleteSetForUser(c, email, setId)) ? { ok: true, deleted: setId } : { error: "no set with that id" };
    return await updateSetForUser(c, email, setId, {
      weightLb: input.weight_lb,
      reps: input.reps,
      targetWeightLb: input.target_weight_lb,
      targetReps: input.target_reps,
      done: input.done,
    });
  }

  if (name === "set_profile") {
    const set: Partial<typeof schema.targets.$inferInsert> = {};
    if (input.height_in != null) {
      const h = Number(input.height_in);
      if (!(h >= 36 && h <= 96)) return { error: "height_in must be 36-96" };
      set.heightCm = inToCm(h);
    }
    if (input.sex != null) {
      if (input.sex !== "male" && input.sex !== "female" && input.sex !== "other") return { error: "sex must be male, female, or other" };
      set.sex = input.sex;
    }
    if (input.age != null) {
      const age = Number(input.age);
      if (!(Number.isInteger(age) && age >= 13 && age <= 100)) return { error: "age must be 13-100" };
      set.birthYear = Number(today.slice(0, 4)) - age;
    }
    if (!Object.keys(set).length) return { error: "give height_in, sex, or age" };
    await db(c)
      .insert(schema.targets)
      .values({
        userEmail: email,
        startDate: new Date(),
        ...set,
        dailyKcalTarget: set.dailyKcalTarget ?? null,
        proteinTargetG: set.proteinTargetG ?? null,
      })
      .onConflictDoUpdate({ target: schema.targets.userEmail, set });
    return { ok: true, saved: Object.keys(set) };
  }

  if (name === "offer_choices") {
    const options = (Array.isArray(input.options) ? input.options : []).map((o) => String(o).trim().slice(0, 40)).filter(Boolean).slice(0, 4);
    if (options.length < 2) return { error: "give 2-4 options" };
    return { ok: true, shown: options };
  }

  if (name === "finish_onboarding") {
    const mode = input.mode === "workout" || input.mode === "full" ? input.mode : undefined;
    await markOnboarded(c, email, mode);
    return { ok: true, mode: mode ?? (await getAppMode(c, email)) };
  }

  if (name === "delete_reminder") {
    const id = String(input.id ?? "").trim();
    if (!id) return { error: "id required" };
    const ok = await deleteReminderForUser(c, email, id);
    return ok ? { ok: true, deleted: id } : { error: "no reminder with that id" };
  }

  return { error: "unknown tool" };
}

/**
 * @openapi
 * /api/agent:
 *   post:
 *     tags: [Coach]
 *     summary: Ask the AI coach
 *     description: >-
 *       Sends a short chat history to DeepSeek with a system prompt grounded in the caller's own
 *       targets, today's logged calories and protein, and their latest weight and weekly trend.
 *       Use it before eating to get a blunt verdict on a food and how it fits the remaining budget.
 *       The client holds the conversation history and posts the whole thing each turn.
 *     operationId: coach
 *     parameters:
 *       - name: date
 *         in: query
 *         required: false
 *         description: Day to ground today's intake against (YYYY-MM-DD). Defaults to the server's current UTC date.
 *         schema:
 *           type: string
 *           format: date
 *     requestBody:
 *       required: true
 *       description: The chat history to answer, oldest message first.
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CoachRequest'
 *     responses:
 *       '200':
 *         description: The coach's reply.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/CoachReply'
 *       '400':
 *         $ref: '#/components/responses/BadRequest'
 *       '502':
 *         $ref: '#/components/responses/BadGateway'
 *       '503':
 *         $ref: '#/components/responses/ServiceUnavailable'
 */
app.post("/api/agent", async (c) => {
  const email = c.get("email");
  const b = await c.req.json<{ messages?: unknown; date?: string; tz?: number }>();
  const parsed = parseCoachMessages(b.messages);
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);
  if (!c.env.MORPH_API_KEY) return c.json({ error: "coach not configured" }, 503);
  const messages = await resolveCoachImageRefs(c, email, parsed.messages);

  const tzMin = Number(b.tz ?? 0) || 0;
  const today = c.req.query("date") ?? new Date(Date.now() - tzMin * 60_000).toISOString().slice(0, 10);
  const settings = await getSettingsFor(c, email);
  const system =
    (await buildCoachSystem(c, email, today, tzMin, settings.mode)) + onboardingRules(settings.onboarded);

  let reply: string;
  try {
    const msg = await aiCreate(c.env, {
      max_tokens: 16000,
      system,
      messages: messages.map((m) => ({ role: m.role, content: coachContent(m) })),
    });
    reply = msg.text.trim();
  } catch (e) {
    return c.json({ error: "coach failed", detail: String(e) }, 502);
  }

  return c.json({ reply });
});

// Streaming sibling of /api/agent for the in-app chat UI (assistant-ui). Emits
// the reply as a plain-text token stream so the coach types out live. The JSON
// route above stays for the CLI/API/MCP surface.
app.post("/api/agent/stream", async (c) => {
  const email = c.get("email");
  const b = await c.req.json<{ messages?: unknown; date?: string; tz?: number; conversationId?: string | null }>();
  const parsed = parseCoachMessages(b.messages);
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);
  // Clients that send conversationId (null for a new chat) have the turn saved
  // here. Older app builds omit it and save the turn themselves afterwards.
  const persist = "conversationId" in b;
  const userMsg = parsed.messages[parsed.messages.length - 1];
  if (persist && userMsg?.role !== "user") return c.json({ error: "the last message must be the user's" }, 400);
  if (!c.env.MORPH_API_KEY) return c.json({ error: "coach not configured" }, 503);
  const messages = await resolveCoachImageRefs(c, email, parsed.messages);
  const conversationId =
    persist && userMsg
      ? await saveCoachUserMessage(c, email, typeof b.conversationId === "string" ? b.conversationId : null, userMsg)
      : null;

  const tzMin = Number(b.tz ?? 0) || 0;
  const today = c.req.query("date") ?? new Date(Date.now() - tzMin * 60_000).toISOString().slice(0, 10);
  const settings = await getSettingsFor(c, email);
  const mode = settings.mode;
  const system =
    (await buildCoachSystem(c, email, today, tzMin, mode)) +
    (mode === "workout"
      ? `\n\nLOGGING JUDGMENT, log immediately when the user states a workout they did, calling the log tool straight away; after logging, reply in one or two short sentences saying what you logged, and add advice only if the user asked for it. When the user sends a PHOTO of a workout screenshot or whiteboard, log it with log_workout. Tools: log workouts from the user's plain description with log_workout (pass their words through); for questions about their past training that no tool covers (volume, streaks, PRs, trends), write a read-only query with query_user_data rather than guessing; when a change no other tool can make is needed (bulk fixes, backfills, rows with no dedicated tool), look at the rows with query_user_data and then change them with execute_user_sql, confirming first when it would delete or rewrite many rows; save durable user preferences/facts with remember and remove wrong ones with forget_memory. ${COACH_TRAINING_RULES} When the user states a lasting preference (hates lunges, bad shoulder, trains at home), SAVE it, and never program around saved memories. ${COACH_REMINDER_RULES} Today's date is ${today}. IMPORTANT: while calling tools, do NOT write any prose, just make the tool calls. Only AFTER every change is done, write exactly ONE short sentence confirming what changed. Never repeat that confirmation.`
      : `\n\nLOGGING JUDGMENT, log immediately when the user states something that happened (a meal eaten, a weigh-in, a workout done), calling the log tool straight away without first checking the log; after logging, reply in one or two short sentences, what you logged with its kcal and protein, then today's total and what's left, and add advice only if the user asked for it; when the conversation is exploratory ("should I eat", "what if", "how many calories are in"), answer first and ask before logging. When the user sends a PHOTO, look at it, food -> describe what you see and log it with log_meal, scale readout -> log_weight, workout screenshot -> log_workout, tape measure -> log_measurement. Tools: you can log meals with log_meal; view and reorganize the food log with list_food_log, move_meal, and move_food_item; clean up mistakes and duplicates with delete_meal and delete_food_item, and when the user corrects an entry ("that was actually 600 kcal", "it was two scoops") fix it in place with edit_food_item instead of deleting and relogging; record body measurements with log_measurement (inches); record weigh-ins with log_weight (pounds); remove a wrong or duplicate weigh-in with delete_weigh_in, finding its id with get_weight_history; answer questions about weight history (first weigh-in, lb lost per week, what they weighed on a date) with get_weight_history instead of guessing from the summary above; for any other question about their past data that no tool covers (averages, streaks, trends across meals, workouts or measurements), write a read-only query with query_user_data rather than guessing, and when a change no other tool can make is needed (bulk fixes, backfills, rows with no dedicated tool), look at the rows with query_user_data and then change them with execute_user_sql, confirming first when it would delete or rewrite many rows; log workouts from the user's plain description with log_workout (pass their words through); save durable user preferences/facts with remember and remove wrong ones with forget_memory; update daily calorie and protein targets with set_targets. When the user describes their day to day activity, a new job, a change in training volume, or a big lifestyle change, recompute their daily calorie target with Mifflin-St Jeor from the height, sex, and latest weigh-in in the context above, scaled by the closest activity multiplier, 1.2 sedentary, 1.375 lightly active, 1.55 moderately active, 1.725 very active, 1.9 athlete, then apply the deficit or surplus their current goal implies, state the new daily calorie and protein numbers plainly, and call set_targets with them, passing their activity in a few words. GOAL PHASES, when the user starts a bulk, cut, or maintenance block ("starting a lean bulk", "time to cut till March"), call start_phase (it closes the open phase and writes the targets); typical rates are a bulk at +0.25 to +0.5% bodyweight per week and a cut at -0.5 to -1% per week, so pick from those unless they give one. If the result's kcalSource is unchanged there wasn't enough logged data to estimate maintenance, so compute it with Mifflin-St Jeor as below, add the rate's surplus or deficit (kg per week x 7700 / 7 kcal per day), and call update_phase with daily_kcal. Adjust a phase with update_phase and close it with end_phase; answer "am I gaining too fast" from the GOAL PHASE line or get_phases. ${COACH_TRAINING_RULES} When the user states a lasting preference (dislikes yogurt, vegetarian, allergic to nuts), SAVE it — and never suggest foods that conflict with saved memories. ${COACH_REMINDER_RULES} Today's date is ${today}. To move / re-date / fix which day food was logged on, first call list_food_log for the relevant day to find the exact meal or item, then move it. IMPORTANT: while calling tools, do NOT write any prose — just make the tool calls. Only AFTER every change is done, write exactly ONE short sentence confirming what changed (item + from day → to day). Never repeat that confirmation.`) +
    onboardingRules(settings.onboarded);

  const encoder = new TextEncoder();
  // NDJSON event protocol so the client renders tool calls as real parts rather
  // than mashing each turn's text together: {t:"text",v} / {t:"tool"} / {t:"result"},
  // opened by {t:"conversation",id} when the turn is being saved.
  // {t:"tool"} goes out when the model starts the call, not when its turn ends:
  // the coach writes no prose around tool calls, so otherwise the chat shows
  // nothing while the model streams the arguments (seconds for a big log_meal).
  const convo: AiMessage[] = messages.map((m) => ({ role: m.role, content: coachContent(m) }));
  // Text of each model turn, saved as the reply when the stream ends.
  const replyTurns: string[] = [];
  // Quick replies the model offered (offer_choices): sent once the reply is
  // complete, so they always sit under its final text.
  let choices: string[] | null = null;
  // The client going away (tab closed, stop pressed) cancels the stream: stop
  // the model, but still save what was said so far.
  let cancelled = false;
  let current: ReturnType<typeof aiStream> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (obj: unknown) => {
        if (!cancelled) controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
      };
      const run = async () => {
        let failure: unknown = null;
        try {
          if (conversationId) send({ t: "conversation", id: conversationId });
          // Agentic loop: stream each turn's text; if the model calls tools,
          // emit tool + result events, then continue until it stops.
          for (let turn = 0; turn < 6 && !cancelled; turn++) {
            const msgStream = aiStream(c.env, { max_tokens: 16000, system, messages: convo, tools: coachToolsFor(mode) }, "coach-stream");
            current = msgStream;
            let text = "";
            try {
              for await (const event of msgStream) {
                if (event.type === "text") {
                  text += event.text;
                  send({ t: "text", v: event.text });
                } else {
                  // Quick replies render as chips under the reply, not as a tool call.
                  if (event.name !== "offer_choices") send({ t: "tool", id: event.id, name: event.name });
                }
              }
            } catch (e) {
              if (cancelled) {
                replyTurns.push(text);
                break;
              }
              replyTurns.push(text);
              throw e;
            }
            replyTurns.push(text);
            const final = await msgStream.final();
            const toolCalls = final.toolCalls;
            if (toolCalls.length === 0) break;
            convo.push({ role: "assistant", content: final.text, toolCalls });
            const wroteText = replyTurns.some((t) => t.trim());
            for (const tu of toolCalls) {
              const input = parseToolInput(tu.arguments);
              let out = await executeCoachTool(c, email, tu.name, input, today, tzMin);
              if (tu.name === "offer_choices") {
                const shown = (out as { shown?: string[] }).shown;
                if (shown) {
                  choices = shown;
                  // Offered before saying anything: the chips need a message above them.
                  if (!wroteText) out = { ok: true, note: "These choices will show under your reply, but you haven't written anything yet, so the user would see buttons with nothing above them. Now write the full message your instructions call for at this point (after onboarding setup, that's the summary of their daily calories, protein, and pace), not a pointer to the buttons." };
                }
              } else {
                send({ t: "result", id: tu.id, result: out });
              }
              convo.push({ role: "tool", toolCallId: tu.id, content: JSON.stringify(out) });
            }
            // Offering choices after writing ends the turn: the user answers by tapping one.
            if (wroteText && toolCalls.every((tu) => tu.name === "offer_choices")) break;
          }
        } catch (e) {
          failure = e;
        }
        const reply = replyTurns.map((t) => t.trim()).filter(Boolean).join("\n\n");
        if (conversationId && reply) {
          try {
            await saveCoachReply(c, conversationId, reply);
          } catch (e) {
            console.error(`coach reply not saved for conversation ${conversationId}: ${String(e)}`);
          }
        }
        if (cancelled) return;
        if (choices && !failure) send({ t: "choices", options: choices });
        if (failure) {
          // The response is already a 200, so a failure partway through goes out
          // as an event; the client shows it instead of waiting on a reply.
          console.error(`coach stream failed: ${String(failure)}`);
          send({ t: "error", message: "The coach couldn't finish that reply. Please try again." });
        }
        controller.close();
      };
      const done = run();
      try {
        // Keep the Worker alive to save the reply after the client disconnects.
        c.executionCtx.waitUntil(done);
      } catch {
        /* executionCtx not always available (e.g. tests) */
      }
    },
    cancel() {
      cancelled = true;
      current?.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
});

// A short thread title from the first user message (ChatGPT-style).
function deriveConversationTitle(messages: { role: string; content: string }[]): string {
  const first = messages.find((m) => m.role === "user")?.content ?? "";
  const t = first.trim().replace(/\s+/g, " ");
  if (!t) return "New chat";
  return t.length > 60 ? `${t.slice(0, 57)}…` : t;
}

// ---- Agent memories (durable per-user preferences/facts) -------------------
const MAX_MEMORIES = 60;

async function listMemories(c: Context<{ Bindings: Bindings; Variables: Variables }>, email: string) {
  return db(c)
    .select()
    .from(schema.agentMemories)
    .where(eq(schema.agentMemories.userEmail, email))
    .orderBy(desc(schema.agentMemories.createdAt))
    .limit(MAX_MEMORIES);
}

app.get("/api/agent/memories", async (c) => {
  const email = c.get("email");
  const rows = await listMemories(c, email);
  return c.json(rows.map((m) => ({ id: m.id, content: m.content, createdAt: m.createdAt.getTime() })));
});

app.post("/api/agent/memories", async (c) => {
  const email = c.get("email");
  const b = await c.req.json<{ content?: string }>();
  const content = (b.content ?? "").trim().slice(0, 500);
  if (!content) return c.json({ error: "content required" }, 400);
  const existing = await listMemories(c, email);
  if (existing.some((m) => m.content.toLowerCase() === content.toLowerCase())) {
    return c.json({ ok: true, duplicate: true });
  }
  const d = db(c);
  const id = crypto.randomUUID();
  const writes: BatchItem<"sqlite">[] = [];
  if (existing.length >= MAX_MEMORIES) {
    // Drop the oldest to stay under the cap.
    const oldest = existing[existing.length - 1];
    writes.push(d.delete(schema.agentMemories).where(eq(schema.agentMemories.id, oldest.id)));
  }
  writes.push(d.insert(schema.agentMemories).values({ id, userEmail: email, content }));
  await d.batch(writes as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  return c.json({ id, content });
});

app.delete("/api/agent/memories/:id", async (c) => {
  const email = c.get("email");
  const id = c.req.param("id");
  const deleted = await db(c)
    .delete(schema.agentMemories)
    .where(and(eq(schema.agentMemories.id, id), eq(schema.agentMemories.userEmail, email)))
    .returning({ id: schema.agentMemories.id });
  if (!deleted.length) return c.json({ error: "not found" }, 404);
  return c.json({ ok: true });
});

// ---- Agentic reminders ------------------------------------------------------
// CRUD shared by the REST routes (web/mobile/API keys + the iMessage daemon
// via the service token) and the coach's set_reminder tool. Delivery happens
// over iMessage only: the 15-minute cron (runReminderTick, bottom of this
// file) evaluates due rows with the model and enqueues texts into
// text_me_requests for the daemon — so a user without a verified linked phone
// can create reminders but will never receive them.
const MAX_ENABLED_REMINDERS = 10;
const DEFAULT_REMINDER_TZ = "America/Chicago";

// db() only needs { env }, so these helpers work from both Hono handlers and
// the scheduled (cron) entry point.
type EnvCtx = { env: Bindings };

async function verifiedPhoneFor(c: EnvCtx, email: string): Promise<string | null> {
  const rows = await db(c)
    .select()
    .from(schema.linkedChannels)
    .where(and(eq(schema.linkedChannels.userEmail, email), eq(schema.linkedChannels.kind, "phone")))
    .orderBy(desc(schema.linkedChannels.createdAt));
  return rows.find((r) => r.verifiedAt)?.value ?? null;
}

function reminderOut(r: typeof schema.reminders.$inferSelect) {
  return {
    id: r.id,
    instruction: r.instruction,
    time: `${String(r.hour).padStart(2, "0")}:${String(r.minute).padStart(2, "0")}`,
    days: r.days,
    onceDate: r.onceDate,
    tz: r.tz,
    enabled: r.enabled,
    nextFireAt: r.nextFireAt,
    lastSentAt: r.lastSentAt,
    createdAt: r.createdAt.getTime(),
  };
}

type ReminderCreateInput = {
  instruction?: unknown;
  time?: unknown;
  days?: unknown;
  onceDate?: unknown;
  tz?: unknown;
};

async function createReminderForUser(
  c: EnvCtx,
  email: string,
  input: ReminderCreateInput,
): Promise<
  | { ok: true; reminder: ReturnType<typeof reminderOut>; tzDefaulted: boolean; phoneLinked: boolean }
  | { error: string }
> {
  const instruction = String(input.instruction ?? "").trim().slice(0, 300);
  if (!instruction) return { error: "instruction required" };
  const tm = /^(\d{1,2}):(\d{2})$/.exec(String(input.time ?? "").trim());
  const hour = tm ? Number(tm[1]) : -1;
  const minute = tm ? Number(tm[2]) : -1;
  if (!tm || hour > 23 || minute > 59) return { error: "time must be HH:MM (24-hour)" };
  const days = String(input.days ?? "daily").trim().toLowerCase() || "daily";
  if (!parseDays(days)) return { error: "days must be daily, weekdays, weekends, or a list like mon,wed,fri" };
  let onceDate: string | null = null;
  if (typeof input.onceDate === "string" && input.onceDate.trim()) {
    onceDate = input.onceDate.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(onceDate)) return { error: "once_date must be YYYY-MM-DD" };
  }
  // Timezone: an explicit valid IANA zone wins; otherwise reuse the account's
  // most recent reminder's zone; otherwise default (and say so, so the agent
  // can confirm the assumption with the user).
  let tzDefaulted = false;
  let tz = typeof input.tz === "string" && isValidTimeZone(input.tz) ? input.tz : null;
  if (!tz) {
    const prev = await db(c)
      .select()
      .from(schema.reminders)
      .where(eq(schema.reminders.userEmail, email))
      .orderBy(desc(schema.reminders.createdAt))
      .limit(1);
    tz = prev[0]?.tz ?? null;
  }
  if (!tz) {
    tz = DEFAULT_REMINDER_TZ;
    tzDefaulted = true;
  }
  const fireAt = nextFireAt({ hour, minute, days, onceDate, tz }, new Date());
  if (fireAt == null) return { error: "that time has already passed, pick a future time or drop the date" };
  const enabledRows = await db(c)
    .select({ id: schema.reminders.id })
    .from(schema.reminders)
    .where(and(eq(schema.reminders.userEmail, email), eq(schema.reminders.enabled, true)));
  if (enabledRows.length >= MAX_ENABLED_REMINDERS) {
    return { error: `reminder limit reached, max ${MAX_ENABLED_REMINDERS} active, delete one first` };
  }
  const row = (
    await db(c)
      .insert(schema.reminders)
      .values({ id: crypto.randomUUID(), userEmail: email, instruction, hour, minute, days, onceDate, tz, enabled: true, nextFireAt: fireAt })
      .returning()
  )[0];
  return { ok: true, reminder: reminderOut(row), tzDefaulted, phoneLinked: !!(await verifiedPhoneFor(c, email)) };
}

async function listRemindersForUser(c: EnvCtx, email: string) {
  const [rows, phone] = await Promise.all([
    db(c)
      .select()
      .from(schema.reminders)
      .where(eq(schema.reminders.userEmail, email))
      .orderBy(desc(schema.reminders.createdAt)),
    verifiedPhoneFor(c, email),
  ]);
  return { reminders: rows.map(reminderOut), phoneLinked: !!phone };
}

// Partial edit — "no, 9am instead" must mutate the existing reminder, not
// spawn a sibling. Any schedule-field change recomputes next_fire_at.
async function updateReminderForUser(
  c: EnvCtx,
  email: string,
  id: string,
  input: ReminderCreateInput,
): Promise<{ ok: true; reminder: ReturnType<typeof reminderOut> } | { error: string }> {
  const row = (
    await db(c)
      .select()
      .from(schema.reminders)
      .where(and(eq(schema.reminders.id, id), eq(schema.reminders.userEmail, email)))
      .limit(1)
  )[0];
  if (!row) return { error: "no reminder with that id" };

  const patch: Partial<typeof schema.reminders.$inferInsert> = {};
  if (input.instruction !== undefined) {
    const instruction = String(input.instruction ?? "").trim().slice(0, 300);
    if (!instruction) return { error: "instruction cannot be empty" };
    patch.instruction = instruction;
  }
  if (input.time !== undefined) {
    const tm = /^(\d{1,2}):(\d{2})$/.exec(String(input.time ?? "").trim());
    const hour = tm ? Number(tm[1]) : -1;
    const minute = tm ? Number(tm[2]) : -1;
    if (!tm || hour > 23 || minute > 59) return { error: "time must be HH:MM (24-hour)" };
    patch.hour = hour;
    patch.minute = minute;
  }
  if (input.days !== undefined) {
    const days = String(input.days ?? "").trim().toLowerCase();
    if (!days || !parseDays(days)) return { error: "days must be daily, weekdays, weekends, or a list like mon,wed,fri" };
    patch.days = days;
  }
  if (input.onceDate !== undefined) {
    const v = String(input.onceDate ?? "").trim();
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return { error: "once_date must be YYYY-MM-DD" };
    patch.onceDate = v || null;
  }
  if (input.tz !== undefined) {
    const tz = String(input.tz ?? "").trim();
    if (!isValidTimeZone(tz)) return { error: "tz must be a valid IANA timezone" };
    patch.tz = tz;
  }
  if (!Object.keys(patch).length) return { error: "nothing to change" };

  const next = { ...row, ...patch };
  const fireAt = nextFireAt(
    { hour: next.hour, minute: next.minute, days: next.days, onceDate: next.onceDate, tz: next.tz },
    new Date(),
  );
  if (fireAt == null) return { error: "that time has already passed, pick a future time or drop the date" };
  patch.nextFireAt = fireAt;
  const updated = (await db(c).update(schema.reminders).set(patch).where(eq(schema.reminders.id, id)).returning())[0];
  return { ok: true, reminder: reminderOut(updated) };
}

async function deleteReminderForUser(c: EnvCtx, email: string, id: string): Promise<boolean> {
  const deleted = await db(c)
    .delete(schema.reminders)
    .where(and(eq(schema.reminders.id, id), eq(schema.reminders.userEmail, email)))
    .returning({ id: schema.reminders.id });
  return deleted.length > 0;
}

// Goal phases + mesocycle training (routes in ./training-routes).
app.route("/", trainingRoutes);

app.post("/api/reminders", async (c) => {
  const email = c.get("email");
  const b = await c.req.json<ReminderCreateInput & { once_date?: unknown }>().catch(() => ({}) as ReminderCreateInput & { once_date?: unknown });
  const result = await createReminderForUser(c, email, { ...b, onceDate: b.onceDate ?? b.once_date });
  if ("error" in result) return c.json(result, 400);
  return c.json(result);
});

app.get("/api/reminders", async (c) => c.json(await listRemindersForUser(c, c.get("email"))));

app.delete("/api/reminders/:id", async (c) => {
  const ok = await deleteReminderForUser(c, c.get("email"), c.req.param("id"));
  if (!ok) return c.json({ error: "not found" }, 404);
  return c.json({ ok: true });
});

// Optional enable/disable without losing the schedule.
app.patch("/api/reminders/:id", async (c) => {
  const email = c.get("email");
  const id = c.req.param("id");
  type ReminderPatch = { enabled?: boolean; instruction?: string; time?: string; days?: string; once_date?: string; onceDate?: string; tz?: string };
  const b = await c.req.json<ReminderPatch>().catch(() => ({}) as ReminderPatch);
  const onceDate = b.onceDate ?? b.once_date; // both spellings, like the POST route
  // Schedule/content edits first; enabled can ride along in the same call.
  if (b.instruction !== undefined || b.time !== undefined || b.days !== undefined || onceDate !== undefined || b.tz !== undefined) {
    const res = await updateReminderForUser(c, email, id, {
      instruction: b.instruction,
      time: b.time,
      days: b.days,
      onceDate,
      tz: b.tz,
    });
    if ("error" in res) return c.json(res, res.error === "no reminder with that id" ? 404 : 400);
    if (typeof b.enabled !== "boolean") return c.json(res);
  }
  if (typeof b.enabled !== "boolean") return c.json({ error: "enabled (boolean) required" }, 400);
  const row = (
    await db(c)
      .select()
      .from(schema.reminders)
      .where(and(eq(schema.reminders.id, id), eq(schema.reminders.userEmail, email)))
      .limit(1)
  )[0];
  if (!row) return c.json({ error: "not found" }, 404);
  if (b.enabled) {
    const fireAt = nextFireAt({ hour: row.hour, minute: row.minute, days: row.days, onceDate: row.onceDate, tz: row.tz }, new Date());
    if (fireAt == null) return c.json({ error: "this one-off's time has passed, create a new reminder instead" }, 400);
    const enabledRows = await db(c)
      .select({ id: schema.reminders.id })
      .from(schema.reminders)
      .where(and(eq(schema.reminders.userEmail, email), eq(schema.reminders.enabled, true)));
    if (enabledRows.length >= MAX_ENABLED_REMINDERS) {
      return c.json({ error: `reminder limit reached, max ${MAX_ENABLED_REMINDERS} active` }, 400);
    }
    await db(c).update(schema.reminders).set({ enabled: true, nextFireAt: fireAt }).where(eq(schema.reminders.id, id));
  } else {
    await db(c).update(schema.reminders).set({ enabled: false }).where(eq(schema.reminders.id, id));
  }
  return c.json({ ok: true, enabled: b.enabled });
});

// ---- Coach chat photos (web-composer attachments persisted to R2) ----------
// Upload a chat photo; returns the same-origin URL the saved conversation
// embeds as an image part (and the coach routes resolve back to bytes).
app.post("/api/agent/photos", async (c) => {
  const email = c.get("email");
  const form = await c.req.formData();
  const fileRaw = form.get("photo");
  type UploadFile = { type: string; arrayBuffer: () => Promise<ArrayBuffer> };
  const isFile = (f: unknown): f is UploadFile =>
    typeof f === "object" && f !== null && typeof (f as UploadFile).arrayBuffer === "function";
  if (!isFile(fileRaw)) return c.json({ error: "no photo uploaded" }, 400);
  const mt = fileRaw.type || "image/jpeg";
  if (!/^image\/(jpeg|png|webp|gif)$/.test(mt)) return c.json({ error: `unsupported image type ${mt}` }, 400);
  const buf = await fileRaw.arrayBuffer();
  if (buf.byteLength > 8_000_000) return c.json({ error: "image too large (max 8MB)" }, 400);
  const id = crypto.randomUUID();
  await c.env.PHOTOS.put(`${email}/agent/${id}`, buf, { httpMetadata: { contentType: mt } });
  return c.json({ url: `/api/agent/photos/${id}` });
});

// Serve a chat photo from R2, scoped to the requesting user's own keys.
app.get("/api/agent/photos/:id", async (c) => {
  const email = c.get("email");
  const id = c.req.param("id");
  if (!AGENT_PHOTO_ID_RE.test(id)) return c.json({ error: "bad id" }, 400);
  return servePhoto(c, `${email}/agent/${id}`);
});

// ---- Coach conversation history (saved threads + local-search source) ------
// List the caller's conversations, newest first, each with its full message
// list so the client can render history and search it locally.
app.get("/api/agent/conversations", async (c) => {
  const email = c.get("email");
  const summary = c.req.query("summary") === "1";
  const convsQuery = db(c)
    .select()
    .from(schema.coachConversations)
    .where(eq(schema.coachConversations.userEmail, email))
    .orderBy(desc(schema.coachConversations.updatedAt));
  if (summary) {
    const [convs, countRows] = await Promise.all([
      convsQuery,
      c.env.DB.prepare(
        "SELECT m.conversation_id AS id, count(*) AS n FROM coach_messages m JOIN coach_conversations cv ON m.conversation_id = cv.id WHERE cv.user_email = ?1 GROUP BY m.conversation_id",
      )
        .bind(email)
        .all<{ id: string; n: number }>(),
    ]);
    const counts = new Map((countRows.results ?? []).map((r) => [r.id, Number(r.n)]));
    return c.json({
      conversations: convs.map((x) => ({
        id: x.id,
        title: x.title,
        updatedAt: x.updatedAt.getTime(),
        messageCount: counts.get(x.id) ?? 0,
      })),
    });
  }
  // Joined on the owner rather than binding every conversation id: D1 caps a
  // query at 100 bound parameters, which a long chat history passes.
  const [convs, rows] = await Promise.all([
    convsQuery,
    db(c)
      .select({
        conversationId: schema.coachMessages.conversationId,
        role: schema.coachMessages.role,
        content: schema.coachMessages.content,
      })
      .from(schema.coachMessages)
      .innerJoin(schema.coachConversations, eq(schema.coachMessages.conversationId, schema.coachConversations.id))
      .where(eq(schema.coachConversations.userEmail, email))
      .orderBy(asc(schema.coachMessages.id)),
  ]);
  const byConv = new Map<string, { role: string; content: string | StoredCoachPart[] }[]>();
  for (const m of rows) {
    const arr = byConv.get(m.conversationId) ?? [];
    arr.push({ role: m.role, content: parseStoredCoachContent(m.content) });
    byConv.set(m.conversationId, arr);
  }
  return c.json(
    convs.map((x) => ({
      id: x.id,
      title: x.title,
      createdAt: x.createdAt.getTime(),
      updatedAt: x.updatedAt.getTime(),
      messages: byConv.get(x.id) ?? [],
    })),
  );
});

// One conversation with its messages, scoped to its owner.
app.get("/api/agent/conversations/:id", async (c) => {
  const email = c.get("email");
  const id = c.req.param("id");
  const [convs, rows] = await Promise.all([
    db(c)
      .select()
      .from(schema.coachConversations)
      .where(and(eq(schema.coachConversations.id, id), eq(schema.coachConversations.userEmail, email)))
      .limit(1),
    db(c)
      .select({
        role: schema.coachMessages.role,
        content: schema.coachMessages.content,
      })
      .from(schema.coachMessages)
      .innerJoin(schema.coachConversations, eq(schema.coachMessages.conversationId, schema.coachConversations.id))
      .where(and(eq(schema.coachConversations.id, id), eq(schema.coachConversations.userEmail, email)))
      .orderBy(asc(schema.coachMessages.id)),
  ]);
  const conv = convs[0];
  if (!conv) return c.json({ error: "not found" }, 404);
  return c.json({
    conversation: {
      id: conv.id,
      title: conv.title,
      updatedAt: conv.updatedAt.getTime(),
      messages: rows.map((m) => ({ role: m.role, content: parseStoredCoachContent(m.content) })),
    },
  });
});

// The in-app chat saves itself from /api/agent/stream: the user's message is
// stored before the model runs and the reply when the stream ends, so a turn
// is kept even if the tab closes, the user hits stop, or the reply fails.

// Chat photos arrive as data URLs; the saved copy of the message points at R2
// objects instead (the same keys /api/agent/photos writes).
async function storeCoachPhotos(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  email: string,
  m: CoachMsg,
): Promise<CoachMsg> {
  if (typeof m.content === "string" || !m.content.some((b) => b.type === "image")) return m;
  const blocks: CoachBlock[] = [];
  for (const b of m.content) {
    if (b.type !== "image") {
      blocks.push(b);
      continue;
    }
    const id = crypto.randomUUID();
    const bytes = Uint8Array.from(atob(b.data), (ch) => ch.charCodeAt(0));
    await c.env.PHOTOS.put(`${email}/agent/${id}`, bytes, { httpMetadata: { contentType: b.mediaType } });
    blocks.push({ type: "image_ref", id });
  }
  return { role: m.role, content: blocks };
}

// Save the user's message into their conversation, or a new one when there is
// no id yet (or it no longer exists, e.g. deleted in another tab). Returns the
// conversation id.
async function saveCoachUserMessage(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  email: string,
  conversationId: string | null,
  userMsg: CoachMsg,
): Promise<string> {
  const stored = await storeCoachPhotos(c, email, userMsg);
  let id = conversationId;
  if (id) {
    const owned = await db(c)
      .select({ id: schema.coachConversations.id })
      .from(schema.coachConversations)
      .where(and(eq(schema.coachConversations.id, id), eq(schema.coachConversations.userEmail, email)))
      .limit(1);
    if (!owned.length) id = null;
  }
  if (id) {
    await db(c).update(schema.coachConversations).set({ updatedAt: new Date() }).where(eq(schema.coachConversations.id, id));
  } else {
    id = crypto.randomUUID();
    const title = deriveConversationTitle([{ role: "user", content: coachText(stored) }]);
    await db(c).insert(schema.coachConversations).values({ id, userEmail: email, title });
  }
  await db(c).insert(schema.coachMessages).values({ conversationId: id, role: "user", content: coachStoredContent(stored) });
  return id;
}

async function saveCoachReply(c: Context<{ Bindings: Bindings; Variables: Variables }>, conversationId: string, reply: string) {
  await db(c).insert(schema.coachMessages).values({ conversationId, role: "assistant", content: reply });
  await db(c).update(schema.coachConversations).set({ updatedAt: new Date() }).where(eq(schema.coachConversations.id, conversationId));
}

// Create a conversation seeded with its first turn.
app.post("/api/agent/conversations", async (c) => {
  const email = c.get("email");
  const b = await c.req.json<{ title?: string; messages?: unknown }>();
  const parsed = parseCoachMessages(b.messages);
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);
  const id = crypto.randomUUID();
  const flat = parsed.messages.map((m) => ({ role: m.role, content: coachText(m) }));
  const title = (typeof b.title === "string" && b.title.trim() ? b.title.trim() : deriveConversationTitle(flat)).slice(0, 120);
  await db(c).insert(schema.coachConversations).values({ id, userEmail: email, title });
  await db(c)
    .insert(schema.coachMessages)
    .values(parsed.messages.map((m) => ({ conversationId: id, role: m.role, content: coachStoredContent(m) })));
  return c.json({ id, title });
});

// Append a turn (user + assistant) to an existing conversation.
app.post("/api/agent/conversations/:id/messages", async (c) => {
  const email = c.get("email");
  const id = c.req.param("id");
  const b = await c.req.json<{ messages?: unknown }>();
  const parsed = parseCoachMessages(b.messages);
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);
  const owned = await db(c)
    .select({ id: schema.coachConversations.id })
    .from(schema.coachConversations)
    .where(and(eq(schema.coachConversations.id, id), eq(schema.coachConversations.userEmail, email)))
    .limit(1);
  if (!owned.length) return c.json({ error: "not found" }, 404);
  await db(c)
    .insert(schema.coachMessages)
    .values(parsed.messages.map((m) => ({ conversationId: id, role: m.role, content: coachStoredContent(m) })));
  await db(c).update(schema.coachConversations).set({ updatedAt: new Date() }).where(eq(schema.coachConversations.id, id));
  return c.json({ ok: true });
});

// Delete a conversation and its messages.
app.delete("/api/agent/conversations/:id", async (c) => {
  const email = c.get("email");
  const id = c.req.param("id");
  const owned = await db(c)
    .select({ id: schema.coachConversations.id })
    .from(schema.coachConversations)
    .where(and(eq(schema.coachConversations.id, id), eq(schema.coachConversations.userEmail, email)))
    .limit(1);
  if (!owned.length) return c.json({ error: "not found" }, 404);
  await db(c).delete(schema.coachMessages).where(eq(schema.coachMessages.conversationId, id));
  await db(c).delete(schema.coachConversations).where(eq(schema.coachConversations.id, id));
  return c.json({ ok: true });
});

// ---- OpenAPI document ------------------------------------------------------
/**
 * @openapi
 * /openapi.json:
 *   get:
 *     tags: [Spec]
 *     summary: OpenAPI document
 *     description: The machine-readable OpenAPI 3.1 description of this API, generated from in-code comments.
 *     operationId: getOpenapi
 *     security: []
 *     responses:
 *       '200':
 *         description: The OpenAPI document.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *               example: { openapi: "3.1.0", info: { title: skcal, version: "1.0.0" }, paths: {} }
 */
app.get("/openapi.json", async (c) => {
  if (!openapiDocCache) {
    const mod = await import("./openapi.gen.json");
    openapiDocCache = mod.default as Record<string, unknown>;
  }
  return c.json(openapiDocCache, 200, { "cache-control": "public, max-age=300" });
});

// (The Cloudflare Access `/cli-auth` bounce was removed with the Access swap to
// Better Auth. The CLI login rebuild lands in a later pass; the CLI package is
// left untouched for now.)

// ---- Profile avatar --------------------------------------------------------
// Upload a custom profile picture (stored in R2) and point the user's Better
// Auth `image` at it. Used when there's no Google/Gravatar picture.

/** A user.image that points at an uploaded avatar; group 1 is its R2 id under `avatars/`. */
const AVATAR_IMAGE_PATH = /^\/api\/profile\/avatar\/([^/?#]+)$/;

app.post("/api/profile/avatar", async (c) => {
  const email = c.get("email");
  const form = await c.req.formData();
  const file = form.get("photo") as unknown as { type?: string; stream?: () => ReadableStream } | null;
  if (!file || typeof file.stream !== "function" || !file.type?.startsWith("image/"))
    return c.json({ error: "image file required" }, 400);
  const id = crypto.randomUUID();
  await c.env.PHOTOS.put(`avatars/${id}`, file.stream(), { httpMetadata: { contentType: file.type } });
  const image = `/api/profile/avatar/${id}`;
  const previous = (
    await db(c).select({ image: schema.user.image }).from(schema.user).where(eq(schema.user.email, email)).limit(1)
  )[0]?.image;
  await db(c).update(schema.user).set({ image, updatedAt: new Date() }).where(eq(schema.user.email, email));
  // Avatar keys don't carry the owner's email, so a replaced avatar would be
  // unreachable by account deletion. Remove it now instead.
  const previousId = previous?.match(AVATAR_IMAGE_PATH)?.[1];
  if (previousId) await c.env.PHOTOS.delete(`avatars/${previousId}`);
  return c.json({ image });
});

app.get("/api/profile/avatar/:id", async (c) => servePhoto(c, `avatars/${c.req.param("id")}`));

// ---- Legal pages (public) --------------------------------------------------
// Stable, unauthenticated URLs required by the Claude + ChatGPT connector
// directories (a missing privacy policy is an automatic rejection).
function legalPage(title: string, bodyHtml: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${title} · skcal</title>
<style>
:root{color-scheme:dark}
body{margin:0;background:#17181a;color:#ececec;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;line-height:1.6}
main{max-width:720px;margin:0 auto;padding:3rem 1.25rem 5rem}
a{color:#f59e0b}
h1{font-size:1.7rem;margin:0 0 .3rem}
h2{font-size:1.1rem;margin:2rem 0 .4rem}
p,li{color:#c9cbcf}
.muted{color:#9a9ca0;font-size:.85rem}
code{font-family:ui-monospace,monospace;background:#1f2123;padding:.05rem .3rem;border-radius:5px}
</style></head><body><main>
<p class="muted"><a href="/">skcal</a></p>
<h1>${title}</h1>
${bodyHtml}
<p class="muted" style="margin-top:2.5rem">Questions: <a href="mailto:me@skeptrune.com">me@skeptrune.com</a></p>
</main></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" } });
}

app.get("/privacy", (c) => c.redirect("https://skcal.fit/privacy", 301));
app.get("/terms", (c) => c.redirect("https://skcal.fit/terms", 301));
app.get("/delete-account", (c) => c.redirect("https://skcal.fit/delete-account", 301));

// ---- API keys (managed from the app; session-only per the guard) -----------
app.get("/api/keys", async (c) => {
  const email = c.get("email");
  const rows = await db(c)
    .select()
    .from(schema.apiKeys)
    .where(eq(schema.apiKeys.userEmail, email))
    .orderBy(desc(schema.apiKeys.createdAt));
  return c.json(
    rows.map((r) => ({
      id: r.id,
      name: r.name,
      prefix: r.prefix,
      scopes: (() => {
        try {
          return JSON.parse(r.scopes) as string[];
        } catch {
          return ["*"];
        }
      })(),
      createdAt: r.createdAt.getTime(),
      lastUsedAt: r.lastUsedAt ? r.lastUsedAt.getTime() : null,
    })),
  );
});

app.post("/api/keys", async (c) => {
  const email = c.get("email");
  const b = await c.req.json<{ name?: string; scopes?: unknown }>();
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (!name || name.length > 80) return c.json({ error: "name required (max 80 chars)" }, 400);

  let scopes: string[];
  const requested = Array.isArray(b.scopes) ? (b.scopes as unknown[]).map(String) : null;
  if (!requested || requested.includes("*")) {
    scopes = ["*"];
  } else {
    scopes = requested.filter((s) => (API_SCOPES as readonly string[]).includes(s));
    if (!scopes.length) return c.json({ error: "no valid scopes; omit for full access or pick from the scope list" }, 400);
  }

  const { token, prefix } = generateApiKey();
  const id = crypto.randomUUID();
  await db(c)
    .insert(schema.apiKeys)
    .values({ id, userEmail: email, name, tokenHash: await sha256hex(token), prefix, scopes: JSON.stringify(scopes) });
  // The full token is shown exactly once, here.
  return c.json({ id, name, prefix, scopes, token });
});

app.delete("/api/keys/:id", async (c) => {
  const email = c.get("email");
  const id = c.req.param("id");
  const deleted = await db(c)
    .delete(schema.apiKeys)
    .where(and(eq(schema.apiKeys.id, id), eq(schema.apiKeys.userEmail, email)))
    .returning({ id: schema.apiKeys.id });
  if (!deleted.length) return c.json({ error: "not found" }, 404);
  return c.json({ ok: true });
});

// ---- Billing (dormant: skcal is free) ---------------------------------------
// The account's live subscription from before skcal went free, if it still has
// one (all null otherwise). It gates nothing. The apps read it to offer
// "Billing" to those subscribers, so they can manage or cancel the plan with
// whichever store bills them.
app.get("/api/billing", async (c) => {
  const rows = await billingRows(c, c.get("email"));
  const row = rows.find((r) => billingRowActive(r));
  return c.json({
    source: row?.source ?? null,
    status: row?.status ?? null,
    periodEnd: row?.currentPeriodEnd?.getTime() ?? null,
  });
});

// Stripe Billing Portal (manage / cancel the subscription).
app.post("/api/billing/portal", async (c) => {
  const email = c.get("email");
  if (!c.env.STRIPE_SECRET_KEY) return c.json({ error: "billing not configured" }, 503);
  const row = await stripeBillingRow(c, email);
  if (!row?.stripeCustomerId) return c.json({ error: "no billing account yet" }, 400);
  const origin = new URL(c.req.url).origin;
  try {
    const session = await stripeApi(c.env, "billing_portal/sessions", {
      customer: row.stripeCustomerId,
      return_url: origin,
    });
    return c.json({ url: session.url });
  } catch (e) {
    return c.json({ error: "portal failed", detail: String(e) }, 502);
  }
});

// ---- Account deletion ---------------------------------------------------------
// Self-serve deletion (App Store guideline 5.1.1(v), Google Play's account
// deletion requirement). One helper erases everything the account owns, and
// both DELETE /api/account and the admin phone-reset wipe go through it.
//
// Order matters. Outside systems go first (Stripe billing, the Photon iMessage
// registration), then R2 objects, then every D1 row in one atomic batch. A
// failure at any step throws before the D1 rows go, so the account is still
// there and the delete can simply be retried; nothing is left half-billed.

/** Delete every R2 object under `prefix`, re-listing from the start until none remain. */
async function deleteR2Prefix(bucket: R2Bucket, prefix: string): Promise<number> {
  let deleted = 0;
  for (;;) {
    const page = await bucket.list({ prefix, limit: 1000 });
    if (!page.objects.length) return deleted;
    await bucket.delete(page.objects.map((o) => o.key));
    deleted += page.objects.length;
  }
}

/** Remove one Photon (iMessage) registration by its Photon user id. */
async function photonDeleteUser(env: Bindings, id: string): Promise<Response> {
  return fetch(`https://app.photon.codes/api/projects/${env.PHOTON_PROJECT_ID}/spectrum/users/${id}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${env.PHOTON_ACCESS_TOKEN}` },
  });
}

class AccountDeletionError extends Error {
  constructor(
    message: string,
    readonly status: 502 | 503,
  ) {
    super(message);
  }
}

/**
 * Permanently erase one account: its Stripe customer (which cancels any live
 * subscription), its Photon registrations, its R2 photos and avatar, and every
 * row it owns in D1, ending with the user, sessions, and sign-in accounts.
 * Throws AccountDeletionError, leaving D1 untouched, when an outside system
 * can't be cleaned up.
 */
async function deleteAccount(c: EnvCtx, email: string): Promise<void> {
  const [authUserRows, linked, stripeRows, meals, progress] = await Promise.all([
    db(c).select().from(schema.user).where(eq(schema.user.email, email)).limit(1),
    db(c).select().from(schema.linkedChannels).where(eq(schema.linkedChannels.userEmail, email)),
    db(c)
      .select()
      .from(schema.billing)
      .where(and(eq(schema.billing.userEmail, email), eq(schema.billing.source, "stripe")))
      .limit(1),
    db(c).select({ photoKeys: schema.meals.photoKeys }).from(schema.meals).where(eq(schema.meals.userEmail, email)),
    db(c).select({ r2Key: schema.photos.r2Key }).from(schema.photos).where(eq(schema.photos.userEmail, email)),
  ]);
  const authUser = authUserRows[0];
  const phones = [
    ...new Set([
      ...linked.filter((ch) => ch.kind === "phone").map((ch) => ch.value),
      ...(authUser?.phoneNumber ? [authUser.phoneNumber] : []),
    ]),
  ];

  // 1. Stripe. Deleting the customer immediately cancels every subscription on
  // it, so a deleted account can never be billed again. An already-deleted
  // customer is the state we want, so Stripe's resource_missing counts as done.
  const stripeRow = stripeRows[0];
  if (stripeRow?.stripeCustomerId) {
    if (!c.env.STRIPE_SECRET_KEY) {
      throw new AccountDeletionError("billing is not configured, so the Stripe customer can't be removed", 503);
    }
    try {
      await stripeApi(c.env, `customers/${stripeRow.stripeCustomerId}`, undefined, "DELETE");
    } catch (e) {
      if (!(e instanceof StripeApiError && e.code === "resource_missing")) {
        throw new AccountDeletionError(`could not cancel billing: ${e instanceof Error ? e.message : String(e)}`, 502);
      }
    }
  }
  // Apple subscriptions can't be cancelled server-side; the user cancels them in
  // their Apple ID settings, which the iOS app says before confirming. Their
  // billing row goes with the rest below, and later App Store notifications for
  // it are ignored as an unknown subscription.

  // 2. Photon registrations for every number on the account, so the iMessage
  // line stops treating the number as an existing user.
  if (phones.length) {
    const registrations = (await photonUsers(c.env)).filter((pu) => phones.includes(pu.phoneNumber));
    for (const pu of registrations) {
      const res = await photonDeleteUser(c.env, pu.id);
      if (!res.ok) throw new AccountDeletionError(`could not remove the iMessage registration (${res.status})`, 502);
    }
  }

  // 3. R2. Meal, chat, and progress photos all live under `${email}/`. Keys
  // recorded in D1 are deleted explicitly as well, so a key written under any
  // other prefix still goes. Avatars live under `avatars/<id>`; the current one
  // is whatever user.image points at.
  const recordedKeys = [
    ...meals.flatMap((m) => (m.photoKeys ? (JSON.parse(m.photoKeys) as string[]) : [])),
    ...progress.map((p) => p.r2Key),
  ];
  const avatarId = authUser?.image?.match(AVATAR_IMAGE_PATH)?.[1];
  if (avatarId) recordedKeys.push(`avatars/${avatarId}`);
  const r2Deletes: Promise<unknown>[] = [deleteR2Prefix(c.env.PHOTOS, `${email}/`)];
  for (let i = 0; i < recordedKeys.length; i += 1000) {
    r2Deletes.push(c.env.PHOTOS.delete(recordedKeys.slice(i, i + 1000)));
  }
  await Promise.all(r2Deletes);

  // 4. Every D1 row the account owns, in one atomic batch. coach_messages is
  // deleted by subquery on the owner rather than inArray(conversationIds),
  // which would exceed D1's 100 bound-parameter cap for a long chat history.
  const d = db(c);
  await d.batch([
    d.delete(schema.coachMessages).where(
      sql`${schema.coachMessages.conversationId} IN (SELECT ${schema.coachConversations.id} FROM ${schema.coachConversations} WHERE ${schema.coachConversations.userEmail} = ${email})`,
    ),
    d.delete(schema.coachConversations).where(eq(schema.coachConversations.userEmail, email)),
    d.delete(schema.weightReadings).where(eq(schema.weightReadings.userEmail, email)),
    d.delete(schema.measurements).where(eq(schema.measurements.userEmail, email)),
    d.delete(schema.photos).where(eq(schema.photos.userEmail, email)),
    d.delete(schema.targets).where(eq(schema.targets.userEmail, email)),
    d.delete(schema.userSettings).where(eq(schema.userSettings.userEmail, email)),
    d.delete(schema.nutritionDays).where(eq(schema.nutritionDays.userEmail, email)),
    d.delete(schema.nutritionItems).where(eq(schema.nutritionItems.userEmail, email)),
    d.delete(schema.meals).where(eq(schema.meals.userEmail, email)),
    d.delete(schema.workouts).where(eq(schema.workouts.userEmail, email)),
    d.delete(schema.agentMemories).where(eq(schema.agentMemories.userEmail, email)),
    d.delete(schema.reminders).where(eq(schema.reminders.userEmail, email)),
    d.delete(schema.apiKeys).where(eq(schema.apiKeys.userEmail, email)),
    d.delete(schema.ingestTokens).where(eq(schema.ingestTokens.userEmail, email)),
    d.delete(schema.billing).where(eq(schema.billing.userEmail, email)),
    d.delete(schema.agentThreads).where(inArray(schema.agentThreads.phone, phones)),
    d.delete(schema.textMeRequests).where(inArray(schema.textMeRequests.phone, phones)),
    d.delete(schema.linkedChannels).where(eq(schema.linkedChannels.userEmail, email)),
    d.delete(schema.verification).where(inArray(schema.verification.identifier, [email, ...phones])),
    ...(authUser
      ? [
          d.delete(schema.oauthAccessToken).where(eq(schema.oauthAccessToken.userId, authUser.id)),
          d.delete(schema.oauthConsent).where(eq(schema.oauthConsent.userId, authUser.id)),
          d.delete(schema.oauthApplication).where(eq(schema.oauthApplication.userId, authUser.id)),
          d.delete(schema.session).where(eq(schema.session.userId, authUser.id)),
          d.delete(schema.account).where(eq(schema.account.userId, authUser.id)),
          d.delete(schema.user).where(eq(schema.user.id, authUser.id)),
        ]
      : []),
  ]);
}

/**
 * @openapi
 * /api/account:
 *   delete:
 *     tags: [Account]
 *     summary: Delete the caller's account
 *     description: >-
 *       Permanently deletes the signed-in account and everything it owns: weigh-ins, measurements, meals, food
 *       items, photos, workouts, targets, agent conversations and memories, reminders, API keys, linked phone
 *       numbers, sessions, and the sign-in itself. A Stripe subscription is cancelled. An App Store subscription
 *       has to be cancelled in the Apple ID settings. Requires a signed-in session; API keys and the messaging
 *       agent cannot call it. This cannot be undone.
 *     operationId: deleteAccount
 *     responses:
 *       '200':
 *         description: The account and all of its data were deleted.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Ok'
 *       '401':
 *         description: No signed-in session.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '403':
 *         description: Called with an API key or by the messaging agent, which cannot delete accounts.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '502':
 *         description: Stripe or the iMessage provider refused the cleanup. The account's data was not deleted; retry.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '503':
 *         description: The account has a Stripe customer but billing is not configured. The account's data was not deleted.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
app.delete("/api/account", async (c) => {
  try {
    await deleteAccount(c, c.get("email"));
  } catch (e) {
    if (e instanceof AccountDeletionError) return c.json({ error: e.message }, e.status);
    throw e;
  }
  return c.json({ ok: true });
});

// ---- Admin: onboarding test tooling -----------------------------------------
// Inspect and fully reset a phone number across every system that knows it
// (Photon registration, linked channels, phone-auth user, onboarding queue),
// optionally wiping a temp phone-signup account's data. Admins only.
const ADMIN_EMAILS = new Set(["me@skeptrune.com", "nick.k@skeptrune.com", "dev@local"]);

async function photonUsers(env: Bindings): Promise<{ id: string; phoneNumber: string; assignedPhoneNumber?: string }[]> {
  if (!env.PHOTON_PROJECT_ID || !env.PHOTON_ACCESS_TOKEN) return [];
  const res = await fetch(`https://app.photon.codes/api/projects/${env.PHOTON_PROJECT_ID}/spectrum/users`, {
    headers: { authorization: `Bearer ${env.PHOTON_ACCESS_TOKEN}` },
  });
  if (!res.ok) throw new Error(`photon list → ${res.status}`);
  const body = (await res.json()) as { users?: { id: string; phoneNumber: string; assignedPhoneNumber?: string }[] };
  return body.users ?? [];
}

app.get("/api/admin/phone", async (c) => {
  if (!ADMIN_EMAILS.has(c.get("email"))) return c.json({ error: "admin only" }, 403);
  const phone = normalizePhone(c.req.query("number") ?? "");
  if (!phone) return c.json({ error: "invalid phone" }, 400);
  const photonPromise = (async () => {
    try {
      return { photon: (await photonUsers(c.env)).find((u) => u.phoneNumber === phone) ?? null, photonError: null as string | null };
    } catch (e) {
      return { photon: null as { id: string; assignedPhoneNumber?: string } | null, photonError: String(e) };
    }
  })();
  const [channelRows, phoneUserRows, textMeCountRow, threadRows, photonResult] = await Promise.all([
    db(c)
      .select()
      .from(schema.linkedChannels)
      .where(and(eq(schema.linkedChannels.kind, "phone"), eq(schema.linkedChannels.value, phone)))
      .limit(1),
    db(c).select().from(schema.user).where(eq(schema.user.phoneNumber, phone)).limit(1),
    c.env.DB.prepare("SELECT count(*) AS n FROM text_me_requests WHERE phone = ?1")
      .bind(phone)
      .first<{ n: number }>(),
    db(c)
      .select({ messages: schema.agentThreads.messages })
      .from(schema.agentThreads)
      .where(eq(schema.agentThreads.phone, phone))
      .limit(1),
    photonPromise,
  ]);
  const channel = channelRows[0];
  const phoneUser = phoneUserRows[0];
  const threadRow = threadRows[0];
  const { photon, photonError } = photonResult;
  const pendingTextMe = Number(textMeCountRow?.n ?? 0);
  let threadMessages = 0;
  if (threadRow) {
    try {
      threadMessages = (JSON.parse(threadRow.messages) as unknown[]).length;
    } catch {
      /* corrupt blob still counts as an existing thread */
    }
  }
  const accountEmail = channel?.userEmail ?? phoneUser?.email ?? null;
  let counts: Record<string, number> | null = null;
  if (accountEmail) {
    const countFor = async (table: string) => {
      const r = await c.env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE user_email = ?1`)
        .bind(accountEmail)
        .first<{ n: number }>();
      return Number(r?.n ?? 0);
    };
    const [weights, meals, workouts, measurements, memories] = await Promise.all([
      countFor("weight_readings"),
      countFor("meals"),
      countFor("workouts"),
      countFor("measurements"),
      countFor("agent_memories"),
    ]);
    counts = { weights, meals, workouts, measurements, memories };
  }
  return c.json({
    phone,
    linkedChannel: channel ? { userEmail: channel.userEmail, verified: !!channel.verifiedAt } : null,
    authUser: phoneUser ? { email: phoneUser.email, name: phoneUser.name, tempAccount: phoneUser.email.endsWith("@phone.skcal.fit") } : null,
    photon: photon ? { id: photon.id, assignedNumber: photon.assignedPhoneNumber ?? null } : null,
    photonError,
    pendingTextMe,
    thread: { exists: !!threadRow, messageCount: threadMessages },
    accountEmail,
    counts,
  });
});

app.get("/api/admin/users", async (c) => {
  if (!ADMIN_EMAILS.has(c.get("email"))) return c.json({ error: "admin only" }, 403);
  const users = await db(c).select().from(schema.user).orderBy(desc(schema.user.createdAt)).limit(100);
  const channels = await db(c).select().from(schema.linkedChannels);
  const queue = await db(c)
    .select()
    .from(schema.textMeRequests)
    .orderBy(desc(schema.textMeRequests.createdAt))
    .limit(20);
  // Numbers Photon knows (texted the line / were registered) that never became
  // a skcal account — the interesting set when testing onboarding.
  let photonOnly: { phone: string; assignedNumber: string | null }[] = [];
  let photonError: string | null = null;
  try {
    const known = new Set<string>([
      ...users.map((u) => u.phoneNumber).filter((p2): p2 is string => !!p2),
      ...channels.map((ch) => ch.value),
    ]);
    photonOnly = (await photonUsers(c.env))
      .filter((pu) => !known.has(pu.phoneNumber))
      .map((pu) => ({ phone: pu.phoneNumber, assignedNumber: pu.assignedPhoneNumber ?? null }));
  } catch (e) {
    photonError = String(e);
  }
  return c.json({
    users: users.map((u) => ({
      email: u.email,
      name: u.name,
      phone: u.phoneNumber,
      temp: u.email.endsWith("@phone.skcal.fit"),
      createdAt: u.createdAt.getTime(),
      channels: channels.filter((ch) => ch.userEmail === u.email).map((ch) => ch.value),
    })),
    photonOnly,
    photonError,
    queue: queue.map((q) => ({ phone: q.phone, status: q.status, createdAt: q.createdAt.getTime() })),
  });
});

app.post("/api/admin/phone/reset", async (c) => {
  if (!ADMIN_EMAILS.has(c.get("email"))) return c.json({ error: "admin only" }, 403);
  const b = await c.req.json<{ phone?: string; wipeAccount?: boolean; confirmPhone?: string }>();
  const phone = normalizePhone(b.phone ?? "");
  if (!phone) return c.json({ error: "invalid phone" }, 400);
  // Wiping is never implicit: it must be re-stated by echoing the exact
  // normalized phone number back in confirmPhone.
  if (b.wipeAccount && b.confirmPhone !== phone) {
    return c.json({ error: "wipe requires confirmPhone" }, 400);
  }
  const report: string[] = [];

  // 1. Photon registration — removing it releases the pool-number mapping.
  // A number can be registered more than once (e.g. a mapping left over from
  // the shared-pool era next to the dedicated-line one), so delete them ALL:
  // a survivor keeps routing the sender like an existing user.
  try {
    const pus = (await photonUsers(c.env)).filter((u) => u.phoneNumber === phone);
    if (pus.length && c.env.PHOTON_PROJECT_ID && c.env.PHOTON_ACCESS_TOKEN) {
      for (const pu of pus) {
        const res = await photonDeleteUser(c.env, pu.id);
        report.push(
          res.ok
            ? `photon: registration removed (${pu.assignedPhoneNumber ?? "no line"})`
            : `photon: delete failed (${res.status})`,
        );
      }
    } else {
      report.push("photon: not registered");
    }
  } catch (e) {
    report.push(`photon: ${String(e)}`);
  }

  // 2. Onboarding queue rows.
  await db(c).delete(schema.textMeRequests).where(eq(schema.textMeRequests.phone, phone));
  report.push("onboarding queue: cleared");

  // 2b. Agent conversation history — always, so a reset number greets fresh.
  const thread = (
    await db(c)
      .select({ id: schema.agentThreads.id })
      .from(schema.agentThreads)
      .where(eq(schema.agentThreads.phone, phone))
      .limit(1)
  )[0];
  if (thread) {
    await db(c).delete(schema.agentThreads).where(eq(schema.agentThreads.phone, phone));
    report.push("conversation history: cleared");
  } else {
    report.push("conversation history: none");
  }

  // 3. Linked channel.
  const channel = (
    await db(c)
      .select()
      .from(schema.linkedChannels)
      .where(and(eq(schema.linkedChannels.kind, "phone"), eq(schema.linkedChannels.value, phone)))
      .limit(1)
  )[0];
  if (channel) {
    await db(c).delete(schema.linkedChannels).where(eq(schema.linkedChannels.id, channel.id));
    report.push(`linked channel: removed (was → ${channel.userEmail})`);
  } else {
    report.push("linked channel: none");
  }

  // 4. Phone-auth user: detach the number.
  const phoneUser = (
    await db(c).select().from(schema.user).where(eq(schema.user.phoneNumber, phone)).limit(1)
  )[0];
  if (phoneUser) {
    await db(c)
      .update(schema.user)
      .set({ phoneNumber: null, phoneNumberVerified: null })
      .where(eq(schema.user.id, phoneUser.id));
    report.push(`auth: phone detached from ${phoneUser.email}`);
  } else {
    report.push("auth: no user had this number");
  }

  // 5. Optional account wipe — temp phone-signup accounts only, never admins.
  const accountEmail = channel?.userEmail ?? phoneUser?.email ?? null;
  if (b.wipeAccount && accountEmail) {
    if (ADMIN_EMAILS.has(accountEmail)) {
      report.push("wipe: refused (admin account)");
    } else if (!accountEmail.endsWith("@phone.skcal.fit")) {
      report.push("wipe: refused (not a temp phone account)");
    } else {
      try {
        await deleteAccount(c, accountEmail);
        report.push(`wipe: ${accountEmail} deleted (billing, data, photos, conversation history, sessions, account)`);
      } catch (e) {
        if (!(e instanceof AccountDeletionError)) throw e;
        report.push(`wipe: failed, account data kept (${e.message})`);
      }
    }
  }

  return c.json({ ok: true, phone, report });
});

// ---- "Text to get started" onboarding queue --------------------------------
// Public form endpoint (CORS'd for the landing site) + service-token-polled
// queue the iMessage agent drains to send the first message.
const TEXTME_CORS: Record<string, string> = {
  "access-control-allow-origin": "https://skcal.fit",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  vary: "origin",
};
function textMeCors(origin: string | undefined): Record<string, string> {
  const allowed = new Set(["https://skcal.fit", "https://www.skcal.fit", "http://localhost:4321"]);
  return origin && allowed.has(origin) ? { ...TEXTME_CORS, "access-control-allow-origin": origin } : TEXTME_CORS;
}

app.options("/api/onboard/text-me", (c) => new Response(null, { status: 204, headers: textMeCors(c.req.header("origin")) }));

app.post("/api/onboard/text-me", async (c) => {
  const headers = textMeCors(c.req.header("origin"));
  const b = await c.req.json<{ phone?: string }>().catch(() => ({ phone: "" }));
  const phone = normalizePhone(b.phone ?? "");
  if (!phone) return c.json({ error: "enter a valid phone number" }, 400, headers);
  // Register the visitor as a Spectrum user; Photon assigns them a personal
  // line from the shared pool. The POST upserts by phone number, so repeat
  // submissions return the same assigned number.
  if (!c.env.PHOTON_PROJECT_ID || !c.env.PHOTON_ACCESS_TOKEN) {
    return c.json({ error: "texting is not configured — sign up in the browser instead" }, 503, headers);
  }
  const res = await fetch(
    `https://app.photon.codes/api/projects/${c.env.PHOTON_PROJECT_ID}/spectrum/users`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${c.env.PHOTON_ACCESS_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        firstName: "skcal",
        lastName: "user",
        email: `${phone.replace("+", "")}@textme.skcal.fit`,
        phoneNumber: phone,
        sendInvite: false,
      }),
    },
  );
  if (!res.ok) {
    console.error("photon user registration failed", res.status, await res.text().catch(() => ""));
    return c.json({ error: "couldn't set up your line — try again, or sign up in the browser" }, 502, headers);
  }
  const body = (await res.json()) as { user?: { assignedPhoneNumber?: string } };
  const number = body.user?.assignedPhoneNumber;
  if (!number) {
    return c.json({ error: "couldn't set up your line — try again, or sign up in the browser" }, 502, headers);
  }
  // Record the request so the agent daemon can greet users who are already
  // opted in (numbers that have texted the line before).
  const recent = await db(c)
    .select()
    .from(schema.textMeRequests)
    .where(eq(schema.textMeRequests.phone, phone))
    .orderBy(desc(schema.textMeRequests.createdAt))
    .limit(1);
  if (!recent[0] || Date.now() - recent[0].createdAt.getTime() > 10 * 60_000) {
    await db(c).insert(schema.textMeRequests).values({ id: crypto.randomUUID(), phone });
  }
  return c.json({ ok: true, number }, 200, headers);
});

// Agent daemon: create an account for a number that texted in (they proved
// ownership by sending from it). Idempotent — an already-linked number returns
// its account. Optionally records starting weight (lb) and height (in).
app.post("/api/onboard/signup", async (c) => {
  if (!c.env.AGENT_SERVICE_TOKEN || c.req.header("authorization") !== `Bearer ${c.env.AGENT_SERVICE_TOKEN}`) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const b = await c.req.json<{ phone?: string; weightLb?: number; heightIn?: number; sex?: string }>();
  const phone = normalizePhone(b.phone ?? "");
  if (!phone) return c.json({ error: "invalid phone" }, 400);

  const d = db(c);
  const existing = (
    await d
      .select()
      .from(schema.linkedChannels)
      .where(and(eq(schema.linkedChannels.kind, "phone"), eq(schema.linkedChannels.value, phone)))
      .limit(1)
  )[0];
  const writes: BatchItem<"sqlite">[] = [];
  let email: string;
  let created = false;
  const now = new Date();
  if (existing?.verifiedAt) {
    email = existing.userEmail;
  } else {
    email = `${phone.replace(/\D/g, "")}@phone.skcal.fit`;
    const userRow = (await d.select().from(schema.user).where(eq(schema.user.email, email)).limit(1))[0];
    if (!userRow) {
      writes.push(
        d.insert(schema.user).values({
          id: crypto.randomUUID(),
          name: phone,
          email,
          emailVerified: false,
          phoneNumber: phone,
          phoneNumberVerified: true,
        }),
      );
      created = true;
    }
    if (existing) {
      writes.push(
        d
          .update(schema.linkedChannels)
          .set({ userEmail: email, verifiedAt: now })
          .where(eq(schema.linkedChannels.id, existing.id)),
      );
    } else {
      writes.push(
        d.insert(schema.linkedChannels).values({
          id: crypto.randomUUID(),
          userEmail: email,
          kind: "phone",
          value: phone,
          verifiedAt: now,
        }),
      );
    }
  }

  const targetFields: Partial<typeof schema.targets.$inferInsert> = {};
  const weightLb = Number(b.weightLb);
  if (weightLb >= 30 && weightLb <= 700) {
    writes.push(
      d.insert(schema.weightReadings).values({ userEmail: email, weightKg: lbToKg(weightLb), source: "manual", note: "starting weight (onboarding)" }),
    );
    targetFields.startWeightKg = lbToKg(weightLb);
    targetFields.startDate = now;
  }
  const heightIn = Number(b.heightIn);
  if (heightIn >= 36 && heightIn <= 96) targetFields.heightCm = inToCm(heightIn);
  if (b.sex === "male" || b.sex === "female" || b.sex === "other") targetFields.sex = b.sex;
  if (Object.keys(targetFields).length) {
    writes.push(
      d
        .insert(schema.targets)
        .values({ userEmail: email, ...targetFields })
        .onConflictDoUpdate({ target: schema.targets.userEmail, set: targetFields }),
    );
  }
  if (writes.length) await d.batch(writes as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  return c.json({ ok: true, email, created });
});

// Agent daemon: transcribe an iMessage voice note (Workers AI Whisper).
app.post("/api/onboard/transcribe", async (c) => {
  if (!c.env.AGENT_SERVICE_TOKEN || c.req.header("authorization") !== `Bearer ${c.env.AGENT_SERVICE_TOKEN}`) {
    return c.json({ error: "unauthorized" }, 401);
  }
  if (!c.env.AI) return c.json({ error: "transcription not configured" }, 503);
  const buf = await c.req.arrayBuffer();
  if (!buf.byteLength) return c.json({ error: "no audio" }, 400);
  if (buf.byteLength > 24_000_000) return c.json({ error: "audio too large" }, 400);
  try {
    const out = (await c.env.AI.run("@cf/openai/whisper", { audio: [...new Uint8Array(buf)] })) as { text?: string };
    return c.json({ text: (out.text ?? "").trim() });
  } catch (e) {
    return c.json({ error: "transcription failed", detail: String(e) }, 502);
  }
});

// Agent daemon: set the account's display name (e.g. from a shared contact
// card or the user introducing themselves during onboarding).
app.post("/api/onboard/name", async (c) => {
  if (!c.env.AGENT_SERVICE_TOKEN || c.req.header("authorization") !== `Bearer ${c.env.AGENT_SERVICE_TOKEN}`) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const b = await c.req.json<{ phone?: string; name?: string }>();
  const phone = normalizePhone(b.phone ?? "");
  const name = (b.name ?? "").trim().slice(0, 80);
  if (!phone || !name) return c.json({ error: "phone and name required" }, 400);
  const chan = (
    await db(c)
      .select()
      .from(schema.linkedChannels)
      .where(and(eq(schema.linkedChannels.kind, "phone"), eq(schema.linkedChannels.value, phone)))
      .limit(1)
  )[0];
  if (!chan?.verifiedAt) return c.json({ error: "not linked", code: "unlinked" }, 404);
  await db(c).update(schema.user).set({ name }).where(eq(schema.user.email, chan.userEmail));
  return c.json({ ok: true, name });
});

// Agent daemon: record the user's goal during onboarding — target weight and
// (optionally) computed daily targets; free-text goals become a memory both
// agents honor.
app.post("/api/onboard/goal", async (c) => {
  if (!c.env.AGENT_SERVICE_TOKEN || c.req.header("authorization") !== `Bearer ${c.env.AGENT_SERVICE_TOKEN}`) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const b = await c.req.json<{
    phone?: string;
    goalWeightLb?: number;
    dailyKcal?: number;
    proteinG?: number;
    note?: string;
    activity?: string;
  }>();
  const phone = normalizePhone(b.phone ?? "");
  if (!phone) return c.json({ error: "invalid phone" }, 400);
  const chan = (
    await db(c)
      .select()
      .from(schema.linkedChannels)
      .where(and(eq(schema.linkedChannels.kind, "phone"), eq(schema.linkedChannels.value, phone)))
      .limit(1)
  )[0];
  if (!chan?.verifiedAt) return c.json({ error: "not linked", code: "unlinked" }, 404);
  const email = chan.userEmail;

  const set: Record<string, unknown> = {};
  const goalLb = Number(b.goalWeightLb);
  if (goalLb >= 30 && goalLb <= 700) set.goalWeightKg = lbToKg(goalLb);
  const kcal = Number(b.dailyKcal);
  if (kcal >= 800 && kcal <= 6000) set.dailyKcalTarget = Math.round(kcal);
  const protein = Number(b.proteinG);
  if (protein >= 30 && protein <= 400) set.proteinTargetG = Math.round(protein);
  // The iMessage interview is this account's onboarding: the apps skip theirs.
  const d = db(c);
  const now = new Date();
  const writes: BatchItem<"sqlite">[] = [];
  const settingsSet = { onboardedAt: now, updatedAt: now };
  writes.push(
    d
      .insert(schema.userSettings)
      .values({ userEmail: email, ...settingsSet })
      .onConflictDoUpdate({ target: schema.userSettings.userEmail, set: settingsSet }),
  );
  if (Object.keys(set).length) {
    writes.push(
      d
        .insert(schema.targets)
        .values({ userEmail: email, ...set })
        .onConflictDoUpdate({ target: schema.targets.userEmail, set }),
    );
  }
  const note = typeof b.note === "string" ? b.note.trim().slice(0, 500) : "";
  if (note) {
    writes.push(d.insert(schema.agentMemories).values({ id: crypto.randomUUID(), userEmail: email, content: `Goal: ${note}` }));
  }
  const activity = typeof b.activity === "string" ? b.activity.trim().slice(0, 200) : "";
  if (activity) {
    writes.push(
      d
        .delete(schema.agentMemories)
        .where(and(eq(schema.agentMemories.userEmail, email), like(schema.agentMemories.content, "Activity level%"))),
      d
        .insert(schema.agentMemories)
        .values({ id: crypto.randomUUID(), userEmail: email, content: `Activity level: ${activity}` }),
    );
  }
  await d.batch(writes as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  return c.json({ ok: true, email, applied: Object.keys(set), notedGoal: !!note, notedActivity: !!activity });
});

// Agent daemon: store a progress photo sent during onboarding (current
// physique or goal/inspiration shot).
app.post("/api/onboard/photo", async (c) => {
  if (!c.env.AGENT_SERVICE_TOKEN || c.req.header("authorization") !== `Bearer ${c.env.AGENT_SERVICE_TOKEN}`) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const phone = normalizePhone(c.req.query("phone") ?? "");
  if (!phone) return c.json({ error: "invalid phone" }, 400);
  const kind = c.req.query("kind") === "goal" ? "goal" : "current";
  const chan = (
    await db(c)
      .select()
      .from(schema.linkedChannels)
      .where(and(eq(schema.linkedChannels.kind, "phone"), eq(schema.linkedChannels.value, phone)))
      .limit(1)
  )[0];
  if (!chan?.verifiedAt) return c.json({ error: "not linked", code: "unlinked" }, 404);
  const email = chan.userEmail;

  const form = await c.req.formData();
  const fileRaw = form.get("photo");
  type UploadFile = { type: string; arrayBuffer: () => Promise<ArrayBuffer> };
  const isFile = (f: unknown): f is UploadFile =>
    typeof f === "object" && f !== null && typeof (f as UploadFile).arrayBuffer === "function";
  if (!isFile(fileRaw)) return c.json({ error: "no photo uploaded" }, 400);
  const mt = fileRaw.type || "image/jpeg";
  if (!/^image\/(jpeg|png|webp|gif)$/.test(mt)) return c.json({ error: `unsupported image type ${mt}` }, 400);
  const buf = await fileRaw.arrayBuffer();
  if (buf.byteLength > 8_000_000) return c.json({ error: "image too large (max 8MB)" }, 400);

  const r2Key = `${email}/progress/${crypto.randomUUID()}`;
  await c.env.PHOTOS.put(r2Key, buf, { httpMetadata: { contentType: mt } });
  await db(c).insert(schema.photos).values({ userEmail: email, r2Key, notes: `${kind} photo (onboarding)` });
  return c.json({ ok: true, kind });
});

// ---- Agent conversation threads ---------------------------------------------
// Durable per-phone iMessage history for the agent daemon (service token
// only): the daemon seeds its in-process cache from GET on the first message
// after a restart and writes the pruned history back after every reply.
app.get("/api/agent-thread", async (c) => {
  if (!c.env.AGENT_SERVICE_TOKEN || c.req.header("authorization") !== `Bearer ${c.env.AGENT_SERVICE_TOKEN}`) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const phone = normalizePhone(c.req.query("phone") ?? "");
  if (!phone) return c.json({ error: "invalid phone" }, 400);
  const row = (
    await db(c).select().from(schema.agentThreads).where(eq(schema.agentThreads.phone, phone)).limit(1)
  )[0];
  return c.json({ messages: row ? JSON.parse(row.messages) : [] });
});

app.put("/api/agent-thread", async (c) => {
  if (!c.env.AGENT_SERVICE_TOKEN || c.req.header("authorization") !== `Bearer ${c.env.AGENT_SERVICE_TOKEN}`) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const b = await c.req.json<{ phone?: string; messages?: unknown }>();
  const phone = normalizePhone(b.phone ?? "");
  if (!phone || !Array.isArray(b.messages)) return c.json({ error: "phone and messages[] required" }, 400);
  const blob = JSON.stringify(b.messages);
  // The daemon prunes to ≤ ~200KB before every PUT; anything bigger is a bug.
  if (blob.length > 512_000) return c.json({ error: "messages blob too large" }, 413);
  await db(c)
    .insert(schema.agentThreads)
    .values({ id: crypto.randomUUID(), phone, messages: blob, updatedAt: new Date() })
    .onConflictDoUpdate({ target: schema.agentThreads.phone, set: { messages: blob, updatedAt: new Date() } });
  return c.json({ ok: true });
});

// Agent daemon: list pending sends (service token only).
app.get("/api/onboard/pending", async (c) => {
  if (!c.env.AGENT_SERVICE_TOKEN || c.req.header("authorization") !== `Bearer ${c.env.AGENT_SERVICE_TOKEN}`) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const rows = await db(c)
    .select()
    .from(schema.textMeRequests)
    .where(eq(schema.textMeRequests.status, "pending"))
    .orderBy(asc(schema.textMeRequests.createdAt))
    .limit(20);
  return c.json(rows.map((r) => ({ id: r.id, phone: r.phone, kind: r.kind, message: r.message })));
});

// Agent daemon: mark a request handled.
app.post("/api/onboard/done", async (c) => {
  if (!c.env.AGENT_SERVICE_TOKEN || c.req.header("authorization") !== `Bearer ${c.env.AGENT_SERVICE_TOKEN}`) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const b = await c.req.json<{ id?: string; ok?: boolean }>();
  if (!b.id) return c.json({ error: "id required" }, 400);
  await db(c)
    .update(schema.textMeRequests)
    .set({ status: b.ok === false ? "failed" : "sent" })
    .where(eq(schema.textMeRequests.id, String(b.id)));
  return c.json({ ok: true });
});

// ---- Linked channels (phone numbers for the messaging agent) ---------------
// Verified via Twilio Verify (helper shared with phone sign-in in auth.ts);
// a number maps to exactly one account.

const E164 = /^\+[1-9]\d{6,14}$/;

// Normalize a user-entered phone number to E.164. Strips formatting; numbers
// without a country code are assumed US/Canada (+1). Returns null if invalid.
function normalizePhone(input: string): string | null {
  const s = (input ?? "").replace(/[\s().-]/g, "");
  if (s.startsWith("+")) return E164.test(s) ? s : null;
  const digits = s.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

app.get("/api/channels", async (c) => {
  const email = c.get("email");
  const rows = await db(c)
    .select()
    .from(schema.linkedChannels)
    .where(eq(schema.linkedChannels.userEmail, email))
    .orderBy(desc(schema.linkedChannels.createdAt));
  return c.json(
    rows.map((r) => ({ id: r.id, kind: r.kind, value: r.value, verified: !!r.verifiedAt, createdAt: r.createdAt.getTime() })),
  );
});

// Send an OTP to a phone number the user wants to link.
app.post("/api/channels/phone/start", async (c) => {
  const email = c.get("email");
  if (!c.env.TWILIO_VERIFY_SERVICE_SID) return c.json({ error: "phone verification not configured" }, 503);
  const b = await c.req.json<{ phone?: string }>();
  const phone = normalizePhone(b.phone ?? "");
  if (!phone) return c.json({ error: "enter a valid phone number, e.g. 415 555 0123" }, 400);
  if (!smsAllowed(phone)) return c.json({ error: SMS_ONLY_MESSAGE }, 400);
  // Refuse numbers already verified on another account.
  const existing = (
    await db(c)
      .select()
      .from(schema.linkedChannels)
      .where(and(eq(schema.linkedChannels.kind, "phone"), eq(schema.linkedChannels.value, phone)))
      .limit(1)
  )[0];
  if (existing?.verifiedAt && existing.userEmail !== email) {
    return c.json({ error: "this number is linked to another account" }, 409);
  }
  try {
    await twilioVerify(c.env, "Verifications", { To: phone, Channel: "sms" });
    return c.json({ ok: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/max send attempts/i.test(msg) || /60203|20429/.test(msg)) {
      return c.json({ error: "Too many codes requested for this number — wait about 10 minutes and try again." }, 429);
    }
    return c.json({ error: "could not send code", detail: msg }, 502);
  }
});

// Check the OTP; on success, link (or re-verify) the number to this account.
app.post("/api/channels/phone/verify", async (c) => {
  const email = c.get("email");
  const b = await c.req.json<{ phone?: string; code?: string }>();
  const phone = normalizePhone(b.phone ?? "");
  const code = (b.code ?? "").trim();
  if (!phone || !/^\d{4,10}$/.test(code)) return c.json({ error: "phone and code required" }, 400);
  try {
    const check = await twilioVerify(c.env, "VerificationCheck", { To: phone, Code: code });
    if (check.status !== "approved") return c.json({ error: "incorrect code" }, 400);
  } catch (e) {
    return c.json({ error: "verification failed", detail: String(e) }, 502);
  }
  const existing = (
    await db(c)
      .select()
      .from(schema.linkedChannels)
      .where(and(eq(schema.linkedChannels.kind, "phone"), eq(schema.linkedChannels.value, phone)))
      .limit(1)
  )[0];
  if (existing && existing.userEmail !== email && existing.verifiedAt) {
    return c.json({ error: "this number is linked to another account" }, 409);
  }
  if (existing) {
    await db(c)
      .update(schema.linkedChannels)
      .set({ userEmail: email, verifiedAt: new Date() })
      .where(eq(schema.linkedChannels.id, existing.id));
    return c.json({ id: existing.id, kind: "phone", value: phone, verified: true });
  }
  const id = crypto.randomUUID();
  await db(c).insert(schema.linkedChannels).values({ id, userEmail: email, kind: "phone", value: phone, verifiedAt: new Date() });
  return c.json({ id, kind: "phone", value: phone, verified: true });
});

app.delete("/api/channels/:id", async (c) => {
  const email = c.get("email");
  const id = c.req.param("id");
  const deleted = await db(c)
    .delete(schema.linkedChannels)
    .where(and(eq(schema.linkedChannels.id, id), eq(schema.linkedChannels.userEmail, email)))
    .returning({ id: schema.linkedChannels.id });
  if (!deleted.length) return c.json({ error: "not found" }, 404);
  return c.json({ ok: true });
});

// Stripe webhook: verify the signature, then mirror subscription state into D1.
app.post("/api/stripe/webhook", async (c) => {
  const secret = c.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return c.json({ error: "webhook not configured" }, 503);
  const payload = await c.req.text();
  const sigHeader = c.req.header("stripe-signature") ?? "";
  const parts = Object.fromEntries(sigHeader.split(",").map((kv) => kv.split("=") as [string, string]));
  const t = parts.t;
  const v1s = sigHeader
    .split(",")
    .filter((kv) => kv.startsWith("v1="))
    .map((kv) => kv.slice(3));
  if (!t || !v1s.length) return c.json({ error: "bad signature header" }, 400);
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return c.json({ error: "timestamp out of tolerance" }, 400);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`));
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (!v1s.includes(expected)) return c.json({ error: "signature mismatch" }, 400);

  const event = JSON.parse(payload) as { type: string; data: { object: Record<string, unknown> } };
  const obj = event.data.object;

  if (event.type === "checkout.session.completed") {
    const email = (obj.client_reference_id as string | null)?.toLowerCase();
    if (email) {
      await db(c)
        .insert(schema.billing)
        .values({
          userEmail: email,
          source: "stripe",
          stripeCustomerId: (obj.customer as string) ?? null,
          subscriptionId: (obj.subscription as string) ?? null,
          status: "active",
        })
        .onConflictDoUpdate({
          target: [schema.billing.userEmail, schema.billing.source],
          set: {
            stripeCustomerId: (obj.customer as string) ?? null,
            subscriptionId: (obj.subscription as string) ?? null,
            status: "active",
            updatedAt: new Date(),
          },
        });
      // Tell the iMessage agent to confirm the payment proactively: queue a
      // payment text for each phone linked to this account (daemon polls it).
      const phones = await db(c)
        .select({ value: schema.linkedChannels.value })
        .from(schema.linkedChannels)
        .where(and(eq(schema.linkedChannels.userEmail, email), eq(schema.linkedChannels.kind, "phone")));
      if (phones.length) {
        await db(c)
          .insert(schema.textMeRequests)
          .values(phones.map((ph) => ({ id: crypto.randomUUID(), phone: ph.value, kind: "payment" as const })));
      }
    }
  } else if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
    const subId = obj.id as string;
    const customerId = obj.customer as string;
    const status = event.type === "customer.subscription.deleted" ? "canceled" : ((obj.status as string) ?? null);
    // current_period_end moved onto subscription items in newer API versions.
    const items = obj.items as { data?: { current_period_end?: number }[] } | undefined;
    const periodEndSec = (obj.current_period_end as number | undefined) ?? items?.data?.[0]?.current_period_end;
    const periodEnd = periodEndSec ? new Date(periodEndSec * 1000) : null;
    const metaEmail = (obj.metadata as { user_email?: string } | undefined)?.user_email?.toLowerCase();

    // Scoped to source='stripe' so an Apple row (whose subscriptionId is an
    // originalTransactionId) can never be picked up by a Stripe lookup.
    const bySub = await db(c)
      .select()
      .from(schema.billing)
      .where(and(eq(schema.billing.source, "stripe"), eq(schema.billing.subscriptionId, subId)))
      .limit(1);
    const byCust = bySub.length
      ? bySub
      : await db(c)
          .select()
          .from(schema.billing)
          .where(and(eq(schema.billing.source, "stripe"), eq(schema.billing.stripeCustomerId, customerId)))
          .limit(1);
    const email = bySub[0]?.userEmail ?? byCust[0]?.userEmail ?? metaEmail;
    // With no billing row, the metadata email is only trusted while that account
    // exists. Deleting an account deletes its Stripe customer, and the
    // customer.subscription.deleted event that follows must not recreate a
    // billing row for the erased email.
    const known =
      bySub.length > 0 ||
      byCust.length > 0 ||
      (!!email &&
        (await db(c).select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, email)).limit(1))
          .length > 0);
    if (email && known) {
      await db(c)
        .insert(schema.billing)
        .values({
          userEmail: email,
          source: "stripe",
          stripeCustomerId: customerId,
          subscriptionId: subId,
          status,
          currentPeriodEnd: periodEnd,
        })
        .onConflictDoUpdate({
          target: [schema.billing.userEmail, schema.billing.source],
          set: { stripeCustomerId: customerId, subscriptionId: subId, status, currentPeriodEnd: periodEnd, updatedAt: new Date() },
        });
    }
  }

  return c.json({ received: true });
});

// ---- Apple in-app purchase (StoreKit 2) -------------------------------------
// The iOS app runs the StoreKit purchase; these routes are what actually grants
// access. The governing rule is that the client payload is never believed: the
// app sends a transaction id, and the Worker re-fetches that transaction from
// Apple's App Store Server API before writing anything to `billing`.

/** Apple transaction ids are decimal, currently 16 digits; allow some headroom. */
const APPLE_TXN_ID = /^[0-9]{1,20}$/;

/**
 * A stable UUID bound to the account, derived from BETTER_AUTH_SECRET so it
 * needs no storage. The app passes it to StoreKit as `appAccountToken` at
 * purchase time and Apple echoes it back on every transaction, which is how we
 * prove a transaction belongs to the account claiming it. Without this, someone
 * could enumerate transaction ids (they are not random) and claim a stranger's
 * subscription.
 */
async function appleAccountToken(env: Bindings, email: string): Promise<string> {
  const secret = env.BETTER_AUTH_SECRET ?? "";
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`apple-iap:${email.toLowerCase()}`)),
  );
  const b = mac.slice(0, 16);
  b[6] = (b[6] & 0x0f) | 0x40; // UUID version nibble
  b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function upsertAppleBilling(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  email: string,
  originalTransactionId: string,
  state: { status: string; currentPeriodEnd: number | null },
): Promise<void> {
  const currentPeriodEnd = state.currentPeriodEnd != null ? new Date(state.currentPeriodEnd) : null;
  await db(c)
    .insert(schema.billing)
    .values({
      userEmail: email,
      source: "apple",
      subscriptionId: originalTransactionId,
      status: state.status,
      currentPeriodEnd,
    })
    .onConflictDoUpdate({
      target: [schema.billing.userEmail, schema.billing.source],
      set: { subscriptionId: originalTransactionId, status: state.status, currentPeriodEnd, updatedAt: new Date() },
    });
}

/** The Apple row a given originalTransactionId is already bound to, if any. */
async function appleRowByOriginalId(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  originalTransactionId: string,
) {
  return (
    await db(c)
      .select()
      .from(schema.billing)
      .where(and(eq(schema.billing.source, "apple"), eq(schema.billing.subscriptionId, originalTransactionId)))
      .limit(1)
  )[0];
}

// Verify a StoreKit transaction (a renewal, refund, or restore on an existing
// App Store subscription) and mirror its state into `billing`.
app.post("/api/apple/verify", async (c) => {
  const email = c.get("email");
  if (!appleIapConfigured(c.env)) {
    return c.json({ error: "IAP not configured", code: "iap_not_configured" }, 503);
  }
  const body = await c.req.json<{ transactionId?: unknown }>().catch(() => ({ transactionId: undefined }));
  const transactionId = String(body.transactionId ?? "").trim();
  if (!APPLE_TXN_ID.test(transactionId)) return c.json({ error: "invalid transactionId" }, 400);

  // The one source of truth. Whatever the app sent alongside the id is ignored.
  const fetched = await appleGetTransaction(c.env, transactionId);
  if (!fetched.ok) {
    const status = fetched.status === 404 ? 404 : 502;
    return c.json({ error: "apple could not verify this transaction", detail: fetched.detail }, status);
  }
  const info = fetched.info;
  if (info.bundleId !== APPLE_BUNDLE_ID) return c.json({ error: "transaction belongs to another app" }, 400);
  if (!APPLE_PRODUCT_IDS.includes(info.productId)) return c.json({ error: "unknown product" }, 400);

  const originalId = String(info.originalTransactionId ?? "");
  if (!APPLE_TXN_ID.test(originalId)) return c.json({ error: "apple returned no originalTransactionId" }, 502);

  // Ownership. Preferred proof is the appAccountToken we handed the app before
  // the purchase. Transactions made before that shipped (or restored through
  // Family Sharing) carry none, so those fall back to first-claim-wins.
  const expectedToken = await appleAccountToken(c.env, email);
  const claimed = await appleRowByOriginalId(c, originalId);
  const tokenOnTransaction = (info.appAccountToken ?? "").toLowerCase();
  if (tokenOnTransaction) {
    if (tokenOnTransaction !== expectedToken) {
      return c.json({ error: "this subscription belongs to another account", code: "already_linked" }, 409);
    }
  } else if (claimed && claimed.userEmail !== email) {
    return c.json({ error: "this subscription belongs to another account", code: "already_linked" }, 409);
  }

  // Prefer the subscription endpoint: it carries Apple's own status code, which
  // distinguishes grace period from billing retry from plain expiry. Fall back
  // to date arithmetic on the transaction if that call fails.
  const sub = await appleGetSubscriptionState(c.env, originalId);
  const state = sub.ok
    ? appleBillingState(sub.info, { statusCode: sub.statusCode })
    : appleBillingState(info, {});

  await upsertAppleBilling(c, email, originalId, state);
  return c.json({
    ok: true,
    status: state.status,
    periodEnd: state.currentPeriodEnd,
    productId: info.productId,
    environment: fetched.sandbox ? "Sandbox" : "Production",
    active: billingRowActive(state),
  });
});

// ---- App Store Server Notifications V2 --------------------------------------
// Apple POSTs here unauthenticated. We do NOT validate the x5c certificate
// chain of the signed payload — that is a lot of security-critical crypto to
// hand-roll on WebCrypto inside a Worker. Instead the body is treated as fully
// untrusted and used for exactly one thing: pulling out an originalTransactionId
// that we then re-fetch from Apple over an authenticated TLS call.
//
// So the worst an attacker with a forged body can do is:
//   * an id we have never seen        -> we return early, zero side effects
//   * an id already in `billing`      -> we re-read Apple and write the TRUTH,
//                                        which is the same thing the real
//                                        notification would have caused
// Neither creates or extends an entitlement. The remaining exposure is outbound
// request amplification, which the throttle below bounds.
const APPLE_NOTIFY_COOLDOWN_MS = 5_000;
const APPLE_NOTIFY_MAX_PER_MIN = 120;
const appleNotifySeen = new Map<string, number>();
let appleNotifyWindowStart = 0;
let appleNotifyWindowCount = 0;

// Best-effort only: Worker isolates are per-colo and short-lived, so this is a
// cheap brake on a burst rather than a real distributed rate limiter. It is
// sized well above Apple's real notification volume for a single-product app.
function appleNotifyAllowed(id: string, now: number): boolean {
  if (now - appleNotifyWindowStart > 60_000) {
    appleNotifyWindowStart = now;
    appleNotifyWindowCount = 0;
  }
  appleNotifyWindowCount += 1;
  if (appleNotifyWindowCount > APPLE_NOTIFY_MAX_PER_MIN) return false;
  const last = appleNotifySeen.get(id);
  if (last != null && now - last < APPLE_NOTIFY_COOLDOWN_MS) return false;
  if (appleNotifySeen.size > 500) appleNotifySeen.clear();
  appleNotifySeen.set(id, now);
  return true;
}

app.post("/api/apple/notifications", async (c) => {
  // ACK anything we can't act on. Apple retries non-2xx for up to three days,
  // so a 503 here (e.g. before the IAP secrets exist) would earn a retry storm
  // and fail the "Send Test Notification" check in App Store Connect.
  if (!appleIapConfigured(c.env)) {
    console.warn("apple notification received before IAP was configured, acking");
    return c.json({ received: true, ignored: "iap not configured" });
  }
  const body = await c.req.json<{ signedPayload?: unknown }>().catch(() => ({ signedPayload: undefined }));
  if (typeof body.signedPayload !== "string" || body.signedPayload.length > 32_000) {
    return c.json({ error: "bad payload" }, 400);
  }

  let payload: AppleNotificationPayload;
  let claimed: AppleTransactionInfo;
  try {
    payload = decodeJwsPayload<AppleNotificationPayload>(body.signedPayload);
    const signedTx = payload.data?.signedTransactionInfo;
    if (typeof signedTx !== "string") return c.json({ received: true, ignored: "no transaction" });
    claimed = decodeJwsPayload<AppleTransactionInfo>(signedTx);
  } catch {
    return c.json({ error: "bad payload" }, 400);
  }

  // Untrusted pre-filters. Cheap ways to drop noise before spending a lookup.
  if (payload.notificationType === "TEST") return c.json({ received: true });
  if (payload.data?.bundleId && payload.data.bundleId !== APPLE_BUNDLE_ID) {
    return c.json({ received: true, ignored: "other bundle" });
  }
  const originalId = String(claimed.originalTransactionId ?? "");
  if (!APPLE_TXN_ID.test(originalId)) return c.json({ received: true, ignored: "no id" });

  // Only ids we already granted get an outbound call, so an unknown or guessed
  // id costs nothing and can never bootstrap an entitlement.
  const row = await appleRowByOriginalId(c, originalId);
  if (!row) return c.json({ received: true, ignored: "unknown subscription" });
  if (!appleNotifyAllowed(originalId, Date.now())) return c.json({ received: true, throttled: true });

  const sub = await appleGetSubscriptionState(c.env, originalId);
  if (!sub.ok) {
    // Non-2xx makes Apple retry with backoff, which is what we want for a
    // transient App Store Server API failure.
    return c.json({ error: "could not re-read state from apple", detail: sub.detail }, 503);
  }
  if (sub.info.bundleId !== APPLE_BUNDLE_ID) return c.json({ received: true, ignored: "other bundle" });

  const state = appleBillingState(sub.info, {
    statusCode: sub.statusCode,
    notificationType: payload.notificationType,
    subtype: payload.subtype,
  });
  await upsertAppleBilling(c, row.userEmail, originalId, state);
  return c.json({ received: true, status: state.status });
});

// ---- MCP server (Streamable HTTP, OAuth 2.1 via Better Auth) ---------------
// Builds a per-request MCP server bound to the authenticated user's email.
// Tools mirror the app's core operations so MCP clients can log + query data.
function buildMcpServer(c: Context<{ Bindings: Bindings; Variables: Variables }>, email: string): McpServer {
  const server = new McpServer({ name: "skcal-mcp-server", version: "1.0.0" });
  const todayUTC = () => new Date().toISOString().slice(0, 10);
  const ok = (data: unknown, text?: string) => ({
    content: [{ type: "text" as const, text: text ?? JSON.stringify(data, null, 2) }],
    structuredContent: data as Record<string, unknown>,
  });

  server.registerTool(
    "skcal_get_status",
    {
      title: "Daily status",
      description:
        "Get the user's nutrition status for a day (calories + protein logged vs. targets and remaining budget) plus their latest weight. Defaults to today.",
      inputSchema: { date: z.string().optional().describe("Day as YYYY-MM-DD, or 'today'/'yesterday'. Default today.") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ date }) => {
      const day = resolveToolDate(date ?? "today", todayUTC()) ?? todayUTC();
      const dayStart = new Date(Date.parse(`${day}T00:00:00Z`));
      const [targets, nutRows, latestRows, workoutRows] = await Promise.all([
        getTargets(c, email),
        db(c)
          .select()
          .from(schema.nutritionDays)
          .where(and(eq(schema.nutritionDays.userEmail, email), eq(schema.nutritionDays.date, day)))
          .limit(1),
        db(c)
          .select()
          .from(schema.weightReadings)
          .where(eq(schema.weightReadings.userEmail, email))
          .orderBy(desc(schema.weightReadings.ts))
          .limit(1),
        db(c)
          .select()
          .from(schema.workouts)
          .where(
            and(
              eq(schema.workouts.userEmail, email),
              gte(schema.workouts.startedAt, dayStart),
              lt(schema.workouts.startedAt, new Date(dayStart.getTime() + DAY_MS)),
            ),
          )
          .orderBy(desc(schema.workouts.startedAt)),
      ]);
      const nut = nutRows[0];
      const latest = latestRows[0];
      const kcalIn = nut?.kcal ?? 0;
      const proteinIn = nut?.proteinG ?? 0;
      return ok({
        date: day,
        nowUtc: new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC",
        calories: { logged: kcalIn, target: targets.dailyKcalTarget, remaining: (targets.dailyKcalTarget ?? 0) - kcalIn },
        protein: { loggedG: proteinIn, targetG: targets.proteinTargetG, remainingG: (targets.proteinTargetG ?? 0) - proteinIn },
        latestWeightLb: latest ? Number(kgToLb(latest.weightKg).toFixed(1)) : null,
        workouts: workoutRows.map((w) => ({ id: w.id, activityType: w.activityType, summary: w.summary })),
      });
    },
  );

  server.registerTool(
    "skcal_get_targets",
    {
      title: "Get targets",
      description: "Get the user's daily calorie + protein targets and goal/start weight.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const t = await getTargets(c, email);
      return ok({
        dailyKcalTarget: t.dailyKcalTarget,
        proteinTargetG: t.proteinTargetG,
        goalWeightLb: t.goalWeightKg != null ? Number(kgToLb(t.goalWeightKg).toFixed(1)) : null,
        startWeightLb: t.startWeightKg != null ? Number(kgToLb(t.startWeightKg).toFixed(1)) : null,
      });
    },
  );

  server.registerTool(
    "skcal_list_weigh_ins",
    {
      title: "List weigh-ins",
      description: "List the user's most recent weigh-ins (pounds), newest first.",
      inputSchema: { limit: z.number().int().min(1).max(100).optional().describe("Max rows (default 20).") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limit }) => {
      const n = limit ?? 20;
      const rows = await db(c)
        .select()
        .from(schema.weightReadings)
        .where(eq(schema.weightReadings.userEmail, email))
        .orderBy(desc(schema.weightReadings.ts))
        .limit(n);
      return ok({
        count: rows.length,
        weighIns: rows.map((r) => ({
          id: r.id,
          date: new Date(r.ts).toISOString().slice(0, 10),
          pounds: Number(kgToLb(r.weightKg).toFixed(1)),
          bodyFatPct: r.bodyFatPct,
          note: r.note,
          source: r.source,
        })),
      });
    },
  );

  server.registerTool(
    "skcal_log_weight",
    {
      title: "Log weight",
      description: "Record a body-weight reading in pounds. Optionally include body-fat % and a note.",
      inputSchema: {
        pounds: z.number().min(30).max(700).describe("Body weight in pounds."),
        bodyFatPct: z.number().min(1).max(80).optional().describe("Body-fat %, if known."),
        note: z.string().max(500).optional().describe("Optional note, e.g. 'morning, fasted'."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ pounds, bodyFatPct, note }) => {
      await db(c)
        .insert(schema.weightReadings)
        .values({ userEmail: email, weightKg: lbToKg(pounds), bodyFatPct: bodyFatPct ?? null, note: note?.trim() || null, source: "manual" });
      return ok({ ok: true, loggedPounds: pounds }, `Logged ${pounds} lb.`);
    },
  );

  server.registerTool(
    "skcal_log_measurement",
    {
      title: "Log measurement",
      description: "Record a body-part circumference measurement in inches.",
      inputSchema: {
        site: z.enum(MEASUREMENT_SITES as unknown as [string, ...string[]]).describe("Body site."),
        inches: z.number().min(1).max(120).describe("Circumference in inches."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ site, inches }) => {
      await db(c).insert(schema.measurements).values({ userEmail: email, site, valueCm: inToCm(inches), source: "manual" });
      return ok({ ok: true, site, inches }, `Logged ${site} = ${inches} in.`);
    },
  );

  server.registerTool(
    "skcal_log_meal",
    {
      title: "Log a meal",
      description:
        "Log a food item with its calorie + protein estimate for a day (default today). Estimate the macros yourself if the user gives a plain description.",
      inputSchema: {
        name: z.string().min(1).max(200).describe("Food description, e.g. '1 oz beef jerky'."),
        kcal: z.number().int().min(0).max(10000).describe("Calories."),
        proteinG: z.number().min(0).max(500).describe("Protein in grams."),
        date: z.string().optional().describe("Day as YYYY-MM-DD, or 'today'/'yesterday'. Default today."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ name, kcal, proteinG, date }) => {
      const day = resolveToolDate(date ?? "today", todayUTC()) ?? todayUTC();
      const mealId = crypto.randomUUID();
      await db(c).insert(schema.meals).values({ id: mealId, userEmail: email, date: day, note: name });
      await db(c)
        .insert(schema.nutritionItems)
        .values({ userEmail: email, mealId, date: day, name, kcal, proteinG, source: "manual" });
      await recomputeDay(c, email, day);
      return ok({ ok: true, mealId, date: day, name, kcal, proteinG }, `Logged ${name} (${kcal} kcal / ${proteinG} g protein) on ${day}.`);
    },
  );

  server.registerTool(
    "skcal_log_workout",
    {
      title: "Log a workout",
      description:
        "Log a workout from a plain-text description of what happened (e.g. 'ran 5k easy, then 3x10 pullups'); skcal parses it into a summary + normalized metrics.",
      inputSchema: {
        description: z.string().min(1).max(2000).describe("The workout, in the user's own words."),
        date: z.string().optional().describe("Day it happened as YYYY-MM-DD, or 'today'/'yesterday'. Default today."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ description, date }) => {
      const day = resolveToolDate(date ?? "today", todayUTC()) ?? todayUTC();
      const startedAt = day === todayUTC() ? new Date() : workoutTs(day, 0);
      const w = await logDescribedWorkout(c, email, description.trim(), startedAt);
      return ok(w, `Logged workout: ${w.summary} (${day}).`);
    },
  );

  server.registerTool(
    "skcal_list_meals",
    {
      title: "List meals",
      description: "List the meals and food items logged on a day (default today).",
      inputSchema: { date: z.string().optional().describe("Day as YYYY-MM-DD, or 'today'/'yesterday'. Default today.") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ date }) => {
      const day = resolveToolDate(date ?? "today", todayUTC()) ?? todayUTC();
      const result = await executeCoachTool(c, email, "list_food_log", { date: day }, todayUTC());
      return ok(result);
    },
  );

  server.registerTool(
    "skcal_move_food",
    {
      title: "Move food between days",
      description:
        "Move a logged meal (by mealId) or a single food item (by itemId) to a different day. Provide exactly one of mealId or itemId. Use skcal_list_meals first to find the id.",
      inputSchema: {
        mealId: z.string().optional().describe("Meal id to move (moves all its items)."),
        itemId: z.number().int().optional().describe("Single item id to move."),
        toDate: z.string().describe("Destination day as YYYY-MM-DD, or 'today'/'yesterday'."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ mealId, itemId, toDate }) => {
      if (mealId) return ok(await executeCoachTool(c, email, "move_meal", { mealId, toDate }, todayUTC()));
      if (itemId != null) return ok(await executeCoachTool(c, email, "move_food_item", { itemId, toDate }, todayUTC()));
      return { isError: true, content: [{ type: "text" as const, text: "Provide either mealId or itemId." }] };
    },
  );

  // Goal phases + mesocycle training: the same operations as the coach tools
  // (executeCoachTool), so MCP clients and the in-app agent behave alike.
  const coachTool = (tool: string, readOnly: boolean, title: string, description: string, inputSchema: Record<string, z.ZodTypeAny>) =>
    server.registerTool(
      `skcal_${tool}`,
      {
        title,
        description,
        inputSchema,
        annotations: readOnly
          ? { readOnlyHint: true, openWorldHint: false }
          : { readOnlyHint: false, destructiveHint: /^(delete|remove)_/.test(tool), idempotentHint: false, openWorldHint: false },
      },
      async (args: Record<string, unknown>) => {
        const result = await executeCoachTool(c, email, tool, args, todayUTC());
        if (result && typeof result === "object" && "error" in result)
          return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(result) }] };
        return ok(result);
      },
    );
  const muscle = z.enum(MUSCLES.map((m) => m.key) as [string, ...string[]]);
  const dayArg = z.string().optional().describe("YYYY-MM-DD or 'today'.");

  coachTool("delete_weigh_in", false, "Delete a weigh-in", "Permanently delete a logged weigh-in. Get the id from skcal_list_weigh_ins.", {
    weighInId: z.number().int().describe("Weigh-in id from skcal_list_weigh_ins."),
  });
  coachTool("set_profile", false, "Save body profile", "Save the user's height, sex, and/or age, used for calorie math. Pass only what they gave.", {
    height_in: z.number().min(36).max(96).optional().describe("Height in inches."),
    sex: z.enum(["male", "female", "other"]).optional(),
    age: z.number().int().min(13).max(100).optional().describe("Age in years."),
  });
  coachTool("get_phases", true, "Goal phases", "Get the user's bulk / cut / maintenance phases with planned vs actual weekly rate, and maintenance calories estimated from their own logs.", {});
  coachTool(
    "start_phase",
    false,
    "Start a bulk, cut, or maintenance phase",
    "Start a goal phase; closes the open one and writes its calories, protein, and goal weight into the targets. Omitted: start weight = latest weigh-in, rate = +0.25 / -0.5 / 0 % bodyweight per week, daily kcal = logged maintenance plus the surplus or deficit when there's enough data (kcalSource says).",
    {
      kind: z.enum(["bulk", "cut", "maintain"]).describe("Phase type."),
      start_date: dayArg,
      planned_end_date: z.string().optional().describe("Planned last day, YYYY-MM-DD."),
      goal_weight_lb: z.number().optional().describe("Goal bodyweight in pounds."),
      rate_pct_per_week: z.number().min(-2).max(2).optional().describe("Weekly change, % of bodyweight (positive = gain)."),
      daily_kcal: z.number().optional().describe("Daily calorie target."),
      protein_g: z.number().optional().describe("Daily protein target in grams."),
      note: z.string().max(500).optional().describe("Note."),
    },
  );
  coachTool("update_phase", false, "Edit a phase", "Edit a goal phase in place; pass only what changes.", {
    id: z.string().describe("Phase id from skcal_get_phases."),
    start_date: z.string().optional().describe("YYYY-MM-DD."),
    planned_end_date: z.string().optional().describe("YYYY-MM-DD, or empty to clear."),
    goal_weight_lb: z.number().optional().describe("Goal bodyweight in pounds."),
    rate_pct_per_week: z.number().min(-2).max(2).optional().describe("Weekly change, % of bodyweight."),
    daily_kcal: z.number().optional().describe("Daily calorie target."),
    protein_g: z.number().optional().describe("Daily protein target in grams."),
    note: z.string().max(500).optional().describe("Note."),
  });
  coachTool("end_phase", false, "End a phase", "End the open goal phase without starting another.", {
    id: z.string().describe("Phase id."),
    date: dayArg,
  });
  coachTool("list_exercises", true, "Exercise library", "List built-in and custom exercises (id, name, muscle, equipment), optionally for one muscle.", {
    muscle: muscle.optional().describe("Only this muscle."),
  });
  coachTool(
    "create_mesocycle",
    false,
    "Plan a mesocycle",
    "Create an RP-style hypertrophy mesocycle: weeks incl. a final deload, sets per muscle starting at MEV, RIR 3 falling to 0. Use a template (" +
      TEMPLATES.map((t) => t.key).join(", ") +
      ") or explicit days of muscle slots.",
    {
      name: z.string().max(80).optional().describe("Name."),
      weeks: z.number().int().min(3).max(8).optional().describe("Total weeks incl. deload (default 5)."),
      start_date: dayArg,
      template: z.enum(TEMPLATES.map((t) => t.key) as [string, ...string[]]).optional().describe("Split template."),
      days: z
        .array(
          z.object({
            label: z.string().optional().describe("Day label."),
            slots: z.array(z.object({ muscle, exercise: z.string().optional().describe("Exercise name or id.") })).min(1),
          }),
        )
        .optional()
        .describe("Explicit days, overriding the template's."),
      notes: z.string().max(1000).optional().describe("Notes."),
    },
  );
  coachTool(
    "get_training_session",
    true,
    "Training session",
    "Get a session's exercises, sets, targets (weight / reps / RIR), logged results, last week's numbers, and feedback; defaults to the active mesocycle's next session. overview: true returns the whole mesocycle (calendar, day plans, weekly sets per muscle vs landmarks) and the list of mesocycles.",
    {
      mesocycle_id: z.string().optional().describe("Mesocycle id (default the active one)."),
      week: z.number().int().optional().describe("Week number."),
      day: z.number().int().optional().describe("Day number."),
      overview: z.boolean().optional().describe("Return the mesocycle overview instead."),
    },
  );
  coachTool("log_sets", false, "Log sets", "Log lifted sets for one exercise in the active mesocycle's session (default the next due); matched by exercise name or muscle.", {
    exercise: z.string().describe("Exercise as the user said it, e.g. 'bench'."),
    sets: z
      .array(
        z.object({
          weight_lb: z.number().min(0).describe("Pounds; 0 for bodyweight."),
          reps: z.number().int().min(0).describe("Reps."),
          at: z.string().optional().describe("When the set was finished (ISO 8601 with UTC offset), only if earlier than now."),
        }),
      )
      .min(1)
      .max(12),
    week: z.number().int().optional().describe("Week, for a session other than the next one."),
    day: z.number().int().optional().describe("Day, for a session other than the next one."),
  });
  coachTool(
    "set_muscle_feedback",
    false,
    "Muscle feedback",
    "Record RP feedback for a muscle in the session (default the next due); drives next week's sets. " +
      (Object.entries(FEEDBACK_SCALES) as [string, readonly string[]][]).map(([k, v]) => `${k}: ${v.map((a, i) => `${i} ${a}`).join(", ")}`).join("; "),
    {
      muscle,
      soreness: z.number().int().min(0).max(3).optional(),
      pump: z.number().int().min(0).max(2).optional(),
      joint_pain: z.number().int().min(0).max(3).optional(),
      workload: z.number().int().min(0).max(3).optional(),
      week: z.number().int().optional(),
      day: z.number().int().optional(),
    },
  );
  coachTool("complete_session", false, "Finish a session", "Finish a session (default the next due): logs it as a workout and plans next week's same day.", {
    week: z.number().int().optional(),
    day: z.number().int().optional(),
    at: z.string().optional().describe("When the workout ended (ISO 8601 with UTC offset), default now."),
  });
  coachTool("uncomplete_session", false, "Reopen a session", "Mark a finished session not done and remove the workout it logged; logged sets are kept.", {
    week: z.number().int(),
    day: z.number().int(),
    mesocycle_id: z.string().optional().describe("Only when it isn't the active (or latest) mesocycle."),
  });
  coachTool("swap_exercise", false, "Swap an exercise", "Replace a slot's exercise for the rest of the mesocycle.", {
    slot_id: z.string().describe("Slot id from skcal_get_training_session."),
    exercise: z.string().describe("New exercise name or id."),
  });
  coachTool("end_mesocycle", false, "End a mesocycle", "End the active mesocycle early.", {
    id: z.string().describe("Mesocycle id."),
    status: z.enum(["completed", "abandoned"]),
  });
  coachTool("update_mesocycle", false, "Edit a mesocycle", "Rename a mesocycle or change its notes; pass only what changes.", {
    id: z.string().describe("Mesocycle id."),
    name: z.string().max(80).optional().describe("New name."),
    notes: z.string().max(1000).optional().describe("New notes; empty clears them."),
  });
  coachTool("delete_mesocycle", false, "Delete a mesocycle", "Permanently delete a mesocycle and all its sets; workouts its finished sessions logged stay.", {
    id: z.string().describe("Mesocycle id."),
  });
  coachTool(
    "add_training_day",
    false,
    "Add a training day",
    "Add a training day (workout) to the mesocycle's week. Mid-mesocycle it starts in the current week, with sets starting at MEV.",
    {
      mesocycle_id: z.string().optional().describe("Mesocycle id (default the active one)."),
      label: z.string().max(40).optional().describe("Day label."),
      slots: z.array(z.object({ muscle, exercise: z.string().optional().describe("Exercise name or id.") })).min(1).max(12).describe("Exercises in order."),
      position: z.number().int().min(1).optional().describe("Day number to insert at (default last)."),
    },
  );
  coachTool("update_training_day", false, "Edit a training day", "Rename a training day or move it to another day number.", {
    day_id: z.string().describe("Day id from skcal_get_training_session."),
    label: z.string().max(40).optional().describe("New label; empty clears it."),
    position: z.number().int().min(1).optional().describe("New day number."),
  });
  coachTool(
    "delete_training_day",
    false,
    "Delete a training day",
    "Delete a training day (workout) from the mesocycle with its exercises and every week's sets; workouts its finished sessions logged stay.",
    { day_id: z.string().describe("Day id from skcal_get_training_session.") },
  );
  coachTool("add_day_exercise", false, "Add an exercise to a day", "Add an exercise to a training day for the rest of the mesocycle.", {
    day_id: z.string().describe("Day id from skcal_get_training_session."),
    muscle: muscle.optional().describe("Muscle (optional when the exercise is named)."),
    exercise: z.string().optional().describe("Exercise name or id."),
    position: z.number().int().min(1).optional().describe("Order within the day (default last)."),
  });
  coachTool("remove_day_exercise", false, "Remove an exercise from a day", "Remove an exercise from its training day for the whole mesocycle, with its sets.", {
    slot_id: z.string().describe("Slot id from skcal_get_training_session."),
  });
  coachTool("add_set", false, "Add a set", "Add a planned set to an exercise in one week, copying the last set's targets.", {
    slot_id: z.string().describe("Slot id."),
    week: z.number().int().optional().describe("Week (default the next session due)."),
  });
  coachTool("edit_set", false, "Edit a set", "Fix a logged set's weight or reps, change its targets, or un-log it; pass only what changes.", {
    set_id: z.string().describe("Set id from skcal_get_training_session."),
    weight_lb: z.number().min(0).optional().describe("Logged load in pounds."),
    reps: z.number().int().min(0).optional().describe("Logged reps."),
    target_weight_lb: z.number().min(0).optional().describe("Target load in pounds."),
    target_reps: z.number().int().min(1).optional().describe("Target reps."),
    done: z.boolean().optional().describe("true logs it, false un-logs it."),
  });
  coachTool("delete_set", false, "Delete a set", "Delete one set from a session.", {
    set_id: z.string().describe("Set id from skcal_get_training_session."),
  });

  return server;
}

// OAuth 2.1 discovery so MCP clients can find the authorization + resource
// metadata for the skcal server (served by Better Auth's mcp plugin).
app.get("/.well-known/oauth-authorization-server", (c) =>
  oAuthDiscoveryMetadata(getAuth(c.env) as unknown as Parameters<typeof oAuthDiscoveryMetadata>[0])(c.req.raw),
);
app.get("/.well-known/oauth-protected-resource", (c) =>
  oAuthProtectedResourceMetadata(getAuth(c.env) as unknown as Parameters<typeof oAuthProtectedResourceMetadata>[0])(c.req.raw),
);

// The MCP endpoint itself. Requires a valid OAuth access token (resolved by the
// Better Auth mcp plugin); unauthenticated calls get a 401 pointing clients at
// the protected-resource metadata so they can start the OAuth flow.
app.all("/mcp", async (c) => {
  const auth = getAuth(c.env);
  const mcpApi = auth.api as unknown as {
    getMcpSession: (args: { headers: Headers }) => Promise<{ userId: string } | null>;
  };
  const session = await mcpApi.getMcpSession({ headers: c.req.raw.headers });
  if (!session) {
    const resource = `${new URL(c.req.url).origin}/.well-known/oauth-protected-resource`;
    return c.json({ error: "unauthorized" }, 401, {
      "WWW-Authenticate": `Bearer resource_metadata="${resource}"`,
    });
  }
  const userRow = (
    await db(c).select({ email: schema.user.email }).from(schema.user).where(eq(schema.user.id, session.userId)).limit(1)
  )[0];
  if (!userRow) return c.json({ error: "unknown user" }, 401);

  const server = buildMcpServer(c, userRow.email);
  const transport = new StreamableHTTPTransport();
  await server.connect(transport);
  return transport.handleRequest(c);
});

// ---- SPA fallback ----------------------------------------------------------
// Cache policy that makes redeploys take effect without a hard refresh:
//   - the service worker + the HTML shell are always revalidated (no-cache), so
//     the browser/edge never serve a stale `sw.js` or stale index.html that
//     points at old JS bundles — a new deploy is picked up on the next request;
//   - content-hashed build assets (/assets/*.[hash].js|css) are immutable, so
//     the fresh HTML pulls the new hashed files and the old ones just fall away.
app.all("*", async (c) => {
  const res = await c.env.ASSETS.fetch(c.req.raw);
  const path = new URL(c.req.url).pathname;
  const contentType = res.headers.get("content-type") ?? "";
  const isServiceWorker = path === "/sw.js" || path.endsWith("/sw.js");
  const isHtml = contentType.includes("text/html");
  const isHashedAsset = path.startsWith("/assets/");

  let cacheControl: string | null = null;
  if (isServiceWorker) {
    cacheControl = "no-cache, no-store, must-revalidate";
  } else if (isHtml) {
    cacheControl = "no-cache";
  } else if (isHashedAsset) {
    cacheControl = "public, max-age=31536000, immutable";
  }
  if (!cacheControl) return res;

  const next = new Response(res.body, res);
  next.headers.set("cache-control", cacheControl);
  return next;
});

// ---- Reminder cron ----------------------------------------------------------
// Every 15 minutes (wrangler.jsonc triggers) we pick up enabled reminders whose
// next_fire_at is due and run each through a "should this send RIGHT NOW?"
// model evaluation grounded in the user's real day, so moot reminders (lunch
// already logged), redundant ones, and ill-timed ones are skipped instead of
// spamming. Sends are enqueued into text_me_requests for the iMessage daemon.

const REMINDER_EVAL_SCHEMA = {
  type: "object",
  properties: {
    send: { type: "boolean" },
    message: { type: "string" },
    why: { type: "string" },
  },
  required: ["send", "message", "why"],
  additionalProperties: false,
};

const REMINDER_EVAL_SYSTEM = [
  "You decide whether a scheduled reminder from skcal, an AI calorie and fitness tracker that texts users over iMessage, should be sent RIGHT NOW, and you write the text when it should.",
  "",
  "SKIP (send=false) when the reminder is moot because the thing it asks about was already done (e.g. the reminder is about logging lunch and a meal was logged around midday), redundant because this reminder already sent recently and nothing changed, or clearly ill timed. Otherwise send it.",
  "",
  "When sending, write 1-2 short texty sentences, customized with the user's REAL numbers and context below, like a coach texting a client. Never use em dashes or colons, use commas instead. Never open with acknowledgement filler such as 'Got it', 'Understood', 'Sure', 'Noted', 'Done', or 'Great'. No markdown, plain text only.",
  "",
  'Return STRICT JSON, {"send": boolean, "message": string, "why": string}. message must be "" when send is false. why is one short sentence for the logs.',
].join("\n");

// The same day-status internals the agents' get_status uses, but computed for
// the reminder's local day in its own timezone, formatted as prompt context.
async function reminderContext(c: EnvCtx, r: typeof schema.reminders.$inferSelect, now: Date): Promise<string> {
  const email = r.userEmail;
  const day = localDayInTz(r.tz, now);
  const dayStartMs = zonedDayStartMs(r.tz, day);
  const [targetsRows, nutRows, mealRows, itemRows, workoutRows, latestWeightRows] = await Promise.all([
    db(c).select().from(schema.targets).where(eq(schema.targets.userEmail, email)).limit(1),
    db(c)
      .select()
      .from(schema.nutritionDays)
      .where(and(eq(schema.nutritionDays.userEmail, email), eq(schema.nutritionDays.date, day)))
      .limit(1),
    db(c)
      .select()
      .from(schema.meals)
      .where(and(eq(schema.meals.userEmail, email), eq(schema.meals.date, day)))
      .orderBy(asc(schema.meals.createdAt)),
    db(c)
      .select()
      .from(schema.nutritionItems)
      .where(and(eq(schema.nutritionItems.userEmail, email), eq(schema.nutritionItems.date, day))),
    db(c)
      .select()
      .from(schema.workouts)
      .where(
        and(
          eq(schema.workouts.userEmail, email),
          gte(schema.workouts.startedAt, new Date(dayStartMs)),
          lt(schema.workouts.startedAt, new Date(dayStartMs + DAY_MS)),
        ),
      )
      .orderBy(desc(schema.workouts.startedAt)),
    db(c)
      .select()
      .from(schema.weightReadings)
      .where(eq(schema.weightReadings.userEmail, email))
      .orderBy(desc(schema.weightReadings.ts), desc(schema.weightReadings.id))
      .limit(1),
  ]);
  const targets = targetsRows[0];
  const kcalTarget = targets?.dailyKcalTarget ?? null;
  const proteinTarget = targets?.proteinTargetG ?? null;
  const nut = nutRows[0];
  const kcalIn = nut?.kcal ?? 0;
  const proteinIn = nut?.proteinG ?? 0;
  const mealLines = mealRows.map((m) => {
    const items = itemRows.filter((i) => i.mealId === m.id);
    const kcal = items.reduce((s, i) => s + (i.kcal ?? 0), 0);
    const names = items.map((i) => i.name).join(", ") || m.note || "meal";
    return `  - ${localTimeLineInTz(r.tz, m.createdAt)}: ${names} (${kcal} kcal)`;
  });
  const latestWeight = latestWeightRows[0];
  return [
    `REMINDER INSTRUCTION (the user's standing ask): ${r.instruction}`,
    `Schedule: ${String(r.hour).padStart(2, "0")}:${String(r.minute).padStart(2, "0")} ${r.onceDate ? `once on ${r.onceDate}` : r.days} (${r.tz})`,
    `Current time in the user's timezone: ${localTimeLineInTz(r.tz, now)}`,
    `This reminder last actually sent: ${r.lastSentAt ? localTimeLineInTz(r.tz, new Date(r.lastSentAt)) : "never"}`,
    "",
    `USER'S DAY SO FAR (${day}):`,
    kcalTarget != null ? `- Calories logged: ${kcalIn} of ${kcalTarget} kcal target (${kcalTarget - kcalIn} left)` : `- Calories logged: ${kcalIn} kcal (no target set)`,
    proteinTarget != null ? `- Protein logged: ${Math.round(proteinIn)} of ${proteinTarget} g target` : `- Protein logged: ${Math.round(proteinIn)} g (no target set)`,
    mealLines.length ? `- Meals logged today:\n${mealLines.join("\n")}` : "- Meals logged today: none yet",
    workoutRows.length
      ? `- Workouts today: ${workoutRows.map((w) => w.summary).join("; ")}`
      : "- Workouts today: none logged",
    latestWeight
      ? `- Latest weigh-in: ${kgToLb(latestWeight.weightKg).toFixed(1)} lb on ${localDayInTz(r.tz, latestWeight.ts)}`
      : "- Latest weigh-in: none yet",
  ].join("\n");
}

// Midnight of the local day `day` (YYYY-MM-DD) in `tz`, as UTC ms.
function zonedDayStartMs(tz: string, day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return zonedTimeToUtc(y, m, d, 0, 0, tz);
}

async function evaluateReminder(
  env: Bindings,
  contextBlock: string,
): Promise<{ send: boolean; message: string; why: string } | null> {
  if (!env.MORPH_API_KEY) return null;
  try {
    const msg = await aiCreate(env, {
      max_tokens: EXTRACT_MAX_TOKENS,
      system: REMINDER_EVAL_SYSTEM,
      json_schema: { name: "reminder_eval", schema: REMINDER_EVAL_SCHEMA },
      messages: [{ role: "user", content: contextBlock }],
    });
    const parsed = JSON.parse(msg.text) as { send?: unknown; message?: unknown; why?: unknown };
    if (typeof parsed.send !== "boolean") return null;
    const message = typeof parsed.message === "string" ? parsed.message.trim().slice(0, 600) : "";
    if (parsed.send && !message) return null;
    return { send: parsed.send, message, why: typeof parsed.why === "string" ? parsed.why : "" };
  } catch (e) {
    console.error("reminder evaluation failed:", e);
    return null; // fail closed: never send on model/parse errors
  }
}

async function runReminderTick(env: Bindings): Promise<void> {
  const c: EnvCtx = { env };
  const now = new Date();
  const due = await db(c)
    .select()
    .from(schema.reminders)
    .where(and(eq(schema.reminders.enabled, true), lt(schema.reminders.nextFireAt, now.getTime() + 1)))
    .orderBy(asc(schema.reminders.nextFireAt))
    .limit(20);
  const processOne = async (r: (typeof due)[number]) => {
    // Compute the row's NEXT occurrence up front; every outcome below advances
    // it (or disables the row), so an erroring reminder can never spam. A due
    // one-off has had its shot — it always disables itself.
    const upcoming = r.onceDate
      ? null
      : nextFireAt({ hour: r.hour, minute: r.minute, days: r.days, onceDate: null, tz: r.tz }, now);
    const advance: Partial<typeof schema.reminders.$inferInsert> =
      upcoming == null ? { enabled: false } : { nextFireAt: upcoming };
    const d = db(c);
    try {
      const phone = await verifiedPhoneFor(c, r.userEmail);
      if (!phone) {
        console.log(`reminder ${r.id} (${r.userEmail}): no verified phone, skipping delivery`);
        await d.update(schema.reminders).set(advance).where(eq(schema.reminders.id, r.id));
        return;
      }
      const contextBlock = await reminderContext(c, r, now);
      const decision = await evaluateReminder(env, contextBlock);
      if (decision?.send) {
        await d.batch([
          d
            .insert(schema.textMeRequests)
            .values({ id: crypto.randomUUID(), phone, kind: "reminder", message: decision.message }),
          d
            .update(schema.reminders)
            .set({ ...advance, lastSentAt: now.getTime() })
            .where(eq(schema.reminders.id, r.id)),
        ]);
        console.log(`reminder ${r.id} (${r.userEmail}): sent — ${decision.why}`);
      } else {
        await d.update(schema.reminders).set(advance).where(eq(schema.reminders.id, r.id));
        console.log(`reminder ${r.id} (${r.userEmail}): ${decision ? `skipped — ${decision.why}` : "evaluation unavailable, skipped"}`);
      }
    } catch (e) {
      console.error(`reminder ${r.id} tick failed:`, e);
      await d.update(schema.reminders).set(advance).where(eq(schema.reminders.id, r.id)).catch(() => {});
    }
  };
  for (let i = 0; i < due.length; i += 5) {
    await Promise.all(due.slice(i, i + 5).map(processOne));
  }
}

export default {
  fetch: (request: Request, env: Bindings, ctx: ExecutionContext) => app.fetch(request, env, ctx),
  scheduled: (_controller: ScheduledController, env: Bindings, ctx: ExecutionContext) => {
    ctx.waitUntil(runReminderTick(env));
  },
};
