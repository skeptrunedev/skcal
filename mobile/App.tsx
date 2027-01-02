import { useCallback, useEffect, useRef, useState } from "react";
import { View, Text, Pressable, StyleSheet, BackHandler, Platform, Linking, Alert, KeyboardAvoidingView } from "react-native";
import { StatusBar } from "expo-status-bar";
import * as SplashScreen from "expo-splash-screen";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { makeStyles, useTheme, ThemeProvider, loadThemePref, type Palette } from "./src/theme";
import {
  getToken,
  setToken,
  whoami,
  profileImage,
  setAvatar,
  billing as fetchBilling,
  getSettings,
  updateSettings,
  listConversationSummaries,
  getConversation,
  deleteConversation,
  deleteAccount,
  todayLocal,
  AccountUser,
  ChatMessage,
  ConversationSummary,
  ConversationDetail,
  Dashboard,
  DashboardBundle,
  Billing,
  AppMode,
  Settings,
} from "./src/api";
import { hydrateCache, clearCache, getCached, setCached, mutateCached, swr, cacheKeys } from "./src/cache";
import { SignIn } from "./src/SignIn";
import { Today } from "./src/Today";
import { Agent } from "./src/Agent";
import { Train } from "./src/Train";
import { Drawer, DrawerView } from "./src/Drawer";
import { AddSheet } from "./src/AddSheet";
import { McpInstall } from "./src/McpInstall";
import { ApiKeys } from "./src/ApiKeys";
import { LinkedNumbers } from "./src/LinkedNumbers";
import { reconcilePendingTransactions, watchTransactions } from "./src/iap";
import { pickFromLibrary, toUpload } from "./src/image";
import { useOtaUpdates } from "./src/updates";
import { PanelLeftIcon, PlusIcon } from "./src/icons";

// Keep the native splash screen up until token, cache, and theme are all
// ready, so boot transitions straight into the cached Today screen.
if (Platform.OS !== "web") {
  try {
    SplashScreen.preventAutoHideAsync().catch(() => {});
  } catch {
    // splash control is best-effort
  }
}

// Start the three cold-boot reads concurrently at module load, before React
// renders. Each is a deduped promise, so ThemeProvider and Shell await the
// same lookups instead of paying for them one after another.
void hydrateCache().catch(() => {});
void getToken().catch(() => {});
void loadThemePref().catch(() => {});

// Content height of the top bar (below the status-bar inset).
const TOPBAR_H = 50;

// Account deletion confirmation. Apple can't be told to cancel an App Store
// subscription on the user's behalf, so an account still paying Apple from
// before skcal went free is told so before it commits.
const DELETE_ACCOUNT_WARNING =
  "This permanently deletes your account and everything in it: weigh-ins, meals, photos, workouts, reminders, " +
  "and agent history. It can't be undone.";
const APPLE_SUBSCRIPTION_WARNING =
  "\n\nYour App Store subscription keeps billing until you cancel it in Settings > your name > Subscriptions. " +
  "Deleting your account doesn't stop it.";

type Session = { key: string; convId: string | null; messages: ChatMessage[] };

const TITLES: Record<DrawerView, string> = { today: "Today", train: "Train", coach: "Agent" };

// Where an App Store subscriber manages or cancels their plan.
const APPLE_SUBSCRIPTIONS_URL = "https://apps.apple.com/account/subscriptions";

// True when the most recent weigh-in falls on today (local date). The trend is
// raw readings in ascending time order, so the last point is the latest.
function weightLoggedToday(data: Dashboard | null): boolean {
  const last = data?.weight.trend.at(-1);
  if (!last) return false;
  return new Date(last.ts).toLocaleDateString("en-CA") === todayLocal();
}

