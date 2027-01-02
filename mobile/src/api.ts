import { Platform } from "react-native";
import * as SecureStore from "expo-secure-store";
import { File as FsFile } from "expo-file-system";
// RN's global fetch can't expose a streaming response body; expo/fetch returns
// a web-standard streaming Response so we can read the NDJSON token stream.
import { fetch as streamFetch } from "expo/fetch";

// expo-secure-store has no web implementation (its web module is empty), so
// the Expo-web preview falls back to localStorage.
const WEB = Platform.OS === "web";

// The Expo-web dev preview calls its own origin; metro.config.js forwards
// /api to production (the worker sends no CORS headers).
// EXPO_PUBLIC_API_BASE points a build at another worker (e.g. a simulator
// build for screenshots against a local demo worker); store builds leave it
// unset. Set it as an EAS environment variable, not in eas.json: eas.json is
// part of the runtime fingerprint, so editing it strands OTA updates.
const BASE = process.env.EXPO_PUBLIC_API_BASE ?? (WEB && __DEV__ ? "" : "https://app.skcal.fit");
const TOKEN_KEY = "skcal_session_token";

// Sent on every request to the worker so it knows which app is calling (the
// worker drops cookies on native auth calls by it); nothing is sent from the
// web preview, which isn't a store build.
const CLIENT_HEADERS: Record<string, string> =
  Platform.OS === "android" || Platform.OS === "ios" ? { "x-skcal-client": Platform.OS } : {};

// Kept warm by getToken/setToken so synchronous callers (e.g. <Image> auth
// headers) can read it without an async hop — App always getToken()s on boot.
let cachedToken: string | null = null;
// Fast path: once the token has been read (or written) we never hit SecureStore
// again for reads, so req() doesn't pay a keystore round trip per request.
let tokenLoaded = false;
let tokenLoad: Promise<string | null> | null = null;

export async function getToken(): Promise<string | null> {
  if (tokenLoaded) return cachedToken;
  if (!tokenLoad) {
    tokenLoad = (async () => {
      try {
        cachedToken = WEB ? globalThis.localStorage?.getItem(TOKEN_KEY) ?? null : await SecureStore.getItemAsync(TOKEN_KEY);
        tokenLoaded = true;
        return cachedToken;
      } finally {
        tokenLoad = null;
      }
    })();
  }
  return tokenLoad;
}
export async function setToken(t: string | null): Promise<void> {
  if (cachedToken !== t) photoSources.clear();
  cachedToken = t;
  tokenLoaded = true;
  if (WEB) {
    if (t) globalThis.localStorage?.setItem(TOKEN_KEY, t);
    else globalThis.localStorage?.removeItem(TOKEN_KEY);
    return;
  }
  if (t) await SecureStore.setItemAsync(TOKEN_KEY, t);
  else await SecureStore.deleteItemAsync(TOKEN_KEY);
}

export type PhotoSource = { uri: string; headers?: Record<string, string> };
// <Image> compares `source` by identity, so returning a fresh object on every
// render makes it treat the image as changed. Cache by token + uri and clear
// whenever the session token changes; bounded so long chats can't grow it
// without limit.
const PHOTO_SOURCE_CACHE_MAX = 256;
const photoSources = new Map<string, PhotoSource>();

// RN <Image> source for a persisted agent photo (`/api/agent/photos/…`) —
// same-origin on the web app, so mobile must attach the bearer header itself.
export function photoSource(image: string): PhotoSource {
  const key = `${cachedToken ?? ""}:${image}`;
  const hit = photoSources.get(key);
  if (hit) return hit;
  // A photo just sent from this device is still its inline data URL.
  let source: PhotoSource;
  if (image.startsWith("data:")) {
    source = { uri: image };
  } else {
    const uri = image.startsWith("http") ? image : `${BASE}${image}`;
    source = { uri, headers: { ...CLIENT_HEADERS, ...(cachedToken ? { authorization: `Bearer ${cachedToken}` } : {}) } };
  }
  if (photoSources.size >= PHOTO_SOURCE_CACHE_MAX) {
    const oldest = photoSources.keys().next().value;
    if (oldest !== undefined) photoSources.delete(oldest);
  }
  photoSources.set(key, source);
  return source;
}

async function req(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await getToken();
  return fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      ...CLIENT_HEADERS,
      ...(init.headers ?? {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      // Multipart bodies (meal photos, the avatar) set their own boundary.
      ...(typeof init.body === "string" ? { "content-type": "application/json" } : {}),
    },
  });
}

export async function sendOtp(phoneNumber: string): Promise<void> {
  const r = await fetch(`${BASE}/api/auth/phone-number/send-otp`, {
    method: "POST",
    headers: { ...CLIENT_HEADERS, "content-type": "application/json" },
    body: JSON.stringify({ phoneNumber }),
  });
  if (!r.ok) {
    const b = (await r.json().catch(() => ({}))) as { message?: string };
    // The status rides along so sign-in can tell a rate limit (429) apart.
    throw Object.assign(new Error(b.message ?? `send-otp failed (${r.status})`), { status: r.status });
  }
}

