import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { View, Text, ScrollView, RefreshControl, StyleSheet, Pressable, Alert, Platform, type DimensionValue, AppState } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { makeStyles, useTheme } from "./theme";
import {
  dashboardBundle, Dashboard, DashboardBundle, kgToLb, cmToIn, deleteReminder, setReminderEnabled, Reminder,
  listMeals, listReminders, Meal, todayLocal, listWeight, WeightReading, listWorkouts, Workout,
} from "./api";
import { getCached, setCached, mutateCached, swr, subscribeCache, cacheKeys } from "./cache";
import { healthSupported, isHealthConnected, connectAppleHealth, syncAppleHealth } from "./health";
import { XIcon, ChevronLeftIcon, ChevronRightIcon } from "./icons";
import { WeightChart } from "./WeightChart";
import { MealsCard } from "./Meals";
import { WeighInsCard } from "./WeighIns";
import { WorkoutsCard } from "./Workouts";
import { PhaseCard } from "./PhaseCard";
import { MEASUREMENT_SITES, siteLabel } from "./sites";
import { useContentWidth, COMPACT_WIDTH } from "./layout";
import { weeklyDeltaLb, weightInsight } from "./weight";
import { shiftDay, dayLabel } from "./dates";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Fallback targets until a phase or the targets endpoint sets real ones, as
// on the web dashboard.

// Hoisted per-timezone formatters (Intl.DateTimeFormat construction is costly
// and fmtWhen runs for every reminder on every render).
const TZ_FORMATTERS = new Map<string, Intl.DateTimeFormat | null>();
function tzFormatter(tz: string): Intl.DateTimeFormat | null {
  if (TZ_FORMATTERS.has(tz)) return TZ_FORMATTERS.get(tz) ?? null;
  try {
    const f = new Intl.DateTimeFormat(undefined, { timeZone: tz, timeZoneName: "short" });
    TZ_FORMATTERS.set(tz, f);
    return f;
  } catch {
    TZ_FORMATTERS.set(tz, null);
    return null;
  }
}

// "08:00" in the reminder's tz → "8:00 AM CDT · weekdays" style, mirroring the
// web card. Hermes ships Intl, but guard timeZoneName and fall back to the raw
// tz string if the short zone name is unavailable.
function fmtWhen(r: Reminder): string {
  const [h = 0, m = 0] = r.time.split(":").map(Number);
  const ampm = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 || 12;
  let zone = r.tz;
  try {
    zone = tzFormatter(r.tz)?.formatToParts(new Date()).find((p) => p.type === "timeZoneName")?.value ?? r.tz;
  } catch {
    // keep the raw tz string
  }
  const days = r.onceDate ? `once, ${r.onceDate}` : r.days;
  return `${h12}:${String(m).padStart(2, "0")} ${ampm} ${zone} · ${days}`;
}

type RemindersData = { reminders: Reminder[]; phoneLinked: boolean };

// Reminders the agents set up — manageable here, creation stays conversational.
const RemindersCard = memo(function RemindersCard({
  data,
  onOptimistic,
}: {
  data: RemindersData;
  onOptimistic: (next: RemindersData) => void;
}) {
  const s = useS();
  const { c } = useTheme();
  const [busy, setBusy] = useState<string | null>(null);

  const toggle = async (r: Reminder) => {
    const prev = data;
    onOptimistic({ ...data, reminders: data.reminders.map((x) => (x.id === r.id ? { ...x, enabled: !r.enabled } : x)) });
    setBusy(r.id);
    try {
      await setReminderEnabled(r.id, !r.enabled);
    } catch (e) {
      onOptimistic(prev);
      Alert.alert("Couldn’t update reminder", errText(e));
    } finally {
      setBusy(null);
    }
  };
  const remove = (r: Reminder) =>
    Alert.alert("Delete this reminder?", `“${r.instruction}”`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: async () => {
          const prev = data;
          onOptimistic({ ...data, reminders: data.reminders.filter((x) => x.id !== r.id) });
          setBusy(r.id);
          try {
            await deleteReminder(r.id);
          } catch (e) {
            onOptimistic(prev);
            Alert.alert("Couldn’t delete reminder", errText(e));
          } finally {
            setBusy(null);
          }
        },
      },
    ]);

  return (
    <View style={s.card}>
      <Text style={s.cardLabel}>REMINDERS · TEXTED FROM SKCAL</Text>
      {data.reminders.length === 0 ? (
        <Text style={s.remEmpty}>none yet — ask the agent, “remind me to log lunch at noon”</Text>
      ) : (
        data.reminders.map((r, i) => (
          <View key={r.id} style={[s.remRow, i > 0 && s.remRowBorder]}>
            <View style={s.remTop}>
              <Text style={[s.remText, !r.enabled && s.remOff]}>{r.instruction}</Text>
              <View style={s.remActions}>
                <Pressable
                  style={s.remToggle}
                  disabled={busy === r.id}
                  onPress={() => toggle(r)}
                  accessibilityLabel={r.enabled ? "Pause reminder" : "Resume reminder"}
                >
                  <Text style={s.remToggleText}>{r.enabled ? "ON" : "OFF"}</Text>
                </Pressable>
                <Pressable
                  style={s.remDelete}
                  disabled={busy === r.id}
                  onPress={() => remove(r)}
                  accessibilityLabel="Delete reminder"
                >
                  <XIcon size={14} color={c.dim} />
                </Pressable>
              </View>
            </View>
            <Text style={s.remWhen}>{fmtWhen(r)}</Text>
          </View>
        ))
      )}
      {!data.phoneLinked && data.reminders.length > 0 && (
        <Text style={s.remWarn}>No phone linked yet — these can’t be delivered until you link one.</Text>
      )}
    </View>
  );
});