function Shell() {
  const s = useS();
  const { c, scheme } = useTheme();
  const insets = useSafeAreaInsets();
  const [ready, setReady] = useState(false);
  const [authed, setAuthed] = useState(false);
  const [view, setView] = useState<DrawerView>("today");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  const [numbersOpen, setNumbersOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [email, setEmail] = useState<string | null>(null);
  const [avatar, setAvatarImage] = useState<string | null>(null);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [billing, setBilling] = useState<Billing | null>(null);
  // Account-wide app mode, shared with the web app. "workout" strips calories,
  // food, the scale, and weigh-ins out of every screen.
  const [mode, setMode] = useState<AppMode>("full");
  const workoutOnly = mode === "workout";
  // False for a new account: the app opens on the agent's setup interview.
  // Null until settings load.
  const [onboarded, setOnboarded] = useState<boolean | null>(null);
  // Today's latest dashboard (picks the add sheet's first tab) and a counter
  // that tells Today to refetch after the add sheet logs something.
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  // Agent conversation history — lives up here (like the web app) so the
  // drawer and the chat view share one state. The drawer only needs titles and
  // timestamps; messages are fetched lazily when a chat is opened.
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [search, setSearch] = useState("");
  const nonce = useRef(0);
  const userFallbackRef = useRef(false);
  const settingsFallbackRef = useRef(false);
  const [session, setSession] = useState<Session>({ key: "new-0", convId: null, messages: [] });

  // Merge account fields from whichever source answered (dashboard bundle or
  // the fallback endpoints) into state and the persisted cache.
  const applyUser = useCallback((u: AccountUser) => {
    if (u.email !== undefined) setEmail(u.email ?? null);
    if (u.image !== undefined) setAvatarImage(u.image ?? null);
    const prev = getCached<AccountUser>(cacheKeys.user);
    const next = { ...(prev ?? {}), ...u };
    if (!prev || prev.email !== next.email || prev.image !== next.image) setCached(cacheKeys.user, next);
  }, []);

  const applySettings = useCallback((st: Settings) => {
    setMode(st.mode);
    setOnboarded(st.onboarded);
    if (!st.onboarded) setView("coach");
    const prev = getCached<Settings>(cacheKeys.settings);
    if (!prev || prev.mode !== st.mode || prev.onboarded !== st.onboarded) setCached(cacheKeys.settings, st);
  }, []);

  // Fallbacks for when the dashboard bundle doesn't carry account fields (an
  // older worker) or Today isn't mounted (the app booted straight to coach).
  const ensureUserFallback = useCallback(() => {
    if (userFallbackRef.current) return;
    userFallbackRef.current = true;
    whoami()
      .then((w) => applyUser({ email: w.email }))
      .catch(() => {
        userFallbackRef.current = false;
      });
    profileImage()
      .then((img) => applyUser({ image: img }))
      .catch(() => {});
  }, [applyUser]);

  const ensureSettingsFallback = useCallback(() => {
    if (settingsFallbackRef.current) return;
    settingsFallbackRef.current = true;
    getSettings()
      .then((st) => applySettings(st))
      .catch(() => {
        settingsFallbackRef.current = false;
      });
  }, [applySettings]);

  const onBundleAccount = useCallback(
    (b: DashboardBundle) => {
      if (b.user) applyUser(b.user);
      else ensureUserFallback();
      if (b.settings) applySettings(b.settings);
      else ensureSettingsFallback();
    },
    [applyUser, applySettings, ensureUserFallback, ensureSettingsFallback],
  );

  const loadConversations = useCallback(async () => {
    const key = cacheKeys.conversations;
    const cached = getCached<ConversationSummary[]>(key);
    if (cached) setConversations(cached);
    try {
      setConversations(await swr(key, () => listConversationSummaries()));
    } catch {
      /* history is best-effort */
    }
  }, []);

  useEffect(() => {
    // Never leave the app on a blank boot screen: if secure storage throws
    // (locked keychain, unsigned build), fall through to sign-in instead.
    // Token, cache, and theme pref are all already in flight from module load.
    let alive = true;
    Promise.all([
      getToken().catch((e) => {
        console.warn("token read failed, showing sign in:", e);
        return null;
      }),
      hydrateCache().catch(() => {}),
      loadThemePref().catch(() => {}),
    ]).then(([t]) => {
      if (!alive) return;
      if (t) {
        const cachedUser = getCached<AccountUser>(cacheKeys.user);
        if (cachedUser) {
          if (cachedUser.email !== undefined) setEmail(cachedUser.email ?? null);
          if (cachedUser.image !== undefined) setAvatarImage(cachedUser.image ?? null);
        }
        const cachedSettings = getCached<Settings>(cacheKeys.settings);
        if (cachedSettings) {
          setMode(cachedSettings.mode);
          setOnboarded(cachedSettings.onboarded);
          if (!cachedSettings.onboarded) setView("coach");
        }
        const cachedConversations = getCached<ConversationSummary[]>(cacheKeys.conversations);
        if (cachedConversations) setConversations(cachedConversations);
      }
      setAuthed(!!t);
      setReady(true);
    });
    return () => {
      alive = false;
    };
  }, []);

  // The first real frame is rendered (theme, token, and cache are ready), so
  // let the native splash screen go.
  useEffect(() => {
    if (!ready) return;
    try {
      SplashScreen.hideAsync().catch(() => {});
    } catch {
      // web / unsupported: nothing to hide
    }
  }, [ready]);

  // Deep-link session injection: `skcal://session?token=…` stores the token and
  // marks us signed in. Possessing a valid session token IS authentication, so
  // this opens no new hole — it exists so a headless simulator (which can't type
  // into the sign-in field) can be driven straight to the logged-in app.
  useEffect(() => {
    const handle = (url: string | null) => {
      if (!url) return;
      const m = url.match(/[?&]token=([^&]+)/);
      if (url.includes("session") && m) {
        setToken(decodeURIComponent(m[1])).then(() => setAuthed(true));
      }
    };
    Linking.getInitialURL().then(handle);
    const sub = Linking.addEventListener("url", (e) => handle(e.url));
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (!authed) return;
    // When boot opened straight to the Agent tab (onboarding), Today isn't
    // mounted to supply account fields from its dashboard bundle; fall back to
    // the separate endpoints only if the cache doesn't have them yet.
    if (view !== "today") {
      if (!getCached<AccountUser>(cacheKeys.user)) ensureUserFallback();
      if (!getCached<Settings>(cacheKeys.settings)) ensureSettingsFallback();
    }
    // Billing and StoreKit reconciliation aren't needed for the first screen;
    // let them start after the initial paint.
    const deferred = setTimeout(() => {
      fetchBilling().then(setBilling).catch(() => {});
      reconcilePendingTransactions().catch(() => {
        /* boot-time reconciliation is best-effort */
      });
    }, 300);
    return () => clearTimeout(deferred);
    // Intentionally only on auth change: account fields come from the bundle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authed]);

  // Conversation summaries are only needed by the drawer or the Agent tab, so
  // fetch them on first open rather than during cold boot.
  useEffect(() => {
    if (!authed) return;
    if (drawerOpen || view === "coach") loadConversations();
  }, [authed, drawerOpen, view, loadConversations]);

  // StoreKit renewals, refunds, and revocations on an App Store subscription
  // bought before skcal went free. Anything that lands while the app is open
  // goes to /api/apple/verify immediately rather than waiting on an App Store
  // Server Notification round trip, then the Billing item is refetched.
  useEffect(() => {
    if (!authed) return;
    return watchTransactions(() => {
      fetchBilling().then(setBilling).catch(() => {});
    });
  }, [authed]);

  // Android back: close the drawer, then step back from Train or Agent to
  // Today, before leaving the app. (Sheets close themselves via Modal.)
  useEffect(() => {
    if (!drawerOpen && view === "today") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (drawerOpen) setDrawerOpen(false);
      else setView("today");
      return true;
    });
    return () => sub.remove();
  }, [drawerOpen, view]);

  const signOut = useCallback(async () => {
    setDrawerOpen(false);
    await setToken(null);
    await clearCache().catch(() => {});
    userFallbackRef.current = false;
    settingsFallbackRef.current = false;
    setEmail(null);
    setAvatarImage(null);
    setBilling(null);
    setMode("full");
    setOnboarded(null);
    setDashboard(null);
    setConversations([]);
    setSession({ key: "new-0", convId: null, messages: [] });
    setView("today");
    setAuthed(false);
  }, []);

  const confirmDeleteAccount = useCallback(() => {
    const warning = DELETE_ACCOUNT_WARNING + (billing?.source === "apple" ? APPLE_SUBSCRIPTION_WARNING : "");
    Alert.alert("Delete your account?", warning, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete account",
        style: "destructive",
        onPress: async () => {
          setDeleting(true);
          try {
            await deleteAccount();
          } catch (e) {
            setDeleting(false);
            Alert.alert("Couldn’t delete your account", e instanceof Error ? e.message : String(e));
            return;
          }
          setDeleting(false);
          await signOut();
        },
      },
    ]);
  }, [signOut, billing]);

  // Optimistic: flip the UI now, adopt what the server stored, and fall back
  // to the previous mode if the save fails.
  const changeMode = (next: AppMode) => {
    const prev = mode;
    setMode(next);
    updateSettings({ mode: next })
      .then((st) => applySettings(st))
      .catch((e) => {
        setMode(prev);
        Alert.alert("Couldn’t change the app mode", e instanceof Error ? e.message : String(e));
      });
  };

  const navigate = (v: DrawerView) => {
    setDrawerOpen(false);
    setView(v);
  };
  // Drawer actions that open a sheet close the drawer first, as on the web.
  const fromDrawer = (open: (v: boolean) => void) => () => {
    setDrawerOpen(false);
    open(true);
  };
  const pickAvatar = async () => {
    const [asset] = await pickFromLibrary(false);
    if (!asset) return;
    setUploadingAvatar(true);
    try {
      const res = await setAvatar(toUpload(asset));
      applyUser({ image: res.image });
    } catch {
      // keep the current avatar
    } finally {
      setUploadingAvatar(false);
    }
  };
  const newChat = () => {
    nonce.current += 1;
    setSession({ key: `new-${nonce.current}`, convId: null, messages: [] });
    navigate("coach");
  };
  const openConversation = async (c: ConversationSummary) => {
    const key = cacheKeys.conversation(c.id);
    const show = (detail: ConversationDetail) => {
      setSession({ key: c.id, convId: c.id, messages: detail.messages });
      setDrawerOpen(false);
      setView("coach");
    };
    const cached = getCached<ConversationDetail>(key);
    if (cached) {
      show(cached);
      // Refresh the cached copy quietly for next time.
      getConversation(c.id)
        .then((detail) => setCached(key, detail))
        .catch(() => {});
      return;
    }
    try {
      const detail = await getConversation(c.id);
      setCached(key, detail);
      show(detail);
    } catch (e) {
      Alert.alert("Couldn’t open the conversation", e instanceof Error ? e.message : String(e));
    }
  };
  const removeConversation = async (id: string) => {
    const prev = conversations;
    setConversations(prev.filter((c) => c.id !== id));
    mutateCached<ConversationSummary[]>(cacheKeys.conversations, (cur) => (cur ? cur.filter((c) => c.id !== id) : cur));
    mutateCached<ConversationDetail | undefined>(cacheKeys.conversation(id), () => undefined);
    if (session.convId === id) {
      nonce.current += 1;
      setSession({ key: `new-${nonce.current}`, convId: null, messages: [] });
    }
    try {
      await deleteConversation(id);
    } catch (e) {
      setConversations(prev);
      mutateCached<ConversationSummary[]>(cacheKeys.conversations, () => prev);
      Alert.alert("Couldn’t delete the conversation", e instanceof Error ? e.message : String(e));
    }
  };
  // First turn persisted server-side: adopt the id and refresh the list.
  // During setup, re-read settings: the agent finishes onboarding (and may
  // switch the app to workouts only) from inside the conversation.
  const onPersisted = (id: string) => {
    setSession((s) => (s.convId ? s : { ...s, convId: id }));
    mutateCached<ConversationDetail | undefined>(cacheKeys.conversation(id), () => undefined);
    loadConversations();
    if (onboarded === false)
      getSettings()
        .then((st) => applySettings(st))
        .catch(() => {});
  };
  const skipOnboarding = () => {
    applySettings({ mode, onboarded: true });
    setView("today");
    updateSettings({ onboarded: true })
      .then((st) => applySettings(st))
      .catch(() => {});
  };

  // Light content on the dark theme, dark content on the light one.
  const statusBar = <StatusBar style={scheme === "dark" ? "light" : "dark"} />;
  // Every system bar and cutout is padded off: in landscape the nav bar or
  // camera cutout sits on a side, so left/right matter as much as top/bottom.
  const sideInsets = { paddingLeft: insets.left, paddingRight: insets.right };

  if (!ready) return <View style={s.boot}>{statusBar}</View>;
  if (!authed)
    return (
      <View style={[s.boot, sideInsets, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        {statusBar}
        <SignIn onSignedIn={() => setAuthed(true)} />
      </View>
    );

  const q = search.trim().toLowerCase();
  const filtered = q ? conversations.filter((c) => c.title.toLowerCase().includes(q)) : conversations;

  // Stable identity: Today stores this in a ref, but a useCallback here keeps
  // the contract explicit and prevents accidental effect churn.
  const onAuthError = useCallback(async () => {
    await setToken(null);
    await clearCache().catch(() => {});
    setAuthed(false);
  }, []);

  return (
    <View style={s.root}>
      {statusBar}

      <View style={[s.topbar, { paddingTop: insets.top, paddingLeft: 10 + insets.left, paddingRight: 10 + insets.right }]}>
        <Pressable style={s.iconBtn} onPress={() => setDrawerOpen(true)} accessibilityLabel="Menu">
          <PanelLeftIcon size={20} color={c.muted} />
        </Pressable>
        <Text style={s.topbarTitle}>{TITLES[view]}</Text>
        {view === "today" && !workoutOnly && (
          <Pressable style={s.iconBtn} onPress={() => setAdding(true)} accessibilityLabel="Log entry">
            <PlusIcon size={20} color={c.muted} />
          </Pressable>
        )}
      </View>

      {/* Every screen sits above the keyboard. Edge-to-edge Android never
          resizes the window for it, so without this the keyboard covers the
          agent's composer and any field low in Today's or Train's scroll view.
          KeyboardAvoidingView compares its parent-relative frame with the
          keyboard's screen Y; root fills the screen from y=0, so that frame
          already includes the status bar and topbar and needs no offset. */}
      <KeyboardAvoidingView style={[s.body, sideInsets]} behavior="padding">
        {view === "today" ? (
          <Today
            onAuthError={onAuthError}
            refreshKey={refreshKey}
            onDashboard={setDashboard}
            onBundleAccount={onBundleAccount}
            workoutOnly={workoutOnly}
          />
        ) : view === "train" ? (
          <Train onAuthError={onAuthError} />
        ) : (
          <Agent
            key={session.key}
            initialMessages={session.messages}
            initialConversationId={session.convId}
            onPersisted={onPersisted}
            workoutOnly={workoutOnly}
            onboarding={onboarded === false}
            onSkipOnboarding={skipOnboarding}
          />
        )}
      </KeyboardAvoidingView>

      <Drawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        view={view}
        onNavigate={navigate}
        onAdd={workoutOnly ? null : fromDrawer(setAdding)}
        onInstallMcp={fromDrawer(setMcpOpen)}
        account={{
          email,
          avatar,
          uploadingAvatar,
          deleting,
          onPickAvatar: pickAvatar,
          onApiKeys: fromDrawer(setKeysOpen),
          onLinkedNumbers: fromDrawer(setNumbersOpen),
          // Only a live App Store subscription from before skcal went free has
          // anything to manage here; Stripe ones are managed on the web app.
          onBilling:
            Platform.OS === "ios" && billing?.source === "apple"
              ? () => {
                  setDrawerOpen(false);
                  Linking.openURL(APPLE_SUBSCRIPTIONS_URL);
                }
              : null,
          mode,
          onModeChange: changeMode,
          onSignOut: signOut,
          onDeleteAccount: confirmDeleteAccount,
        }}
        conversations={filtered}
        activeId={session.convId}
        search={search}
        onSearch={setSearch}
        onNewChat={newChat}
        onOpenConversation={openConversation}
        onDeleteConversation={removeConversation}
      />

      {adding && !workoutOnly && (
        <AddSheet
          open
          onClose={() => setAdding(false)}
          onChange={() => setRefreshKey((k) => k + 1)}
          // If today's weigh-in is already logged, open straight to nutrition.
          defaultTab={weightLoggedToday(dashboard) ? "nutrition" : "weight"}
        />
      )}
      <McpInstall open={mcpOpen} onClose={() => setMcpOpen(false)} />
      <ApiKeys open={keysOpen} onClose={() => setKeysOpen(false)} />
      <LinkedNumbers open={numbersOpen} onClose={() => setNumbersOpen(false)} />
    </View>
  );
}

export default function App() {
  useOtaUpdates();
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <Shell />
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

const useS = makeStyles((C: Palette) =>
  StyleSheet.create({
  boot: { flex: 1, backgroundColor: C.bg },
  root: { flex: 1, backgroundColor: C.bg },
  topbar: {
    flexDirection: "row", alignItems: "center", gap: 8,
    backgroundColor: C.bg,
  },
  iconBtn: { width: 38, height: TOPBAR_H, alignItems: "center", justifyContent: "center", borderRadius: 8 },
  topbarTitle: { flex: 1, color: C.fg, fontSize: 15.5, fontWeight: "600" },
  // Full window width in every orientation; screens lay out one or two
  // columns from the width they get (src/layout.ts).
  body: { flex: 1 },
  }),
);