export async function verifyOtp(phoneNumber: string, code: string): Promise<string> {
  const r = await fetch(`${BASE}/api/auth/phone-number/verify`, {
    method: "POST",
    headers: { ...CLIENT_HEADERS, "content-type": "application/json" },
    body: JSON.stringify({ phoneNumber, code }),
  });
  if (!r.ok) {
    const b = (await r.json().catch(() => ({}))) as { message?: string };
    throw new Error(b.message ?? `verify failed (${r.status})`);
  }
  // better-auth bearer plugin surfaces the session token in this header
  const token = r.headers.get("set-auth-token");
  if (!token) throw new Error("no session token in response");
  await setToken(token);
  return token;
}

export type Dashboard = {
  weight: {
    latestKg: number | null;
    weeklyAvgKg: number | null;
    bodyFatPct: number | null;
    /** Note on the newest weigh-in. */
    note: string | null;
    trend: { ts: number; kg: number }[];
  };
  targets: {
    goalWeightKg: number | null;
    startWeightKg: number | null;
    dailyKcalTarget: number | null;
    proteinTargetG: number | null;
  };
  measurementsLatest: { site: string; valueCm: number; ts: number }[];
  shoulderToWaist: number | null;
  nutritionToday: { kcal: number | null; proteinG: number | null; adherence?: "under" | "on" | "over" | null } | null;
  phase: Phase | null;
};

/** Everything Today shows, as of a local YYYY-MM-DD day (default today). */
export async function dashboard(day: string = todayLocal()): Promise<Dashboard> {
  const tz = new Date().getTimezoneOffset();
  const r = await req(`/api/dashboard?date=${day}&tz=${tz}`);
  if (r.status === 401) throw new Error("unauthorized");
  if (!r.ok) throw new Error(`dashboard → ${r.status}`);
  return r.json() as Promise<Dashboard>;
}

/** Account fields carried on the dashboard bundle so cold boot is one request. */
export type AccountUser = { email?: string | null; image?: string | null };

/** Today's dashboard plus the day's side data in one request. */
export type DashboardBundle = Dashboard & {
  meals?: Meal[];
  workouts?: Workout[];
  reminders?: { reminders: Reminder[]; phoneLinked: boolean };
  weights?: WeightReading[];
  settings?: Settings;
  user?: AccountUser;
};

export async function dashboardBundle(day: string = todayLocal()): Promise<DashboardBundle> {
  const tz = new Date().getTimezoneOffset();
  const r = await req(
    `/api/dashboard?date=${day}&tz=${tz}&include=meals,workouts,reminders,weights,settings,user`,
  );
  if (r.status === 401) throw new Error("unauthorized");
  if (!r.ok) throw new Error(`dashboard → ${r.status}`);
  return r.json() as Promise<DashboardBundle>;
}

// Message shapes shared with the web client (src/client/api.ts): content is a
// plain string or ordered parts (text and/or photos persisted in R2).
export type ChatPart = { type: "text"; text: string } | { type: "image"; image: string };
export type ChatMessage = { role: "user" | "assistant"; content: string | ChatPart[] };
export type Conversation = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
};

export async function whoami(): Promise<{ email: string }> {
  const r = await req(`/api/whoami`);
  if (!r.ok) throw new Error(`whoami → ${r.status}`);
  return r.json() as Promise<{ email: string }>;
}

export async function agent(messages: ChatMessage[]): Promise<string> {
  const r = await req(`/api/agent`, {
    method: "POST",
    body: JSON.stringify({ messages, tz: new Date().getTimezoneOffset() }),
  });
  if (!r.ok) throw new Error(`agent → ${r.status}`);
  const b = (await r.json()) as { reply: string };
  return b.reply;
}

// NDJSON event protocol shared with the web client (src/client/Coach.tsx):
// {t:"conversation",id} names the saved conversation, {t:"text",v} appends a
// reply delta, {t:"tool"} / {t:"result"} bracket a tool call (matched by id),
// {t:"error"} means the reply failed partway.
type AgentEvent =
  | { t: "conversation"; id?: string }
  | { t: "error"; message?: string }
  | { t: "text"; v?: string }
  | { t: "tool"; id?: string; name?: string; args?: unknown }
  | { t: "result"; id?: string; result?: unknown }
  | { t: "choices"; options?: unknown };

// What a streamed reply renders as, in order (the web thread's assistant-ui
// parts): text runs and the tool calls between them, each tool done once its
// result is back.
export type AgentStreamPart =
  | { type: "text"; text: string }
  | { type: "tool"; id: string; name: string; done: boolean }
  // Tap-to-send quick replies the agent offered at the end of its reply.
  | { type: "choices"; options: string[] };

// Same copy as the web coach when a reply fails partway.
const REPLY_FAILED = "The coach couldn't finish that reply. Please try again.";

