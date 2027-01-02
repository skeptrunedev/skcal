import { memo, useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import {
  View, Text, TextInput, Pressable, ScrollView, RefreshControl, StyleSheet, Alert, Platform, ActivityIndicator,
  type DimensionValue,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { makeStyles, useTheme } from "./theme";
import {
  trainingBootstrap, mesocycle, createMesocycle, updateMesocycle, deleteMesocycle,
  session as getSession, completeSession, uncompleteSession, setFeedback, updateSet, deleteSet, addSet, swapExercise,
  todayLocal,
  type TrainingLibrary, type MesoSummary, type MesoDetail, type TrainingSession, type TrainingSet,
  type FeedbackScales, type SessionFeedback, type MesoPlanDay,
} from "./api";
import { getCached, setCached, mutateCached, swr, cacheKeys } from "./cache";
import { Sheet, Field } from "./Sheet";
import { Select, OptionSheet } from "./Select";
import { CalendarDaysIcon, CheckIcon, MoreVerticalIcon, PlusIcon, XIcon } from "./icons";

// RP Hypertrophy-style training, mirroring the web Train view: the active
// mesocycle's workout (week / day header, exercise cards with weight · reps ·
// log rows, soreness before a muscle and pump / joint pain / workload after
// it), the mesocycle's plan (calendar + weekly sets per muscle vs its
// landmarks), and planning a new one. Same /api/training endpoints.

type Tab = "workout" | "plan" | "mesocycles";
type MesoList = { mesocycles: MesoSummary[]; active: MesoSummary | null };

const label = (lib: TrainingLibrary | null, muscle: string) =>
  lib?.muscles.find((m) => m.key === muscle)?.label ?? muscle.replace(/_/g, " ");
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const clock = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const dur = (sec: number) => {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const ss = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
};
// The live rest clock stops counting after this long: the session was left open.
const REST_CLOCK_MAX_S = 30 * 60;

export function Train({
  onAuthError,
}: {
  onAuthError: (e: Error) => void;
}) {
  const s = useS();
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  // Paint cached training data immediately; hydrate cache runs at boot.
  const [lib, setLib] = useState<TrainingLibrary | null>(
    () => getCached<TrainingLibrary>(cacheKeys.trainingLibrary) ?? null,
  );
  const [list, setList] = useState<MesoList | null>(() => getCached<MesoList>(cacheKeys.trainingList) ?? null);
  const [session, setSession] = useState<TrainingSession | null>(
    () => getCached<TrainingSession | null>(cacheKeys.trainingSession) ?? null,
  );
  const [tab, setTab] = useState<Tab>("workout");
  const [planning, setPlanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  // Callback prop via ref so the fetch effect never re-runs on identity change.
  const onAuthErrorRef = useRef(onAuthError);
  onAuthErrorRef.current = onAuthError;
  // Drops stale responses from an earlier load.
  const seqRef = useRef(0);
  const listRef = useRef<MesoList | null>(list);
  listRef.current = list;

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const b = await swr(cacheKeys.trainingBootstrap, () => trainingBootstrap());
      if (seq !== seqRef.current) return;
      setLib(b.library);
      setCached(cacheKeys.trainingLibrary, b.library);
      const l: MesoList = { mesocycles: b.mesocycles, active: b.active };
      listRef.current = l;
      setList(l);
      setCached(cacheKeys.trainingList, l);
      const cur = b.current ?? null;
      setSession(cur);
      setCached(cacheKeys.trainingSession, cur);
      setError(null);
    } catch (e) {
      if (seq !== seqRef.current) return;
      const err = e instanceof Error ? e : new Error(String(e));
      if (err.message === "unauthorized") onAuthErrorRef.current(err);
      else if (!listRef.current) setError(err.message);
    }
  }, []);

  useEffect(() => {
    load();
    // `load` has no reactive dependencies (callback props live in refs), so
    // this data fetch runs once per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the cache in step with optimistic session edits for the next mount.
  useEffect(() => {
    setCached(cacheKeys.trainingSession, session);
  }, [session]);

  const endMeso = useCallback(
    async (id: string, status: "completed" | "abandoned") => {
      const prev = listRef.current;
      if (!prev) return;
      const endedDate = todayLocal();
      const next: MesoList = {
        mesocycles: prev.mesocycles.map((m) => (m.id === id ? { ...m, status, endedDate } : m)),
        active: prev.active?.id === id ? null : prev.active,
      };
      listRef.current = next;
      setList(next);
      setCached(cacheKeys.trainingList, next);
      const prevDetail = getCached<MesoDetail>(cacheKeys.meso(id));
      mutateCached<MesoDetail | undefined>(cacheKeys.meso(id), (m) => (m ? { ...m, status, endedDate } : m));
      try {
        await updateMesocycle(id, { status });
        load();
      } catch (e) {
        listRef.current = prev;
        setList(prev);
        setCached(cacheKeys.trainingList, prev);
        if (prevDetail) setCached(cacheKeys.meso(id), prevDetail);
        else mutateCached<MesoDetail | undefined>(cacheKeys.meso(id), () => undefined);
        throw e;
      }
    },
    [load],
  );

  const deleteMeso = useCallback(async (id: string) => {
    const prev = listRef.current;
    if (!prev) return;
    const next: MesoList = {
      mesocycles: prev.mesocycles.filter((m) => m.id !== id),
      active: prev.active?.id === id ? null : prev.active,
    };
    listRef.current = next;
    setList(next);
    setCached(cacheKeys.trainingList, next);
    const prevDetail = getCached<MesoDetail>(cacheKeys.meso(id));
    mutateCached<MesoDetail | undefined>(cacheKeys.meso(id), () => undefined);
    try {
      await deleteMesocycle(id);
    } catch (e) {
      listRef.current = prev;
      setList(prev);
      setCached(cacheKeys.trainingList, prev);
      if (prevDetail) setCached(cacheKeys.meso(id), prevDetail);
      throw e;
    }
  }, []);

  const optimisticCreate = useCallback((placeholder: MesoSummary) => {
    setPlanning(false);
    setTab("workout");
    const prev = listRef.current;
    if (!prev) return;
    const next: MesoList = { mesocycles: [placeholder, ...prev.mesocycles], active: placeholder };
    listRef.current = next;
    setList(next);
    setCached(cacheKeys.trainingList, next);
  }, []);

  const finishCreate = useCallback(
    (detail: MesoDetail, pendingId: string) => {
      setCached(cacheKeys.meso(detail.id), detail);
      const prev = listRef.current;
      if (prev) {
        const next: MesoList = {
          mesocycles: prev.mesocycles.map((m) => (m.id === pendingId ? detail : m)),
          active: prev.active?.id === pendingId ? detail : prev.active,
        };
        listRef.current = next;
        setList(next);
        setCached(cacheKeys.trainingList, next);
      }
      setTab("workout");
      load();
    },
    [load],
  );

  const failCreate = useCallback((pendingId: string, message: string) => {
    const prev = listRef.current;
    if (prev) {
      const next: MesoList = {
        mesocycles: prev.mesocycles.filter((m) => m.id !== pendingId),
        active: prev.active?.id === pendingId ? null : prev.active,
      };
      listRef.current = next;
      setList(next);
      setCached(cacheKeys.trainingList, next);
    }
    Alert.alert("Couldn’t create the mesocycle", message);
  }, []);

  const refresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  if (error) return <View style={s.center}><Text style={s.err}>{error}</Text></View>;
  if (!list) return <View style={s.center}><Text style={s.muted}>loading…</Text></View>;

  const active = list.active;
  let body: ReactNode;
  if (planning && lib) {
    body = (
      <MesoBuilder
        lib={lib}
        onCancel={() => setPlanning(false)}
        onOptimisticCreate={optimisticCreate}
        onCreated={finishCreate}
        onFailed={failCreate}
      />
    );
  } else {
    body = (
      <>
        {active && (
          <View style={s.tabs} accessibilityRole="tablist">
            {(["workout", "plan", "mesocycles"] as Tab[]).map((t) => (
              <Pressable
                key={t}
                style={[s.tab, tab === t && s.tabOn]}
                onPress={() => setTab(t)}
                accessibilityRole="tab"
                accessibilityState={{ selected: tab === t }}
              >
                <Text style={[s.tabText, tab === t && s.tabTextOn]}>{t}</Text>
              </Pressable>
            ))}
          </View>
        )}
        {active && tab === "workout" && session && (
          <SessionView
            key={`${session.meso.id}:${session.week}:${session.day}`}
            lib={lib}
            session={session}
            summary={active}
            setSession={setSession}
            onDone={load}
          />
        )}
        {active && tab === "workout" && !session && <Text style={s.muted}>loading…</Text>}
        {active && tab === "plan" && <MesoPlan id={active.id} lib={lib} onEnd={endMeso} />}
        {(!active || tab === "mesocycles") && <MesoListView list={list} onPlan={() => setPlanning(true)} onDelete={deleteMeso} canPlan={!active} />}
      </>
    );
  }

  return (
    <ScrollView
      style={s.scroll}
      contentContainerStyle={[s.content, { paddingBottom: 40 + insets.bottom }]}
      keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={c.amber} colors={[c.amber]} progressBackgroundColor={c.card} />}
    >
      {/* One column like the web view; capped so a tablet's rows don't stretch. */}
      <View style={s.page}>{body}</View>
    </ScrollView>
  );
}

// ---- the workout -------------------------------------------------------------

function computeProgress(s: TrainingSession): TrainingSession["progress"] {
  const done = s.exercises.flatMap((e) => e.sets).filter((x) => x.done);
  const repsDone = done.reduce((a, x) => a + (x.reps ?? 0), 0);
  const volumeLb = done.reduce((a, x) => a + (x.weightLb ?? 0) * (x.reps ?? 0), 0);
  const logged = done.map((x) => x.loggedAt).filter((t): t is number => t != null);
  const lastSetAt = logged.length ? Math.max(...logged) : null;
  const firstLogged = logged.length ? Math.min(...logged) : null;
  const startedAt = s.progress.startedAt ?? firstLogged;
  const elapsedS =
    startedAt != null && lastSetAt != null ? Math.round((lastSetAt - startedAt) / 1000) : s.progress.elapsedS;
  return { ...s.progress, setsDone: done.length, repsDone, volumeLb, lastSetAt, startedAt, elapsedS };
}

function replaceSetIn(s: TrainingSession, setId: string, next: TrainingSet): TrainingSession {
  let touched = false;
  const exercises = s.exercises.map((ex) => {
    if (!ex.sets.some((x) => x.id === setId)) return ex;
    touched = true;
    return { ...ex, sets: ex.sets.map((x) => (x.id === setId ? next : x)) };
  });
  if (!touched) return s;
  const withEx = { ...s, exercises };
  return { ...withEx, progress: computeProgress(withEx) };
}

// Isolated 1Hz rest timer so only this tiny node re-renders every second
// instead of the whole session + every exercise card.
function RestClock({ lastSetAt }: { lastSetAt: number | null }) {
  const s = useS();
  const live = lastSetAt != null && Date.now() - lastSetAt < REST_CLOCK_MAX_S * 1000;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live, lastSetAt]);
  if (!live || lastSetAt == null) return null;
  return <Text style={s.rest}>resting {dur(Math.max(0, Math.floor((now - lastSetAt) / 1000)))}</Text>;
}

