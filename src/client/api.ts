import type {
  DashboardData,
  MesoDetail,
  MesoSummary,
  MuscleFeedback,
  NutritionDay,
  Settings,
  Phase,
  Targets,
  TrainingLibrary,
  TrainingSession,
  TrainingSet,
} from "../shared/types";

function reauth(): never {
  // Cloudflare Access answered a background fetch with a cross-origin login
  // redirect (session expired/logged out). A top-level reload lets Access show
  // its login page in a real navigation instead of a dead "Failed to fetch".
  window.location.reload();
  throw new Error("Session expired — reloading to sign in…");
}

let unauthorizedHandler: (() => void) | null = null;

/** Called on any 401 response so the app can drop the cached identity + cache. */
export function setUnauthorizedHandler(fn: (() => void) | null) {
  unauthorizedHandler = fn;
}

export function isUnauthorized(e: unknown): boolean {
  return (e as { status?: number } | null)?.status === 401;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

// Use redirect:"manual" so an Access login redirect surfaces as an
// opaqueredirect response we can detect, rather than a thrown CORS error.
export async function rawFetch(url: string, init?: RequestInit): Promise<Response> {
  const r = await fetch(url, { ...init, redirect: "manual" });
  if (r.type === "opaqueredirect" || r.status === 0) reauth();
  if (r.status === 401) unauthorizedHandler?.();
  return r;
}

// Standard JSON requests time out so a hung socket can't freeze the UI. Slow
// AI routes and the streaming agent endpoint manage their own lifetimes.
const REQUEST_TIMEOUT_MS = 15_000;
const NO_TIMEOUT_PATHS = ["/api/agent/stream", "/api/nutrition/analyze", "/api/nutrition/describe"];

function withRequestSignal<T>(
  url: string,
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
  if (NO_TIMEOUT_PATHS.some((path) => url.startsWith(path))) return run(signal);
  const controller = new AbortController();
  let onAbort: (() => void) | undefined;
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else {
      onAbort = () => controller.abort(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    const err = new Error(`Request timed out after ${REQUEST_TIMEOUT_MS / 1000}s: ${url}`);
    err.name = "TimeoutError";
    controller.abort(err);
  }, REQUEST_TIMEOUT_MS);
  return run(controller.signal).finally(() => {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  });
}

async function jget<T>(url: string, signal?: AbortSignal): Promise<T> {
  return withRequestSignal(url, signal, async (s) => {
    const r = await rawFetch(url, { signal: s });
    if (!r.ok) throw new ApiError(`GET ${url} → ${r.status}`, r.status);
    return r.json() as Promise<T>;
  });
}

async function jsend(url: string, method: string, body: unknown, signal?: AbortSignal): Promise<void> {
  return withRequestSignal(url, signal, async (s) => {
    const r = await rawFetch(url, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: s,
    });
    if (!r.ok) throw new ApiError(`${method} ${url} → ${r.status}`, r.status);
  });
}

// JSON request that surfaces the server's { error } message on failure.
async function jcall<T>(url: string, method: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return withRequestSignal(url, signal, async (s) => {
    const r = await rawFetch(url, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: s,
    });
    const data = (await r.json().catch(() => ({}))) as T & { error?: string };
    if (!r.ok) throw new ApiError(data.error ?? `${method} ${url} → ${r.status}`, r.status);
    return data;
  });
}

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
export type MesoPlanDay = { label?: string; slots: { muscle: string; exerciseId?: string }[] };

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

export type MealItem = { name: string; kcal: number; proteinG: number };
export type LoggedItem = MealItem & { id: number };
export type MealAnalysis = {
  ok: true;
  mealId: string;
  items: MealItem[];
  totalKcal: number;
  totalProteinG: number;
  note: string;
  photoKeys: string[];
};
export type Meal = { id: string; note: string | null; createdAt: number; photoKeys: string[]; items: LoggedItem[] };
export type CoachPart = { type: "text"; text: string } | { type: "image"; image: string };
export type CoachMessage = { role: "user" | "assistant"; content: string | CoachPart[] };
export type CoachConversation = {
  id: string;
  title: string;
  createdAt?: number;
  updatedAt: number;
  messages: CoachMessage[];
};
export type CoachConversationSummary = {
  id: string;
  title: string;
  updatedAt: number;
  messageCount: number;
};
export type WeightReading = { id: number; ts: number; weightKg: number; bodyFatPct: number | null; note: string | null; source: string };
export type Workout = {
  id: string;
  source: string;
  activityType: string | null;
  summary: string;
  description: string;
  startedAt: number;
  durationS: number | null;
  distanceM: number | null;
  energyKcal: number | null;
  exercises: { exercise: string; sets: number | null; reps: number | null; weight_lb: number | null; notes: string | null }[];
  createdAt: number;
};
export type ApiKey = { id: string; name: string; prefix: string; scopes: string[]; createdAt: number; lastUsedAt: number | null };
// A live subscription bought before skcal went free (all null when there is
// none). `source` is the store that bills it: Stripe on the web, Apple in iOS.
export type Billing = {
  source: "stripe" | "apple" | null;
  status: string | null;
  periodEnd: number | null;
};
export type Channel = { id: string; kind: "phone" | "telegram"; value: string; verified: boolean; createdAt: number };

