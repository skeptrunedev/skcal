import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarDays, Check, MoreVertical, Plus, X } from "lucide-react";
import type { FeedbackScales, MesoDetail, MesoSummary, SessionFeedback, TrainingLibrary, TrainingSession, TrainingSet } from "../shared/types";
import { api, todayLocal, type MesoPlanDay, type TrainingBootstrap } from "./api";
import { CACHE_KEYS, getCached, mutateCache, restoreCache, seedCache, useResource } from "./cache";
import { Select } from "./Select";

// RP Hypertrophy-style training: the active mesocycle's workout (week / day
// header, exercise cards with weight · reps · log rows, soreness before a
// muscle and pump / joint pain / workload after it), the mesocycle's plan
// (calendar + weekly sets per muscle vs its landmarks), and planning a new
// one. Everything here is also reachable through the agent and the API.

type Tab = "workout" | "plan" | "mesocycles";
type SetPatch = { weightLb?: number | null; reps?: number | null; done?: boolean };
type SessionMutate = (updater: (s: TrainingSession) => TrainingSession) => () => void;

const clock = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const dur = (sec: number) => {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const ss = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
};
// The live rest clock stops counting after this long: the session was left open.
const REST_CLOCK_MAX_S = 30 * 60;

const label = (lib: TrainingLibrary | null, muscle: string) =>
  lib?.muscles.find((m) => m.key === muscle)?.label ?? muscle.replace(/_/g, " ");

// Recompute the session's progress counters from its sets so optimistic
// edits keep the header, rest clock, and finish button accurate without a
// round trip.
function recomputeProgress(s: TrainingSession): TrainingSession {
  const sets = s.exercises.flatMap((e) => e.sets);
  const done = sets.filter((x) => x.done);
  const loggedTimes = done.map((x) => x.loggedAt).filter((t): t is number => t != null);
  const lastSetAt = loggedTimes.length ? Math.max(...loggedTimes) : null;
  const startedAt = s.progress.startedAt ?? (loggedTimes.length ? Math.min(...loggedTimes) : null);
  return {
    ...s,
    progress: {
      ...s.progress,
      setsDone: done.length,
      setsPlanned: sets.length,
      repsDone: done.reduce((a, x) => a + (x.reps ?? 0), 0),
      volumeLb: Math.round(done.reduce((a, x) => a + (x.reps ?? 0) * (x.weightLb ?? 0), 0)),
      startedAt,
      lastSetAt,
    },
  };
}