// Streaming twin of agent(): POSTs to /api/agent/stream and reads the response
// body incrementally via expo/fetch (RN's global fetch has no readable body).
// onParts is called with a fresh copy of the reply's ordered parts on every
// change so the UI re-renders live. A failure partway (an {t:"error"} event or
// a stalled stream) ends the reply on an error line, like the web thread.
//
// Aborting `signal` stops reading and resolves with what arrived (stopped:
// true); the worker saves a stopped turn too. The worker saves the turn into
// conversationId (null starts a new one) and the resolved value carries the
// id it used. If the stream can't start, the non-streaming agent() answers
// instead and the turn is saved from here.
export async function agentStream(
  messages: ChatMessage[],
  conversationId: string | null,
  onParts: (parts: AgentStreamPart[]) => void,
  signal?: AbortSignal,
): Promise<{ parts: AgentStreamPart[]; conversationId: string | null; stopped: boolean }> {
  const token = await getToken();
  const day = todayLocal();
  const tz = new Date().getTimezoneOffset();
  const parts: AgentStreamPart[] = [];
  let savedId = conversationId;
  const result = () => ({ parts: parts.map((p) => ({ ...p })), conversationId: savedId, stopped: !!signal?.aborted });
  const fallback = async () => {
    const r = await agentFallback(messages, conversationId, (reply) => onParts([{ type: "text", text: reply }]));
    if (r.reply) parts.push({ type: "text", text: r.reply });
    savedId = r.conversationId;
    return result();
  };
  let res: Response;
  try {
    res = await streamFetch(`${BASE}/api/agent/stream?date=${day}`, {
      method: "POST",
      headers: {
        ...CLIENT_HEADERS,
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ messages, date: day, tz, conversationId }),
      signal,
    });
  } catch {
    // expo/fetch rejects an aborted request with a plain FetchError.
    if (signal?.aborted) return result();
    // Network/stream setup failed — fall back to the buffered endpoint.
    return fallback();
  }
  if (!res.ok || !res.body) {
    // Non-2xx or no streamable body — buffered fallback keeps chat working.
    return fallback();
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let cur: { type: "text"; text: string } | null = null;
  // Batch streamed deltas (~60ms) so a fast token stream doesn't clone the
  // parts array and re-render the thread on every single token.
  const EMIT_MS = 60;
  let emitTimer: ReturnType<typeof setTimeout> | null = null;
  let lastEmit = 0;
  const send = () => {
    emitTimer = null;
    lastEmit = Date.now();
    onParts(parts.map((p) => ({ ...p })));
  };
  const emit = () => {
    if (emitTimer != null) return;
    const wait = Math.max(0, EMIT_MS - (Date.now() - lastEmit));
    if (wait === 0) send();
    else emitTimer = setTimeout(send, wait);
  };
  const cancelEmit = () => {
    if (emitTimer != null) {
      clearTimeout(emitTimer);
      emitTimer = null;
    }
  };
  const flush = () => {
    if (emitTimer != null) {
      cancelEmit();
      send();
    }
  };
  const handle = (line: string) => {
    const s = line.trim();
    if (!s) return;
    let ev: AgentEvent;
    try {
      ev = JSON.parse(s) as AgentEvent;
    } catch {
      return;
    }
    if (ev.t === "conversation" && ev.id) {
      savedId = ev.id;
    } else if (ev.t === "text" && ev.v) {
      if (!cur) {
        cur = { type: "text", text: "" };
        parts.push(cur);
      }
      cur.text += ev.v;
      emit();
    } else if (ev.t === "tool") {
      cur = null;
      parts.push({ type: "tool", id: String(ev.id), name: typeof ev.name === "string" ? ev.name : "", done: false });
      emit();
    } else if (ev.t === "result") {
      const p = parts.find((x) => x.type === "tool" && x.id === String(ev.id));
      if (p && p.type === "tool") p.done = true;
      emit();
    } else if (ev.t === "choices") {
      const options = Array.isArray(ev.options) ? ev.options.filter((o): o is string => typeof o === "string") : [];
      if (options.length) {
        cur = null;
        parts.push({ type: "choices", options });
        emit();
      }
    } else if (ev.t === "error") {
      // The reply failed partway; say so rather than ending on silence.
      cur = { type: "text", text: ev.message || REPLY_FAILED };
      parts.push(cur);
      emit();
    }
  };

  // Race every read against the abort signal (the web thread does the same)
  // so Stop takes effect even if the native read doesn't reject on cancel.
  const aborted = new Promise<never>((_, reject) => {
    const fail = () => reject(new Error("aborted"));
    if (signal?.aborted) fail();
    else signal?.addEventListener("abort", fail, { once: true });
  });
  aborted.catch(() => {});
  try {
    for (;;) {
      // A reply that goes quiet this long is stuck: stop waiting and say so.
      const read = withTimeout(reader.read(), STREAM_IDLE_MS, () => reader.cancel().catch(() => {}));
      const { done, value } = await Promise.race([read, aborted]);
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        handle(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    }
  } catch {
    reader.cancel().catch(() => {});
    cancelEmit();
    if (signal?.aborted) return result();
    parts.push({ type: "text", text: REPLY_FAILED });
    onParts(parts.map((p) => ({ ...p })));
    return result();
  }
  if (buf.trim()) handle(buf);
  flush();
  return result();
}

// Longest the reply stream may go without sending anything. Tool calls report
// as they start, so a healthy reply is never silent anywhere near this long.
const STREAM_IDLE_MS = 90_000;

function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new Error("the coach took too long to answer"));
    }, ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