function SessionView({
  lib,
  session: s,
  summary,
  setSession,
  onDone,
}: {
  lib: TrainingLibrary | null;
  session: TrainingSession;
  summary: MesoSummary;
  setSession: Dispatch<SetStateAction<TrainingSession | null>>;
  onDone: () => void;
}) {
  const st = useS();
  const { c } = useTheme();
  const [calOpen, setCalOpen] = useState(false);
  // The muscle being rated from an exercise's menu. Feedback is opt-in: logging
  // a set never interrupts with questions.
  const [ask, setAsk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const sessionRef = useRef(s);
  sessionRef.current = s;

  const mutate = useCallback(
    (fn: (cur: TrainingSession) => TrainingSession) =>
      setSession((prev) => (prev ? fn(prev) : prev)),
    [setSession],
  );
  const restore = useCallback((snap: TrainingSession) => setSession(snap), [setSession]);

  // Optimistic set replace (log / unlog / edit): patch session locally.
  const replaceSet = useCallback(
    (setId: string, next: TrainingSet) => mutate((cur) => replaceSetIn(cur, setId, next)),
    [mutate],
  );

  const addSetAction = useCallback(
    async (slotId: string, week: number) => {
      const snapshot = sessionRef.current;
      const tempId = `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      mutate((cur) => {
        let found = false;
        const exercises = cur.exercises.map((ex) => {
          if (ex.slotId !== slotId) return ex;
          found = true;
          const position = ex.sets.reduce((m, x) => Math.max(m, x.position), 0) + 1;
          const tempSet: TrainingSet = {
            id: tempId,
            position,
            targetReps: null,
            targetWeightLb: null,
            targetRir: null,
            weightLb: null,
            reps: null,
            done: false,
            loggedAt: null,
          };
          return { ...ex, sets: [...ex.sets, tempSet] };
        });
        return found ? { ...cur, exercises } : cur;
      });
      try {
        const r = await addSet(slotId, week);
        replaceSet(tempId, r.set);
      } catch (e) {
        restore(snapshot);
        throw e;
      }
    },
    [mutate, replaceSet, restore],
  );

  const removeSetAction = useCallback(
    async (slotId: string, setId: string) => {
      const snapshot = sessionRef.current;
      mutate((cur) => {
        let found = false;
        const exercises = cur.exercises.map((ex) => {
          if (ex.slotId !== slotId) return ex;
          found = true;
          return { ...ex, sets: ex.sets.filter((x) => x.id !== setId) };
        });
        if (!found) return cur;
        const withEx = { ...cur, exercises };
        return { ...withEx, progress: computeProgress(withEx) };
      });
      try {
        await deleteSet(setId);
      } catch (e) {
        restore(snapshot);
        throw e;
      }
    },
    [mutate, restore],
  );

  const swapAction = useCallback(
    async (slotId: string, exerciseId: string, fromWeek: number) => {
      const snapshot = sessionRef.current;
      const info = lib?.exercises.find((e) => e.id === exerciseId);
      mutate((cur) => {
        let found = false;
        const exercises = cur.exercises.map((ex) => {
          if (ex.slotId !== slotId) return ex;
          found = true;
          return {
            ...ex,
            exerciseId,
            exerciseName: info?.name ?? ex.exerciseName,
            equipment: info?.equipment ?? ex.equipment,
          };
        });
        return found ? { ...cur, exercises } : cur;
      });
      try {
        await swapExercise(slotId, exerciseId, fromWeek);
      } catch (e) {
        restore(snapshot);
        throw e;
      }
    },
    [lib, mutate, restore],
  );

  const rateMuscle = useCallback((muscle: string) => setAsk(muscle), []);

  const open = async (week: number, day: number) => {
    setCalOpen(false);
    try {
      setSession(await getSession(s.meso.id, week, day));
    } catch (e) {
      setErr(errText(e));
    }
  };

  const p = s.progress;
  const live = !s.completed && p.lastSetAt != null && Date.now() - p.lastSetAt < REST_CLOCK_MAX_S * 1000;

  const finish = async () => {
    const snapshot = sessionRef.current;
    mutate((cur) => ({ ...cur, completed: true, completedAt: Date.now() }));
    setBusy(true);
    setErr(null);
    try {
      await completeSession(s.meso.id, s.week, s.day);
      onDone();
    } catch (e) {
      restore(snapshot);
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const reopen = async () => {
    const snapshot = sessionRef.current;
    mutate((cur) => ({ ...cur, completed: false, completedAt: null }));
    setBusy(true);
    setErr(null);
    try {
      await uncompleteSession(s.meso.id, s.week, s.day);
      onDone();
    } catch (e) {
      restore(snapshot);
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <View style={st.card}>
        <View style={st.cardHead}>
          <Text style={[st.cardLabel, st.shrink]}>{s.meso.name.toUpperCase()}</Text>
          <Pressable
            style={st.iconBtn}
            onPress={() => setCalOpen((o) => !o)}
            accessibilityRole="button"
            accessibilityLabel="Mesocycle calendar"
            accessibilityState={{ expanded: calOpen }}
            hitSlop={6}
          >
            <CalendarDaysIcon size={18} color={calOpen ? c.amberText : c.muted} />
          </Pressable>
        </View>
        <Text style={st.week}>
          WEEK {s.week} <Text style={st.weekDay}>DAY {s.day}</Text>
        </Text>
        <Text style={st.meta}>
          {s.label ? `${s.label} · ` : ""}
          {s.deload ? "deload week, light and easy" : `${s.targetRir} RIR`}
          {s.completed ? " · done" : ` · ${p.setsDone}/${p.setsPlanned} sets`}
        </Text>
        {p.startedAt != null && (
          <Text style={st.meta}>
            started {clock(p.startedAt)}
            {p.elapsedS != null ? ` · ${dur(p.elapsedS)} in` : ""}
            {` · ${p.volumeLb.toLocaleString()} lb`}
          </Text>
        )}
        {(p.avgRestS != null || live) && (
          <Text style={st.meta}>
            {p.avgRestS != null && `avg rest ${dur(p.avgRestS)}`}
            {p.avgRestS != null && live && " · "}
            <RestClock lastSetAt={p.lastSetAt} />
          </Text>
        )}
        {calOpen && <MesoCalendar summary={summary} at={{ week: s.week, day: s.day }} onPick={open} />}
      </View>

      {s.exercises.map((ex, i) => {
        const firstOfMuscle = s.exercises.findIndex((e) => e.muscle === ex.muscle) === i;
        return (
          <ExerciseCard
            key={ex.slotId}
            lib={lib}
            ex={ex}
            week={s.week}
            targetRir={s.targetRir}
            feedback={s.feedback.find((f) => f.muscle === ex.muscle)}
            showMuscle={firstOfMuscle}
            onReplaceSet={replaceSet}
            onAddSet={addSetAction}
            onRemoveSet={removeSetAction}
            onSwap={swapAction}
            onRate={rateMuscle}
          />
        );
      })}

      {err ? <Text style={st.formErr}>{err}</Text> : null}
      {!s.completed ? (
        <Pressable style={[st.btn, busy && st.btnDim]} onPress={finish} disabled={busy} accessibilityRole="button">
          {busy ? (
            <ActivityIndicator color={c.amberInk} />
          ) : (
            <Text style={st.btnText}>{p.setsDone < p.setsPlanned ? `Finish workout · ${p.setsPlanned - p.setsDone} sets unlogged` : "Finish workout"}</Text>
          )}
        </Pressable>
      ) : (
        <>
          <Text style={[st.meta, st.centerText]}>
            Completed{s.completedAt ? ` ${new Date(s.completedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : ""}
          </Text>
          <Pressable style={[st.ghost, busy && st.btnDim]} onPress={reopen} disabled={busy} accessibilityRole="button">
            <Text style={st.ghostText}>{busy ? "Saving…" : "Mark as not completed"}</Text>
          </Pressable>
        </>
      )}

      {ask && (
        <FeedbackSheet
          key={ask}
          title={label(lib, ask)}
          scales={s.feedbackScales}
          current={s.feedback.find((f) => f.muscle === ask)}
          onClose={() => setAsk(null)}
          onSave={async (vals) => {
            const muscle = ask;
            if (!muscle) return;
            const snapshot = sessionRef.current;
            mutate((cur) => {
              const existing = cur.feedback.find((f) => f.muscle === muscle);
              const updated: SessionFeedback = existing
                ? { ...existing, ...vals }
                : {
                    muscle,
                    soreness: vals.soreness ?? null,
                    pump: vals.pump ?? null,
                    jointPain: vals.jointPain ?? null,
                    workload: vals.workload ?? null,
                    askSoreness: false,
                  };
              const feedback = existing
                ? cur.feedback.map((f) => (f.muscle === muscle ? updated : f))
                : [...cur.feedback, updated];
              return { ...cur, feedback };
            });
            try {
              await setFeedback(s.meso.id, { week: s.week, day: s.day, muscle, ...vals });
              setAsk(null);
            } catch (e) {
              restore(snapshot);
              throw e;
            }
          }}
        />
      )}
    </>
  );
}

type Ex = TrainingSession["exercises"][number];

type Field = "w" | "r";
type Carry = { from: number; value: string };

const ExerciseCard = memo(function ExerciseCard({
  lib,
  ex,
  week,
  targetRir,
  feedback,
  showMuscle,
  onReplaceSet,
  onAddSet,
  onRemoveSet,
  onSwap,
  onRate,
}: {
  lib: TrainingLibrary | null;
  ex: Ex;
  week: number;
  targetRir: number | null;
  feedback: SessionFeedback | undefined;
  showMuscle: boolean;
  onReplaceSet: (setId: string, next: TrainingSet) => void;
  onAddSet: (slotId: string, week: number) => Promise<void>;
  onRemoveSet: (slotId: string, setId: string) => Promise<void>;
  onSwap: (slotId: string, exerciseId: string, fromWeek: number) => Promise<void>;
  onRate: (muscle: string) => void;
}) {
  const s = useS();
  const { c } = useTheme();
  const [menu, setMenu] = useState(false);
  const [swapping, setSwapping] = useState(false);
  // A weight / reps typed into a set carries down into the later sets, up to
  // the next set typed into directly. Logged sets keep their own values.
  const [carry, setCarry] = useState<{ w?: Carry; r?: Carry }>({});
  const [typed, setTyped] = useState<Record<Field, number[]>>({ w: [], r: [] });
  const carried = (field: Field, i: number) => {
    const c = carry[field];
    return c && i > c.from && !typed[field].some((t) => t > c.from && t <= i) ? c.value : undefined;
  };
  const onType = useCallback((field: Field, i: number, value: string) => {
    setTyped((t) => (t[field].includes(i) ? t : { ...t, [field]: [...t[field], i] }));
    setCarry((c) => ({ ...c, [field]: { from: i, value } }));
  }, []);
  const [err, setErr] = useState<string | null>(null);
  const fb = feedback;
  const last = ex.lastWeek.map((x) => `${x.weightLb ?? 0}×${x.reps ?? 0}`).join(", ");
  const choices = useMemo(
    () => (lib?.exercises ?? []).filter((e) => e.muscle === ex.muscle),
    [lib, ex.muscle],
  );
  const muscleName = label(lib, ex.muscle);

  const act = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(errText(e));
    }
  };

  const actions = [
    { value: "add", label: "Add a set" },
    ...(ex.sets.length > 1 ? [{ value: "remove", label: "Remove last set" }] : []),
    { value: "swap", label: "Replace exercise" },
    { value: "rate", label: `Rate ${muscleName.toLowerCase()}` },
  ];
  const onAction = (a: string) => {
    if (a === "add") act(() => onAddSet(ex.slotId, week));
    else if (a === "remove") {
      const lastSet = ex.sets[ex.sets.length - 1];
      if (lastSet) act(() => onRemoveSet(ex.slotId, lastSet.id));
    } else if (a === "swap") setSwapping(true);
    else if (a === "rate") onRate(ex.muscle);
  };

  return (
    <View style={s.card}>
      <View style={s.exTop}>
        <Text style={s.muscle}>{muscleName.toUpperCase()}</Text>
        {showMuscle && fb && (fb.pump != null || fb.soreness != null) && <Text style={s.rated}>RATED</Text>}
        <Pressable style={[s.iconBtn, s.exMenuBtn]} onPress={() => setMenu(true)} accessibilityRole="button" accessibilityLabel={`${ex.exerciseName} options`} hitSlop={6}>
          <MoreVerticalIcon size={18} color={c.muted} />
        </Pressable>
      </View>
      <Text style={s.exName}>{ex.exerciseName}</Text>
      <Text style={s.exEquip}>{ex.equipment.toUpperCase()}</Text>
      {last ? <Text style={[s.meta, s.exLast]}>last week {last}</Text> : null}

      <View style={s.sets}>
        <View style={s.setRow}>
          <Text style={[s.setHead, s.setN]} />
          <Text style={[s.setHead, s.setCol]}>WEIGHT</Text>
          <Text style={[s.setHead, s.setCol]}>REPS{targetRir != null ? ` · ${targetRir} RIR` : ""}</Text>
          <Text style={[s.setHead, s.setLogCol]}>LOG</Text>
        </View>
        {ex.sets.map((set, i) => (
          <SetRow
            key={set.id}
            index={i}
            n={i + 1}
            set={set}
            hint={ex.lastWeek[i] ?? ex.lastWeek[ex.lastWeek.length - 1]}
            onReplaceSet={onReplaceSet}
            onError={setErr}
            carryW={carried("w", i)}
            carryR={carried("r", i)}
            onType={onType}
          />
        ))}
      </View>
      {err ? <Text style={s.formErr}>{err}</Text> : null}

      <OptionSheet open={menu} title={ex.exerciseName} options={actions} onClose={() => setMenu(false)} onPick={onAction} />
      <OptionSheet
        open={swapping}
        title="Replacement exercise"
        options={choices.map((x) => ({ value: x.id, label: x.name }))}
        value={ex.exerciseId}
        onClose={() => setSwapping(false)}
        onPick={(id) => {
          if (id !== ex.exerciseId) act(() => onSwap(ex.slotId, id, week));
        }}
      />
    </View>
  );
});

