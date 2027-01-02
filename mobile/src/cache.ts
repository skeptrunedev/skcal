// Small SWR cache: an in-memory Map for instant renders, persisted to a JSON
// file on native (localStorage on the web preview) so a cold launch paints
// cached data before the network answers. Requests are deduped per key.
import { Platform } from "react-native";
import { File, Paths } from "expo-file-system";

type Entry = { value: unknown; updatedAt: number };
type Listener = (key: string) => void;

const WEB = Platform.OS === "web";
const STORAGE_KEY = "skcal_cache_v1";
const CACHE_FILE = "skcal-cache.json";
const WRITE_DEBOUNCE_MS = 200;

const mem = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();
const listeners = new Set<Listener>();
let epoch = 0;
let writeTimer: ReturnType<typeof setTimeout> | null = null;
let hydrated: Promise<void> | null = null;

/** Cache keys shared across screens. */
export const cacheKeys = {
  dashboard: (day: string) => `dashboard:${day}`,
  trainingBootstrap: "training:bootstrap",
  trainingLibrary: "training:library",
  trainingList: "training:list",
  trainingSession: "training:session",
  meso: (id: string) => `training:meso:${id}`,
  conversations: "conversations:summary",
  conversation: (id: string) => `conversation:${id}`,
  user: "account:user",
  settings: "account:settings",
};

function notify(key: string) {
  for (const l of listeners) {
    try {
      l(key);
    } catch {
      // a listener must never break cache mutations
    }
  }
}

export function subscribeCache(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function getFile(): File | null {
  if (WEB) return null;
  try {
    return new File(Paths.document, CACHE_FILE);
  } catch {
    return null;
  }
}

function serialize(): string {
  return JSON.stringify([...mem.entries()].map(([k, e]) => [k, e] as [string, Entry]));
}

function persistNow() {
  writeTimer = null;
  const json = serialize();
  if (WEB) {
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, json);
    } catch {
      // storage full / unavailable: memory cache still works
    }
    return;
  }
  try {
    const f = getFile();
    if (!f) return;
    if (!f.exists) f.create();
    f.write(json);
  } catch {
    // disk write failures are non-fatal
  }
}

function schedulePersist() {
  if (writeTimer != null) return;
  writeTimer = setTimeout(persistNow, WRITE_DEBOUNCE_MS);
}

export function getCached<T>(key: string): T | undefined {
  const e = mem.get(key);
  return e ? (e.value as T) : undefined;
}

export function setCached<T>(key: string, value: T): void {
  mem.set(key, { value, updatedAt: Date.now() });
  schedulePersist();
  notify(key);
}

export function mutateCached<T>(
  key: string,
  updater: (prev: T | undefined) => T | undefined,
): T | undefined {
  const prev = getCached<T>(key);
  const next = updater(prev);
  if (next === undefined) {
    mem.delete(key);
    schedulePersist();
    notify(key);
    return undefined;
  }
  setCached(key, next);
  return next;
}

export async function clearCache(): Promise<void> {
  epoch++;
  hydrated = null;
  inflight.clear();
  mem.clear();
  if (writeTimer != null) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
  if (WEB) {
    try {
      globalThis.localStorage?.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  } else {
    try {
      const f = getFile();
      if (f?.exists) f.delete();
    } catch {
      // ignore
    }
  }
  notify("");
}

/** Load the persisted cache into memory once. Safe to call from several places. */
export function hydrateCache(): Promise<void> {
  if (hydrated) return hydrated;
  hydrated = (async () => {
    try {
      let raw: string | null = null;
      if (WEB) raw = globalThis.localStorage?.getItem(STORAGE_KEY) ?? null;
      else {
        const f = getFile();
        if (f?.exists) raw = await f.text();
      }
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (!Array.isArray(item) || item.length !== 2) continue;
        const [k, e] = item as [unknown, unknown];
        if (typeof k !== "string" || !e || typeof e !== "object") continue;
        const entry = e as Entry;
        if (typeof entry.updatedAt !== "number") continue;
        // Don't clobber anything written while hydration was in flight.
        const existing = mem.get(k);
        if (!existing || existing.updatedAt < entry.updatedAt) mem.set(k, entry);
      }
    } catch {
      // corrupt or missing cache: start empty
    }
  })();
  return hydrated;
}

/** Deduplicate concurrent fetches for the same cache key. */
export function fetchShared<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;
  const p = fetcher().finally(() => {
    if (inflight.get(key) === p) inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

/** Fetch and store under `key` (deduped while in flight). */
export async function swr<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  const startedEpoch = epoch;
  const data = await fetchShared(key, fetcher);
  // Skip writing a stale response that landed after sign-out.
  if (startedEpoch === epoch) setCached(key, data);
  return data;
}