export function Train() {
  const bootstrapKey = CACHE_KEYS.training;
  const {
    data: boot,
    error: loadErr,
    refresh,
  } = useResource<TrainingBootstrap>(bootstrapKey, (signal) => api.trainingBootstrap(signal), { staleTime: 60_000 });
  const [tab, setTab] = useState<Tab>("workout");
  const [planning, setPlanning] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [nav, setNav] = useState<{ week: number; day: number } | null>(null);

  const activeMesoId = boot?.active?.id ?? null;
  useEffect(() => {
    setNav(null);
  }, [activeMesoId]);

  const current = boot?.current ?? null;
  const viewing = nav && (!current || nav.week !== current.week || nav.day !== current.day) ? nav : null;
  const navKey = activeMesoId && viewing ? CACHE_KEYS.trainingSession(activeMesoId, viewing.week, viewing.day) : null;
  const navRes = useResource<TrainingSession>(
    navKey,
    (signal) => api.session(activeMesoId!, viewing!.week, viewing!.day, signal),
    { staleTime: 30_000 },
  );
  const session = viewing ? navRes.data ?? null : current;
  const lib = boot?.library ?? null;

  const displayedRef = useRef<TrainingSession | null>(session);
  displayedRef.current = session;

  // Keep the per-day session cache in step with the accepted bootstrap data
  // (only effects run after an accepted cache write, never a discarded fetch).
  useEffect(() => {
    if (boot?.current) {
      seedCache(
        CACHE_KEYS.trainingSession(boot.current.meso.id, boot.current.week, boot.current.day),
        boot.current,
      );
    }
  }, [boot?.current]);

  // Optimistically transform the displayed session in both the bootstrap
  // cache (when it is the current session) and its per-day cache, returning a
  // rollback that restores both snapshots on failure.
  const applySession: SessionMutate = useCallback(
    (updater) => {
      const ref = displayedRef.current;
      if (!ref) return () => {};
      const sk = CACHE_KEYS.trainingSession(ref.meso.id, ref.week, ref.day);
      const prevBoot = getCached<TrainingBootstrap>(bootstrapKey);
      const prevSess = getCached<TrainingSession>(sk);
      const bootCurrent = prevBoot?.current;
      const base =
        bootCurrent && bootCurrent.meso.id === ref.meso.id && bootCurrent.week === ref.week && bootCurrent.day === ref.day
          ? bootCurrent
          : prevSess ?? ref;
      const next = recomputeProgress(updater(base));
      if (
        bootCurrent &&
        bootCurrent.meso.id === next.meso.id &&
        bootCurrent.week === next.week &&
        bootCurrent.day === next.day
      ) {
        mutateCache<TrainingBootstrap>(bootstrapKey, (b) => (b ? { ...b, current: next } : b));
      }
      mutateCache<TrainingSession>(sk, () => next);
      return () => {
        restoreCache(bootstrapKey, prevBoot);
        restoreCache(sk, prevSess);
      };
    },
    [bootstrapKey],
  );

  const refreshBootstrap = useCallback(() => {
    void refresh({ force: true });
  }, [refresh]);

  const onDone = useCallback(() => {
    setNav(null);
    refreshBootstrap();
  }, [refreshBootstrap]);

  const createMeso = useCallback(
    async (input: { name?: string; weeks: number; template?: string; days?: MesoPlanDay[]; notes?: string }) => {
      const prev = getCached<TrainingBootstrap>(bootstrapKey);
      const libNow = prev?.library;
      const today = todayLocal();
      const template = libNow?.templates.find((t) => t.key === input.template);
      const daysPerWeek = input.days?.length ?? template?.days.length ?? 1;
      const tempId = `pending-${Date.now()}`;
      const tempSummary: MesoSummary = {
        id: tempId,
        name: input.name?.trim() || template?.name || "New mesocycle",
        weeks: input.weeks,
        daysPerWeek,
        startDate: today,
        status: "active",
        endedDate: null,
        notes: input.notes ?? null,
        sessionsDone: 0,
        sessionsTotal: input.weeks * daysPerWeek,
        next: { week: 1, day: 1, label: input.days?.[0]?.label ?? null },
        muscles: [],
        calendar: [],
      };
      mutateCache<TrainingBootstrap>(bootstrapKey, (b) =>
        b ? { ...b, mesocycles: [tempSummary, ...b.mesocycles], active: tempSummary, current: null } : b,
      );
      try {
        const r = await api.createMesocycle(today, input);
        const summary: MesoSummary = r.mesocycle;
        mutateCache<TrainingBootstrap>(bootstrapKey, (b) =>
          b
            ? {
                ...b,
                mesocycles: b.mesocycles.map((m) => (m.id === tempId ? summary : m)),
                active: summary,
              }
            : b,
        );
        refreshBootstrap();
        return r;
      } catch (e) {
        restoreCache(bootstrapKey, prev);
        throw e;
      }
    },
    [bootstrapKey, refreshBootstrap],
  );

  const deleteMeso = useCallback(
    async (id: string) => {
      const prev = getCached<TrainingBootstrap>(bootstrapKey);
      mutateCache<TrainingBootstrap>(bootstrapKey, (b) =>
        b ? { ...b, mesocycles: b.mesocycles.filter((m) => m.id !== id) } : b,
      );
      try {
        await api.deleteMesocycle(id);
      } catch (e) {
        restoreCache(bootstrapKey, prev);
        throw e;
      }
    },
    [bootstrapKey],
  );

  const endMeso = useCallback(
    async (id: string, status: "completed" | "abandoned") => {
      const prev = getCached<TrainingBootstrap>(bootstrapKey);
      const endedDate = todayLocal();
      mutateCache<TrainingBootstrap>(bootstrapKey, (b) =>
        b
          ? {
              ...b,
              mesocycles: b.mesocycles.map((m) => (m.id === id ? { ...m, status, endedDate } : m)),
              active: b.active?.id === id ? null : b.active,
              current: b.current?.meso.id === id ? null : b.current,
            }
          : b,
      );
      try {
        await api.updateMesocycle(id, { status });
        setNav(null);
        refreshBootstrap();
      } catch (e) {
        restoreCache(bootstrapKey, prev);
        throw e;
      }
    },
    [bootstrapKey, refreshBootstrap],
  );

  if (!boot) return loadErr ? <p className="form-err">{loadErr}</p> : <p className="meta">loading…</p>;

  if (planning && lib)
    return (
      <MesoBuilder
        lib={lib}
        onCancel={() => setPlanning(false)}
        onCreate={createMeso}
        onCreated={() => {
          setPlanning(false);
          setTab("workout");
        }}
      />
    );

  const active = boot.active;
  return (
    <div className="grid">
      {err && <p className="form-err">{err}</p>}
      {active && (
        <div className="tabs train-tabs">
          {(["workout", "plan", "mesocycles"] as Tab[]).map((t) => (
            <button key={t} className={`tab ${tab === t ? "active" : ""}`} onClick={() => setTab(t)}>
              {t}
            </button>
          ))}
        </div>
      )}
      {active && tab === "workout" && session && (
        <SessionView
          key={`${session.meso.id}:${session.week}:${session.day}`}
          lib={lib}
          session={session}
          summary={active}
          onOpen={(week, day) => setNav({ week, day })}
          onMutate={applySession}
          onDone={onDone}
        />
      )}
      {active && tab === "workout" && !session && <p className="meta">loading…</p>}
      {active && tab === "plan" && <MesoPlan id={active.id} lib={lib} onEnd={endMeso} />}
      {(!active || tab === "mesocycles") && (
        <MesoList
          list={{ mesocycles: boot.mesocycles, active }}
          onPlan={() => setPlanning(true)}
          onDelete={deleteMeso}
          canPlan={!active}
        />
      )}
    </div>
  );
}

