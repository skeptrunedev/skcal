import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

// Lightweight stale-while-revalidate cache for the web client.
//
// Reads are synchronous from an in-memory map (hydrated from localStorage per
// signed-in user), so switching tabs or dates paints immediately with cached
// data and revalidates silently in the background. Concurrent requests for the
// same key share one in-flight Promise.

/** Cache keys shared by the views that seed and read them. */
export const CACHE_KEYS = {
  dashboard: (date: string) => `dashboard:${date}`,
  meals: (date: string) => `meals:${date}`,
  workouts: (date: string) => `workouts:${date}`,
  reminders: "reminders",
  weights: "weights:list",
  training: "training:bootstrap",
  trainingSession: (mesoId: string, week: number, day: number) => `training:session:${mesoId}:${week}:${day}`,
  coachSummaries: "coach:summaries",
  conversation: (id: string) => `coach:conversation:${id}`,
} as const;

type Entry<T> = { data: T; at: number };

const memory = new Map<string, Entry<unknown>>();
const listeners = new Map<string, Set<() => void>>();
const inflight = new Map<string, { promise: Promise<unknown>; controller: AbortController }>();
// Bumped on every write so a slow response can't clobber a newer optimistic
// mutation (or a newer seed) that landed while its request was in flight.
const versions = new Map<string, number>();

const STORAGE_PREFIX = "skcal.cache.";
let scope: string | null = null;
let hydrated = false;

const storageKey = (key: string) => `${STORAGE_PREFIX}${scope ?? "anon"}.${key}`;

function notify(key: string) {
  const subs = listeners.get(key);
  if (!subs) return;
  for (const cb of [...subs]) cb();
}

function notifyAll() {
  const cbs = new Set<() => void>();
  for (const subs of listeners.values()) for (const cb of subs) cbs.add(cb);
  for (const cb of cbs) cb();
}

function persist(key: string, entry: Entry<unknown>) {
  if (!scope) return;
  try {
    localStorage.setItem(storageKey(key), JSON.stringify({ d: entry.data, t: entry.at }));
  } catch {
    /* quota / private mode / disabled storage — cache still works in memory */
  }
}

function removePersisted(key: string) {
  try {
    localStorage.removeItem(storageKey(key));
  } catch {
    /* ignore */
  }
}

function abortAllInflight() {
  for (const { controller } of inflight.values()) controller.abort();
  inflight.clear();
}

/**
 * Namespace persisted cache by the signed-in user email. Called by App before
 * any cache reads so a fresh page load hydrates that user's cached data.
 */
export function setCacheScope(email: string | null) {
  if (email === scope && hydrated) return;
  abortAllInflight();
  memory.clear();
  scope = email;
  hydrated = true;
  if (email) {
    try {
      const prefix = `${STORAGE_PREFIX}${email}.`;
      const keys: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(prefix)) keys.push(k);
      }
      for (const sk of keys) {
        const raw = localStorage.getItem(sk);
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw) as { d?: unknown; t?: unknown };
          if (parsed && typeof parsed.t === "number" && "d" in parsed) {
            memory.set(sk.slice(prefix.length), { data: parsed.d, at: parsed.t });
          }
        } catch {
          /* drop a corrupt entry */
        }
      }
    } catch {
      /* storage unavailable */
    }
  }
  // App calls this during render when the session first resolves; defer the
  // notification so it can't schedule a subscriber update mid-render.
  if (listeners.size > 0) queueMicrotask(notifyAll);
}

export function getCacheScope(): string | null {
  return scope;
}

/** Synchronously read a cached value, if present. */
export function getCached<T>(key: string): T | undefined {
  return memory.get(key)?.data as T | undefined;
}

/** Age in ms of the cached value (null when nothing is cached). */
export function getCacheAge(key: string): number | null {
  const entry = memory.get(key);
  return entry ? Date.now() - entry.at : null;
}

/** Write server-bundle data into the cache and notify subscribers. */
export function seedCache<T>(key: string, data: T) {
  const entry: Entry<T> = { data, at: Date.now() };
  memory.set(key, entry);
  versions.set(key, (versions.get(key) ?? 0) + 1);
  persist(key, entry);
  notify(key);
}

/**
 * Optimistically update a cached value. The updater receives the previous
 * data (or undefined); returning the same reference is a no-op, returning
 * undefined deletes the key. Returns the new cached value.
 */
export function mutateCache<T>(key: string, updater: (prev: T | undefined) => T | undefined): T | undefined {
  const prev = memory.get(key)?.data as T | undefined;
  const next = updater(prev);
  if (next === prev) return prev;
  if (next === undefined) {
    invalidateCache(key);
    return undefined;
  }
  seedCache(key, next);
  return next;
}