// Today's dashboard payload plus the day's meals, workouts, reminders and
// weigh-ins in one request (`?include=...`). The extra sections are optional
// so a worker that predates `?include` still renders (each card falls back to
// its own request).
export type DashboardBundle = DashboardData & {
  meals?: Meal[];
  workouts?: Workout[];
  reminders?: { reminders: Reminder[]; phoneLinked: boolean };
  weights?: WeightReading[];
  settings?: Settings;
  user?: { email?: string; name?: string | null; image?: string | null };
};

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

export const api = {
  dashboard: (date: string, signal?: AbortSignal) =>
    jget<DashboardData>(`/api/dashboard?date=${date}&tz=${new Date().getTimezoneOffset()}`, signal),
  dashboardBundle: (date: string, signal?: AbortSignal) =>
    jget<DashboardBundle>(
      `/api/dashboard?date=${date}&tz=${new Date().getTimezoneOffset()}&include=meals,workouts,reminders,weights,settings,user`,
      signal,
    ),
  whoami: () => jget<{ email: string }>(`/api/whoami`),
  targets: () => jget<Targets>(`/api/targets`),
  addWeight: (weightKg: number, bodyFatPct?: number | null, note?: string | null) =>
    jsend(`/api/weight`, "POST", { weightKg, bodyFatPct, note }),
  weightList: (signal?: AbortSignal) => jget<WeightReading[]>(`/api/weight`, signal),
  listReminders: (signal?: AbortSignal) => jget<{ reminders: Reminder[]; phoneLinked: boolean }>(`/api/reminders`, signal),
  deleteReminder: (id: string) => jsend(`/api/reminders/${id}`, "DELETE", {}),
  setReminderEnabled: (id: string, enabled: boolean) => jsend(`/api/reminders/${id}`, "PATCH", { enabled }),
  setWeightNote: (id: number, note: string | null) => jsend(`/api/weight/${id}`, "PATCH", { note }),
  addMeasurement: (site: string, valueCm: number) =>
    jsend(`/api/measurements`, "POST", { site, valueCm }),
  putNutrition: (d: NutritionDay) => jsend(`/api/nutrition`, "PUT", d),
  analyzeMeal: async (date: string, files: Blob[], note?: string): Promise<MealAnalysis> => {
    const fd = new FormData();
    files.forEach((f, i) => fd.append("photos", f, `meal-${i}.jpg`));
    if (note?.trim()) fd.append("note", note.trim());
    const r = await rawFetch(`/api/nutrition/analyze?date=${date}`, { method: "POST", body: fd });
    if (!r.ok) throw new Error(`analyze → ${r.status}: ${await r.text().catch(() => "")}`);
    return r.json() as Promise<MealAnalysis>;
  },
  describeMeal: async (date: string, text: string): Promise<MealAnalysis> => {
    const r = await rawFetch(`/api/nutrition/describe?date=${date}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (!r.ok) throw new Error(`describe → ${r.status}: ${await r.text().catch(() => "")}`);
    return r.json() as Promise<MealAnalysis>;
  },
  coach: async (messages: CoachMessage[], date?: string): Promise<{ reply: string }> => {
    const url = date ? `/api/agent?date=${date}` : `/api/agent`;
    const r = await rawFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages, date, tz: new Date().getTimezoneOffset() }),
    });
    if (!r.ok) throw new Error(`coach → ${r.status}: ${await r.text().catch(() => "")}`);
    return r.json() as Promise<{ reply: string }>;
  },
  // Streaming variant for the in-app chat: returns the raw Response so the
  // caller can read the NDJSON event stream off `.body`.
  // conversationId (null starts a new one) has the server save the turn.
  coachStream: async (
    messages: CoachMessage[],
    date: string,
    conversationId: string | null,
    signal?: AbortSignal,
  ): Promise<Response> => {
    const r = await rawFetch(`/api/agent/stream?date=${date}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages, date, tz: new Date().getTimezoneOffset(), conversationId }),
      signal,
    });
    if (!r.ok) throw new Error(`coach → ${r.status}: ${await r.text().catch(() => "")}`);
    return r;
  },
  // ---- Coach conversation history ----
  listConversations: (signal?: AbortSignal) => jget<CoachConversation[]>(`/api/agent/conversations`, signal),
  listConversationSummaries: async (signal?: AbortSignal): Promise<CoachConversationSummary[]> => {
    const r = await jget<{ conversations?: CoachConversationSummary[] } | CoachConversation[]>(
      `/api/agent/conversations?summary=1`,
      signal,
    );
    if (Array.isArray(r)) {
      return r.map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, messageCount: c.messages?.length ?? 0 }));
    }
    return r.conversations ?? [];
  },
  getConversation: async (id: string, signal?: AbortSignal): Promise<CoachConversation> => {
    const r = await jget<{ conversation?: CoachConversation } | CoachConversation>(
      `/api/agent/conversations/${encodeURIComponent(id)}`,
      signal,
    );
    return "conversation" in r && r.conversation ? r.conversation : (r as CoachConversation);
  },
  deleteConversation: (id: string) => jsend(`/api/agent/conversations/${id}`, "DELETE", undefined),
  meals: (date: string, signal?: AbortSignal) => jget<Meal[]>(`/api/nutrition/meals?date=${date}`, signal),
  workouts: (date: string, signal?: AbortSignal) =>
    jget<Workout[]>(`/api/workouts?date=${date}&tz=${new Date().getTimezoneOffset()}`, signal),
  deleteWorkout: (id: string) => jsend(`/api/workouts/${id}`, "DELETE", undefined),
  deleteMeal: (id: string) => jsend(`/api/nutrition/meals/${id}`, "DELETE", undefined),
  deleteItem: (id: number) => jsend(`/api/nutrition/items/${id}`, "DELETE", undefined),
  photoUrl: (key: string) => `/api/nutrition/photo/${key}`,
  listChannels: () => jget<Channel[]>(`/api/channels`),
  startPhoneLink: (phone: string) => jsend(`/api/channels/phone/start`, "POST", { phone }),
  verifyPhoneLink: async (phone: string, code: string): Promise<Channel> => {
    const r = await rawFetch(`/api/channels/phone/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ phone, code }),
    });
    if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `verify → ${r.status}`);
    return r.json() as Promise<Channel>;
  },
  deleteChannel: (id: string) => jsend(`/api/channels/${id}`, "DELETE", undefined),
  settings: () => jget<Settings>(`/api/settings`),
  updateSettings: (patch: Partial<Settings>) => jcall<Settings>(`/api/settings`, "PUT", patch),
  billing: () => jget<Billing>(`/api/billing`),
  billingPortal: async (): Promise<{ url: string }> => {
    const r = await rawFetch(`/api/billing/portal`, { method: "POST" });
    if (!r.ok) throw new Error(`portal → ${r.status}`);
    return r.json() as Promise<{ url: string }>;
  },
  listApiKeys: () => jget<ApiKey[]>(`/api/keys`),
  createApiKey: async (name: string, scopes: string[]): Promise<ApiKey & { token: string }> => {
    const r = await rawFetch(`/api/keys`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, scopes }),
    });
    if (!r.ok) throw new Error(`createApiKey → ${r.status}: ${await r.text().catch(() => "")}`);
    return r.json() as Promise<ApiKey & { token: string }>;
  },
  deleteApiKey: (id: string) => jsend(`/api/keys/${id}`, "DELETE", undefined),
  // ---- goal phases ----
  phases: (date: string) =>
    jget<{ active: Phase | null; phases: Phase[]; maintenance: { kcal: number; days: number } | null }>(`/api/phases?date=${date}`),
  startPhase: (date: string, input: PhaseInput) =>
    jcall<{ ok: true; phase: Phase; kcalSource: "given" | "estimated" | "unchanged"; maintenanceKcal: number | null }>(`/api/phases?date=${date}`, "POST", input),
  updatePhase: (id: string, date: string, input: PhaseInput) => jcall<{ ok: true; phase: Phase }>(`/api/phases/${id}?date=${date}`, "PATCH", input),
  endPhase: (id: string, date: string) => jcall<{ ok: true }>(`/api/phases/${id}/end?date=${date}`, "POST"),
  // ---- training ----
  trainingLibrary: (signal?: AbortSignal) => jget<TrainingLibrary>(`/api/training/library`, signal),
  trainingBootstrap: async (signal?: AbortSignal): Promise<TrainingBootstrap> => {
    const r = await jget<TrainingBootstrapRaw>(`/api/training/bootstrap`, signal);
    const raw = r.current;
    const current =
      raw && typeof raw === "object" && "active" in raw ? (raw.active ? raw.session : null) : (raw ?? null);
    return {
      mesocycles: r.mesocycles ?? [],
      active: r.active ?? null,
      current,
      library: r.library,
    };
  },
  mesocycles: (signal?: AbortSignal) =>
    jget<{ mesocycles: MesoSummary[]; active: MesoSummary | null }>(`/api/training/mesocycles`, signal),
  mesocycle: (id: string, signal?: AbortSignal) => jget<MesoDetail>(`/api/training/mesocycles/${id}`, signal),
  createMesocycle: (date: string, input: { name?: string; weeks: number; template?: string; days?: MesoPlanDay[]; notes?: string }) =>
    jcall<{ ok: true; mesocycle: MesoDetail }>(`/api/training/mesocycles?date=${date}`, "POST", input),
  updateMesocycle: (id: string, input: { name?: string; notes?: string | null; status?: "completed" | "abandoned" }) =>
    jcall<{ ok: true; mesocycle: MesoDetail }>(`/api/training/mesocycles/${id}`, "PATCH", input),
  deleteMesocycle: (id: string) => jcall<{ ok: true }>(`/api/training/mesocycles/${id}`, "DELETE"),
  currentSession: (signal?: AbortSignal) =>
    jget<{ active: false } | { active: true; session: TrainingSession }>(`/api/training/current`, signal),
  session: (mesoId: string, week: number, day: number, signal?: AbortSignal) =>
    jget<TrainingSession>(`/api/training/mesocycles/${mesoId}/sessions/${week}/${day}`, signal),
  completeSession: (mesoId: string, week: number, day: number) =>
    jcall<{ ok: true; next: { week: number; day: number; label: string | null } | null; mesoCompleted: boolean }>(
      `/api/training/mesocycles/${mesoId}/sessions/${week}/${day}/complete`,
      "POST",
    ),
  uncompleteSession: (mesoId: string, week: number, day: number) =>
    jcall<{ ok: true; next: { week: number; day: number; label: string | null } | null; mesoReopened: boolean }>(
      `/api/training/mesocycles/${mesoId}/sessions/${week}/${day}/uncomplete`,
      "POST",
    ),
  setFeedback: (mesoId: string, input: Partial<MuscleFeedback> & { week: number; day: number; muscle: string }) =>
    jcall<{ ok: true }>(`/api/training/mesocycles/${mesoId}/feedback`, "PUT", input),
  updateSet: (id: string, patch: { weightLb?: number | null; reps?: number | null; done?: boolean }) =>
    jcall<{ ok: true; set: TrainingSet }>(`/api/training/sets/${id}`, "PATCH", patch),
  deleteSet: (id: string) => jcall<{ ok: true }>(`/api/training/sets/${id}`, "DELETE"),
  addSet: (slotId: string, week: number) => jcall<{ ok: true; set: TrainingSet }>(`/api/training/slots/${slotId}/sets`, "POST", { week }),
  swapExercise: (slotId: string, exerciseId: string, fromWeek: number) =>
    jcall<{ ok: true }>(`/api/training/slots/${slotId}`, "PATCH", { exerciseId, fromWeek }),
  setAvatar: async (file: Blob): Promise<{ image: string }> => {
    const fd = new FormData();
    fd.append("photo", file, "avatar.jpg");
    const r = await rawFetch(`/api/profile/avatar`, { method: "POST", body: fd });
    if (!r.ok) throw new Error(`avatar → ${r.status}`);
    return r.json() as Promise<{ image: string }>;
  },
};

export const todayLocal = () => new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local tz