// The buffered endpoint doesn't save, so the turn is saved here.
async function agentFallback(
  messages: ChatMessage[],
  conversationId: string | null,
  onText: (fullReply: string) => void,
): Promise<{ reply: string; conversationId: string | null }> {
  const reply = await agent(messages);
  onText(reply);
  const user = messages[messages.length - 1];
  if (!user || !reply) return { reply, conversationId };
  const turn: ChatMessage[] = [user, { role: "assistant", content: reply }];
  try {
    if (conversationId) {
      await appendMessages(conversationId, turn);
      return { reply, conversationId };
    }
    const title = typeof user.content === "string" ? user.content : "[photo]";
    return { reply, conversationId: (await createConversation(title, turn)).id };
  } catch {
    return { reply, conversationId };
  }
}

// ---- Agent conversation history (same endpoints the web app uses) ----
export async function listConversations(): Promise<Conversation[]> {
  const r = await req(`/api/agent/conversations`);
  if (!r.ok) throw new Error(`conversations → ${r.status}`);
  return r.json() as Promise<Conversation[]>;
}

export type ConversationSummary = { id: string; title: string; updatedAt: number; messageCount: number };
export type ConversationDetail = { id: string; title: string; updatedAt: number; messages: ChatMessage[] };

/** Drawer history: titles + timestamps without every message body. */
export async function listConversationSummaries(): Promise<ConversationSummary[]> {
  const r = await req(`/api/agent/conversations?summary=1`);
  if (!r.ok) throw new Error(`conversations → ${r.status}`);
  const b = (await r.json()) as { conversations?: ConversationSummary[] } | ConversationSummary[];
  return Array.isArray(b) ? b : b.conversations ?? [];
}

/** One saved conversation with its messages, fetched lazily on open. */
export async function getConversation(id: string): Promise<ConversationDetail> {
  const r = await req(`/api/agent/conversations/${id}`);
  if (!r.ok) throw new Error(`conversation → ${r.status}`);
  const b = (await r.json()) as { conversation?: ConversationDetail } | ConversationDetail;
  if ("conversation" in b && b.conversation) return b.conversation;
  return b as ConversationDetail;
}

export async function createConversation(title: string, messages: ChatMessage[]): Promise<{ id: string }> {
  const r = await req(`/api/agent/conversations`, {
    method: "POST",
    body: JSON.stringify({ title, messages }),
  });
  if (!r.ok) throw new Error(`createConversation → ${r.status}`);
  return r.json() as Promise<{ id: string }>;
}

export async function appendMessages(id: string, messages: ChatMessage[]): Promise<void> {
  const r = await req(`/api/agent/conversations/${id}/messages`, {
    method: "POST",
    body: JSON.stringify({ messages }),
  });
  if (!r.ok) throw new Error(`appendMessages → ${r.status}`);
}

/**
 * Permanently delete the signed-in account and all of its data. The worker
 * cancels a Stripe subscription itself; an App Store one has to be cancelled in
 * the Apple ID settings. Throws the worker's error message on failure.
 */
export async function deleteAccount(): Promise<void> {
  const r = await req(`/api/account`, { method: "DELETE" });
  if (!r.ok) {
    const b = (await r.json().catch(() => ({}))) as { error?: string };
    throw new Error(b.error ?? `delete account → ${r.status}`);
  }
}

export async function deleteConversation(id: string): Promise<void> {
  const r = await req(`/api/agent/conversations/${id}`, { method: "DELETE" });
  if (!r.ok) throw new Error(`deleteConversation → ${r.status}`);
}

// ---- Reminders (same endpoints as the web dashboard card) ----
export type Reminder = {
  id: string;
  instruction: string;
  time: string; // "HH:MM" local to tz
  days: string; // daily | weekdays | weekends | "mon,wed,fri"
  onceDate: string | null;
  tz: string;
  enabled: boolean;
  nextFireAt: number;
  lastSentAt: number | null;
  createdAt: number;
};

export async function listReminders(): Promise<{ reminders: Reminder[]; phoneLinked: boolean }> {
  const r = await req(`/api/reminders`);
  if (!r.ok) throw new Error(`reminders → ${r.status}`);
  return r.json() as Promise<{ reminders: Reminder[]; phoneLinked: boolean }>;
}

export async function deleteReminder(id: string): Promise<void> {
  const r = await req(`/api/reminders/${id}`, { method: "DELETE" });
  if (!r.ok) throw new Error(`deleteReminder → ${r.status}`);
}

export async function setReminderEnabled(id: string, enabled: boolean): Promise<void> {
  const r = await req(`/api/reminders/${id}`, { method: "PATCH", body: JSON.stringify({ enabled }) });
  if (!r.ok) throw new Error(`setReminderEnabled → ${r.status}`);
}

// Turn a failed response into the error the screens already branch on
// (unauthorized), else the worker's own message.
async function fail(r: Response, label: string): Promise<never> {
  if (r.status === 401) throw new Error("unauthorized");
  const b = (await r.json().catch(() => ({}))) as { error?: string };
  throw new Error(b.error ?? `${label} → ${r.status}`);
}