const SetRow = memo(function SetRow({
  n,
  index,
  set,
  hint,
  onReplaceSet,
  onError,
  carryW,
  carryR,
  onType,
}: {
  n: number;
  index: number;
  set: TrainingSet;
  hint: { weightLb: number | null; reps: number | null } | undefined;
  onReplaceSet: (setId: string, next: TrainingSet) => void;
  onError: (e: string | null) => void;
  carryW: string | undefined;
  carryR: string | undefined;
  onType: (field: Field, i: number, value: string) => void;
}) {
  const s = useS();
  const { c } = useTheme();
  const [w, setW] = useState(set.weightLb != null ? String(set.weightLb) : "");
  const [r, setR] = useState(set.reps != null ? String(set.reps) : "");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setW(set.weightLb != null ? String(set.weightLb) : "");
    setR(set.reps != null ? String(set.reps) : "");
  }, [set.weightLb, set.reps]);
  useEffect(() => {
    if (carryW !== undefined && !set.done) setW(carryW);
  }, [carryW, set.done]);
  useEffect(() => {
    if (carryR !== undefined && !set.done) setR(carryR);
  }, [carryR, set.done]);
  const type = (field: Field, value: string) => {
    (field === "w" ? setW : setR)(value);
    onType(field, index, value);
  };

  const wHint = set.targetWeightLb ?? hint?.weightLb ?? null;
  const rHint = set.targetReps ?? hint?.reps ?? null;

  const save = async (done: boolean | undefined) => {
    const weight = w.trim() ? Number(w) : wHint;
    const reps = r.trim() ? Number(r) : rHint;
    const prev = set;
    let optimistic: TrainingSet;
    let patch: { weightLb?: number | null; reps?: number | null; done?: boolean };
    if (done === false) {
      optimistic = { ...prev, done: false, loggedAt: null };
      patch = { done: false };
    } else if (reps != null) {
      const isDone = done ? true : prev.done;
      optimistic = {
        ...prev,
        weightLb: weight ?? 0,
        reps,
        done: isDone,
        loggedAt: isDone && !prev.done ? Date.now() : prev.loggedAt,
      };
      patch = { weightLb: weight ?? 0, reps, ...(done ? { done: true } : {}) };
    } else return;
    setBusy(true);
    onError(null);
    // Optimistic: patch the session locally instead of refetching it.
    onReplaceSet(prev.id, optimistic);
    try {
      const res = await updateSet(prev.id, patch);
      onReplaceSet(prev.id, res.set ? { ...optimistic, ...res.set } : optimistic);
    } catch (e) {
      onReplaceSet(prev.id, prev);
      onError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const toggle = () => save(!set.done);
  // Editing a logged set saves on blur.
  const blur = () => {
    if (set.done && (Number(w) !== set.weightLb || Number(r) !== set.reps) && r.trim()) save(undefined);
  };

  return (
    <View>
      <View style={s.setRow}>
        <Text style={[s.setNum, s.setN]}>{n}</Text>
        <TextInput
          style={[s.setInput, s.setCol, set.done && s.setInputDone, Platform.OS === "web" && WEB_NO_RING]}
          keyboardType="decimal-pad"
          accessibilityLabel={`Set ${n} weight in pounds`}
          placeholder={wHint != null ? String(wHint) : "lb"}
          placeholderTextColor={c.dim}
          value={w}
          onChangeText={(v) => type("w", v)}
          onBlur={blur}
          returnKeyType="done"
        />
        <TextInput
          style={[s.setInput, s.setCol, set.done && s.setInputDone, Platform.OS === "web" && WEB_NO_RING]}
          keyboardType="number-pad"
          accessibilityLabel={`Set ${n} reps`}
          placeholder={rHint != null ? String(rHint) : "reps"}
          placeholderTextColor={c.dim}
          value={r}
          onChangeText={(v) => type("r", v)}
          onBlur={blur}
          returnKeyType="done"
        />
        <Pressable
          style={[s.log, s.setLogCol, set.done && s.logOn, busy && s.btnDim]}
          onPress={toggle}
          disabled={busy}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: set.done, busy }}
          accessibilityLabel={set.done ? `Unlog set ${n}` : `Log set ${n}`}
        >
          {set.done && <CheckIcon size={19} color={c.amberInk} />}
        </Pressable>
      </View>
      {set.loggedAt != null && (
        <Text style={s.setTime}>
          {clock(set.loggedAt)}
          {set.restS != null ? ` · rest ${dur(set.restS)}` : ""}
        </Text>
      )}
    </View>
  );
});