// Apple Health connect/status card. iOS-native only: the web sim gets a single
// muted line (the module never loads there — see src/health.ts), and Android
// doesn't render the card at all.
const AppleHealthCard = memo(function AppleHealthCard({
  connected,
  lastSync,
  onConnect,
  workoutOnly,
}: {
  connected: boolean;
  lastSync: { weights: number; workouts: number } | null;
  onConnect: () => Promise<void>;
  workoutOnly: boolean;
}) {
  const s = useS();
  const [connecting, setConnecting] = useState(false);

  let body: ReactNode;
  if (Platform.OS === "web") {
    body = <Text style={s.healthMuted}>Apple Health sync needs the iPhone app</Text>;
  } else if (!healthSupported()) {
    body = <Text style={s.healthMuted}>Apple Health isn’t available in this build</Text>;
  } else if (connected) {
    const synced =
      lastSync && (lastSync.weights > 0 || lastSync.workouts > 0)
        ? ` · just pulled ${[
            lastSync.weights > 0 ? `${lastSync.weights} weigh-in${lastSync.weights === 1 ? "" : "s"}` : "",
            lastSync.workouts > 0 ? `${lastSync.workouts} workout${lastSync.workouts === 1 ? "" : "s"}` : "",
          ]
            .filter(Boolean)
            .join(", ")}`
        : "";
    body = (
      <Text style={s.healthStatus}>
        Connected — {workoutOnly ? "workouts sync" : "weight & workouts sync"} when you open the app{synced}
      </Text>
    );
  } else {
    body = (
      <View style={s.healthRow}>
        <Text style={s.healthText}>{workoutOnly ? "Log workouts automatically" : "Log weigh-ins and workouts automatically"}</Text>
        <Pressable
          style={s.healthConnect}
          disabled={connecting}
          accessibilityLabel="Connect Apple Health"
          onPress={async () => {
            setConnecting(true);
            try {
              await onConnect();
            } finally {
              setConnecting(false);
            }
          }}
        >
          <Text style={s.healthConnectText}>{connecting ? "…" : "CONNECT"}</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={s.card}>
      <Text style={s.cardLabel}>APPLE HEALTH</Text>
      {body}
    </View>
  );
});

/** One request for the whole day; falls back to side endpoints if an older
 * worker doesn't return the bundle fields yet. */
async function fetchDashboardFull(day: string): Promise<DashboardBundle> {
  const key = cacheKeys.dashboard(day);
  const b = await swr(key, () => dashboardBundle(day));
  if (b.meals !== undefined && b.weights !== undefined && b.workouts !== undefined && b.reminders !== undefined) return b;
  const [mealsR, weightsR, workoutsR, remindersR] = await Promise.all([
    b.meals ?? listMeals(day),
    b.weights ?? listWeight(),
    b.workouts ?? listWorkouts(day),
    b.reminders ?? listReminders(),
  ]);
  const full: DashboardBundle = { ...b, meals: mealsR, weights: weightsR, workouts: workoutsR, reminders: remindersR };
  setCached(key, full);
  return full;
}

export function Today({
  onAuthError,
  refreshKey,
  onDashboard,
  onBundleAccount,
  workoutOnly,
}: {
  onAuthError: (e: Error) => void;
  /** Bumped by the shell after the add sheet logs something: refetch. */
  refreshKey: number;
  /** Each fresh dashboard, so the shell can pick the add sheet's first tab. */
  onDashboard: (d: Dashboard) => void;
  /** Account fields riding on the bundle, so the shell skips extra boot calls. */
  onBundleAccount: (b: DashboardBundle) => void;
  /**
   * Workout-only mode: the day's workouts, reminders, and Apple Health, with
   * no calories, food, scale, weigh-ins, measurements, or goal phases.
   */
  workoutOnly: boolean;
}) {
  const s = useS();
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const { width, twoColumn } = useContentWidth();
  // The day everything on Today reflects (weight, nutrition, food log,
  // workouts), moved with the day strip at the bottom.
  const [day, setDay] = useState(() => todayLocal());
  const [data, setData] = useState<Dashboard | null>(null);
  const [meals, setMeals] = useState<Meal[] | null>(null);
  const [weights, setWeights] = useState<WeightReading[] | null>(null);
  const [workouts, setWorkouts] = useState<Workout[] | null>(null);
  const [reminders, setReminders] = useState<RemindersData | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [healthConnected, setHealthConnected] = useState(false);
  const [healthSync, setHealthSync] = useState<{ weights: number; workouts: number } | null>(null);

  // Callback props live in refs so the fetch effects don't re-run when the
  // shell recreates a handler (the old inline onAuthError caused an infinite
  // refetch loop).
  const onAuthErrorRef = useRef(onAuthError);
  onAuthErrorRef.current = onAuthError;
  const onDashboardRef = useRef(onDashboard);
  onDashboardRef.current = onDashboard;
  const onBundleAccountRef = useRef(onBundleAccount);
  onBundleAccountRef.current = onBundleAccount;
  // Drops responses from a day the user already navigated away from.
  const seqRef = useRef(0);
  const lastLoadedAtRef = useRef(0);

  const applyBundle = useCallback((b: DashboardBundle, seq?: number) => {
    if (seq != null && seq !== seqRef.current) return;
    setData(b);
    if (b.meals !== undefined) setMeals(b.meals);
    if (b.weights !== undefined) setWeights(b.weights);
    if (b.workouts !== undefined) setWorkouts(b.workouts);
    if (b.reminders !== undefined) setReminders(b.reminders);
    onDashboardRef.current(b);
    onBundleAccountRef.current(b);
    setError(null);
  }, []);
  const applyBundleRef = useRef(applyBundle);
  applyBundleRef.current = applyBundle;

  const revalidate = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const full = await fetchDashboardFull(day);
      if (seq !== seqRef.current) return;
      lastLoadedAtRef.current = Date.now();
      applyBundle(full, seq);
    } catch (e) {
      if (seq !== seqRef.current) return;
      if (e instanceof Error && e.message === "unauthorized") onAuthErrorRef.current(e);
    }
  }, [day, applyBundle]);

  // SWR load + background Apple Health sync. Depends only on the day/mode/
  // refresh key; HealthKit never blocks the dashboard.
  useEffect(() => {
    const key = cacheKeys.dashboard(day);
    const seq = ++seqRef.current;
    const cached = getCached<DashboardBundle>(key);
    if (cached) {
      setData(cached);
      setMeals(cached.meals ?? null);
      setWeights(cached.weights ?? null);
      setWorkouts(cached.workouts ?? null);
      setReminders(cached.reminders ?? null);
      onDashboardRef.current(cached);
      setError(null);
    } else {
      setData(null);
      setMeals(null);
      setWeights(null);
      setWorkouts(null);
      setReminders(null);
    }

    (async () => {
      try {
        const full = await fetchDashboardFull(day);
        if (seq !== seqRef.current) return;
        lastLoadedAtRef.current = Date.now();
        applyBundleRef.current(full, seq);
      } catch (e) {
        if (seq !== seqRef.current) return;
        const err = e instanceof Error ? e : new Error(String(e));
        if (err.message === "unauthorized") onAuthErrorRef.current(err);
        else if (!cached) setError(err.message);
      }
    })();

    // Pull new Apple Health samples in the background after the dashboard is
    // already on its way; only revalidate when something new landed.
    if (Platform.OS !== "web") {
      syncAppleHealth({ weights: !workoutOnly })
        .then((synced) => {
          if (seq !== seqRef.current || !synced) return;
          setHealthConnected(true);
          setHealthSync(synced);
          if (synced.weights > 0 || synced.workouts > 0) {
            fetchDashboardFull(day)
              .then((full) => {
                if (seq !== seqRef.current) return;
                lastLoadedAtRef.current = Date.now();
                applyBundleRef.current(full, seq);
              })
              .catch(() => {});
          }
        })
        .catch(() => {
          // never let HealthKit trouble block the dashboard
        });
    }
  }, [day, workoutOnly, refreshKey]);

  // Keep the screen in sync when the add sheet patches the cached bundle
  // directly (optimistic weigh-in / measurement add).
  useEffect(() => {
    const key = cacheKeys.dashboard(day);
    return subscribeCache((changed) => {
      if (changed !== key) return;
      const cached = getCached<DashboardBundle>(key);
      if (!cached) return;
      setData(cached);
      setMeals(cached.meals ?? null);
      setWeights(cached.weights ?? null);
      setWorkouts(cached.workouts ?? null);
      setReminders(cached.reminders ?? null);
      onDashboardRef.current(cached);
    });
  }, [day]);

  // Reflect the persisted Health connection right away so the card doesn't
  // flash the CONNECT button before the first sync resolves.
  useEffect(() => {
    isHealthConnected().then(setHealthConnected).catch(() => {});
  }, []);

  // A meal edit or removal changes both the list and the day's totals.
  const onMealsChanged = useCallback(async () => {
    // The bundle endpoint refreshes meals + totals in one request; Promise.all
    // keeps this parallel if we ever split the two again.
    await Promise.all([revalidate()]);
  }, [revalidate]);

  // Starting or ending a phase can reset the calorie and protein targets.
  const onPhaseChanged = revalidate;

  const onRemindersOptimistic = useCallback(
    (next: RemindersData) => {
      setReminders(next);
      mutateCached<DashboardBundle>(cacheKeys.dashboard(day), (prev) => (prev ? { ...prev, reminders: next } : prev));
    },
    [day],
  );

  const onMealsOptimistic = useCallback(
    (nextMeals: Meal[]) => {
      setMeals(nextMeals);
      const kcal = nextMeals.reduce((a, m) => a + m.items.reduce((b, i) => b + i.kcal, 0), 0);
      const protein = nextMeals.reduce((a, m) => a + m.items.reduce((b, i) => b + i.proteinG, 0), 0);
      const patch = (prev: DashboardBundle): DashboardBundle => ({
        ...prev,
        meals: nextMeals,
        nutritionToday: { ...(prev.nutritionToday ?? {}), kcal, proteinG: protein },
      });
      setData((prev) => {
        if (!prev) return prev;
        const withNut = patch(prev as DashboardBundle);
        return { ...prev, nutritionToday: withNut.nutritionToday };
      });
      mutateCached<DashboardBundle>(cacheKeys.dashboard(day), (prev) => (prev ? patch(prev) : prev));
    },
    [day],
  );

  const onWeightsOptimistic = useCallback(
    (next: WeightReading[]) => {
      setWeights(next);
      mutateCached<DashboardBundle>(cacheKeys.dashboard(day), (prev) => (prev ? { ...prev, weights: next } : prev));
    },
    [day],
  );

  const onWorkoutsOptimistic = useCallback(
    (next: Workout[]) => {
      setWorkouts(next);
      mutateCached<DashboardBundle>(cacheKeys.dashboard(day), (prev) => (prev ? { ...prev, workouts: next } : prev));
    },
    [day],
  );

  const connectHealth = useCallback(async () => {
    const ok = await connectAppleHealth().catch(() => false);
    if (!ok) {
      Alert.alert("Apple Health", "Couldn’t connect. You can grant access later in Settings → Privacy & Security → Health.");
      return;
    }
    setHealthConnected(true);
    try {
      const synced = await syncAppleHealth({ weights: !workoutOnly });
      if (synced) {
        setHealthSync(synced);
        if (synced.weights > 0 || synced.workouts > 0) await revalidate();
      }
    } catch {
      // the next open retries
    }
  }, [workoutOnly, revalidate]);

  // Foregrounding refetches: the iMessage agent may have logged food while the
  // app sat in the background. 30s staleness guard so quick app switches don't
  // fire a full refetch storm.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      if (next !== "active") return;
      if (Date.now() - lastLoadedAtRef.current < 30_000) return;
      lastLoadedAtRef.current = Date.now();
      const seq = ++seqRef.current;
      fetchDashboardFull(day)
        .then((full) => {
          if (seq !== seqRef.current) return;
          applyBundle(full, seq);
        })
        .catch(() => {});
    });
    return () => sub.remove();
  }, [day, applyBundle]);

  const refresh = async () => {
    setRefreshing(true);
    const seq = ++seqRef.current;
    try {
      const full = await fetchDashboardFull(day);
      if (seq === seqRef.current) {
        lastLoadedAtRef.current = Date.now();
        applyBundle(full, seq);
      }
    } catch (e) {
      if (seq === seqRef.current && e instanceof Error && e.message === "unauthorized") onAuthErrorRef.current(e);
    } finally {
      setRefreshing(false);
    }
    if (Platform.OS !== "web") {
      syncAppleHealth({ weights: !workoutOnly })
        .then((synced) => {
          if (!synced) return;
          setHealthConnected(true);
          setHealthSync(synced);
          if ((synced.weights > 0 || synced.workouts > 0) && seq === seqRef.current) {
            fetchDashboardFull(day)
              .then((full) => {
                if (seq === seqRef.current) {
                  lastLoadedAtRef.current = Date.now();
                  applyBundle(full, seq);
                }
              })
              .catch(() => {});
          }
        })
        .catch(() => {});
    }
  };

  if (error) return <View style={s.center}><Text style={s.err}>{error}</Text></View>;
  if (!data) return <View style={s.center}><Text style={s.muted}>loading…</Text></View>;

  const isToday = day === todayLocal();
  const label = dayLabel(day);
  const { weight, targets } = data;
  const latestLb = weight.latestKg != null ? kgToLb(weight.latestKg) : null;
  const avgLb = weight.weeklyAvgKg != null ? kgToLb(weight.weeklyAvgKg) : null;
  const goalLb = targets.goalWeightKg != null ? kgToLb(targets.goalWeightKg) : null;
  const startLb = targets.startWeightKg != null ? kgToLb(targets.startWeightKg) : null;
  const trend = weight.trend;
  const ins = weightInsight(latestLb, weeklyDeltaLb(trend), c, data.phase?.kind ?? null);
  let progressPct: number | null = null;
  if (latestLb != null && goalLb != null && startLb != null && startLb !== goalLb) {
    progressPct = Math.max(0, Math.min(100, ((startLb - latestLb) / (startLb - goalLb)) * 100));
  }
  const bySite = (site: string) => data.measurementsLatest.find((m) => m.site === site);
  const waist = bySite("waist");
  const arm = bySite("arm_r") ?? bySite("arm_l");
  const ordered = [
    ...MEASUREMENT_SITES.map((site) => bySite(site)).filter((m): m is NonNullable<typeof m> => !!m),
    ...data.measurementsLatest.filter((m) => !(MEASUREMENT_SITES as readonly string[]).includes(m.site)),
  ];
  const nutrition = data.nutritionToday;
  const kcal = nutrition?.kcal ?? null;
  const protein = nutrition?.proteinG ?? null;
  // Null until the user (or the agent's setup) sets them: no bar to fill then.
  const kcalTarget = targets.dailyKcalTarget;
  const proteinTarget = targets.proteinTargetG;
  const kcalPct = kcal != null && kcalTarget ? Math.min(100, (kcal / kcalTarget) * 100) : 0;
  const proteinPct = protein != null && proteinTarget ? Math.min(100, (protein / proteinTarget) * 100) : 0;
  const kcalOver = kcal != null && kcalTarget != null && kcal > kcalTarget;
  const proteinHit = protein != null && proteinTarget != null && protein >= proteinTarget;
  const nutStatus = nutrition?.adherence
    ? {
        under: { label: "UNDER", color: c.info },
        on: { label: "ON TARGET", color: c.amberText },
        over: { label: "OVER", color: c.attention },
      }[nutrition.adherence]
    : null;

  const glance = (
    <View style={s.glance}>
      <View style={s.gitem}><Text style={s.gval}>{latestLb != null ? latestLb.toFixed(1) : "—"}</Text><Text style={s.glabel}>WEIGHT LB</Text></View>
      <View style={s.gitem}><Text style={s.gval}>{data.shoulderToWaist != null ? data.shoulderToWaist.toFixed(2) : "—"}</Text><Text style={s.glabel}>S : W</Text></View>
      <View style={s.gitem}><Text style={s.gval}>{waist ? cmToIn(waist.valueCm).toFixed(1) : "—"}</Text><Text style={s.glabel}>WAIST IN</Text></View>
      <View style={s.gitem}><Text style={s.gval}>{arm ? cmToIn(arm.valueCm).toFixed(1) : "—"}</Text><Text style={s.glabel}>ARM IN</Text></View>
    </View>
  );

  const weightCard = (
    <View style={s.card}>
      <View style={s.cardHead}>
        <Text style={[s.cardLabel, s.shrink]}>WEIGHT / LB</Text>
        {ins.status && <Text style={[s.status, { color: ins.status.color }]}>{ins.status.label}</Text>}
      </View>
      <Text style={s.delta}>{ins.head}</Text>
      <View style={s.bigRow}>
        <Text style={[s.big, width < COMPACT_WIDTH && s.bigCompact]}>{latestLb != null ? latestLb.toFixed(1) : "—"}</Text>
        <Text style={s.bigUnit}>LB</Text>
      </View>
      <WeightChart trend={trend} />
      {progressPct != null && (
        <>
          <View style={s.rangebar}>
            <View style={[s.rangebarFill, { width: `${progressPct}%` as DimensionValue }]} />
          </View>
          <View style={s.rangeRow}>
            <Text style={s.rangeText}>START {startLb!.toFixed(1)}</Text>
            <Text style={s.rangeText}>GOAL {goalLb!.toFixed(1)}</Text>
          </View>
        </>
      )}
      <View style={s.metaRow}>
        <Text style={s.meta}>7-DAY AVG {avgLb != null ? avgLb.toFixed(1) : "—"}</Text>
        {weight.bodyFatPct != null && <Text style={s.meta}>BF≈ {weight.bodyFatPct.toFixed(1)}% (noisy)</Text>}
      </View>
      {weight.note ? <Text style={s.noteLine}>“{weight.note}”</Text> : null}
    </View>
  );

  const nutritionCard = (
    <View style={s.card}>
      <View style={s.cardHead}>
        <Text style={[s.cardLabel, s.shrink]}>NUTRITION / {label.toUpperCase()}</Text>
        {nutStatus && <Text style={[s.status, { color: nutStatus.color }]}>{nutStatus.label}</Text>}
      </View>
      {nutrition == null ? (
        <Text style={s.remEmpty}>log today's intake — tap +</Text>
      ) : (
        <>
          <View style={s.nutRow}>
            <View style={s.nutTop}>
              <Text style={s.mname}>CALORIES</Text>
              <Text style={s.nutVal}>
                {kcal ?? "—"}
                <Text style={s.nutUnit}>{kcalTarget != null ? ` / ${kcalTarget}` : " kcal"}</Text>
              </Text>
            </View>
            {kcalTarget != null && (
              <View style={s.bar}>
                <View style={[s.barFill, { width: `${kcalPct}%` as DimensionValue, backgroundColor: kcalOver ? c.attention : c.info }]} />
              </View>
            )}
          </View>
          <View style={s.nutRow}>
            <View style={s.nutTop}>
              <Text style={s.mname}>PROTEIN</Text>
              <Text style={s.nutVal}>
                {protein != null ? Math.round(protein) : "—"}
                <Text style={s.nutUnit}>{proteinTarget != null ? ` / ${proteinTarget} g` : " g"}</Text>
              </Text>
            </View>
            {proteinTarget != null && (
              <View style={s.bar}>
                <View style={[s.barFill, { width: `${proteinPct}%` as DimensionValue, backgroundColor: proteinHit ? c.amber : c.info }]} />
              </View>
            )}
          </View>
          {(kcalTarget == null || proteinTarget == null) && <Text style={s.remEmpty}>no targets yet, ask the agent to set them</Text>}
        </>
      )}
    </View>
  );

  const ratioCard = (
    <View style={s.card}>
      <Text style={s.cardLabel}>SHOULDER : WAIST</Text>
      <Text style={s.medium}>{data.shoulderToWaist != null ? data.shoulderToWaist.toFixed(3) : "—"}</Text>
      <Text style={s.mutedSmall}>higher = more V-taper · your "more muscular" metric</Text>
    </View>
  );

  const measurementsCard = (
    <View style={s.card}>
      <Text style={s.cardLabel}>MEASUREMENTS / IN</Text>
      {ordered.length === 0 ? (
        <Text style={s.remEmpty}>no measurements yet — tap + to add</Text>
      ) : (
        ordered.map((m) => (
          <View key={m.site} style={s.mrow}>
            <Text style={[s.mname, s.shrink]}>{siteLabel(m.site).toUpperCase()}</Text>
            <Text style={s.mval}>{cmToIn(m.valueCm).toFixed(1)} <Text style={s.mutedSmall}>in</Text></Text>
          </View>
        ))
      )}
    </View>
  );

  // Right after the meals, as on the web Today (under the food log).
  const phaseCard = <PhaseCard phase={data.phase} onChange={onPhaseChanged} />;
  const mealsCard = <MealsCard meals={meals} day={label} onChanged={onMealsChanged} onOptimistic={onMealsOptimistic} />;
  // Under the phase card, as on the web Today.
  const weighInsCard = weights && <WeighInsCard weights={weights} onOptimistic={onWeightsOptimistic} />;
  const workoutsCard = <WorkoutsCard workouts={workouts} day={label} onOptimistic={onWorkoutsOptimistic} />;
  const remindersCard = reminders && <RemindersCard data={reminders} onOptimistic={onRemindersOptimistic} />;
  // Apple Health is an iOS service; Android shows no card rather than naming another platform.
  const healthCard = Platform.OS !== "android" && (
    <AppleHealthCard connected={healthConnected} lastSync={healthSync} onConnect={connectHealth} workoutOnly={workoutOnly} />
  );

  // Whole-day navigation: everything above reflects this day.
  const dayStrip = (
    <View style={s.dayStrip}>
      <Pressable style={s.dayBtn} onPress={() => setDay(shiftDay(day, -1))} accessibilityRole="button" accessibilityLabel="Previous day" hitSlop={6}>
        <ChevronLeftIcon size={18} color={c.muted} />
      </Pressable>
      <Text style={s.dayLabel}>{label}</Text>
      <Pressable
        style={[s.dayBtn, isToday && s.dayBtnOff]}
        onPress={() => setDay(shiftDay(day, 1))}
        disabled={isToday}
        accessibilityRole="button"
        accessibilityLabel="Next day"
        hitSlop={6}
      >
        <ChevronRightIcon size={18} color={c.muted} />
      </Pressable>
    </View>
  );

  const refreshControl = (
    <RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={c.amber} colors={[c.amber]} progressBackgroundColor={c.card} />
  );

  if (workoutOnly) {
    return (
      <ScrollView
        style={s.scroll}
        contentContainerStyle={[s.content, { paddingBottom: 40 + insets.bottom }]}
        refreshControl={refreshControl}
      >
        {twoColumn ? (
          <View style={s.columns}>
            <View style={s.column}>{workoutsCard}</View>
            <View style={s.column}>
              {remindersCard}
              {healthCard}
            </View>
          </View>
        ) : (
          <>
            {workoutsCard}
            {remindersCard}
            {healthCard}
          </>
        )}
        {dayStrip}
      </ScrollView>
    );
  }

  return (
    <ScrollView
      style={s.scroll}
      contentContainerStyle={[s.content, { paddingBottom: 40 + insets.bottom }]}
      refreshControl={refreshControl}
    >
      {glance}
      {twoColumn ? (
        // Landscape / wide: body on the left, the day's food on the right.
        <View style={s.columns}>
          <View style={s.column}>
            {weightCard}
            {ratioCard}
            {measurementsCard}
            {workoutsCard}
          </View>
          <View style={s.column}>
            {nutritionCard}
            {mealsCard}
            {phaseCard}
            {weighInsCard}
            {remindersCard}
            {healthCard}
          </View>
        </View>
      ) : (
        <>
          {weightCard}
          {nutritionCard}
          {mealsCard}
          {phaseCard}
          {weighInsCard}
          {ratioCard}
          {measurementsCard}
          {workoutsCard}
          {remindersCard}
          {healthCard}
        </>
      )}
      {dayStrip}
    </ScrollView>
  );
}