// ---- Body: weigh-ins and measurements (same endpoints as the web app) ----
export type WeightReading = {
  id: number;
  ts: number;
  weightKg: number;
  bodyFatPct: number | null;
  note: string | null;
  source: string;
};
export type Measurement = { id: number; ts: number; site: string; valueCm: number; source: string };

/** Up to 365 weigh-ins, newest first. */
export async function listWeight(): Promise<WeightReading[]> {
  const r = await req(`/api/weight`);
  if (!r.ok) return fail(r, "weight");
  return r.json() as Promise<WeightReading[]>;
}

// Also used by the Apple Health sync (weight + note only).
export async function logWeight(weightKg: number, note?: string | null, bodyFatPct?: number | null): Promise<void> {
  const r = await req(`/api/weight`, { method: "POST", body: JSON.stringify({ weightKg, bodyFatPct, note }) });
  if (!r.ok) return fail(r, "logWeight");
}

export async function setWeightNote(id: number, note: string | null): Promise<void> {
  const r = await req(`/api/weight/${id}`, { method: "PATCH", body: JSON.stringify({ note }) });
  if (!r.ok) return fail(r, "weight note");
}

/** Up to 500 measurements, newest first. */
export async function listMeasurements(): Promise<Measurement[]> {
  const r = await req(`/api/measurements`);
  if (!r.ok) return fail(r, "measurements");
  return r.json() as Promise<Measurement[]>;
}

export async function addMeasurement(site: string, valueCm: number): Promise<void> {
  const r = await req(`/api/measurements`, { method: "POST", body: JSON.stringify({ site, valueCm }) });
  if (!r.ok) return fail(r, "addMeasurement");
}

// ---- Food log (same endpoints as the web FoodLog card) ----
export type LoggedItem = { id: number; name: string; kcal: number; proteinG: number };
export type Meal = { id: string; note: string | null; createdAt: number; photoKeys: string[]; items: LoggedItem[] };

/** Meals logged on a local YYYY-MM-DD day, newest first. */
export async function listMeals(date: string): Promise<Meal[]> {
  const r = await req(`/api/nutrition/meals?date=${date}`);
  if (!r.ok) return fail(r, "meals");
  return r.json() as Promise<Meal[]>;
}

export async function deleteMeal(id: string): Promise<void> {
  const r = await req(`/api/nutrition/meals/${id}`, { method: "DELETE" });
  if (!r.ok) return fail(r, "deleteMeal");
}

export async function deleteMealItem(id: number): Promise<void> {
  const r = await req(`/api/nutrition/items/${id}`, { method: "DELETE" });
  if (!r.ok) return fail(r, "deleteItem");
}

/** Partial edit of a logged item; the worker recomputes the day's totals. */
export async function editMealItem(id: number, patch: { name?: string; kcal?: number; proteinG?: number }): Promise<void> {
  const r = await req(`/api/nutrition/items/${id}`, { method: "PATCH", body: JSON.stringify(patch) });
  if (!r.ok) return fail(r, "editItem");
}

/** <Image> source for a meal photo key (owner-scoped, so it needs the bearer). */
export const mealPhotoSource = (key: string) => photoSource(`/api/nutrition/photo/${key}`);

// A picked photo as a multipart part. Since SDK 57 the global fetch on iOS and
// Android is expo/fetch, whose multipart encoder rejects React Native's
// { uri, name, type } parts ("Unsupported FormDataPart implementation"). It
// takes Blob-like parts, so native hands it an expo-file-system File, which
// reads the bytes itself and labels the part from the file's extension (the
// picker writes .jpg/.png/... to match the bytes it saved). The Expo-web
// preview hands FormData a real Blob.
export type UploadImage = { uri: string };
async function appendImage(fd: FormData, field: string, img: UploadImage, name: string): Promise<void> {
  if (WEB) fd.append(field, await (await globalThis.fetch(img.uri)).blob(), name);
  else fd.append(field, new FsFile(img.uri) as unknown as Blob);
}

// What the meal analyzer logged, as on the web AddSheet's nutrition tab.
export type MealAnalysis = {
  ok: true;
  mealId: string;
  items: { name: string; kcal: number; proteinG: number }[];
  totalKcal: number;
  totalProteinG: number;
  note: string;
  photoKeys: string[];
};

/** Up to 5 photos of one meal (plus optional context) → AI-estimated items, logged on `date`. */
export async function analyzeMeal(date: string, photos: UploadImage[], note?: string): Promise<MealAnalysis> {
  const fd = new FormData();
  for (const [i, p] of photos.entries()) await appendImage(fd, "photos", p, `meal-${i}.jpg`);
  if (note?.trim()) fd.append("note", note.trim());
  const r = await req(`/api/nutrition/analyze?date=${date}`, { method: "POST", body: fd });
  if (!r.ok) return fail(r, "analyze");
  return r.json() as Promise<MealAnalysis>;
}