type FbKey = "soreness" | "pump" | "jointPain" | "workload";

function FeedbackSheet({
  title,
  scales,
  current,
  onClose,
  onSave,
}: {
  title: string;
  scales: FeedbackScales;
  current: SessionFeedback | undefined;
  onClose: () => void;
  onSave: (vals: Partial<Record<FbKey, number>>) => Promise<void>;
}) {
  const s = useS();
  // Soreness is about recovery since the muscle was last trained, so it's
  // only asked once it has been.
  const qs: (readonly [FbKey, string])[] = [
    ...(current?.askSoreness ? [["soreness", "How sore did you get AFTER training it LAST TIME?"] as const] : []),
    ["pump", "How much of a pump did you get today?"],
    ["jointPain", "How did your joints feel?"],
    ["workload", "How was the volume of work (number of hard sets)?"],
  ];
  const [vals, setVals] = useState<Partial<Record<FbKey, number>>>(() =>
    Object.fromEntries(qs.flatMap(([k]) => (current?.[k] != null ? [[k, current[k]]] : []))),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const any = qs.some(([k]) => vals[k] != null);

  const submit = async (next: Partial<Record<FbKey, number>>) => {
    setBusy(true);
    setError(null);
    try {
      await onSave(next);
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  const pick = (k: FbKey, i: number) => setVals((v) => ({ ...v, [k]: i }));

  return (
    <Sheet
      open
      title={`${title} / how did it go`}
      onClose={onClose}
      onSave={() => submit(vals)}
      saveDisabled={!any}
      saving={busy}
      error={error}
    >
      {qs.map(([k, q]) => (
        <View key={k} style={s.fbQ}>
          <Text style={s.fbTitle}>{q}</Text>
          <View style={s.fbOpts}>
            {scales[k].map((a, i) => (
              <Pressable
                key={a}
                style={[s.fbOpt, vals[k] === i && s.fbOptOn]}
                onPress={() => pick(k, i)}
                disabled={busy}
                accessibilityRole="radio"
                accessibilityState={{ selected: vals[k] === i }}
              >
                <Text style={[s.fbOptText, vals[k] === i && s.fbOptTextOn]}>{a}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      ))}
    </Sheet>
  );
}

// Weeks across, days down, like RP's mesocycle overview.
function MesoCalendar({ summary, at, onPick }: { summary: MesoSummary; at: { week: number; day: number }; onPick: (week: number, day: number) => void }) {
  const s = useS();
  return (
    <View style={s.cal}>
      {summary.calendar.map((w) => (
        <View key={w.week} style={s.calWeek}>
          <Text style={s.calHead}>{w.deload ? "DL" : `W${w.week}`}</Text>
          <Text style={s.calSub}>{w.deload ? "deload" : `${w.rir} rir`}</Text>
          {w.days.map((d) => {
            const here = at.week === w.week && at.day === d.day;
            return (
              <Pressable
                key={d.day}
                style={[s.calDay, d.done && s.calDayDone, here && s.calDayAt, !d.scheduled && s.calDayOff]}
                onPress={() => onPick(w.week, d.day)}
                disabled={!d.scheduled}
                accessibilityRole="button"
                accessibilityState={{ disabled: !d.scheduled }}
                accessibilityLabel={`Week ${w.week} day ${d.day}${d.label ? `, ${d.label}` : ""}${d.done ? ", done" : ""}`}
              >
                <Text style={[s.calDayText, d.done && s.calDayTextDone, here && s.calDayTextAt]}>D{d.day}</Text>
              </Pressable>
            );
          })}
        </View>
      ))}
    </View>
  );
}

// ---- the plan: day layouts + weekly volume vs landmarks ----------------------

function MesoPlan({
  id,
  lib,
  onEnd,
}: {
  id: string;
  lib: TrainingLibrary | null;
  onEnd: (id: string, status: "completed" | "abandoned") => Promise<void>;
}) {
  const s = useS();
  // Seed from cache so switching to the Plan tab never flashes "loading…".
  const [m, setM] = useState<MesoDetail | null>(() => getCached<MesoDetail>(cacheKeys.meso(id)) ?? null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const cached = getCached<MesoDetail>(cacheKeys.meso(id));
    if (cached) setM(cached);
    mesocycle(id)
      .then((d) => {
        setCached(cacheKeys.meso(id), d);
        if (alive) setM(d);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [id]);
  if (!m) return <Text style={s.meta}>loading…</Text>;
  const end = async (status: "completed" | "abandoned") => {
    setBusy(true);
    setErr(null);
    try {
      await onEnd(m.id, status);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <View style={s.card}>
        <View style={s.cardHead}>
          <Text style={[s.cardLabel, s.shrink]}>WEEKLY SETS / MUSCLE</Text>
          <Text style={s.meta}>MEV · MRV</Text>
        </View>
        {/* Narrow week columns so an 8-week meso fits a phone; the muscle name ellipsizes. */}
        <View style={s.vol}>
          <View style={s.volRow}>
            <Text style={s.volM} />
            {m.calendar.map((w) => (
              <Text key={w.week} style={[s.volH, s.volCell]}>
                {w.deload ? "DL" : `W${w.week}`}
              </Text>
            ))}
            <Text style={[s.volH, s.volRange]}>RANGE</Text>
          </View>
          {m.volume.map((v) => (
            <VolumeRow key={v.muscle} v={v} planned={m.weekPlanned} />
          ))}
        </View>
        <Text style={s.meta}>weeks plan ahead as you log; sets climb from MEV toward MRV with your feedback</Text>
      </View>
      {m.days.map((d) => (
        <View key={d.id} style={s.card}>
          <Text style={s.cardLabel}>
            DAY {d.day}
            {d.label ? ` / ${d.label.toUpperCase()}` : ""}
          </Text>
          {d.slots.map((x) => (
            <View key={x.id} style={s.row}>
              <Text style={[s.rowLabel, s.shrink]}>{label(lib, x.muscle).toUpperCase()}</Text>
              <Text style={s.planEx}>{x.exerciseName}</Text>
            </View>
          ))}
        </View>
      ))}
      {err ? <Text style={s.formErr}>{err}</Text> : null}
      <View style={s.actions}>
        <Pressable style={[s.ghost, busy && s.btnDim]} onPress={() => end("abandoned")} disabled={busy} accessibilityRole="button">
          <Text style={s.ghostText}>End early</Text>
        </Pressable>
        <Pressable style={[s.ghost, busy && s.btnDim]} onPress={() => end("completed")} disabled={busy} accessibilityRole="button">
          <Text style={s.ghostText}>Mark complete</Text>
        </Pressable>
      </View>
    </>
  );
}

// A week still being planned (some days not reached yet) shows its partial
// count dimmed and isn't judged against the landmarks.
function VolumeRow({ v, planned }: { v: MesoDetail["volume"][number]; planned: boolean[] }) {
  const s = useS();
  return (
    <View style={s.volRow}>
      <Text style={s.volM} numberOfLines={1}>
        {v.label.toUpperCase()}
      </Text>
      {v.setsByWeek.map((n, i) => (
        <Text
          key={i}
          style={[
            s.volN,
            s.volCell,
            !planned[i] ? s.volPartial : v.mrv != null && n > v.mrv ? s.volOver : v.mev != null && n > 0 && n < v.mev ? s.volUnder : null,
          ]}
        >
          {n || "·"}
        </Text>
      ))}
      <Text style={s.volR}>
        {v.mev ?? "?"}–{v.mrv ?? "?"}
      </Text>
    </View>
  );
}

// ---- mesocycle list ------------------------------------------------------------

function MesoListView({
  list,
  onPlan,
  onDelete,
  canPlan,
}: {
  list: MesoList;
  onPlan: () => void;
  onDelete: (id: string) => Promise<void>;
  canPlan: boolean;
}) {
  const s = useS();
  const { c } = useTheme();
  const [busy, setBusy] = useState<string | null>(null);

  const remove = (m: MesoSummary) =>
    Alert.alert(`Delete “${m.name}”?`, "Its logged sets go with it. Its finished workouts stay in your workout log.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: async () => {
          setBusy(m.id);
          try {
            await onDelete(m.id);
          } catch (e) {
            Alert.alert("Couldn’t delete the mesocycle", errText(e));
          } finally {
            setBusy(null);
          }
        },
      },
    ]);

  return (
    <>
      {canPlan && (
        <View style={s.card}>
          <Text style={s.cardLabel}>MESOCYCLES</Text>
          <Text style={s.insight}>{list.mesocycles.length ? "No mesocycle running" : "Plan your first mesocycle"}</Text>
          <Text style={s.meta}>
            a block of weeks on one split: sets per muscle start near MEV and build toward MRV, reps in reserve drop from 3 to 0, then a
            deload. or ask the agent, “plan me a 4 day upper lower meso”.
          </Text>
          <Pressable style={[s.btn, s.btnRow, s.spaced]} onPress={onPlan} accessibilityRole="button">
            <PlusIcon size={16} color={c.amberInk} />
            <Text style={s.btnText}>New mesocycle</Text>
          </Pressable>
        </View>
      )}
      {list.mesocycles.map((m) => (
        <View key={m.id} style={s.card}>
          <View style={s.cardHead}>
            <Text style={[s.cardLabel, s.shrink]}>{m.name.toUpperCase()}</Text>
            <Text style={[s.status, { color: m.status === "active" ? c.amberText : c.info }]}>{m.status.toUpperCase()}</Text>
          </View>
          <Text style={s.meta}>
            {m.weeks} weeks · {m.daysPerWeek} days/week · started {m.startDate}
            {m.endedDate ? ` · ended ${m.endedDate}` : ""}
          </Text>
          <View style={[s.bar, s.spaced]}>
            <View style={[s.barFill, { width: `${(m.sessionsDone / Math.max(1, m.sessionsTotal)) * 100}%` as DimensionValue }]} />
          </View>
          <View style={s.metaRow}>
            <Text style={s.meta}>
              {m.sessionsDone}/{m.sessionsTotal} sessions
            </Text>
            {m.status !== "active" && (
              <Pressable
                style={s.x}
                disabled={busy != null}
                onPress={() => remove(m)}
                accessibilityRole="button"
                accessibilityLabel={`Delete ${m.name}`}
                hitSlop={6}
              >
                <XIcon size={15} color={c.muted} />
              </Pressable>
            )}
          </View>
        </View>
      ))}
    </>
  );
}

// ---- planning a new mesocycle ------------------------------------------------

type DraftDay = { label: string; slots: { muscle: string; exerciseId: string }[] };
const WEEK_OPTS = [3, 4, 5, 6, 7, 8].map((n) => ({ value: String(n), label: `${n} weeks (${n - 1} + deload)` }));

function MesoBuilder({
  lib,
  onCancel,
  onOptimisticCreate,
  onCreated,
  onFailed,
}: {
  lib: TrainingLibrary;
  onCancel: () => void;
  onOptimisticCreate: (placeholder: MesoSummary) => void;
  onCreated: (detail: MesoDetail, pendingId: string) => void;
  onFailed: (pendingId: string, message: string) => void;
}) {
  const s = useS();
  const { c } = useTheme();
  const firstFor = useCallback(
    (muscle: string, used: string[] = []) => {
      const pool = lib.exercises.filter((e) => e.muscle === muscle);
      return (pool.find((e) => !used.includes(e.id)) ?? pool[0])?.id ?? "";
    },
    [lib],
  );
  const fromTemplate = useCallback(
    (key: string): DraftDay[] => {
      const t = lib.templates.find((x) => x.key === key);
      if (!t) return [{ label: "Day 1", slots: [] }];
      return t.days.map((d) => {
        const used: string[] = [];
        return {
          label: d.label,
          slots: d.muscles.map((m) => {
            const id = firstFor(m, used);
            used.push(id);
            return { muscle: m, exerciseId: id };
          }),
        };
      });
    },
    [lib, firstFor],
  );

  const [template, setTemplate] = useState(lib.templates[1]?.key ?? lib.templates[0]?.key ?? "");
  const [days, setDays] = useState<DraftDay[]>(() => fromTemplate(template));
  const [weeks, setWeeks] = useState("5");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // Slots per muscle per week, beside its landmarks (sets land near MEV).
  const perMuscle = useMemo(() => {
    const n = new Map<string, number>();
    for (const d of days) for (const x of d.slots) n.set(x.muscle, (n.get(x.muscle) ?? 0) + 1);
    return [...n.entries()];
  }, [days]);

  const edit = (i: number, fn: (d: DraftDay) => DraftDay) => setDays((ds) => ds.map((d, j) => (j === i ? fn(d) : d)));
  const muscleOpts = lib.muscles.map((m) => ({ value: m.key, label: m.label }));

  const create = async () => {
    setErr(null);
    if (days.some((d) => !d.slots.length)) return setErr("every day needs at least one muscle group");
    const nWeeks = Number(weeks);
    const plan: MesoPlanDay[] = days.map((d) => ({
      label: d.label.trim() || undefined,
      slots: d.slots.map((x) => ({ muscle: x.muscle, exerciseId: x.exerciseId || undefined })),
    }));
    const pendingId = `pending-${Date.now()}`;
    const templateName = lib.templates.find((t) => t.key === template)?.name ?? "mesocycle";
    const muscles = [...new Set(plan.flatMap((d) => d.slots.map((x) => x.muscle)))];
    const placeholder: MesoSummary = {
      id: pendingId,
      name: name.trim() || templateName,
      weeks: nWeeks,
      daysPerWeek: plan.length,
      startDate: todayLocal(),
      status: "active",
      endedDate: null,
      notes: null,
      sessionsDone: 0,
      sessionsTotal: nWeeks * plan.length,
      next: plan.length ? { week: 1, day: 1, label: plan[0]?.label ?? null } : null,
      muscles,
      calendar: Array.from({ length: nWeeks }, (_, wi) => ({
        week: wi + 1,
        rir: null,
        deload: nWeeks > 1 && wi === nWeeks - 1,
        days: plan.map((d, di) => ({ day: di + 1, label: d.label ?? null, done: false, scheduled: true })),
      })),
    };
    setBusy(true);
    // Optimistically close the builder and show the new mesocycle; reconcile
    // once the server returns its real id and session.
    onOptimisticCreate(placeholder);
    try {
      const r = await createMesocycle(todayLocal(), {
        name: name.trim() || undefined,
        weeks: nWeeks,
        template: template || undefined,
        days: plan,
      });
      onCreated(r.mesocycle, pendingId);
    } catch (e) {
      onFailed(pendingId, errText(e));
      setBusy(false);
    }
  };

  return (
    <>
      <View style={[s.card, s.form]}>
        <Text style={s.cardLabel}>NEW MESOCYCLE</Text>
        <Field label="NAME" value={name} onChangeText={setName} placeholder={lib.templates.find((t) => t.key === template)?.name ?? "mesocycle"} />
        <View style={s.field}>
          <Text style={s.fieldLabel}>TEMPLATE</Text>
          <Select
            value={template}
            label="Template"
            options={[...lib.templates.map((t) => ({ value: t.key, label: t.name })), { value: "", label: "Start from scratch" }]}
            onChange={(v) => {
              setTemplate(v);
              setDays(v ? fromTemplate(v) : [{ label: "Day 1", slots: [] }]);
            }}
          />
        </View>
        <View style={s.field}>
          <Text style={s.fieldLabel}>LENGTH</Text>
          <Select value={weeks} label="Weeks" options={WEEK_OPTS} onChange={setWeeks} />
        </View>
      </View>

      {days.map((d, i) => (
        <View key={i} style={s.card}>
          <View style={s.dayHead}>
            <TextInput
              style={[s.dayLabel, Platform.OS === "web" && WEB_NO_RING]}
              value={d.label}
              onChangeText={(t) => edit(i, (x) => ({ ...x, label: t }))}
              accessibilityLabel={`Day ${i + 1} label`}
              placeholderTextColor={c.dim}
            />
            {days.length > 1 && (
              <Pressable style={s.x} onPress={() => setDays((ds) => ds.filter((_, j) => j !== i))} accessibilityRole="button" accessibilityLabel={`Remove day ${i + 1}`} hitSlop={6}>
                <XIcon size={15} color={c.muted} />
              </Pressable>
            )}
          </View>
          <View style={s.slots}>
            {d.slots.map((x, k) => (
              <View key={k} style={s.slot}>
                <View style={s.slotMuscle}>
                  <Select
                    value={x.muscle}
                    label="Muscle group"
                    options={muscleOpts}
                    onChange={(m) => edit(i, (y) => ({ ...y, slots: y.slots.map((z, j) => (j === k ? { muscle: m, exerciseId: firstFor(m) } : z)) }))}
                  />
                </View>
                <View style={s.slotEx}>
                  <Select
                    value={x.exerciseId}
                    label="Exercise"
                    options={lib.exercises.filter((e) => e.muscle === x.muscle).map((e) => ({ value: e.id, label: e.name }))}
                    onChange={(id) => edit(i, (y) => ({ ...y, slots: y.slots.map((z, j) => (j === k ? { ...z, exerciseId: id } : z)) }))}
                  />
                </View>
                <Pressable style={s.x} onPress={() => edit(i, (y) => ({ ...y, slots: y.slots.filter((_, j) => j !== k) }))} accessibilityRole="button" accessibilityLabel="Remove exercise" hitSlop={6}>
                  <XIcon size={15} color={c.muted} />
                </Pressable>
              </View>
            ))}
          </View>
          <Pressable
            style={[s.ghostOutline, s.spaced]}
            onPress={() => edit(i, (x) => ({ ...x, slots: [...x.slots, { muscle: "chest", exerciseId: firstFor("chest", x.slots.map((y) => y.exerciseId)) }] }))}
            accessibilityRole="button"
          >
            <PlusIcon size={15} color={c.fg} />
            <Text style={s.ghostOutlineText}>Add a muscle group</Text>
          </Pressable>
        </View>
      ))}
      {days.length < 7 && (
        <Pressable style={s.ghostOutline} onPress={() => setDays((ds) => [...ds, { label: `Day ${ds.length + 1}`, slots: [] }])} accessibilityRole="button">
          <PlusIcon size={15} color={c.fg} />
          <Text style={s.ghostOutlineText}>Add a day</Text>
        </Pressable>
      )}

      <View style={s.card}>
        <Text style={s.cardLabel}>SLOTS PER WEEK</Text>
        {perMuscle.map(([m, n]) => {
          const info = lib.muscles.find((x) => x.key === m);
          return (
            <View key={m} style={s.row}>
              <Text style={[s.rowLabel, s.shrink]}>{(info?.label ?? m).toUpperCase()}</Text>
              <Text style={s.meta}>
                {n}× · MEV {info?.mev} · MRV {info?.mrv}
              </Text>
            </View>
          );
        })}
      </View>

      {err ? <Text style={s.formErr}>{err}</Text> : null}
      <View style={s.actions}>
        <Pressable style={s.ghost} onPress={onCancel} disabled={busy} accessibilityRole="button">
          <Text style={s.ghostText}>Cancel</Text>
        </Pressable>
        <Pressable style={[s.btn, busy && s.btnDim]} onPress={create} disabled={busy} accessibilityRole="button">
          {busy ? <ActivityIndicator color={c.amberInk} /> : <Text style={s.btnText}>Create mesocycle</Text>}
        </Pressable>
      </View>
    </>
  );
}

// RNW draws a UA focus ring the border already replaces.
const WEB_NO_RING = { outlineStyle: "none", outlineWidth: 0 } as unknown as object;

// The web grid's 1.6rem week columns and 2.6rem range column.
const VOL_CELL = 26;
const VOL_RANGE = 42;

const useS = makeStyles((c) =>
  StyleSheet.create({
    scroll: { flex: 1, backgroundColor: c.bg },
    content: { padding: 16 },
    page: { width: "100%", maxWidth: 720, alignSelf: "center", gap: 14 },
    center: { flex: 1, backgroundColor: c.bg, alignItems: "center", justifyContent: "center", padding: 24 },
    err: { color: c.error, textAlign: "center" },
    formErr: { color: c.error, fontSize: 14, marginTop: 8 },
    muted: { color: c.muted },
    shrink: { flexShrink: 1 },
    centerText: { textAlign: "center" },
    spaced: { marginTop: 12 },
    card: { backgroundColor: c.card, borderRadius: 16, borderWidth: 1, borderColor: c.line, padding: 16 },
    cardHead: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", columnGap: 12, marginBottom: 4 },
    cardLabel: { color: c.muted, fontSize: 12, fontFamily: "monospace", letterSpacing: 1.5, marginBottom: 6 },
    status: { fontSize: 12, fontFamily: "monospace", letterSpacing: 1 },
    insight: { color: c.fg, fontSize: 21, fontWeight: "700", marginBottom: 4 },
    meta: { color: c.muted, fontSize: 12, fontFamily: "monospace", letterSpacing: 0.4, lineHeight: 17 },
    metaRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginTop: 6 },
    iconBtn: { width: 34, height: 34, alignItems: "center", justifyContent: "center", borderRadius: 8 },
    x: { width: 32, height: 32, alignItems: "center", justifyContent: "center", borderRadius: 8 },

    tabs: { flexDirection: "row", borderRadius: 12, padding: 4, gap: 4, backgroundColor: c.field, borderWidth: 1, borderColor: c.line },
    tab: { flex: 1, alignItems: "center", paddingVertical: 9, borderRadius: 9 },
    tabOn: { backgroundColor: c.selected },
    tabText: { color: c.muted, fontSize: 11.5, fontFamily: "monospace", letterSpacing: 0.8, textTransform: "uppercase" },
    tabTextOn: { color: c.fg },

    week: { color: c.fg, fontSize: 26, fontWeight: "700", letterSpacing: -0.4, marginBottom: 4 },
    weekDay: { color: c.muted, fontWeight: "500" },

    exTop: { flexDirection: "row", alignItems: "center", gap: 8 },
    muscle: {
      color: c.amberText, fontSize: 10, fontFamily: "monospace", letterSpacing: 1.2,
      // The web chip's border is the accent at 45%.
      borderWidth: 1, borderColor: `${c.amberText}73`, borderRadius: 6, paddingVertical: 3, paddingHorizontal: 7, overflow: "hidden",
    },
    rated: { color: c.dim, fontSize: 10, fontFamily: "monospace", letterSpacing: 1 },
    exMenuBtn: { marginLeft: "auto" },
    exName: { color: c.fg, fontSize: 17, fontWeight: "600", marginTop: 8, marginBottom: 2 },
    exEquip: { color: c.muted, fontSize: 10, fontFamily: "monospace", letterSpacing: 1.2 },
    exLast: { marginTop: 5 },

    sets: { marginTop: 12, gap: 7 },
    setRow: { flexDirection: "row", alignItems: "center", gap: 8 },
    setN: { width: 20, textAlign: "center" },
    setTime: { marginLeft: 28, marginTop: 3, color: c.dim, fontSize: 10.5, fontFamily: "monospace", fontVariant: ["tabular-nums"] },
    rest: { color: c.amberText },
    setCol: { flex: 1, minWidth: 0 },
    setLogCol: { width: 44 },
    setHead: { color: c.dim, fontSize: 9.5, fontFamily: "monospace", letterSpacing: 1.2, textAlign: "center" },
    setNum: { color: c.dim, fontSize: 12, fontFamily: "monospace" },
    setInput: {
      borderWidth: 1, borderColor: c.line, borderRadius: 10, backgroundColor: c.field, color: c.fg,
      paddingHorizontal: 8, paddingVertical: 10, fontSize: 16, textAlign: "center", fontVariant: ["tabular-nums"],
    },
    setInputDone: { borderColor: "transparent", backgroundColor: c.raised },
    log: { height: 44, borderRadius: 10, borderWidth: 1.5, borderColor: c.dim, alignItems: "center", justifyContent: "center" },
    logOn: { backgroundColor: c.amber, borderColor: c.amber },

    btn: { minWidth: 96, backgroundColor: c.amber, borderRadius: 12, paddingHorizontal: 18, paddingVertical: 13, alignItems: "center", justifyContent: "center" },
    btnRow: { flexDirection: "row", gap: 6 },
    btnDim: { opacity: 0.6 },
    btnText: { color: c.amberInk, fontWeight: "700", fontSize: 15 },
    ghost: { paddingHorizontal: 18, paddingVertical: 12, borderRadius: 12, borderWidth: 1, borderColor: c.line, alignItems: "center", justifyContent: "center" },
    ghostText: { color: c.fg, fontSize: 15 },
    ghostOutline: {
      flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
      borderWidth: 1, borderColor: c.line, borderRadius: 12, paddingVertical: 11, paddingHorizontal: 18,
    },
    ghostOutlineText: { color: c.fg, fontSize: 15 },
    actions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 10 },

    fbQ: { gap: 8 },
    fbTitle: { color: c.fg, fontSize: 15, fontWeight: "600" },
    fbOpts: { flexDirection: "row", flexWrap: "wrap", gap: 7 },
    fbOpt: { flexBasis: "47%", flexGrow: 1, borderWidth: 1, borderColor: c.line, borderRadius: 10, backgroundColor: c.field, paddingVertical: 12, paddingHorizontal: 8, alignItems: "center" },
    fbOptOn: { borderColor: c.amberText },
    fbOptText: { color: c.fg, fontSize: 14, textAlign: "center" },
    fbOptTextOn: { color: c.amberText, fontWeight: "600" },

    cal: { flexDirection: "row", gap: 5, marginTop: 12 },
    calWeek: { flex: 1, minWidth: 0, gap: 5 },
    calHead: { color: c.fg, fontSize: 11, fontFamily: "monospace", textAlign: "center" },
    calSub: { color: c.dim, fontSize: 9, fontFamily: "monospace", textAlign: "center", marginTop: -4 },
    calDay: { borderWidth: 1, borderColor: c.line, backgroundColor: c.field, borderRadius: 7, paddingVertical: 8, alignItems: "center" },
    calDayDone: { backgroundColor: c.raised, borderColor: c.dim },
    calDayOff: { borderStyle: "dashed", backgroundColor: "transparent" },
    calDayAt: { borderColor: c.amberText },
    calDayText: { color: c.muted, fontSize: 11, fontFamily: "monospace" },
    calDayTextDone: { color: c.fg },
    calDayTextAt: { color: c.amberText },

    vol: { gap: 8, marginTop: 4, marginBottom: 10 },
    volRow: { flexDirection: "row", alignItems: "center", gap: 5 },
    volM: { flex: 1, minWidth: 0, color: c.muted, fontSize: 11, fontFamily: "monospace", letterSpacing: 0.6 },
    volH: { color: c.dim, fontSize: 9.5, fontFamily: "monospace", textAlign: "center" },
    volCell: { width: VOL_CELL },
    volRange: { width: VOL_RANGE, textAlign: "right" },
    volN: { color: c.fg, fontSize: 15, textAlign: "center", fontVariant: ["tabular-nums"] },
    volOver: { color: c.attention },
    volUnder: { color: c.info },
    volPartial: { color: c.dim },
    volR: { width: VOL_RANGE, color: c.dim, fontSize: 10.5, fontFamily: "monospace", textAlign: "right" },

    row: {
      flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", gap: 12,
      paddingVertical: 9, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line,
    },
    rowLabel: { color: c.muted, fontSize: 12.5, fontFamily: "monospace", letterSpacing: 1 },
    planEx: { color: c.fg, fontSize: 14.5, textAlign: "right", flexShrink: 1 },

    bar: { height: 4, borderRadius: 999, backgroundColor: c.line, overflow: "hidden" },
    barFill: { height: "100%", borderRadius: 999, backgroundColor: c.amber },

    form: { gap: 12 },
    field: { gap: 6 },
    fieldLabel: { color: c.muted, fontSize: 12, fontFamily: "monospace", letterSpacing: 1 },
    dayHead: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 10 },
    dayLabel: {
      flex: 1, minWidth: 0, color: c.fg, fontSize: 13, fontFamily: "monospace", letterSpacing: 1.2,
      borderBottomWidth: 1, borderBottomColor: c.line, paddingVertical: 6,
    },
    slots: { gap: 8 },
    slot: { flexDirection: "row", alignItems: "center", gap: 6 },
    slotMuscle: { flex: 0.8, minWidth: 0 },
    slotEx: { flex: 1.2, minWidth: 0 },
  }),
);