const useS = makeStyles((c) =>
  StyleSheet.create({
    scroll: { flex: 1, backgroundColor: c.bg },
    content: { padding: 16, gap: 14 },
    columns: { flexDirection: "row", alignItems: "flex-start", gap: 14 },
    column: { flex: 1, minWidth: 0, gap: 14 },
    center: { flex: 1, backgroundColor: c.bg, alignItems: "center", justifyContent: "center", padding: 24 },
    err: { color: c.error, textAlign: "center" },
    muted: { color: c.muted },
    mutedSmall: { color: c.muted, fontSize: 13, fontFamily: "monospace" },
    shrink: { flexShrink: 1 },
    // Wraps instead of running off the edge in a narrow window.
    glance: { flexDirection: "row", flexWrap: "wrap", columnGap: 20, rowGap: 10, paddingVertical: 6 },
    gitem: {},
    gval: { color: c.fg, fontSize: 24, fontWeight: "800" },
    glabel: { color: c.muted, fontSize: 10.5, fontFamily: "monospace", letterSpacing: 1, marginTop: 2 },
    card: { backgroundColor: c.card, borderRadius: 16, borderWidth: 1, borderColor: c.line, padding: 16 },
    // Label and status wrap onto two lines rather than overlap when narrow.
    cardHead: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", columnGap: 12, marginBottom: 8 },
    cardLabel: { color: c.muted, fontSize: 12, fontFamily: "monospace", letterSpacing: 1.5, marginBottom: 6 },
    status: { fontSize: 12, fontFamily: "monospace", letterSpacing: 1 },
    delta: { color: c.fg, fontSize: 21, fontWeight: "700", marginBottom: 4 },
    bigRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "flex-end", columnGap: 8, marginBottom: 10 },
    big: { color: c.fg, fontSize: 64, fontWeight: "800", lineHeight: 68 },
    bigCompact: { fontSize: 42, lineHeight: 46 },
    bigUnit: { color: c.muted, fontSize: 16, fontFamily: "monospace", marginBottom: 12 },
    rangebar: { height: 8, borderRadius: 999, backgroundColor: c.line, overflow: "hidden", marginTop: 10 },
    rangebarFill: { height: "100%", borderRadius: 999, backgroundColor: c.amber },
    rangeRow: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", columnGap: 12, marginTop: 6 },
    rangeText: { color: c.dim, fontSize: 11, fontFamily: "monospace" },
    metaRow: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", columnGap: 16, rowGap: 4, marginTop: 10 },
    meta: { color: c.muted, fontSize: 12, fontFamily: "monospace", letterSpacing: 0.4 },
    noteLine: { color: c.muted, fontSize: 12.5, fontFamily: "monospace", lineHeight: 19, marginTop: 9 },
    medium: { color: c.fg, fontSize: 38, fontWeight: "800", marginVertical: 4 },
    mrow: { flexDirection: "row", justifyContent: "space-between", gap: 12, paddingVertical: 9, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line },
    mname: { color: c.muted, fontSize: 13, fontFamily: "monospace", letterSpacing: 1 },
    mval: { color: c.fg, fontSize: 17, fontWeight: "600" },
    nutRow: { paddingVertical: 11, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line },
    nutTop: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "baseline", columnGap: 12, marginBottom: 8 },
    nutVal: { color: c.fg, fontSize: 14, fontFamily: "monospace" },
    nutUnit: { color: c.muted, fontSize: 12.5 },
    dayStrip: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingTop: 10 },
    dayBtn: { width: 34, height: 34, alignItems: "center", justifyContent: "center", borderRadius: 8 },
    dayBtnOff: { opacity: 0.3 },
    dayLabel: { color: c.fg, fontSize: 13, fontFamily: "monospace", letterSpacing: 0.5, minWidth: 110, textAlign: "center" },
    bar: { height: 8, borderRadius: 999, backgroundColor: c.line, overflow: "hidden" },
    barFill: { height: "100%", borderRadius: 999 },
    remEmpty: { color: c.dim, fontSize: 12, fontFamily: "monospace", paddingVertical: 8 },
    remRow: { paddingVertical: 11 },
    remRowBorder: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line },
    remTop: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 8 },
    remText: { flex: 1, color: c.fg, fontSize: 14.5, lineHeight: 19.5 },
    remOff: { color: c.dim, textDecorationLine: "line-through" },
    remActions: { flexDirection: "row", alignItems: "center", gap: 6 },
    remToggle: { borderWidth: 1, borderColor: c.line, borderRadius: 999, paddingVertical: 3, paddingHorizontal: 9 },
    remToggleText: { color: c.muted, fontSize: 10, fontFamily: "monospace", letterSpacing: 0.8 },
    remDelete: { width: 26, height: 26, alignItems: "center", justifyContent: "center", borderRadius: 7 },
    remWhen: { color: c.muted, fontSize: 11, fontFamily: "monospace", letterSpacing: 0.6, marginTop: 3 },
    remWarn: { color: c.attention, fontSize: 13, marginTop: 10 },
    healthMuted: { color: c.dim, fontSize: 12, fontFamily: "monospace", paddingVertical: 8 },
    healthStatus: { color: c.muted, fontSize: 13, lineHeight: 18, paddingVertical: 4 },
    healthRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 10, paddingVertical: 4 },
    healthText: { flex: 1, color: c.fg, fontSize: 14.5, lineHeight: 19.5 },
    healthConnect: { borderWidth: 1, borderColor: c.amberText, borderRadius: 999, paddingVertical: 5, paddingHorizontal: 13 },
    healthConnectText: { color: c.amberText, fontSize: 11, fontFamily: "monospace", letterSpacing: 1 },
  }),
);