/** A freeform description of a meal → AI-estimated items, logged on `date`. */
export async function describeMeal(date: string, text: string): Promise<MealAnalysis> {
  const r = await req(`/api/nutrition/describe?date=${date}`, { method: "POST", body: JSON.stringify({ text }) });
  if (!r.ok) return fail(r, "describe");
  return r.json() as Promise<MealAnalysis>;
}

// Same freeform-description path the agent's log_workout tool uses: the worker
// parses the text into a normalized workout row and logs it.
export async function describeWorkout(text: string, date?: string): Promise<void> {
  const r = await req(`/api/workouts/describe`, {
    method: "POST",
    body: JSON.stringify({ text, date, tz: new Date().getTimezoneOffset() }),
  });
  if (!r.ok) throw new Error(`describeWorkout → ${r.status}`);
}

export type Workout = { id: string; summary: string; description: string };

/** The day's workouts, as on the web WorkoutLog card (tz scopes the day). */
export async function listWorkouts(date: string): Promise<Workout[]> {
  const r = await req(`/api/workouts?date=${date}&tz=${new Date().getTimezoneOffset()}`);
  if (!r.ok) return fail(r, "workouts");
  return r.json() as Promise<Workout[]>;
}

export async function deleteWorkout(id: string): Promise<void> {
  const r = await req(`/api/workouts/${id}`, { method: "DELETE" });
  if (!r.ok) return fail(r, "deleteWorkout");
}

// JSON call that surfaces the worker's { error } message on failure, like the
// web client's jcall (and fail() above for 401).
async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const r = await req(path, { method, body: body !== undefined ? JSON.stringify(body) : undefined });
  if (!r.ok) return fail(r, `${method} ${path}`);
  return r.json() as Promise<T>;
}

// ---- Goal phases (bulk / cut / maintain), same shapes as src/shared/types.ts ----
export type Phase = {
  id: string;
  kind: "bulk" | "cut" | "maintain";
  startDate: string;
  plannedEndDate: string | null;
  endedDate: string | null;
  active: boolean;
  startWeightLb: number | null;
  goalWeightLb: number | null;
  ratePctPerWeek: number | null;
  dailyKcalTarget: number | null;
  proteinTargetG: number | null;
  note: string | null;
  progress: {
    weeksElapsed: number;
    weeksPlanned: number | null;
    latestWeightLb: number | null;
    changeLb: number | null;
    plannedLbPerWeek: number | null;
    actualLbPerWeek: number | null;
    actualPctPerWeek: number | null;
    status: "on_track" | "too_fast" | "too_slow" | "not_enough_data";
  };
};
export type PhaseInput = {
  kind?: Phase["kind"];
  startDate?: string;
  plannedEndDate?: string | null;
  goalWeightLb?: number | null;
  ratePctPerWeek?: number | null;
  dailyKcal?: number | null;
  proteinG?: number | null;
  note?: string | null;
};

export const phases = (date: string) =>
  call<{ active: Phase | null; phases: Phase[]; maintenance: { kcal: number; days: number } | null }>(`/api/phases?date=${date}`);
export const startPhase = (date: string, input: PhaseInput) =>
  call<{ ok: true; phase: Phase; kcalSource: "given" | "estimated" | "unchanged"; maintenanceKcal: number | null }>(
    `/api/phases?date=${date}`,
    "POST",
    input,
  );
export const updatePhase = (id: string, date: string, input: PhaseInput) =>
  call<{ ok: true; phase: Phase }>(`/api/phases/${id}?date=${date}`, "PATCH", input);
export const endPhase = (id: string, date: string) => call<{ ok: true }>(`/api/phases/${id}/end?date=${date}`, "POST");

