import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { PanelLeft, Plus } from "lucide-react";
import type { AppMode, DashboardData, Settings } from "../shared/types";
import { api, isUnauthorized, setUnauthorizedHandler, todayLocal } from "./api";
import type { Billing, DashboardBundle } from "./api";
import {
  CACHE_KEYS,
  clearCache,
  getCacheAge,
  prefetchCache,
  seedCache,
  setCacheScope,
  useCached,
} from "./cache";
import { shiftDay } from "./dates";
import { Dashboard } from "./Dashboard";
import { AddSheet } from "./AddSheet";
import { type View } from "./BottomNav";
import { NavDrawer } from "./NavDrawer";
import { useCoachHistory, type CoachHistory } from "./coach-history";
import { SignIn } from "./SignIn";
import { useSession, signOut } from "./auth-client";

// Heavy views/modals are split into their own chunks and warmed on hover/touch
// from the nav drawer, so Today and SignIn never download them on first paint.
const CoachThread = lazy(() => import("./Coach").then((m) => ({ default: m.CoachThread })));
const Train = lazy(() => import("./Train").then((m) => ({ default: m.Train })));
const McpInstall = lazy(() => import("./McpInstall").then((m) => ({ default: m.McpInstall })));
const ApiKeys = lazy(() => import("./ApiKeys").then((m) => ({ default: m.ApiKeys })));
const LinkedNumbers = lazy(() => import("./LinkedNumbers").then((m) => ({ default: m.LinkedNumbers })));

// We own scroll position per history entry, so stop the browser from guessing.
if (typeof history !== "undefined" && "scrollRestoration" in history) {
  history.scrollRestoration = "manual";
}
const REDUCE_MOTION =
  typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

type HistoryState = { view: View; scroll: number };

// Where an App Store subscriber manages or cancels their plan.
const APPLE_SUBSCRIPTIONS_URL = "https://apps.apple.com/account/subscriptions";
// Background revalidation thresholds.
const VISIBLE_STALE_MS = 30_000;
const JUST_SEEDED_MS = 5_000;

// Cross-fade a view swap with the View Transitions API; instant swap when
// unsupported or reduced motion is requested. `apply` must mutate the DOM
// synchronously (we flushSync inside it), so the transition captures it.
function viewTransition(apply: () => void) {
  const doc = document as Document & {
    startViewTransition?: (cb: () => void) => { ready?: Promise<void>; finished?: Promise<void> };
  };
  if (REDUCE_MOTION || typeof doc.startViewTransition !== "function") {
    apply();
    return;
  }
  // A rapid second navigation (e.g. Back then Forward) skips the in-flight
  // transition, rejecting these promises with a benign AbortError — swallow it.
  const t = doc.startViewTransition(apply);
  t?.ready?.catch(() => {});
  t?.finished?.catch(() => {});
}

// Re-apply a target scroll across a few frames: async content (e.g. the food
// log) can grow the page right after a view swap, so a single scrollTo would
// clamp short. Stop once we reach it or after ~650ms.
function restoreScroll(y: number) {
  if (y <= 0) {
    window.scrollTo(0, 0);
    return;
  }
  let tries = 0;
  const tick = () => {
    window.scrollTo(0, y);
    if (Math.abs(window.scrollY - y) > 1 && ++tries < 40) requestAnimationFrame(tick);
  };
  tick();
}

// True when the most recent weigh-in falls on today (local date). The trend is
// raw readings in ascending time order, so the last point is the latest.
function weightLoggedToday(data: DashboardData | null): boolean {
  const last = data?.weight.trend.at(-1);
  if (!last) return false;
  return new Date(last.ts).toLocaleDateString("en-CA") === todayLocal();
}

function readView(): View {
  const s = (typeof history !== "undefined" ? history.state : null) as Partial<HistoryState> | null;
  if (s?.view === "today" || s?.view === "train" || s?.view === "coach") return s.view;
  const path = typeof location !== "undefined" ? location.pathname : "/";
  if (path.startsWith("/agent")) return "coach";
  if (path.startsWith("/train")) return "train";
  return "today";
}