/** Restore a snapshot captured with getCached (undefined clears the key). */
export function restoreCache<T>(key: string, previous: T | undefined) {
  if (previous === undefined) invalidateCache(key);
  else seedCache(key, previous);
}

/** Drop one cached key (memory + localStorage) and notify its subscribers. */
export function invalidateCache(key: string) {
  const had = memory.delete(key);
  versions.set(key, (versions.get(key) ?? 0) + 1);
  removePersisted(key);
  if (had) notify(key);
}

/** Clear every cached value and its persisted copy (sign-out / account switch). */
export function clearCache() {
  abortAllInflight();
  memory.clear();
  versions.clear();
  scope = null;
  hydrated = false;
  try {
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(STORAGE_PREFIX)) doomed.push(k);
    }
    for (const k of doomed) localStorage.removeItem(k);
  } catch {
    /* storage unavailable */
  }
  notifyAll();
}

function isAbortError(e: unknown): boolean {
  return (e as { name?: string } | null)?.name === "AbortError";
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function fetchResource<T>(
  key: string,
  fetcher: (signal?: AbortSignal) => Promise<T>,
  opts?: { force?: boolean; staleTime?: number },
): Promise<T> {
  const staleTime = opts?.staleTime ?? 30_000;
  const existing = memory.get(key);
  if (!opts?.force && existing && Date.now() - existing.at <= staleTime) return existing.data as T;
  const pending = inflight.get(key);
  if (pending) return pending.promise as Promise<T>;

  const controller = new AbortController();
  const version = versions.get(key) ?? 0;
  let promise: Promise<T>;
  promise = (async () => {
    try {
      const data = await fetcher(controller.signal);
      // Skip the write if a mutation or clear bumped the key while we waited.
      if ((versions.get(key) ?? 0) === version) seedCache(key, data);
      return data;
    } finally {
      if (inflight.get(key)?.controller === controller) inflight.delete(key);
    }
  })();
  inflight.set(key, { promise, controller });
  return promise;
}

/** Fetch and populate a key only when missing/stale (best-effort, no throw). */
export async function prefetchCache<T>(
  key: string,
  fetcher: (signal?: AbortSignal) => Promise<T>,
  opts?: { force?: boolean; staleTime?: number },
): Promise<T | undefined> {
  try {
    return await fetchResource(key, fetcher, opts);
  } catch {
    return undefined;
  }
}

/** Subscribe to a single cached value; returns undefined until populated. */
export function useCached<T>(key: string | null): T | undefined {
  const subscribe = useCallback(
    (cb: () => void) => {
      if (!key) return () => {};
      let set = listeners.get(key);
      if (!set) {
        set = new Set();
        listeners.set(key, set);
      }
      set.add(cb);
      return () => {
        set!.delete(cb);
        if (set!.size === 0) listeners.delete(key);
      };
    },
    [key],
  );
  const getSnapshot = useCallback(
    () => (key ? (memory.get(key)?.data as T | undefined) : undefined),
    [key],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export type UseResourceOptions = { staleTime?: number; enabled?: boolean };

/**
 * SWR read hook. `data` is available synchronously when cached; a missing or
 * stale entry triggers a background fetch (deduped per key). `refresh()`
 * forces a revalidation.
 */
export function useResource<T>(
  key: string | null,
  fetcher: (signal?: AbortSignal) => Promise<T>,
  opts?: UseResourceOptions,
) {
  const staleTime = opts?.staleTime ?? 30_000;
  const enabled = opts?.enabled ?? true;
  const activeKey = enabled ? key : null;
  const data = useCached<T>(activeKey);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const [error, setError] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setError(null);
    setFetching(false);
    if (!activeKey) return;
    const entry = memory.get(activeKey);
    if (entry && Date.now() - entry.at <= staleTime) return;
    let cancelled = false;
    setFetching(true);
    fetchResource(activeKey, (signal) => fetcherRef.current(signal), { staleTime })
      .then(() => {
        if (!cancelled) setError(null);
      })
      .catch((e) => {
        if (!cancelled && !isAbortError(e)) setError(errorMessage(e));
      })
      .finally(() => {
        if (!cancelled) setFetching(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeKey, staleTime]);

  const refresh = useCallback(
    async (o?: { force?: boolean }) => {
      if (!activeKey) return;
      setFetching(true);
      try {
        await fetchResource(activeKey, (signal) => fetcherRef.current(signal), {
          force: o?.force ?? true,
          staleTime,
        });
        if (mountedRef.current) setError(null);
      } catch (e) {
        if (!isAbortError(e) && mountedRef.current) setError(errorMessage(e));
      } finally {
        if (mountedRef.current) setFetching(false);
      }
    },
    [activeKey, staleTime],
  );

  return {
    data,
    error,
    loading: data === undefined && fetching,
    refreshing: fetching && data !== undefined,
    refresh,
  };
}