// ---- Training: RP-style mesocycles (same shapes as src/shared/types.ts) ----
export type MuscleInfo = {
  key: string;
  label: string;
  mv: number;
  mev: number;
  mavLow: number;
  mavHigh: number;
  mrv: number;
  freqLow: number;
  freqHigh: number;
  defaultReps: number;
};
export type TrainingTemplate = { key: string; name: string; description: string; days: { label: string; muscles: string[] }[] };
export type Exercise = { id: string; name: string; muscle: string; equipment: string; videoUrl: string | null; custom: boolean };
export type FeedbackScales = { soreness: string[]; pump: string[]; jointPain: string[]; workload: string[] };
export type TrainingLibrary = {
  muscles: MuscleInfo[];
  equipment: string[];
  templates: TrainingTemplate[];
  feedbackScales: FeedbackScales;
  exercises: Exercise[];
};
export type MesoCalendarWeek = { week: number; rir: number | null; deload: boolean; days: { day: number; label: string | null; done: boolean; scheduled: boolean }[] };
export type MesoSummary = {
  id: string;
  name: string;
  weeks: number;
  daysPerWeek: number;
  startDate: string;
  status: "active" | "completed" | "abandoned";
  endedDate: string | null;
  notes: string | null;
  sessionsDone: number;
  sessionsTotal: number;
  next: { week: number; day: number; label: string | null } | null;
  muscles: string[];
  calendar: MesoCalendarWeek[];
};
export type MesoDetail = MesoSummary & {
  days: { id: string; day: number; label: string | null; firstWeek: number; slots: { id: string; muscle: string; exerciseId: string; exerciseName: string; equipment: string }[] }[];
  // Per week: every day has been reached, so its set counts are final.
  weekPlanned: boolean[];
  volume: { muscle: string; label: string; mev: number | null; mav: [number, number] | null; mrv: number | null; setsByWeek: number[] }[];
};
export type TrainingSet = {
  id: string;
  position: number;
  targetReps: number | null;
  targetWeightLb: number | null;
  targetRir: number | null;
  weightLb: number | null;
  reps: number | null;
  done: boolean;
  loggedAt: number | null; // when it was finished, epoch ms
  restS?: number | null; // seconds since the previous set in the session finished; session reads only
};
export type MuscleFeedback = { muscle: string; soreness: number | null; pump: number | null; jointPain: number | null; workload: number | null };
// askSoreness: the muscle was trained before (an earlier week or day), so its recovery can be asked.
export type SessionFeedback = MuscleFeedback & { askSoreness: boolean };
export type TrainingSession = {
  meso: { id: string; name: string; weeks: number; daysPerWeek: number; status: string };
  week: number;
  day: number;
  dayId: string;
  label: string | null;
  targetRir: number | null;
  deload: boolean;
  completed: boolean;
  completedAt: number | null;
  progress: {
    setsDone: number;
    setsPlanned: number;
    repsDone: number;
    volumeLb: number;
    startedAt: number | null;
    lastSetAt: number | null;
    elapsedS: number | null;
    avgRestS: number | null;
  };
  exercises: {
    slotId: string;
    muscle: string;
    exerciseId: string;
    exerciseName: string;
    equipment: string;
    sets: TrainingSet[];
    lastWeek: { weightLb: number | null; reps: number | null }[];
  }[];
  feedback: SessionFeedback[];
  feedbackScales: FeedbackScales;
};
export type MesoPlanDay = { label?: string; slots: { muscle: string; exerciseId?: string }[] };

export const trainingLibrary = () => call<TrainingLibrary>(`/api/training/library`);
export type TrainingBootstrap = {
  mesocycles: MesoSummary[];
  active: MesoSummary | null;
  current: TrainingSession | null;
  library: TrainingLibrary;
};
type TrainingBootstrapRaw = {
  mesocycles: MesoSummary[];
  active: MesoSummary | null;
  current: TrainingSession | { active: false } | { active: true; session: TrainingSession } | null;
  library: TrainingLibrary;
};
/** Boot payload for Train: mesocycles, active/current session, and library in one call. */
export async function trainingBootstrap(): Promise<TrainingBootstrap> {
  const r = await call<TrainingBootstrapRaw>(`/api/training/bootstrap`);
  const raw = r.current;
  const current =
    raw && typeof raw === "object" && "active" in raw ? (raw.active ? raw.session : null) : (raw ?? null);
  return { mesocycles: r.mesocycles ?? [], active: r.active ?? null, current, library: r.library };
}
export const mesocycles = () => call<{ mesocycles: MesoSummary[]; active: MesoSummary | null }>(`/api/training/mesocycles`);
export const mesocycle = (id: string) => call<MesoDetail>(`/api/training/mesocycles/${id}`);
export const createMesocycle = (date: string, input: { name?: string; weeks: number; template?: string; days?: MesoPlanDay[]; notes?: string }) =>
  call<{ ok: true; mesocycle: MesoDetail }>(`/api/training/mesocycles?date=${date}`, "POST", input);
export const updateMesocycle = (id: string, input: { name?: string; notes?: string | null; status?: "completed" | "abandoned" }) =>
  call<{ ok: true; mesocycle: MesoDetail }>(`/api/training/mesocycles/${id}`, "PATCH", input);
export const deleteMesocycle = (id: string) => call<{ ok: true }>(`/api/training/mesocycles/${id}`, "DELETE");
export const currentSession = () => call<{ active: false } | { active: true; session: TrainingSession }>(`/api/training/current`);
export const session = (mesoId: string, week: number, day: number) =>
  call<TrainingSession>(`/api/training/mesocycles/${mesoId}/sessions/${week}/${day}`);
export const completeSession = (mesoId: string, week: number, day: number) =>
  call<{ ok: true; next: { week: number; day: number; label: string | null } | null; mesoCompleted: boolean }>(
    `/api/training/mesocycles/${mesoId}/sessions/${week}/${day}/complete`,
    "POST",
  );
export const uncompleteSession = (mesoId: string, week: number, day: number) =>
  call<{ ok: true; next: { week: number; day: number; label: string | null } | null; mesoReopened: boolean }>(
    `/api/training/mesocycles/${mesoId}/sessions/${week}/${day}/uncomplete`,
    "POST",
  );
export const setFeedback = (mesoId: string, input: Partial<MuscleFeedback> & { week: number; day: number; muscle: string }) =>
  call<{ ok: true }>(`/api/training/mesocycles/${mesoId}/feedback`, "PUT", input);