// Real URL path for a view (root is Today; the coach view is branded "agent").
// An open conversation is addressable at /agent/c/:id so refresh/deep links
// land back in it.
const viewPath = (v: View, convId: string | null = null) =>
  v === "coach" ? (convId ? `/agent/c/${encodeURIComponent(convId)}` : "/agent") : v === "train" ? "/train" : "/";

const convIdFromPath = (path: string): string | null => {
  const m = /^\/agent\/c\/([^/]+)/.exec(path);
  return m ? decodeURIComponent(m[1]) : null;
};

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

// Last signed-in identity, cached so a cold load can paint Today from cache
// and start the dashboard bundle in parallel with /api/auth/get-session.
type LastUser = { email: string; name: string | null; image: string | null };
const LAST_USER_KEY = "skcal-last-user";

function readLastUser(): LastUser | null {
  try {
    const raw = localStorage.getItem(LAST_USER_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<LastUser>;
    if (typeof v?.email !== "string" || !v.email) return null;
    return {
      email: v.email,
      name: typeof v.name === "string" ? v.name : null,
      image: typeof v.image === "string" ? v.image : null,
    };
  } catch {
    return null;
  }
}

function writeLastUser(u: LastUser) {
  try {
    localStorage.setItem(LAST_USER_KEY, JSON.stringify(u));
  } catch {
    /* storage unavailable */
  }
}

function clearLastUser() {
  try {
    localStorage.removeItem(LAST_USER_KEY);
  } catch {
    /* storage unavailable */
  }
}

export default function App() {
  // Better Auth session gates the whole app: signed out → the sign-in screen,
  // signed in → the tracker. `isPending` is the initial session fetch; while
  // it's pending we optimistically use the cached identity below.
  const { data: session, isPending } = useSession();
  const sessionUser = !isPending ? session?.user ?? null : null;
  const sessionEmail = sessionUser?.email ?? null;
  const [cachedUser, setCachedUser] = useState<LastUser | null>(() => readLastUser());
  const [authRevoked, setAuthRevoked] = useState(false);
  const optimisticUser = isPending && !authRevoked ? cachedUser : null;
  const activeUser = sessionUser ?? optimisticUser;
  const email = activeUser?.email ?? null;
  // Namespace the SWR cache (and hydrate it from localStorage) before any
  // cache read below. Idempotent per email.
  if (email) setCacheScope(email);
  // Session carries the profile image (Gravatar/Google/uploaded); override it
  // locally after an upload so the new avatar shows without a session refetch.
  const [avatarOverride, setAvatarOverride] = useState<string | null>(null);
  const [bundleAvatar, setBundleAvatar] = useState<string | null>(null);
  const avatar = avatarOverride ?? sessionUser?.image ?? bundleAvatar ?? optimisticUser?.image ?? null;

  // Any 401 from an API call means the session is gone: drop the cached
  // identity + data and show the sign-in screen.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      clearLastUser();
      setCachedUser(null);
      setBundleAvatar(null);
      setAuthRevoked(true);
      clearCache();
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  // Remember the signed-in user summary for the next cold load.
  useEffect(() => {
    if (!sessionUser?.email) return;
    const next: LastUser = {
      email: sessionUser.email,
      name: sessionUser.name ?? null,
      image: sessionUser.image ?? null,
    };
    setCachedUser((prev) =>
      prev && prev.email === next.email && prev.name === next.name && prev.image === next.image ? prev : next,
    );
  }, [sessionUser?.email, sessionUser?.name, sessionUser?.image]);

  useEffect(() => {
    if (cachedUser) writeLastUser(cachedUser);
  }, [cachedUser]);

  // Session resolved as signed out: forget the cached identity and cache.
  useEffect(() => {
    if (isPending || sessionEmail) return;
    clearLastUser();
    setCachedUser(null);
    setBundleAvatar(null);
    clearCache();
  }, [isPending, sessionEmail]);

  // The day everything on Today reflects (weight, nutrition, food log).
  const [day, setDay] = useState(() => todayLocal());
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<View>(readView);
  const [adding, setAdding] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  const [numbersOpen, setNumbersOpen] = useState(false);
  // A live subscription bought before skcal went free, if the account has one.
  // Loaded lazily the first time the profile menu opens (it only adds "Billing",
  // so the first paint doesn't pay for it).
  const [billing, setBilling] = useState<Billing | null>(null);
  const billingRequestedRef = useRef(false);
  useEffect(() => {
    billingRequestedRef.current = false;
    setBilling(null);
    setBundleAvatar(null);
  }, [email]);
  const ensureBilling = useCallback(() => {
    if (!email || billingRequestedRef.current) return;
    billingRequestedRef.current = true;
    api
      .billing()
      .then(setBilling)
      .catch(() => {
        billingRequestedRef.current = false;
      });
  }, [email]);
  // Account-wide app mode (shared with the iOS and Android apps). "workout"
  // strips calories, food, the scale, and weigh-ins out of every screen.
  const [mode, setMode] = useState<AppMode>("full");
  // False for a new account: the app opens on the agent's setup interview.
  // Null until settings arrive (from the dashboard bundle, or the fallback).
  const [onboarded, setOnboarded] = useState<boolean | null>(null);
  // Optimistic: flip the UI now, adopt what the server stored, and fall back
  // to the previous mode if the save fails.
  const changeMode = useCallback(
    (next: AppMode) => {
      const prev = mode;
      setMode(next);
      api
        .updateSettings({ mode: next })
        .then((s) => setMode(s.mode))
        .catch(() => setMode(prev));
    },
    [mode],
  );
  const workoutOnly = mode === "workout";
  // Desktop: whether the persistent sidebar is collapsed (remembered).
  const [navCollapsed, setNavCollapsed] = useState(() => localStorage.getItem("skcal-nav-collapsed") === "1");
  const coach = useCoachHistory(email);
  const viewRef = useRef(view);
  viewRef.current = view;
  const onboardingDismissedRef = useRef(false);
  useEffect(() => {
    onboardingDismissedRef.current = false;
  }, [email]);

  // Hydrate app mode + onboarding state from either the dashboard bundle or
  // the legacy /api/settings fallback.
  const applySettings = useCallback((s: Settings) => {
    setMode(s.mode);
    setOnboarded(s.onboarded);
    if (!s.onboarded && !onboardingDismissedRef.current && viewRef.current !== "coach") {
      setView("coach");
      history.replaceState({ view: "coach", scroll: 0 } satisfies HistoryState, "", viewPath("coach"));
    }
  }, []);

  // Conversation summaries load lazily only when the coach view opens or the
  // nav drawer is opened — not on Today's initial paint.
  const ensureCoachHistory = coach.ensureLoaded;
  useEffect(() => {
    if (!email) return;
    if (view === "coach" || drawerOpen) ensureCoachHistory();
  }, [email, view, drawerOpen, ensureCoachHistory]);

  // Conversation id the URL currently reflects. A ref (not state): `navigate`
  // and the popstate handler need the fresh value before React re-renders the
  // new coach session.
  const urlConvIdRef = useRef<string | null>(convIdFromPath(location.pathname));

  // Push a history entry for a conversation switch while already on the coach
  // view (cross-view swaps get their URL from `navigate` instead).
  const pushConvUrl = useCallback(() => {
    const url = viewPath("coach", urlConvIdRef.current);
    if (location.pathname === url) return;
    history.replaceState({ view: "coach", scroll: window.scrollY } satisfies HistoryState, "");
    history.pushState({ view: "coach", scroll: 0 } satisfies HistoryState, "", url);
  }, []);

  // Coach handlers wrapped with URL upkeep (the hook itself stays URL-free).
  const openConversation = useCallback(
    (conv: { id: string }) => {
      urlConvIdRef.current = conv.id;
      coach.openConversation(conv);
      if (viewRef.current === "coach") pushConvUrl();
    },
    [coach.openConversation, pushConvUrl],
  );
  const newChat = useCallback(() => {
    urlConvIdRef.current = null;
    coach.newChat();
    if (viewRef.current === "coach") pushConvUrl();
  }, [coach.newChat, pushConvUrl]);
  // First turn persisted: the session gained an id — reflect it in the URL
  // without adding a history entry mid-conversation.
  // During setup, also re-read settings: the agent finishes onboarding (and
  // may switch to workouts only) from inside the conversation.
  const onPersisted = useCallback(
    (id: string, firstUserText?: string) => {
      coach.onPersisted(id, firstUserText);
      if (urlConvIdRef.current == null && viewRef.current === "coach") {
        urlConvIdRef.current = id;
        history.replaceState(history.state, "", viewPath("coach", id));
      }
      if (onboarded === false)
        api
          .settings()
          .then((s) => {
            setMode(s.mode);
            setOnboarded(s.onboarded);
          })
          .catch(() => {});
    },
    [coach.onPersisted, onboarded],
  );
  const removeConversation = useCallback(
    async (id: string) => {
      await coach.removeConversation(id);
      // Deleting the open conversation resets the session to a fresh chat;
      // rewrite (not push) the URL to match.
      if (urlConvIdRef.current === id) {
        urlConvIdRef.current = null;
        if (viewRef.current === "coach") history.replaceState(history.state, "", viewPath("coach"));
      }
    },
    [coach.removeConversation],
  );
  const coachNav: CoachHistory = { ...coach, openConversation, newChat, onPersisted, removeConversation };

  // Deep link (/agent/c/:id on load): open that conversation once the list
  // arrives; a bad/foreign id falls back to the fresh chat and a clean /agent
  // URL. Skipped if the user already started chatting.
  useEffect(() => {
    const id = urlConvIdRef.current;
    if (!coach.loaded || !id || coach.session.convId) return;
    if (!coach.openById(id)) {
      urlConvIdRef.current = null;
      history.replaceState(history.state, "", viewPath("coach"));
    }
  }, [coach.loaded, coach.openById, coach.session.convId]);

  useEffect(() => {
    localStorage.setItem("skcal-nav-collapsed", navCollapsed ? "1" : "0");
  }, [navCollapsed]);

  // Cross-fade to a view and land at `scroll` (re-applying as content settles).
  const swapView = useCallback((next: View, scroll: number) => {
    viewTransition(() => {
      flushSync(() => setView(next));
      window.scrollTo(0, scroll);
    });
    if (scroll > 0) restoreScroll(scroll);
  }, []);

  // Navigate between views: push a history entry (so Back/Forward work),
  // remember where we were scrolled, cross-fade, and start the new view at top.
  const navigate = useCallback(
    (next: View) => {
      setDrawerOpen(false);
      if (next === viewRef.current) return;
      history.replaceState({ view: viewRef.current, scroll: window.scrollY } satisfies HistoryState, "");
      history.pushState({ view: next, scroll: 0 } satisfies HistoryState, "", viewPath(next, urlConvIdRef.current));
      swapView(next, 0);
    },
    [swapView],
  );

  const skipOnboarding = useCallback(() => {
    onboardingDismissedRef.current = true;
    setOnboarded(true);
    navigate("today");
    api.updateSettings({ onboarded: true }).catch(() => {});
  }, [navigate]);

  // Back/Forward: swap to the entry's view and restore its saved scroll.
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const st = (e.state ?? null) as Partial<HistoryState> | null;
      const next: View =
        st?.view === "today" || st?.view === "train" || st?.view === "coach" ? st.view : readView();
      swapView(next, st?.scroll ?? 0);
      // Best-effort: sync the open conversation to what the URL points at
      // (plain /agent, or an id no longer in the list, means a fresh chat).
      const id = convIdFromPath(location.pathname);
      if (next === "coach" && id !== urlConvIdRef.current) {
        urlConvIdRef.current = id;
        if (!id || !coach.openById(id)) coach.newChat();
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [swapView, coach.openById, coach.newChat]);

  // Seed the first entry, then keep its scroll up to date as the user scrolls.
  // replaceState is throttled (trailing edge) so scrolling doesn't serialize
  // history state every frame.
  useEffect(() => {
    // We restore scroll ourselves on Back/Forward; the browser's native restore
    // fires against the OLD view's DOM (clamping to 0) and its scroll event
    // would clobber the entry's saved position before we read it.
    if ("scrollRestoration" in history) history.scrollRestoration = "manual";
    const cur = (history.state ?? null) as Partial<HistoryState> | null;
    if (cur?.view == null) history.replaceState({ view: viewRef.current, scroll: 0 } satisfies HistoryState, "");
    let raf = 0;
    let timer = 0;
    let lastWrite = 0;
    const writeScroll = () => {
      timer = 0;
      const st = (history.state ?? {}) as Partial<HistoryState>;
      // Only record scroll for the view that's actually on screen — during a
      // swap, stray scroll events must not overwrite another entry's memory.
      if (st.view != null && st.view !== viewRef.current) return;
      history.replaceState({ view: st.view ?? viewRef.current, scroll: window.scrollY } satisfies HistoryState, "");
      lastWrite = Date.now();
    };
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const wait = 200 - (Date.now() - lastWrite);
        if (wait <= 0) {
          if (timer) {
            window.clearTimeout(timer);
            timer = 0;
          }
          writeScroll();
        } else if (!timer) {
          timer = window.setTimeout(writeScroll, wait);
        }
      });
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(raf);
      if (timer) window.clearTimeout(timer);
    };
  }, []);

  // ---- Today data: one dashboard bundle request seeds every cached card ----
  const dayRef = useRef(day);
  dayRef.current = day;
  const emailRef = useRef(email);
  emailRef.current = email;
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const settingsFallbackRef = useRef<string | null>(null);

  // Only used when the dashboard bundle predates `include=settings`; a bundle
  // that carries settings hydrates mode/onboarded with no extra request.
  const ensureSettingsFallback = useCallback(() => {
    const forEmail = emailRef.current;
    if (!forEmail || settingsFallbackRef.current === forEmail) return;
    settingsFallbackRef.current = forEmail;
    api
      .settings()
      .then((s) => applySettings(s))
      .catch((e) => {
        if (settingsFallbackRef.current === forEmail) settingsFallbackRef.current = null;
        if (isUnauthorized(e)) return;
      });
  }, [applySettings]);

  const seedDashboardBundle = useCallback((d: string, b: DashboardBundle): DashboardData => {
    if (b.meals) seedCache(CACHE_KEYS.meals(d), b.meals);
    if (b.workouts) seedCache(CACHE_KEYS.workouts(d), b.workouts);
    if (b.reminders) seedCache(CACHE_KEYS.reminders, b.reminders);
    if (b.weights) seedCache(CACHE_KEYS.weights, b.weights);
    const core: DashboardData = {
      weight: b.weight,
      targets: b.targets,
      measurementsLatest: b.measurementsLatest,
      shoulderToWaist: b.shoulderToWaist,
      nutritionToday: b.nutritionToday,
      phase: b.phase,
    };
    seedCache(CACHE_KEYS.dashboard(d), core);
    return core;
  }, []);

  const fetchDay = useCallback(
    async (d: string, signal?: AbortSignal): Promise<DashboardData> => {
      const b = await api.dashboardBundle(d, signal);
      if (b.settings) applySettings(b.settings);
      else ensureSettingsFallback();
      if (b.user?.image !== undefined) {
        setBundleAvatar(b.user.image ?? null);
        if (b.user.email) {
          const image = b.user.image ?? null;
          setCachedUser((prev) =>
            prev && prev.email === b.user?.email && prev.image !== image ? { ...prev, image } : prev,
          );
        }
      }
      return seedDashboardBundle(d, b);
    },
    [applySettings, ensureSettingsFallback, seedDashboardBundle],
  );

  const load = useCallback(
    (opts?: { force?: boolean }) => {
      const d = dayRef.current;
      if (!emailRef.current) return;
      // Sequence + abort guard: a rapid date navigation cancels the previous
      // request and ignores its (late) settlement.
      const seq = ++loadSeqRef.current;
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
      const key = CACHE_KEYS.dashboard(d);
      const age = getCacheAge(key);
      if (!opts?.force && age != null && age < JUST_SEEDED_MS) {
        setError(null);
        ensureSettingsFallback();
        return;
      }
      setError(null);
      const ac = new AbortController();
      loadAbortRef.current = ac;
      fetchDay(d, ac.signal)
        .then(() => {
          if (seq === loadSeqRef.current) setError(null);
        })
        .catch((e) => {
          if (ac.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) return;
          if (isUnauthorized(e)) return;
          if (seq === loadSeqRef.current) setError(String(e));
        });
    },
    [fetchDay],
  );

  // refresh dashboard totals AND re-seed every cached child list from the
  // single bundle request.
  const reloadAll = useCallback(() => {
    load({ force: true });
  }, [load]);

  // Only load the dashboard once we have a signed-in identity.
  useEffect(() => {
    if (email) load();
    else {
      loadAbortRef.current?.abort();
      loadSeqRef.current += 1;
    }
  }, [email, day, load]);

  useEffect(() => () => loadAbortRef.current?.abort(), []);

  // Keep the displayed dashboard in sync with the cache (instant on switch).
  const data = useCached<DashboardData>(email ? CACHE_KEYS.dashboard(day) : null) ?? null;

  // Idle prefetch of the adjacent days so flipping the day strip paints from
  // cache with no request on the critical path.
  const prefetchDay = useCallback(
    (d: string) => {
      const key = CACHE_KEYS.dashboard(d);
      const age = getCacheAge(key);
      if (age != null && age < VISIBLE_STALE_MS) return;
      void prefetchCache<DashboardData>(key, (signal) => fetchDay(d, signal), { staleTime: VISIBLE_STALE_MS });
    },
    [fetchDay],
  );

  useEffect(() => {
    if (!email) return;
    let cancelled = false;
    let timer = 0;
    const run = () => {
      if (cancelled) return;
      prefetchDay(shiftDay(day, -1));
      prefetchDay(shiftDay(day, 1));
    };
    const w = window as IdleWindow;
    if (typeof w.requestIdleCallback === "function") {
      const id = w.requestIdleCallback(run, { timeout: 1500 });
      return () => {
        cancelled = true;
        w.cancelIdleCallback?.(id);
      };
    }
    timer = window.setTimeout(run, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [day, email, prefetchDay]);

  const revalidateTodayIfStale = useCallback((thresholdMs = VISIBLE_STALE_MS) => {
    const age = getCacheAge(CACHE_KEYS.dashboard(dayRef.current));
    if (age == null || age > thresholdMs) load({ force: true });
  }, [load]);

  // Landing back on Today revalidates silently when the cached snapshot is
  // stale: the agent (or the iMessage agent, while this tab sat in the
  // background) may have logged food since the last fetch.
  const prevViewRef = useRef(view);
  useEffect(() => {
    const prev = prevViewRef.current;
    prevViewRef.current = view;
    if (view === "today" && prev !== "today") revalidateTodayIfStale();
  }, [view, revalidateTodayIfStale]);
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible" && viewRef.current === "today") revalidateTodayIfStale();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [revalidateTodayIfStale]);
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setDrawerOpen(false);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  // Auth was rejected (401) or the session resolved signed out.
  if (authRevoked) return <SignIn />;
  // Wait for the session only when we have no cached identity to paint with.
  if (!email) {
    if (isPending) return <div className="app" />;
    return <SignIn />;
  }

  const signOutAndReload = async () => {
    clearLastUser();
    setCachedUser(null);
    clearCache();
    await signOut();
    // Drop any signed-in view state and re-render the gate.
    window.location.reload();
  };

  return (
    <div className={`app ${navCollapsed ? "nav-collapsed" : ""}`}>
      <NavDrawer
        view={view}
        onNavigate={navigate}
        onAdd={
          workoutOnly
            ? null
            : () => {
                setDrawerOpen(false);
                setAdding(true);
              }
        }
        mode={mode}
        onModeChange={changeMode}
        open={drawerOpen}
        // Mobile: close the drawer. Desktop: collapse the persistent sidebar.
        onClose={() => {
          setDrawerOpen(false);
          setNavCollapsed(true);
        }}
        onExpand={() => setNavCollapsed(false)}
        email={email}
        avatar={avatar}
        onAvatarChange={setAvatarOverride}
        onSignOut={signOutAndReload}
        onInstallMcp={() => {
          setDrawerOpen(false);
          setMcpOpen(true);
        }}
        onApiKeys={() => {
          setDrawerOpen(false);
          setKeysOpen(true);
        }}
        onLinkedNumbers={() => {
          setDrawerOpen(false);
          setNumbersOpen(true);
        }}
        onBilling={
          billing?.source === "apple"
            ? () => {
                setDrawerOpen(false);
                window.location.href = APPLE_SUBSCRIPTIONS_URL;
              }
            : billing?.source === "stripe"
              ? async () => {
                  setDrawerOpen(false);
                  const { url } = await api.billingPortal().catch(() => ({ url: "" }));
                  if (url) window.location.href = url;
                }
              : null
        }
        onProfileOpen={ensureBilling}
        coach={coachNav}
      />

      <div className="app-body">
        <header className="topbar">
          <button
            className="nav-icon-btn topbar-menu"
            onClick={() => {
              setNavCollapsed(false);
              setDrawerOpen(true);
            }}
            aria-label="Menu"
          >
            <PanelLeft />
          </button>
          <span className="topbar-title">{view === "coach" ? "Agent" : view === "train" ? "Train" : "Today"}</span>
          {view === "today" && !workoutOnly && (
            <button className="nav-icon-btn topbar-add" onClick={() => setAdding(true)} aria-label="Log entry">
              <Plus />
            </button>
          )}
        </header>

        <main className={`shell ${view === "coach" ? "shell-coach" : ""}`}>
          {error && <p className="form-err">{error}</p>}
          {view === "today" && !data && !error && <p className="meta">loading…</p>}
          {data && view === "today" && (
            <Dashboard data={data} date={day} onDateChange={setDay} onChange={reloadAll} workoutOnly={workoutOnly} />
          )}
          {view === "train" && (
            <Suspense fallback={<p className="meta">loading…</p>}>
              <Train />
            </Suspense>
          )}
          {view === "coach" && (
            <Suspense fallback={<p className="meta">loading…</p>}>
              {coach.session.loading ? (
                <p className="meta">loading…</p>
              ) : (
                <CoachThread
                  key={coach.session.key}
                  initialMessages={coach.session.messages}
                  initialConversationId={coach.session.convId}
                  onPersisted={onPersisted}
                  workoutOnly={workoutOnly}
                  onboarding={onboarded === false}
                  onSkipOnboarding={skipOnboarding}
                />
              )}
            </Suspense>
          )}
        </main>
      </div>

      {adding && !workoutOnly && (
        <AddSheet
          onClose={() => setAdding(false)}
          onChange={reloadAll}
          date={day}
          // If today's weigh-in is already logged, open straight to nutrition.
          defaultTab={weightLoggedToday(data) ? "nutrition" : "weight"}
        />
      )}

      <Suspense fallback={null}>
        {mcpOpen && <McpInstall onClose={() => setMcpOpen(false)} />}
        {keysOpen && <ApiKeys onClose={() => setKeysOpen(false)} />}
        {numbersOpen && <LinkedNumbers onClose={() => setNumbersOpen(false)} />}
      </Suspense>
    </div>
  );
}