// ---- the workout -------------------------------------------------------------

// Tiny leaf that ticks every second so the rest clock never re-renders the
// session header, exercise cards, or set rows.
function RestClock({ lastSetAt, sep }: { lastSetAt: number; sep: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
  }, [lastSetAt]);
  const elapsed = Math.floor((now - lastSetAt) / 1000);
  const running = elapsed < REST_CLOCK_MAX_S;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);
  if (elapsed < 0 || elapsed >= REST_CLOCK_MAX_S) return null;
  return (
    <>
      {sep ? " · " : ""}
      <span className="train-rest">resting {dur(elapsed)}</span>
    </>
  );
}

function SessionView({
  lib,
  session,
  summary,
  onOpen,
  onMutate,
  onDone,
}: {
  lib: TrainingLibrary | null;
  session: TrainingSession;
  summary: MesoSummary;
  onOpen: (week: number, day: number) => void;
  onMutate: SessionMutate;
  onDone: () => void;
}) {
  const [calOpen, setCalOpen] = useState(false);
  // The muscle being rated from an exercise's menu. Feedback is opt-in: logging
  // a set never interrupts with questions.
  const [ask, setAsk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const s = session;

  const open = (week: number, day: number) => {
    setCalOpen(false);
    onOpen(week, day);
  };

  const saveSet = useCallback(
    (setId: string, patch: SetPatch, optimistic: Partial<TrainingSet>) => {
      const rollback = onMutate((sess) => ({
        ...sess,
        exercises: sess.exercises.map((ex) => {
          if (!ex.sets.some((x) => x.id === setId)) return ex;
          return { ...ex, sets: ex.sets.map((x) => (x.id === setId ? { ...x, ...optimistic } : x)) };
        }),
      }));
      setErr(null);
      void api.updateSet(setId, patch).catch((e) => {
        rollback();
        setErr(e instanceof Error ? e.message : String(e));
      });
    },
    [onMutate],
  );

  const addSet = useCallback(
    (slotId: string, week: number) => {
      const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const rollback = onMutate((sess) => ({
        ...sess,
        exercises: sess.exercises.map((ex) => {
          if (ex.slotId !== slotId) return ex;
          const last = ex.sets.at(-1);
          const temp: TrainingSet = {
            id: tempId,
            position: (last?.position ?? 0) + 1,
            targetReps: last?.targetReps ?? null,
            targetWeightLb: last?.targetWeightLb ?? null,
            targetRir: sess.targetRir,
            weightLb: null,
            reps: null,
            done: false,
            loggedAt: null,
          };
          return { ...ex, sets: [...ex.sets, temp] };
        }),
      }));
      setErr(null);
      void api
        .addSet(slotId, week)
        .then((r) => {
          if (!r?.set) return;
          onMutate((sess) => ({
            ...sess,
            exercises: sess.exercises.map((ex) => {
              if (!ex.sets.some((x) => x.id === tempId)) return ex;
              return { ...ex, sets: ex.sets.map((x) => (x.id === tempId ? { ...r.set } : x)) };
            }),
          }));
        })
        .catch((e) => {
          rollback();
          setErr(e instanceof Error ? e.message : String(e));
        });
    },
    [onMutate],
  );

  const deleteSet = useCallback(
    (setId: string) => {
      const rollback = onMutate((sess) => ({
        ...sess,
        exercises: sess.exercises.map((ex) =>
          ex.sets.some((x) => x.id === setId) ? { ...ex, sets: ex.sets.filter((x) => x.id !== setId) } : ex,
        ),
      }));
      setErr(null);
      void api.deleteSet(setId).catch((e) => {
        rollback();
        setErr(e instanceof Error ? e.message : String(e));
      });
    },
    [onMutate],
  );

  const swap = useCallback(
    (slotId: string, exerciseId: string, week: number) => {
      const nextEx = lib?.exercises.find((e) => e.id === exerciseId);
      const rollback = onMutate((sess) => ({
        ...sess,
        exercises: sess.exercises.map((ex) =>
          ex.slotId !== slotId
            ? ex
            : {
                ...ex,
                exerciseId,
                exerciseName: nextEx?.name ?? ex.exerciseName,
                equipment: nextEx?.equipment ?? ex.equipment,
                sets: ex.sets.map((set) => (set.done ? set : { ...set, targetWeightLb: null })),
              },
        ),
      }));
      setErr(null);
      void api.swapExercise(slotId, exerciseId, week).catch((e) => {
        rollback();
        setErr(e instanceof Error ? e.message : String(e));
      });
    },
    [onMutate, lib],
  );

  const saveFeedback = useCallback(
    (muscle: string, vals: Partial<Record<"soreness" | "pump" | "jointPain" | "workload", number>>) => {
      const rollback = onMutate((sess) => ({
        ...sess,
        feedback: sess.feedback.map((f) => (f.muscle === muscle ? { ...f, ...vals } : f)),
      }));
      setErr(null);
      void api.setFeedback(session.meso.id, { week: session.week, day: session.day, muscle, ...vals }).catch((e) => {
        rollback();
        setErr(e instanceof Error ? e.message : String(e));
      });
    },
    [onMutate, session.meso.id, session.week, session.day],
  );

  const p = s.progress;

  async function finish() {
    setBusy(true);
    setErr(null);
    const rollback = onMutate((sess) => ({ ...sess, completed: true, completedAt: Date.now() }));
    try {
      await api.completeSession(s.meso.id, s.week, s.day);
      onDone();
    } catch (e) {
      rollback();
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function reopen() {
    setBusy(true);
    setErr(null);
    const rollback = onMutate((sess) => ({ ...sess, completed: false, completedAt: null }));
    try {
      await api.uncompleteSession(s.meso.id, s.week, s.day);
      onDone();
    } catch (e) {
      rollback();
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <section className="card train-head">
        <div className="card-head">
          <p className="label">{s.meso.name}</p>
          <button className="daynav-btn" onClick={() => setCalOpen((o) => !o)} aria-label="Mesocycle calendar" aria-expanded={calOpen}>
            <CalendarDays />
          </button>
        </div>
        <p className="train-week">
          Week {s.week} <span>Day {s.day}</span>
        </p>
        <p className="meta">
          {s.label ? `${s.label} · ` : ""}
          {s.deload ? "deload week, light and easy" : `${s.targetRir} RIR`}
          {s.completed ? " · done" : ` · ${p.setsDone}/${p.setsPlanned} sets`}
        </p>
        {p.startedAt != null && (
          <p className="meta train-progress">
            started {clock(p.startedAt)}
            {p.elapsedS != null ? ` · ${dur(p.elapsedS)} in` : ""}
            {` · ${p.volumeLb.toLocaleString()} lb`}
          </p>
        )}
        {(p.avgRestS != null || (!s.completed && p.lastSetAt != null)) && (
          <p className="meta train-progress">
            {p.avgRestS != null && `avg rest ${dur(p.avgRestS)}`}
            {!s.completed && p.lastSetAt != null && <RestClock lastSetAt={p.lastSetAt} sep={p.avgRestS != null} />}
          </p>
        )}
        {calOpen && <MesoCalendar summary={summary} at={{ week: s.week, day: s.day }} onPick={open} />}
      </section>

      {s.exercises.map((ex, i) => {
        const firstOfMuscle = s.exercises.findIndex((e) => e.muscle === ex.muscle) === i;
        return (
          <ExerciseCard
            key={ex.slotId}
            lib={lib}
            ex={ex}
            showMuscle={firstOfMuscle}
            week={s.week}
            targetRir={s.targetRir}
            feedback={s.feedback.find((f) => f.muscle === ex.muscle)}
            onRate={setAsk}
            onAddSet={addSet}
            onDeleteSet={deleteSet}
            onSwap={swap}
            onSaveSet={saveSet}
          />
        );
      })}

      {err && <p className="form-err">{err}</p>}
      {!s.completed ? (
        <button className="btn train-finish" onClick={finish} disabled={busy}>
          {busy ? "Saving…" : p.setsDone < p.setsPlanned ? `Finish workout · ${p.setsPlanned - p.setsDone} sets unlogged` : "Finish workout"}
        </button>
      ) : (
        <>
          <p className="meta train-done">Completed{s.completedAt ? ` ${new Date(s.completedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : ""}</p>
          <button className="btn ghost" onClick={reopen} disabled={busy}>
            {busy ? "Saving…" : "Mark as not completed"}
          </button>
        </>
      )}

      {ask && (
        <FeedbackSheet
          title={label(lib, ask)}
          scales={s.feedbackScales}
          current={s.feedback.find((f) => f.muscle === ask)}
          onClose={() => setAsk(null)}
          onSave={async (vals) => {
            const muscle = ask;
            setAsk(null);
            saveFeedback(muscle, vals);
          }}
        />
      )}
    </>
  );
}

type Field = "w" | "r";
type Carry = { from: number; value: string };

const ExerciseCard = memo(function ExerciseCard({
  lib,
  ex,
  showMuscle,
  week,
  targetRir,
  feedback,
  onRate,
  onAddSet,
  onDeleteSet,
  onSwap,
  onSaveSet,
}: {
  lib: TrainingLibrary | null;
  ex: TrainingSession["exercises"][number];
  showMuscle: boolean;
  week: number;
  targetRir: number | null;
  feedback: SessionFeedback | undefined;
  onRate: (muscle: string) => void;
  onAddSet: (slotId: string, week: number) => void;
  onDeleteSet: (setId: string) => void;
  onSwap: (slotId: string, exerciseId: string, week: number) => void;
  onSaveSet: (setId: string, patch: SetPatch, optimistic: Partial<TrainingSet>) => void;
}) {
  const [menu, setMenu] = useState(false);
  const [swapping, setSwapping] = useState(false);
  // A weight / reps typed into a set carries down into the later sets, up to
  // the next set typed into directly. Logged sets keep their own values.
  const [carry, setCarry] = useState<{ w?: Carry; r?: Carry }>({});
  const [typed, setTyped] = useState<Record<Field, number[]>>({ w: [], r: [] });
  const onType = useCallback((i: number, field: Field, value: string) => {
    setTyped((t) => (t[field].includes(i) ? t : { ...t, [field]: [...t[field], i] }));
    setCarry((c) => ({ ...c, [field]: { from: i, value } }));
  }, []);
  const carried = (field: Field, i: number) => {
    const c = carry[field];
    return c && i > c.from && !typed[field].some((t) => t > c.from && t <= i) ? c.value : undefined;
  };
  const fb = feedback;
  const last = ex.lastWeek.map((x) => `${x.weightLb ?? 0}×${x.reps ?? 0}`).join(", ");
  const choices = (lib?.exercises ?? []).filter((e) => e.muscle === ex.muscle);

  return (
    <section className="card train-ex">
      <div className="train-ex-top">
        <span className="train-muscle">{label(lib, ex.muscle)}</span>
        {showMuscle && fb && (fb.pump != null || fb.soreness != null) && <span className="train-rated">rated</span>}
        <button className="daynav-btn train-menu-btn" onClick={() => setMenu((m) => !m)} aria-label={`${ex.exerciseName} options`}>
          <MoreVertical />
        </button>
        {menu && (
          <div className="menu train-menu" role="menu">
            <button
              className="menu-item"
              onClick={() => {
                setMenu(false);
                onAddSet(ex.slotId, week);
              }}
            >
              Add a set
            </button>
            {ex.sets.length > 1 && (
              <button
                className="menu-item"
                onClick={() => {
                  setMenu(false);
                  onDeleteSet(ex.sets[ex.sets.length - 1].id);
                }}
              >
                Remove last set
              </button>
            )}
            <button
              className="menu-item"
              onClick={() => {
                setMenu(false);
                setSwapping(true);
              }}
            >
              Replace exercise
            </button>
            <button
              className="menu-item"
              onClick={() => {
                setMenu(false);
                onRate(ex.muscle);
              }}
            >
              Rate {label(lib, ex.muscle).toLowerCase()}
            </button>
          </div>
        )}
      </div>
      <p className="train-ex-name">{ex.exerciseName}</p>
      <p className="train-ex-equip">{ex.equipment}</p>
      {swapping && (
        <div className="train-swap">
          <Select
            value={ex.exerciseId}
            ariaLabel="Replacement exercise"
            options={choices.map((c) => ({ value: c.id, label: c.name }))}
            onChange={(id) => {
              setSwapping(false);
              if (id !== ex.exerciseId) onSwap(ex.slotId, id, week);
            }}
          />
        </div>
      )}
      {last && <p className="meta train-last">last week {last}</p>}

      <div className="train-sets">
        <div className="train-set train-set-head">
          <span />
          <span>weight</span>
          <span>reps{targetRir != null ? ` · ${targetRir} rir` : ""}</span>
          <span>log</span>
        </div>
        {ex.sets.map((set, i) => (
          <SetRow
            key={set.id}
            n={i + 1}
            index={i}
            set={set}
            hint={ex.lastWeek[i] ?? ex.lastWeek.at(-1)}
            onSaveSet={onSaveSet}
            carryW={carried("w", i)}
            carryR={carried("r", i)}
            onType={onType}
          />
        ))}
      </div>
    </section>
  );
});

const SetRow = memo(function SetRow({
  n,
  index,
  set,
  hint,
  carryW,
  carryR,
  onType,
  onSaveSet,
}: {
  n: number;
  index: number;
  set: TrainingSet;
  hint: { weightLb: number | null; reps: number | null } | undefined;
  carryW: string | undefined;
  carryR: string | undefined;
  onType: (index: number, field: Field, value: string) => void;
  onSaveSet: (setId: string, patch: SetPatch, optimistic: Partial<TrainingSet>) => void;
}) {
  const [w, setW] = useState(set.weightLb != null ? String(set.weightLb) : "");
  const [r, setR] = useState(set.reps != null ? String(set.reps) : "");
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
    onType(index, field, value);
  };

  const wHint = set.targetWeightLb ?? hint?.weightLb ?? null;
  const rHint = set.targetReps ?? hint?.reps ?? null;

  function save(done: boolean | undefined) {
    const weight = w.trim() ? Number(w) : wHint;
    const reps = r.trim() ? Number(r) : rHint;
    if (done === false) {
      onSaveSet(set.id, { done: false }, { done: false, loggedAt: null });
      return;
    }
    if (reps == null) return;
    const weightLb = weight ?? 0;
    if (done === true) {
      onSaveSet(
        set.id,
        { weightLb, reps, done: true },
        { weightLb, reps, done: true, loggedAt: Date.now() },
      );
    } else {
      onSaveSet(set.id, { weightLb, reps }, { weightLb, reps });
    }
  }

  const toggle = () => save(!set.done);
  // Editing a logged set saves on blur.
  const blur = () => {
    if (set.done && (Number(w) !== set.weightLb || Number(r) !== set.reps) && r.trim()) save(undefined);
  };

  return (
    <div className={`train-set ${set.done ? "done" : ""}`}>
      <span className="train-set-n">{n}</span>
      <input
        inputMode="decimal"
        aria-label={`Set ${n} weight in pounds`}
        placeholder={wHint != null ? String(wHint) : "lb"}
        value={w}
        onChange={(e) => type("w", e.target.value)}
        onBlur={blur}
      />
      <input
        inputMode="numeric"
        aria-label={`Set ${n} reps`}
        placeholder={rHint != null ? String(rHint) : "reps"}
        value={r}
        onChange={(e) => type("r", e.target.value)}
        onBlur={blur}
      />
      <button className={`train-log ${set.done ? "on" : ""}`} onClick={toggle} aria-label={set.done ? `Unlog set ${n}` : `Log set ${n}`} aria-pressed={set.done}>
        {set.done && <Check />}
      </button>
      {set.loggedAt != null && (
        <span className="train-set-time">
          {clock(set.loggedAt)}
          {set.restS != null ? ` · rest ${dur(set.restS)}` : ""}
        </span>
      )}
    </div>
  );
});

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
  onSave: (vals: Partial<Record<"soreness" | "pump" | "jointPain" | "workload", number>>) => Promise<void>;
}) {
  // Soreness is about recovery since the muscle was last trained, so it's
  // only asked once it has been.
  const qs = [
    ...(current?.askSoreness ? ([["soreness", "How sore did you get AFTER training it LAST TIME?"]] as const) : []),
    ["pump", "How much of a pump did you get today?"],
    ["jointPain", "How did your joints feel?"],
    ["workload", "How was the volume of work (number of hard sets)?"],
  ] as const;
  const [vals, setVals] = useState<Partial<Record<(typeof qs)[number][0], number>>>(() =>
    Object.fromEntries(qs.flatMap(([k]) => (current?.[k] != null ? [[k, current[k]]] : []))),
  );
  const [busy, setBusy] = useState(false);
  const any = qs.some(([k]) => vals[k] != null);

  const pick = (k: (typeof qs)[number][0], i: number) => setVals((v) => ({ ...v, [k]: i }));

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet train-fb" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={`${title} feedback`}>
        <div className="card-head">
          <p className="label">{title} / how did it go</p>
          <button className="daynav-btn" onClick={onClose} aria-label="Close">
            <X />
          </button>
        </div>
        {qs.map(([k, q]) => (
          <div className="train-fb-q" key={k}>
            <p className="train-fb-title">{q}</p>
            <div className="train-fb-opts">
              {scales[k].map((a, i) => (
                <button key={a} className={`train-fb-opt ${vals[k] === i ? "on" : ""}`} onClick={() => pick(k, i)} disabled={busy}>
                  {a}
                </button>
              ))}
            </div>
          </div>
        ))}
        <div className="sheet-actions">
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn"
            disabled={!any || busy}
            onClick={async () => {
              setBusy(true);
              await onSave(vals);
            }}
          >
            Save
          </button>
        </div>
      </div>
    </div>
  );
}

// Weeks across, days down, like RP's mesocycle overview.
function MesoCalendar({ summary, at, onPick }: { summary: MesoSummary; at: { week: number; day: number }; onPick: (week: number, day: number) => void }) {
  return (
    <div className="train-cal" style={{ gridTemplateColumns: `repeat(${summary.weeks}, minmax(0, 1fr))` }}>
      {summary.calendar.map((w) => (
        <div className="train-cal-week" key={w.week}>
          <span className="train-cal-head">
            {w.deload ? "DL" : `W${w.week}`}
            <small>{w.deload ? "deload" : `${w.rir} rir`}</small>
          </span>
          {w.days.map((d) => (
            <button
              key={d.day}
              className={`train-cal-day ${d.done ? "done" : ""} ${at.week === w.week && at.day === d.day ? "at" : ""}`}
              onClick={() => onPick(w.week, d.day)}
              disabled={!d.scheduled}
              title={d.scheduled ? (d.label ?? undefined) : "added later in the mesocycle"}
            >
              D{d.day}
            </button>
          ))}
        </div>
      ))}
    </div>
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
  const [m, setM] = useState<MesoDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api.mesocycle(id).then(setM).catch(() => {});
  }, [id]);
  if (!m) return <p className="meta">loading…</p>;
  const end = async (status: "completed" | "abandoned") => {
    setBusy(true);
    setErr(null);
    try {
      await onEnd(m.id, status);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {err && <p className="form-err">{err}</p>}
      <section className="card">
        <div className="card-head">
          <p className="label">Weekly sets / muscle</p>
          <span className="meta">MEV · MRV</span>
        </div>
        <div className="train-vol" style={{ gridTemplateColumns: `minmax(0, 1fr) repeat(${m.weeks}, 1.6rem) 2.6rem` }}>
          <span />
          {m.calendar.map((w) => (
            <span className="train-vol-h" key={w.week}>
              {w.deload ? "DL" : `W${w.week}`}
            </span>
          ))}
          <span className="train-vol-h">range</span>
          {m.volume.map((v) => (
            <VolumeRow key={v.muscle} v={v} planned={m.weekPlanned} />
          ))}
        </div>
        <p className="meta">weeks plan ahead as you log; sets climb from MEV toward MRV with your feedback</p>
      </section>
      {m.days.map((d) => (
        <section className="card" key={d.id}>
          <p className="label">
            Day {d.day}
            {d.label ? ` / ${d.label}` : ""}
          </p>
          <div className="rows">
            {d.slots.map((s) => (
              <div className="crow" key={s.id}>
                <div className="crow-top">
                  <span className="crow-label">{label(lib, s.muscle)}</span>
                  <span className="train-plan-ex">{s.exerciseName}</span>
                </div>
              </div>
            ))}
          </div>
        </section>
      ))}
      <div className="sheet-actions">
        <button className="btn ghost" onClick={() => end("abandoned")} disabled={busy}>
          End early
        </button>
        <button className="btn ghost" onClick={() => end("completed")} disabled={busy}>
          Mark complete
        </button>
      </div>
    </>
  );
}

// A week still being planned (some days not reached yet) shows its partial
// count dimmed and isn't judged against the landmarks.
function VolumeRow({ v, planned }: { v: MesoDetail["volume"][number]; planned: boolean[] }) {
  return (
    <>
      <span className="train-vol-m">{v.label}</span>
      {v.setsByWeek.map((n, i) => (
        <span
          key={i}
          className={`train-vol-n ${!planned[i] ? "partial" : v.mrv != null && n > v.mrv ? "over" : v.mev != null && n > 0 && n < v.mev ? "under" : ""}`}
        >
          {n || "·"}
        </span>
      ))}
      <span className="train-vol-r">
        {v.mev ?? "?"}–{v.mrv ?? "?"}
      </span>
    </>
  );
}

// ---- mesocycle list ------------------------------------------------------------

function MesoList({
  list,
  onPlan,
  onDelete,
  canPlan,
}: {
  list: { mesocycles: MesoSummary[]; active: MesoSummary | null };
  onPlan: () => void;
  onDelete: (id: string) => Promise<void>;
  canPlan: boolean;
}) {
  const remove = async (m: MesoSummary) => {
    if (!confirm(`Delete “${m.name}” and its logged sets? Its finished workouts stay in your workout log.`)) return;
    try {
      await onDelete(m.id);
    } catch {
      /* rolled back in cache */
    }
  };
  return (
    <>
      {canPlan && (
        <section className="card">
          <p className="label">Mesocycles</p>
          <p className="insight">{list.mesocycles.length ? "No mesocycle running" : "Plan your first mesocycle"}</p>
          <p className="meta">
            a block of weeks on one split: sets per muscle start near MEV and build toward MRV, reps in reserve drop from 3 to 0, then a
            deload. or ask the agent, “plan me a 4 day upper lower meso”.
          </p>
          <button className="btn train-new" onClick={onPlan}>
            <Plus /> New mesocycle
          </button>
        </section>
      )}
      {list.mesocycles.map((m) => (
        <section className="card" key={m.id}>
          <div className="card-head">
            <p className="label">{m.name}</p>
            <span className={`status ${m.status === "active" ? "good" : "info"}`}>{m.status}</span>
          </div>
          <p className="meta">
            {m.weeks} weeks · {m.daysPerWeek} days/week · started {m.startDate}
            {m.endedDate ? ` · ended ${m.endedDate}` : ""}
          </p>
          <div className="crow-bar">
            <span style={{ width: `${(m.sessionsDone / Math.max(1, m.sessionsTotal)) * 100}%` }} />
          </div>
          <div className="meta-row">
            <span className="meta">
              {m.sessionsDone}/{m.sessionsTotal} sessions
            </span>
            {m.status !== "active" && (
              <button className="x sm" onClick={() => remove(m)} aria-label={`Delete ${m.name}`}>
                ✕
              </button>
            )}
          </div>
        </section>
      ))}
    </>
  );
}

// ---- planning a new mesocycle ------------------------------------------------

type DraftDay = { label: string; slots: { muscle: string; exerciseId: string }[] };

function MesoBuilder({
  lib,
  onCancel,
  onCreated,
  onCreate,
}: {
  lib: TrainingLibrary;
  onCancel: () => void;
  onCreated: () => void;
  onCreate: (input: { name?: string; weeks: number; template?: string; days?: MesoPlanDay[]; notes?: string }) => Promise<unknown>;
}) {
  const firstFor = useCallback((muscle: string, used: string[] = []) => {
    const pool = lib.exercises.filter((e) => e.muscle === muscle);
    return (pool.find((e) => !used.includes(e.id)) ?? pool[0])?.id ?? "";
  }, [lib]);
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
    for (const d of days) for (const s of d.slots) n.set(s.muscle, (n.get(s.muscle) ?? 0) + 1);
    return [...n.entries()];
  }, [days]);

  const edit = (i: number, fn: (d: DraftDay) => DraftDay) => setDays((ds) => ds.map((d, j) => (j === i ? fn(d) : d)));
  const muscleOpts = lib.muscles.map((m) => ({ value: m.key, label: m.label }));

  async function create() {
    setErr(null);
    if (days.some((d) => !d.slots.length)) return setErr("every day needs at least one muscle group");
    setBusy(true);
    try {
      const plan: MesoPlanDay[] = days.map((d) => ({ label: d.label.trim() || undefined, slots: d.slots.map((s) => ({ muscle: s.muscle, exerciseId: s.exerciseId || undefined })) }));
      await onCreate({ name: name.trim() || undefined, weeks: Number(weeks), template: template || undefined, days: plan });
      onCreated();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid">
      <section className="card">
        <p className="label">New mesocycle</p>
        <div className="form">
          <label className="field">
            <span>Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder={lib.templates.find((t) => t.key === template)?.name ?? "mesocycle"} />
          </label>
          <div className="field">
            <span>Template</span>
            <Select
              value={template}
              ariaLabel="Template"
              options={[...lib.templates.map((t) => ({ value: t.key, label: t.name })), { value: "", label: "Start from scratch" }]}
              onChange={(v) => {
                setTemplate(v);
                setDays(v ? fromTemplate(v) : [{ label: "Day 1", slots: [] }]);
              }}
            />
          </div>
          <div className="field">
            <span>Length</span>
            <Select
              value={weeks}
              ariaLabel="Weeks"
              options={[3, 4, 5, 6, 7, 8].map((n) => ({ value: String(n), label: `${n} weeks (${n - 1} + deload)` }))}
              onChange={setWeeks}
            />
          </div>
        </div>
      </section>

      {days.map((d, i) => (
        <section className="card" key={i}>
          <div className="card-head">
            <input className="train-day-label" value={d.label} onChange={(e) => edit(i, (x) => ({ ...x, label: e.target.value }))} aria-label={`Day ${i + 1} label`} />
            {days.length > 1 && (
              <button className="x sm" onClick={() => setDays((ds) => ds.filter((_, j) => j !== i))} aria-label={`Remove day ${i + 1}`}>
                ✕
              </button>
            )}
          </div>
          <div className="train-slots">
            {d.slots.map((s, k) => (
              <div className="train-slot" key={k}>
                <Select
                  value={s.muscle}
                  ariaLabel="Muscle group"
                  options={muscleOpts}
                  onChange={(m) => edit(i, (x) => ({ ...x, slots: x.slots.map((y, j) => (j === k ? { muscle: m, exerciseId: firstFor(m) } : y)) }))}
                />
                <Select
                  value={s.exerciseId}
                  ariaLabel="Exercise"
                  options={lib.exercises.filter((e) => e.muscle === s.muscle).map((e) => ({ value: e.id, label: e.name }))}
                  onChange={(id) => edit(i, (x) => ({ ...x, slots: x.slots.map((y, j) => (j === k ? { ...y, exerciseId: id } : y)) }))}
                />
                <button className="x sm" onClick={() => edit(i, (x) => ({ ...x, slots: x.slots.filter((_, j) => j !== k) }))} aria-label="Remove exercise">
                  ✕
                </button>
              </div>
            ))}
          </div>
          <button
            className="btn ghost train-add"
            onClick={() => edit(i, (x) => ({ ...x, slots: [...x.slots, { muscle: "chest", exerciseId: firstFor("chest", x.slots.map((y) => y.exerciseId)) }] }))}
          >
            <Plus /> Add a muscle group
          </button>
        </section>
      ))}
      {days.length < 7 && (
        <button className="btn ghost" onClick={() => setDays((ds) => [...ds, { label: `Day ${ds.length + 1}`, slots: [] }])}>
          <Plus /> Add a day
        </button>
      )}

      <section className="card">
        <p className="label">Slots per week</p>
        <div className="rows">
          {perMuscle.map(([m, n]) => {
            const info = lib.muscles.find((x) => x.key === m);
            return (
              <div className="crow" key={m}>
                <div className="crow-top">
                  <span className="crow-label">{info?.label ?? m}</span>
                  <span className="meta">
                    {n}× · MEV {info?.mev} · MRV {info?.mrv}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {err && <p className="form-err">{err}</p>}
      <div className="sheet-actions">
        <button className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
        <button className="btn" onClick={create} disabled={busy}>
          {busy ? "Creating…" : "Create mesocycle"}
        </button>
      </div>
    </div>
  );
}