export const updateSet = (id: string, patch: { weightLb?: number | null; reps?: number | null; done?: boolean }) =>
  call<{ ok: true; set: TrainingSet }>(`/api/training/sets/${id}`, "PATCH", patch);
export const deleteSet = (id: string) => call<{ ok: true }>(`/api/training/sets/${id}`, "DELETE");
export const addSet = (slotId: string, week: number) => call<{ ok: true; set: TrainingSet }>(`/api/training/slots/${slotId}/sets`, "POST", { week });
export const swapExercise = (slotId: string, exerciseId: string, fromWeek: number) =>
  call<{ ok: true }>(`/api/training/slots/${slotId}`, "PATCH", { exerciseId, fromWeek });

// ---- Account: profile photo, API keys, linked numbers, billing ----
// Same endpoints as the web app's profile menu.

/** The session's profile image (Gravatar / Google / uploaded), if any. */
export async function profileImage(): Promise<string | null> {
  const r = await req(`/api/auth/get-session`);
  if (!r.ok) return null;
  const b = (await r.json().catch(() => null)) as { user?: { image?: string | null } } | null;
  return b?.user?.image ?? null;
}

export async function setAvatar(img: UploadImage): Promise<{ image: string }> {
  const fd = new FormData();
  await appendImage(fd, "photo", img, "avatar.jpg");
  const r = await req(`/api/profile/avatar`, { method: "POST", body: fd });
  if (!r.ok) return fail(r, "avatar");
  return r.json() as Promise<{ image: string }>;
}

export type ApiKey = { id: string; name: string; prefix: string; scopes: string[]; createdAt: number; lastUsedAt: number | null };

// Fine-grained API-key scopes, mirroring API_SCOPES in src/shared/types.ts.
export const API_SCOPES = [
  "weight:read", "weight:write", "measurements:read", "measurements:write",
  "nutrition:read", "nutrition:write", "targets:read", "targets:write",
  "training:read", "training:write", "dashboard:read", "agent:read", "agent:write",
] as const;

export const listApiKeys = () => call<ApiKey[]>(`/api/keys`);
export const createApiKey = (name: string, scopes: string[]) =>
  call<ApiKey & { token: string }>(`/api/keys`, "POST", { name, scopes });
export async function deleteApiKey(id: string): Promise<void> {
  const r = await req(`/api/keys/${id}`, { method: "DELETE" });
  if (!r.ok) return fail(r, "deleteApiKey");
}

export type Channel = { id: string; kind: "phone" | "telegram"; value: string; verified: boolean; createdAt: number };

export const listChannels = () => call<Channel[]>(`/api/channels`);
export async function startPhoneLink(phone: string): Promise<void> {
  await call<unknown>(`/api/channels/phone/start`, "POST", { phone });
}
export const verifyPhoneLink = (phone: string, code: string) =>
  call<Channel>(`/api/channels/phone/verify`, "POST", { phone, code });
export async function deleteChannel(id: string): Promise<void> {
  const r = await req(`/api/channels/${id}`, { method: "DELETE" });
  if (!r.ok) return fail(r, "deleteChannel");
}

// A live subscription bought before skcal went free (all null when there is
// none). `source` is the store that bills it: Stripe on the web, Apple in iOS.
export type Billing = {
  source: "stripe" | "apple" | null;
  status: string | null;
  periodEnd: number | null;
};
export const billing = () => call<Billing>(`/api/billing`);

// ---- Settings (account-wide, same shapes as src/shared/types.ts) ----
// "workout" is the workout-only app: no calories, food, scale, or weigh-ins.
export type AppMode = "full" | "workout";
export type Settings = { mode: AppMode; onboarded: boolean };
export const getSettings = () => call<Settings>(`/api/settings`);
export const updateSettings = (patch: Partial<Settings>) => call<Settings>(`/api/settings`, "PUT", patch);

// ---- Apple in-app purchase ----
// Keeps an existing App Store subscription in sync: StoreKit hands the app a
// renewal or refund, and the worker re-reads it from Apple.

export type AppleVerifyResult = {
  ok: boolean;
  status: string;
  periodEnd: number | null;
  productId: string;
  environment: string;
  active: boolean;
};

/**
 * Hand a StoreKit transaction id to the worker, which re-fetches it from Apple
 * and writes the entitlement. Nothing the app says about the purchase is
 * trusted, so the id is all we send.
 */
export async function appleVerify(transactionId: string): Promise<AppleVerifyResult> {
  const r = await req(`/api/apple/verify`, { method: "POST", body: JSON.stringify({ transactionId }) });
  const body = (await r.json().catch(() => ({}))) as Partial<AppleVerifyResult> & { error?: string };
  if (!r.ok) throw new Error(body.error ?? `verify → ${r.status}`);
  return body as AppleVerifyResult;
}

export const kgToLb = (kg: number) => kg * 2.2046226218;
export const lbToKg = (lb: number) => lb / 2.2046226218;
export const cmToIn = (cm: number) => cm / 2.54;
export const inToCm = (inch: number) => inch * 2.54;

/** Local calendar day as YYYY-MM-DD (the key meals are logged under). */
export const todayLocal = () => new Date().toLocaleDateString("en-CA");
