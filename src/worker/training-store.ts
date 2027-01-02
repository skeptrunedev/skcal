// Mesocycle storage: every training operation the HTTP API, the coach tools,
// and the MCP server share, so all three surfaces behave identically. Results
// are plain JSON (weights in pounds); failures are { error } like the other
// *ForUser helpers. Programming math lives in ./training.
import { drizzle } from "drizzle-orm/d1";
import { and, asc, desc, eq, gte, inArray, isNull } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "../db/schema";
import { BUILTIN_EXERCISES, MUSCLES, TEMPLATES } from "./training-data";
import {
  EQUIPMENT,
  FEEDBACK_SCALES,
  MAX_DAYS,
  MAX_WEEKS,
  MIN_DAYS,
  MIN_WEEKS,
  initialSetCounts,
  isDeload,
  isMuscle,
  muscleInfo,
  planNextWeek,
  rirForWeek,
  sessionTiming,
  type Feedback,
  type FeedbackKey,
} from "./training";

type Env = { env: { DB: D1Database } };
const createDb = (c: Env) => drizzle(c.env.DB, { schema });
type Db = ReturnType<typeof createDb>;
const dbCache = new WeakMap<D1Database, Db>();
const db = (c: Env): Db => {
  let d = dbCache.get(c.env.DB);
  if (!d) {
    d = createDb(c);
    dbCache.set(c.env.DB, d);
  }
  return d;
};
const MAX_ACTIVE = 1;

type Meso = typeof schema.mesocycles.$inferSelect;
type Day = typeof schema.mesoDays.$inferSelect;
type Slot = typeof schema.mesoSlots.$inferSelect;
type SetRow = typeof schema.mesoSets.$inferSelect;
type FeedbackRow = typeof schema.mesoFeedback.$inferSelect;

export type ExerciseOut = { id: string; name: string; muscle: string; equipment: string; videoUrl: string | null; custom: boolean };

// ---- exercise library ------------------------------------------------------

export async function listExercisesForUser(c: Env, email: string, muscle?: string): Promise<ExerciseOut[]> {
  const custom = await db(c).select().from(schema.exercises).where(eq(schema.exercises.userEmail, email)).orderBy(asc(schema.exercises.name));
  const all: ExerciseOut[] = [
    ...BUILTIN_EXERCISES.map((e) => ({ id: e.id, name: e.name, muscle: e.muscle, equipment: e.equipment, videoUrl: e.videoUrl ?? null, custom: false })),
    ...custom.map((e) => ({ id: e.id, name: e.name, muscle: e.muscle, equipment: e.equipment, videoUrl: e.videoUrl, custom: true })),
  ];
  return muscle ? all.filter((e) => e.muscle === muscle) : all;
}

async function findExercise(c: Env, email: string, id: string): Promise<ExerciseOut | null> {
  const b = BUILTIN_EXERCISES.find((e) => e.id === id);
  if (b) return { id: b.id, name: b.name, muscle: b.muscle, equipment: b.equipment, videoUrl: b.videoUrl ?? null, custom: false };
  const row = (await db(c).select().from(schema.exercises).where(and(eq(schema.exercises.id, id), eq(schema.exercises.userEmail, email))).limit(1))[0];
  return row ? { id: row.id, name: row.name, muscle: row.muscle, equipment: row.equipment, videoUrl: row.videoUrl, custom: true } : null;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Resolve an exercise by id, else by name: exact (case/punctuation-blind),
 * then the best word-overlap match within the muscle when one is given.
 */
export async function resolveExercise(c: Env, email: string, ref: { id?: unknown; name?: unknown; muscle?: unknown }, prefetchedPool?: ExerciseOut[]) {
  if (typeof ref.id === "string" && ref.id) {
    const byId = prefetchedPool ? (prefetchedPool.find((e) => e.id === ref.id) ?? null) : await findExercise(c, email, ref.id);
    if (byId || ref.name == null) return byId;
  }
  if (typeof ref.name !== "string" || !ref.name.trim()) return null;
  const pool = prefetchedPool
    ? isMuscle(ref.muscle)
      ? prefetchedPool.filter((e) => e.muscle === ref.muscle)
      : prefetchedPool
    : await listExercisesForUser(c, email, isMuscle(ref.muscle) ? ref.muscle : undefined);
  const want = norm(ref.name);
  const exact = pool.find((e) => norm(e.name) === want);
  if (exact) return exact;
  const words = new Set(want.split(" "));
  let best: ExerciseOut | null = null;
  let bestScore = 0;
  for (const e of pool) {
    const ew = norm(e.name).split(" ");
    const hits = ew.filter((w) => words.has(w)).length;
    const score = hits / Math.max(ew.length, words.size);
    if (score > bestScore) [best, bestScore] = [e, score];
  }
  return bestScore >= 0.5 ? best : null;
}

export async function createExerciseForUser(c: Env, email: string, input: { name?: unknown; muscle?: unknown; equipment?: unknown; videoUrl?: unknown }) {
  const name = String(input.name ?? "").trim().slice(0, 100);
  if (!name) return { error: "name required" };
  if (!isMuscle(input.muscle)) return { error: `muscle must be one of ${MUSCLES.map((m) => m.key).join(", ")}` };
  const equipment = String(input.equipment ?? "other");
  if (!(EQUIPMENT as readonly string[]).includes(equipment)) return { error: `equipment must be one of ${EQUIPMENT.join(", ")}` };
  const videoUrl = typeof input.videoUrl === "string" && /^https:\/\//.test(input.videoUrl) ? input.videoUrl.slice(0, 500) : null;
  const row = (
    await db(c)
      .insert(schema.exercises)
      .values({ id: `c_${crypto.randomUUID()}`, userEmail: email, name, muscle: input.muscle, equipment, videoUrl })
      .returning()
  )[0];
  return { ok: true as const, exercise: { id: row.id, name: row.name, muscle: row.muscle, equipment: row.equipment, videoUrl: row.videoUrl, custom: true } };
}

export async function deleteExerciseForUser(c: Env, email: string, id: string): Promise<boolean> {
  const deleted = await db(c)
    .delete(schema.exercises)
    .where(and(eq(schema.exercises.id, id), eq(schema.exercises.userEmail, email)))
    .returning({ id: schema.exercises.id });
  return deleted.length > 0;
}

// ---- creating a mesocycle --------------------------------------------------

export type MesoCreateInput = {
  name?: unknown;
  weeks?: unknown;
  startDate?: unknown;
  template?: unknown;
  days?: unknown; // [{ label?, slots: [{ muscle, exerciseId?, exerciseName? }] }]
  notes?: unknown;
};

type DayPlan = { label: string | null; slots: { muscle: string; exercise: ExerciseOut }[] };

// Default exercise for a muscle: the first library entry for it that isn't
// already used on the same day, so a day with two chest slots gets two moves.
function defaultExercise(pool: ExerciseOut[], muscle: string, used: Set<string>): ExerciseOut | null {
  const forMuscle = pool.filter((e) => e.muscle === muscle);
  return forMuscle.find((e) => !used.has(e.id)) ?? forMuscle[0] ?? null;
}

async function resolveDays(c: Env, email: string, input: MesoCreateInput): Promise<DayPlan[] | { error: string }> {
  const pool = await listExercisesForUser(c, email);
  let raw: { label?: unknown; slots?: unknown }[];
  if (typeof input.template === "string" && input.template) {
    const t = TEMPLATES.find((x) => x.key === input.template);
    if (!t) return { error: `unknown template, use one of ${TEMPLATES.map((x) => x.key).join(", ")}` };
    raw = t.days.map((d) => ({ label: d.label, slots: d.muscles.map((m) => ({ muscle: m })) }));
    // Explicit days override the template's (e.g. the template plus swaps).
    if (Array.isArray(input.days) && input.days.length) raw = input.days as typeof raw;
  } else if (Array.isArray(input.days)) {
    raw = input.days as typeof raw;
  } else {
    return { error: "pass a template or days" };
  }
  if (raw.length < MIN_DAYS || raw.length > MAX_DAYS) return { error: `days per week must be ${MIN_DAYS}-${MAX_DAYS}` };
  const out: DayPlan[] = [];
  for (const [i, d] of raw.entries()) {
    const slotsIn = Array.isArray(d?.slots) ? (d.slots as Record<string, unknown>[]) : [];
    if (!slotsIn.length || slotsIn.length > 12) return { error: `day ${i + 1} needs 1-12 exercise slots` };
    const used = new Set<string>();
    const slots: DayPlan["slots"] = [];
    for (const s of slotsIn) {
      const muscle = s.muscle;
      if (!isMuscle(muscle)) return { error: `day ${i + 1}: unknown muscle '${String(muscle)}'` };
      let ex: ExerciseOut | null = null;
      if (s.exerciseId || s.exerciseName) {
        ex = await resolveExercise(c, email, { id: s.exerciseId, name: s.exerciseName, muscle }, pool);
        if (!ex) return { error: `day ${i + 1}: no exercise matching '${String(s.exerciseId ?? s.exerciseName)}' for ${muscle}` };
      } else {
        ex = defaultExercise(pool, muscle, used);
        if (!ex) return { error: `no exercises in the library for ${muscle}` };
      }
      used.add(ex.id);
      slots.push({ muscle, exercise: ex });
    }
    out.push({ label: typeof d.label === "string" && d.label.trim() ? d.label.trim().slice(0, 40) : null, slots });
  }
  return out;
}

export async function createMesocycleForUser(c: Env, email: string, input: MesoCreateInput, today: string) {
  const weeks = Number(input.weeks ?? 5);
  if (!Number.isInteger(weeks) || weeks < MIN_WEEKS || weeks > MAX_WEEKS)
    return { error: `weeks must be ${MIN_WEEKS}-${MAX_WEEKS} (including the final deload week)` };
  const startDate = input.startDate == null || input.startDate === "" ? today : String(input.startDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return { error: "startDate must be YYYY-MM-DD" };
  const days = await resolveDays(c, email, input);
  if ("error" in days) return days;
  const template = TEMPLATES.find((t) => t.key === input.template);
  const name = String(input.name ?? "").trim().slice(0, 80) || template?.name || `${days.length}-day mesocycle`;

  const active = await db(c)
    .select({ id: schema.mesocycles.id })
    .from(schema.mesocycles)
    .where(and(eq(schema.mesocycles.userEmail, email), eq(schema.mesocycles.status, "active")));
  if (active.length >= MAX_ACTIVE) return { error: "a mesocycle is already active, finish or end it first", activeMesoId: active[0].id };

  const mesoId = crypto.randomUUID();
  const dayRows: (typeof schema.mesoDays.$inferInsert)[] = [];
  const slotRows: (typeof schema.mesoSlots.$inferInsert)[] = [];
  days.forEach((d, i) => {
    const dayId = crypto.randomUUID();
    dayRows.push({ id: dayId, mesoId, userEmail: email, position: i + 1, label: d.label });
    d.slots.forEach((s, j) =>
      slotRows.push({
        id: crypto.randomUUID(),
        mesoId,
        dayId,
        userEmail: email,
        position: j + 1,
        muscle: s.muscle,
        exerciseId: s.exercise.id,
        exerciseName: s.exercise.name,
        equipment: s.exercise.equipment,
      }),
    );
  });
  const counts = initialSetCounts(slotRows.map((s) => ({ id: s.id!, muscle: s.muscle })));
  const rir = rirForWeek(1, weeks);
  const setRows: (typeof schema.mesoSets.$inferInsert)[] = [];
  for (const s of slotRows) {
    const reps = muscleInfo(s.muscle)?.defaultReps ?? 10;
    for (let k = 1; k <= (counts.get(s.id!) ?? 2); k++)
      setRows.push(newSet(s as Slot, 1, k, { targetReps: reps, targetWeightLb: null }, rir));
  }

  const notes = typeof input.notes === "string" ? input.notes.trim().slice(0, 1000) || null : null;
  const d = db(c);
  // One batch = one transaction, so a half-written mesocycle never exists.
  await d.batch([
    d.insert(schema.mesocycles).values({ id: mesoId, userEmail: email, name, weeks, daysPerWeek: days.length, startDate, notes }),
    ...chunk(dayRows).map((r) => d.insert(schema.mesoDays).values(r)),
    ...chunk(slotRows).map((r) => d.insert(schema.mesoSlots).values(r)),
    ...chunk(setRows).map((r) => d.insert(schema.mesoSets).values(r)),
  ]);
  return { ok: true as const, mesocycle: await getMesocycleForUser(c, email, mesoId) };
}

// D1 caps a statement at 100 bound parameters; each set row binds 15.
function chunk<T>(rows: T[], size = 6): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

function newSet(s: Slot, week: number, position: number, t: { targetReps: number | null; targetWeightLb: number | null }, rir: number | null) {
  return {
    id: crypto.randomUUID(),
    mesoId: s.mesoId,
    dayId: s.dayId,
    slotId: s.id,
    userEmail: s.userEmail,
    week,
    position,
    muscle: s.muscle,
    exerciseName: s.exerciseName,
    targetReps: t.targetReps,
    targetWeightLb: t.targetWeightLb,
    targetRir: rir,
  } satisfies typeof schema.mesoSets.$inferInsert;
}

// ---- reading ---------------------------------------------------------------

async function loadMeso(c: Env, email: string, id: string) {
  const d = db(c);
  // One D1 batch = one HTTP subrequest for all six reads, instead of six
  // parallel round trips.
  const [mesoRows, days, slots, sets, feedback, sessions] = await d.batch([
    d.select().from(schema.mesocycles).where(and(eq(schema.mesocycles.id, id), eq(schema.mesocycles.userEmail, email))).limit(1),
    d
      .select()
      .from(schema.mesoDays)
      .where(and(eq(schema.mesoDays.mesoId, id), eq(schema.mesoDays.userEmail, email)))
      .orderBy(asc(schema.mesoDays.position)),
    d
      .select()
      .from(schema.mesoSlots)
      .where(and(eq(schema.mesoSlots.mesoId, id), eq(schema.mesoSlots.userEmail, email)))
      .orderBy(asc(schema.mesoSlots.position)),
    d
      .select()
      .from(schema.mesoSets)
      .where(and(eq(schema.mesoSets.mesoId, id), eq(schema.mesoSets.userEmail, email)))
      .orderBy(asc(schema.mesoSets.week), asc(schema.mesoSets.position)),
    d.select().from(schema.mesoFeedback).where(and(eq(schema.mesoFeedback.mesoId, id), eq(schema.mesoFeedback.userEmail, email))),
    d.select().from(schema.mesoSessions).where(and(eq(schema.mesoSessions.mesoId, id), eq(schema.mesoSessions.userEmail, email))),
  ]);
  const meso = mesoRows[0];
  if (!meso) return null;
  return { meso, days, slots, sets, feedback, sessions };
}
type Loaded = NonNullable<Awaited<ReturnType<typeof loadMeso>>>;

const setOut = (s: SetRow) => ({
  id: s.id,
  position: s.position,
  targetReps: s.targetReps,
  targetWeightLb: s.targetWeightLb,
  targetRir: s.targetRir,
  weightLb: s.weightLb,
  reps: s.reps,
  done: s.loggedAt != null,
  loggedAt: s.loggedAt ? s.loggedAt.getTime() : null,
});

const feedbackOut = (f: FeedbackRow | undefined) =>
  f ? { soreness: f.soreness, pump: f.pump, jointPain: f.jointPain, workload: f.workload } : { soreness: null, pump: null, jointPain: null, workload: null };

/** The first (week, day) in order that isn't completed; null when all are. */
function nextSession(L: Loaded): { week: number; day: Day } | null {
  const done = new Set(L.sessions.map((s) => `${s.week}:${s.dayId}`));
  for (let w = 1; w <= L.meso.weeks; w++) for (const d of L.days) if (w >= d.firstWeek && !done.has(`${w}:${d.id}`)) return { week: w, day: d };
  return null;
}

function mesoSummary(L: Loaded) {
  const next = nextSession(L);
  const done = new Set(L.sessions.map((s) => `${s.week}:${s.dayId}`));
  const muscles = [...new Set(L.slots.map((s) => s.muscle))];
  return {
    id: L.meso.id,
    name: L.meso.name,
    weeks: L.meso.weeks,
    daysPerWeek: L.meso.daysPerWeek,
    startDate: L.meso.startDate,
    status: L.meso.status,
    endedDate: L.meso.endedDate,
    notes: L.meso.notes,
    sessionsDone: L.sessions.length,
    sessionsTotal: L.days.reduce((a, d) => a + L.meso.weeks - d.firstWeek + 1, 0),
    next: next ? { week: next.week, day: next.day.position, label: next.day.label } : null,
    muscles,
    // The calendar grid: one cell per (week, day) like RP's meso overview.
    calendar: Array.from({ length: L.meso.weeks }, (_, i) => ({
      week: i + 1,
      rir: rirForWeek(i + 1, L.meso.weeks),
      deload: isDeload(i + 1, L.meso.weeks),
      // scheduled is false for weeks before a day added mid-mesocycle starts.
      days: L.days.map((d) => ({ day: d.position, label: d.label, done: done.has(`${i + 1}:${d.id}`), scheduled: i + 1 >= d.firstWeek })),
    })),
  };
}

export async function listMesocyclesForUser(c: Env, email: string) {
  const d = db(c);
  // Load every mesocycle and all five child tables in one indexed D1 batch
  // (one HTTP subrequest instead of six), then group the children in memory.
  const [rows, allDays, allSlots, allSets, allFeedback, allSessions] = await d.batch([
    d.select().from(schema.mesocycles).where(eq(schema.mesocycles.userEmail, email)).orderBy(desc(schema.mesocycles.createdAt)),
    d
      .select()
      .from(schema.mesoDays)
      .where(eq(schema.mesoDays.userEmail, email))
      .orderBy(asc(schema.mesoDays.mesoId), asc(schema.mesoDays.position)),
    d
      .select()
      .from(schema.mesoSlots)
      .where(eq(schema.mesoSlots.userEmail, email))
      .orderBy(asc(schema.mesoSlots.mesoId), asc(schema.mesoSlots.position)),
    d
      .select()
      .from(schema.mesoSets)
      .where(eq(schema.mesoSets.userEmail, email))
      .orderBy(asc(schema.mesoSets.mesoId), asc(schema.mesoSets.week), asc(schema.mesoSets.position)),
    d.select().from(schema.mesoFeedback).where(eq(schema.mesoFeedback.userEmail, email)),
    d.select().from(schema.mesoSessions).where(eq(schema.mesoSessions.userEmail, email)),
  ]);
  const group = <T extends { mesoId: string }>(items: T[]) => {
    const map = new Map<string, T[]>();
    for (const item of items) {
      const bucket = map.get(item.mesoId);
      if (bucket) bucket.push(item);
      else map.set(item.mesoId, [item]);
    }
    return map;
  };
  const daysByMeso = group(allDays);
  const slotsByMeso = group(allSlots);
  const setsByMeso = group(allSets);
  const feedbackByMeso = group(allFeedback);
  const sessionsByMeso = group(allSessions);
  const out = rows.map((meso) =>
    mesoSummary({
      meso,
      days: daysByMeso.get(meso.id) ?? [],
      slots: slotsByMeso.get(meso.id) ?? [],
      sets: setsByMeso.get(meso.id) ?? [],
      feedback: feedbackByMeso.get(meso.id) ?? [],
      sessions: sessionsByMeso.get(meso.id) ?? [],
    }),
  );
  return { mesocycles: out, active: out.find((m) => m.status === "active") ?? null };
}

/** Full mesocycle: summary, the day plans, and weekly volume per muscle. */
export async function getMesocycleForUser(c: Env, email: string, id: string) {
  const L = await loadMeso(c, email, id);
  if (!L) return null;
  const volume: Record<string, number[]> = {};
  for (const m of new Set(L.slots.map((s) => s.muscle))) {
    volume[m] = Array.from({ length: L.meso.weeks }, (_, i) => L.sets.filter((s) => s.muscle === m && s.week === i + 1).length);
  }
  return {
    ...mesoSummary(L),
    days: L.days.map((d) => ({
      id: d.id,
      day: d.position,
      label: d.label,
      firstWeek: d.firstWeek,
      slots: L.slots.filter((s) => s.dayId === d.id).map((s) => ({ id: s.id, muscle: s.muscle, exerciseId: s.exerciseId, exerciseName: s.exerciseName, equipment: s.equipment })),
    })),
    // Weeks get planned a day at a time as sessions finish; a week's totals
    // are only final once every day in it has sets.
    weekPlanned: Array.from({ length: L.meso.weeks }, (_, i) => L.days.every((d) => i + 1 < d.firstWeek || L.sets.some((s) => s.week === i + 1 && s.dayId === d.id))),
    // Planned sets per muscle per week, next to its landmarks.
    volume: Object.entries(volume).map(([m, sets]) => {
      const info = muscleInfo(m);
      return { muscle: m, label: info?.label ?? m, mev: info?.mev ?? null, mav: info ? [info.mavLow, info.mavHigh] : null, mrv: info?.mrv ?? null, setsByWeek: sets };
    }),
  };
}

/**
 * Make sure a session's sets exist. A day's first week is seeded when the day
 * is created (week 1 with the mesocycle, later for a day added mid-meso); a
 * later week is planned from the previous week's same day (whether or not that
 * session was formally completed), so jumping ahead never shows an empty day.
 */
async function ensureWeek(c: Env, L: Loaded, week: number, day: Day, persist = true): Promise<boolean> {
  if (L.sets.some((s) => s.week === week && s.dayId === day.id)) return false;
  if (week <= day.firstWeek) return false;
  const prevWeek = week - 1;
  if (!L.sets.some((s) => s.week === prevWeek && s.dayId === day.id)) await ensureWeek(c, L, prevWeek, day, persist);
  const daySlots = L.slots.filter((s) => s.dayId === day.id);
  const plan = planNextWeek(
    daySlots.map((s) => ({
      slotId: s.id,
      muscle: s.muscle,
      equipment: s.equipment,
      sets: L.sets.filter((x) => x.slotId === s.id && x.week === prevWeek),
    })),
    new Map(L.feedback.filter((f) => f.week === prevWeek && f.dayId === day.id).map((f) => [f.muscle, feedbackOut(f) as Feedback])),
    weekVolume(L, prevWeek),
    week,
    L.meso.weeks,
  );
  const rir = rirForWeek(week, L.meso.weeks);
  const rows = daySlots.flatMap((s) => (plan.get(s.id) ?? []).map((t, i) => newSet(s, week, i + 1, t, rir)));
  if (!rows.length) return false;
  if (!persist) {
    // Read-only callers still see the planned week in memory, with no writes.
    L.sets.push(
      ...rows.map(
        (r): SetRow => ({
          id: r.id!,
          mesoId: r.mesoId,
          dayId: r.dayId,
          slotId: r.slotId,
          userEmail: r.userEmail,
          week: r.week,
          position: r.position,
          muscle: r.muscle,
          exerciseName: r.exerciseName,
          targetReps: r.targetReps ?? null,
          targetWeightLb: r.targetWeightLb ?? null,
          targetRir: r.targetRir ?? null,
          weightLb: null,
          reps: null,
          loggedAt: null,
        }),
      ),
    );
    return true;
  }
  const d = db(c);
  const stmts: BatchItem<"sqlite">[] = chunk(rows).map((part) => d.insert(schema.mesoSets).values(part).returning());
  const results = (await d.batch(stmts as unknown as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]])) as unknown as SetRow[][];
  L.sets.push(...results.flat());
  return true;
}

function weekVolume(L: Loaded, week: number) {
  const v = new Map<string, number>();
  for (const s of L.sets) if (s.week === week) v.set(s.muscle, (v.get(s.muscle) ?? 0) + 1);
  return v;
}

function sessionOut(L: Loaded, week: number, day: Day) {
  const done = L.sessions.find((s) => s.week === week && s.dayId === day.id);
  const slots = L.slots.filter((s) => s.dayId === day.id);
  const muscles = [...new Set(slots.map((s) => s.muscle))];
  const sets = L.sets.filter((x) => x.week === week && x.dayId === day.id);
  const timing = sessionTiming(sets.map((x) => (x.loggedAt ? x.loggedAt.getTime() : null)));
  const rest = new Map(sets.map((x, i) => [x.id, timing.restS[i]]));
  const doneSets = sets.filter((x) => x.loggedAt);
  return {
    meso: { id: L.meso.id, name: L.meso.name, weeks: L.meso.weeks, daysPerWeek: L.meso.daysPerWeek, status: L.meso.status },
    week,
    day: day.position,
    dayId: day.id,
    label: day.label,
    targetRir: rirForWeek(week, L.meso.weeks),
    deload: isDeload(week, L.meso.weeks),
    completed: !!done,
    completedAt: done ? done.completedAt.getTime() : null,
    // How much is done so far and how long it's taken, from each set's
    // completion time.
    progress: {
      setsDone: doneSets.length,
      setsPlanned: sets.length,
      repsDone: doneSets.reduce((a, x) => a + (x.reps ?? 0), 0),
      volumeLb: Math.round(doneSets.reduce((a, x) => a + (x.reps ?? 0) * (x.weightLb ?? 0), 0)),
      startedAt: timing.startedAt,
      lastSetAt: timing.lastSetAt,
      elapsedS: timing.elapsedS,
      avgRestS: timing.avgRestS,
    },
    exercises: slots.map((s) => {
      const prev = L.sets.filter((x) => x.slotId === s.id && x.week === week - 1);
      return {
        slotId: s.id,
        muscle: s.muscle,
        exerciseId: s.exerciseId,
        exerciseName: s.exerciseName,
        equipment: s.equipment,
        sets: sets.filter((x) => x.slotId === s.id).map((x) => ({ ...setOut(x), restS: rest.get(x.id) ?? null })),
        // What they did last week on this slot, for the "last time" hint.
        lastWeek: prev.filter((x) => x.loggedAt).map((x) => ({ weightLb: x.weightLb, reps: x.reps })),
      };
    }),
    feedback: muscles.map((m) => ({
      muscle: m,
      ...feedbackOut(L.feedback.find((f) => f.week === week && f.dayId === day.id && f.muscle === m)),
      // Soreness asks about recovery since the muscle was last trained, so it
      // only applies once it has been: any earlier week, or an earlier day.
      askSoreness: week > 1 || L.slots.some((s) => s.muscle === m && (L.days.find((d) => d.id === s.dayId)?.position ?? 0) < day.position),
    })),
    feedbackScales: FEEDBACK_SCALES,
  };
}
export type SessionOut = ReturnType<typeof sessionOut>;

/** A session by week + day number (1-based); defaults to the next one due. */
export async function getSessionForUser(c: Env, email: string, mesoId: string, week?: number, dayPos?: number) {
  const L = await loadMeso(c, email, mesoId);
  if (!L) return { error: "no mesocycle with that id" };
  let w = week;
  let day = dayPos != null ? L.days.find((d) => d.position === dayPos) : undefined;
  if (w == null || !day) {
    const next = nextSession(L);
    if (!next) {
      w = L.meso.weeks;
      day = L.days[L.days.length - 1];
    } else {
      w ??= next.week;
      day ??= next.day;
    }
  }
  if (!day || w < 1 || w > L.meso.weeks) return { error: "no such week/day in this mesocycle" };
  if (w < day.firstWeek) return { error: `day ${day.position} was added in week ${day.firstWeek}, so it has no week ${w} session` };
  await ensureWeek(c, L, w, day);
  return sessionOut(L, w, day);
}

async function activeMesoId(c: Env, email: string): Promise<string | null> {
  const row = (
    await db(c)
      .select({ id: schema.mesocycles.id })
      .from(schema.mesocycles)
      .where(and(eq(schema.mesocycles.userEmail, email), eq(schema.mesocycles.status, "active")))
      .orderBy(desc(schema.mesocycles.createdAt))
      .limit(1)
  )[0];
  return row?.id ?? null;
}

/** The active mesocycle's next session (what "today's workout" means). */
export async function currentSessionForUser(c: Env, email: string) {
  const id = await activeMesoId(c, email);
  if (!id) return { active: false as const };
  const s = await getSessionForUser(c, email, id);
  return "error" in s ? { active: false as const } : { active: true as const, session: s };
}

// ---- logging -----------------------------------------------------------------

async function ownedSet(c: Env, email: string, id: string) {
  return (await db(c).select().from(schema.mesoSets).where(and(eq(schema.mesoSets.id, id), eq(schema.mesoSets.userEmail, email))).limit(1))[0];
}

export type SetPatch = { weightLb?: unknown; reps?: unknown; done?: unknown; targetReps?: unknown; targetWeightLb?: unknown; loggedAt?: unknown };

/**
 * A completion time from epoch ms or an ISO 8601 string. Anything more than
 * a few minutes in the future (clock skew aside) is a mistake.
 */
export function parseLoggedAt(v: unknown): Date | { error: string } {
  const ms = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms) || ms < Date.UTC(2000, 0, 1)) return { error: "loggedAt must be epoch ms or an ISO 8601 time" };
  if (ms > Date.now() + 5 * 60_000) return { error: "loggedAt can't be in the future" };
  return new Date(ms);
}

function parseSetPatch(p: SetPatch): Partial<typeof schema.mesoSets.$inferInsert> | { error: string } {
  const out: Partial<typeof schema.mesoSets.$inferInsert> = {};
  const num = (v: unknown, lo: number, hi: number, field: string) => {
    if (v === null) return null;
    const n = Number(v);
    if (!(n >= lo && n <= hi)) throw new Error(`${field} must be ${lo}-${hi}`);
    return n;
  };
  try {
    if (p.weightLb !== undefined) out.weightLb = num(p.weightLb, 0, 2000, "weightLb");
    if (p.reps !== undefined) {
      const r = num(p.reps, 0, 100, "reps");
      out.reps = r == null ? null : Math.round(r);
    }
    if (p.targetWeightLb !== undefined) out.targetWeightLb = num(p.targetWeightLb, 0, 2000, "targetWeightLb");
    if (p.targetReps !== undefined) {
      const r = num(p.targetReps, 1, 100, "targetReps");
      out.targetReps = r == null ? null : Math.round(r);
    }
    if (p.loggedAt !== undefined) {
      const at = parseLoggedAt(p.loggedAt);
      if ("error" in at) return at;
      out.loggedAt = at;
    }
  } catch (e) {
    return { error: (e as Error).message };
  }
  return out;
}

/**
 * Edit or log one set. Logging (done: true, a loggedAt time, or weight + reps
 * without a done flag) records when it was done: the given loggedAt, else
 * now on first completion. Editing a done set's numbers keeps its time.
 * done: false clears it but keeps the numbers.
 */
export async function updateSetForUser(c: Env, email: string, id: string, patch: SetPatch) {
  const f = parseSetPatch(patch);
  if ("error" in f) {
    const row = await ownedSet(c, email, id);
    return row ? f : { error: "no set with that id" };
  }
  const d = db(c);
  const where = and(eq(schema.mesoSets.id, id), eq(schema.mesoSets.userEmail, email));

  // done: false never depends on the stored row, so it is one UPDATE.
  if (patch.done === false) {
    if (f.loggedAt) {
      const row = await ownedSet(c, email, id);
      return row ? { error: "loggedAt and done: false conflict" } : { error: "no set with that id" };
    }
    f.loggedAt = null;
    const updated = (await d.update(schema.mesoSets).set(f).where(where).returning())[0];
    return updated ? { ok: true as const, set: setOut(updated) } : { error: "no set with that id" };
  }

  // Logging with explicit reps, weight and loggedAt is self-contained: one UPDATE.
  if ((patch.done === true || f.loggedAt) && f.reps != null && f.loggedAt && f.weightLb !== undefined) {
    f.weightLb = f.weightLb ?? 0;
    const updated = (await d.update(schema.mesoSets).set(f).where(where).returning())[0];
    return updated ? { ok: true as const, set: setOut(updated) } : { error: "no set with that id" };
  }

  // Plain edits that cannot trigger the logging branch are also one UPDATE.
  if (patch.done === undefined && !f.loggedAt && (f.reps == null || (f.weightLb !== undefined && f.weightLb == null))) {
    if (!Object.keys(f).length) {
      const row = await ownedSet(c, email, id);
      return row ? { error: "nothing to change" } : { error: "no set with that id" };
    }
    const updated = (await d.update(schema.mesoSets).set(f).where(where).returning())[0];
    return updated ? { ok: true as const, set: setOut(updated) } : { error: "no set with that id" };
  }

  const row = await ownedSet(c, email, id);
  if (!row) return { error: "no set with that id" };
  const next = { ...row, ...f };
  if (patch.done === true || f.loggedAt || (patch.done === undefined && f.reps != null && next.weightLb != null)) {
    if (next.reps == null) return { error: "reps required to log a set" };
    if (next.weightLb == null) next.weightLb = 0;
    f.weightLb = next.weightLb;
    f.loggedAt ??= row.loggedAt ?? new Date();
  }
  if (!Object.keys(f).length) return { error: "nothing to change" };
  const updated = (await d.update(schema.mesoSets).set(f).where(where).returning())[0];
  return { ok: true as const, set: setOut(updated) };
}

/** Add a set to a slot for a week, copying the last set's targets. */
export async function addSetForUser(c: Env, email: string, slotId: string, week: number) {
  const d = db(c);
  const slot = (await d.select().from(schema.mesoSlots).where(and(eq(schema.mesoSlots.id, slotId), eq(schema.mesoSlots.userEmail, email))).limit(1))[0];
  if (!slot) return { error: "no slot with that id" };
  const [mesoRows, sets] = await Promise.all([
    d.select().from(schema.mesocycles).where(eq(schema.mesocycles.id, slot.mesoId)).limit(1),
    d
      .select()
      .from(schema.mesoSets)
      .where(and(eq(schema.mesoSets.slotId, slotId), eq(schema.mesoSets.week, week)))
      .orderBy(asc(schema.mesoSets.position)),
  ]);
  const meso = mesoRows[0];
  if (!meso || !(week >= 1 && week <= meso.weeks)) return { error: "week out of range" };
  if (sets.length >= 12) return { error: "12 sets per exercise is the max" };
  const last = sets.at(-1);
  const row = (
    await d
      .insert(schema.mesoSets)
      .values(newSet(slot, week, (last?.position ?? 0) + 1, { targetReps: last?.targetReps ?? muscleInfo(slot.muscle)?.defaultReps ?? 10, targetWeightLb: last?.targetWeightLb ?? null }, rirForWeek(week, meso.weeks)))
      .returning()
  )[0];
  return { ok: true as const, set: setOut(row) };
}

export async function deleteSetForUser(c: Env, email: string, id: string): Promise<boolean> {
  const deleted = await db(c)
    .delete(schema.mesoSets)
    .where(and(eq(schema.mesoSets.id, id), eq(schema.mesoSets.userEmail, email)))
    .returning({ id: schema.mesoSets.id });
  return deleted.length > 0;
}

/**
 * Log sets by exercise for the agent surfaces ("bench 185x8, 185x8, 180x7"):
 * finds the slot in the target session (default: the next one due) by
 * exercise name or muscle, fills its unlogged sets in order, and appends sets
 * when more were done than planned.
 */
export async function logSetsForUser(
  c: Env,
  email: string,
  input: { exercise?: unknown; slotId?: unknown; sets?: unknown; week?: unknown; day?: unknown; mesoId?: unknown },
) {
  const mesoId = typeof input.mesoId === "string" && input.mesoId ? input.mesoId : await activeMesoId(c, email);
  if (!mesoId) return { error: "no active mesocycle, use log_workout for one-off training" };
  const session = await getSessionForUser(c, email, mesoId, input.week != null ? Number(input.week) : undefined, input.day != null ? Number(input.day) : undefined);
  if ("error" in session) return session;
  const raw = Array.isArray(input.sets) ? (input.sets as { weight_lb?: unknown; weightLb?: unknown; reps?: unknown; at?: unknown }[]) : [];
  if (!raw.length || raw.length > 12) return { error: "sets must list 1-12 {weight_lb, reps}" };

  let ex = session.exercises.find((e) => e.slotId === input.slotId);
  if (!ex && typeof input.exercise === "string" && input.exercise.trim()) {
    const want = norm(input.exercise);
    ex =
      session.exercises.find((e) => norm(e.exerciseName) === want) ??
      session.exercises.find((e) => norm(e.exerciseName).includes(want) || want.includes(norm(e.exerciseName))) ??
      session.exercises.find((e) => e.muscle === want.replace(/ /g, "_"));
    if (!ex) {
      const words = want.split(" ");
      ex = session.exercises
        .map((e) => ({ e, hits: norm(e.exerciseName).split(" ").filter((w) => words.includes(w)).length }))
        .filter((x) => x.hits > 0)
        .sort((a, b) => b.hits - a.hits)[0]?.e;
    }
  }
  if (!ex) {
    return {
      error: "no matching exercise in that session",
      session: { week: session.week, day: session.day, exercises: session.exercises.map((e) => ({ slotId: e.slotId, exerciseName: e.exerciseName, muscle: e.muscle })) },
    };
  }
  const open = ex.sets.filter((s) => !s.done);
  // Sets reported together without times share one timestamp, so the rest
  // between them reads as unknown instead of a few milliseconds.
  const now = Date.now();
  const d = db(c);
  const stmts: BatchItem<"sqlite">[] = [];
  const existing = [...ex.sets].sort((a, b) => a.position - b.position);
  const lastExisting = existing.at(-1);
  let lastPosition = lastExisting?.position ?? 0;
  let lastTargetReps = lastExisting?.targetReps ?? null;
  let lastTargetWeightLb = lastExisting?.targetWeightLb ?? null;
  let totalSets = ex.sets.length;
  const slot = {
    id: ex.slotId,
    mesoId: session.meso.id,
    dayId: session.dayId,
    userEmail: email,
    position: 0,
    muscle: ex.muscle,
    exerciseId: ex.exerciseId,
    exerciseName: ex.exerciseName,
    equipment: ex.equipment,
  };
  for (const [i, r] of raw.entries()) {
    const target = open[i];
    if (!target && totalSets >= 12) return { error: "12 sets per exercise is the max" };
    const patch = { weightLb: r.weight_lb ?? r.weightLb ?? 0, reps: r.reps, done: true, loggedAt: r.at ?? now };
    const f = parseSetPatch(patch);
    if ("error" in f) return f;
    const base = target
      ? { reps: target.reps, weightLb: target.weightLb, loggedAt: target.loggedAt != null ? new Date(target.loggedAt) : null }
      : { reps: null as number | null, weightLb: null as number | null, loggedAt: null as Date | null };
    const nextReps = f.reps !== undefined ? f.reps : base.reps;
    if (nextReps == null) return { error: "reps required to log a set" };
    const nextWeight = f.weightLb !== undefined ? f.weightLb : base.weightLb;
    f.weightLb = nextWeight == null ? 0 : nextWeight;
    f.loggedAt ??= base.loggedAt ?? new Date(now);
    if (target) {
      stmts.push(
        d
          .update(schema.mesoSets)
          .set(f)
          .where(and(eq(schema.mesoSets.id, target.id), eq(schema.mesoSets.userEmail, email)))
          .returning(),
      );
    } else {
      const created = newSet(
        slot,
        session.week,
        lastPosition + 1,
        { targetReps: lastTargetReps ?? muscleInfo(ex.muscle)?.defaultReps ?? 10, targetWeightLb: lastTargetWeightLb ?? null },
        rirForWeek(session.week, session.meso.weeks),
      );
      lastPosition += 1;
      lastTargetReps = created.targetReps ?? null;
      lastTargetWeightLb = created.targetWeightLb ?? null;
      totalSets += 1;
      stmts.push(
        d
          .insert(schema.mesoSets)
          .values({ ...created, ...f })
          .returning(),
      );
    }
  }
  const results = (await d.batch(stmts as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]])) as unknown as SetRow[][];
  const logged = results.map((rows) => {
    const row = rows[0];
    return row ? setOut(row) : null;
  });
  if (logged.some((x) => x == null)) return { error: "no set with that id" };
  return { ok: true as const, week: session.week, day: session.day, exerciseName: ex.exerciseName, muscle: ex.muscle, logged: logged.filter((x): x is NonNullable<typeof x> => x != null) };
}

export async function setFeedbackForUser(
  c: Env,
  email: string,
  mesoId: string,
  input: { week?: unknown; day?: unknown; muscle?: unknown } & Partial<Record<FeedbackKey, unknown>>,
) {
  const d = db(c);
  // Narrow validation reads only: the mesocycle's days/weeks and its slots.
  const [mesoDays, mesoSlots] = await d.batch([
    d
      .select({ id: schema.mesoDays.id, position: schema.mesoDays.position, weeks: schema.mesocycles.weeks })
      .from(schema.mesocycles)
      .leftJoin(
        schema.mesoDays,
        and(eq(schema.mesoDays.mesoId, schema.mesocycles.id), eq(schema.mesoDays.userEmail, email)),
      )
      .where(and(eq(schema.mesocycles.id, mesoId), eq(schema.mesocycles.userEmail, email))),
    d
      .select({ dayId: schema.mesoSlots.dayId, muscle: schema.mesoSlots.muscle })
      .from(schema.mesoSlots)
      .where(and(eq(schema.mesoSlots.mesoId, mesoId), eq(schema.mesoSlots.userEmail, email))),
  ]);
  if (!mesoDays.length) return { error: "no mesocycle with that id" };
  const weeks = mesoDays[0].weeks;
  const week = Number(input.week);
  const day = mesoDays.find((row): row is typeof row & { id: string } => row.id != null && row.position === Number(input.day));
  if (!day || !(week >= 1 && week <= weeks)) return { error: "no such week/day in this mesocycle" };
  if (!isMuscle(input.muscle) || !mesoSlots.some((s) => s.dayId === day.id && s.muscle === input.muscle))
    return { error: "that muscle isn't trained on that day" };
  const vals: Partial<Record<FeedbackKey, number | null>> = {};
  for (const k of Object.keys(FEEDBACK_SCALES) as FeedbackKey[]) {
    const v = input[k];
    if (v === undefined) continue;
    if (v === null) {
      vals[k] = null;
      continue;
    }
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n >= FEEDBACK_SCALES[k].length)
      return { error: `${k} must be 0-${FEEDBACK_SCALES[k].length - 1} (${FEEDBACK_SCALES[k].join(" / ")})` };
    vals[k] = n;
  }
  if (!Object.keys(vals).length) return { error: "give at least one of soreness, pump, jointPain, workload" };
  await d
    .insert(schema.mesoFeedback)
    .values({ mesoId, dayId: day.id, week, muscle: input.muscle, userEmail: email, ...vals })
    .onConflictDoUpdate({ target: [schema.mesoFeedback.mesoId, schema.mesoFeedback.dayId, schema.mesoFeedback.week, schema.mesoFeedback.muscle], set: vals });
  return { ok: true as const, week, day: day.position, muscle: input.muscle, ...vals };
}

/**
 * Finish a session: record it, log it as a regular workout (so Today's
 * workout log and every agent see it), and plan next week's same day from
 * this week's results and feedback. The last session completes the meso.
 */
export async function completeSessionForUser(c: Env, email: string, mesoId: string, week: number, dayPos: number, at?: unknown) {
  const completedAt = at != null ? parseLoggedAt(at) : new Date();
  if ("error" in completedAt) return { error: completedAt.error.replace("loggedAt", "at") };
  const L = await loadMeso(c, email, mesoId);
  if (!L) return { error: "no mesocycle with that id" };
  const day = L.days.find((d) => d.position === dayPos);
  if (!day || !(week >= day.firstWeek && week <= L.meso.weeks)) return { error: "no such week/day in this mesocycle" };
  if (L.sessions.some((s) => s.week === week && s.dayId === day.id)) return { error: "that session is already complete" };
  await ensureWeek(c, L, week, day);

  const slots = L.slots.filter((s) => s.dayId === day.id);
  const doneSets = L.sets.filter((s) => s.week === week && s.dayId === day.id && s.loggedAt);
  const timing = sessionTiming(doneSets.map((s) => s.loggedAt!.getTime()));
  const details = slots
    .map((s) => {
      const sets = doneSets.filter((x) => x.slotId === s.id);
      if (!sets.length) return null;
      return {
        exercise: s.exerciseName,
        sets: sets.length,
        reps: sets[0].reps,
        weight_lb: sets[0].weightLb,
        duration_s: null,
        distance_m: null,
        notes: sets.map((x) => `${x.weightLb ?? 0}x${x.reps ?? 0}`).join(", "),
      };
    })
    .filter((d) => d != null);
  const title = `${L.meso.name} · week ${week} day ${dayPos}${day.label ? ` (${day.label})` : ""}`;
  const workoutId = crypto.randomUUID();
  const sessionRow = { mesoId, dayId: day.id, week, userEmail: email, completedAt, workoutId };
  L.sessions.push(sessionRow);
  const next = nextSession(L);
  const mesoCompleted = !next;
  const d = db(c);
  await writeAll(c, [
    d
      .insert(schema.workouts)
      .values({
        id: workoutId,
        userEmail: email,
        source: "manual",
        externalId: `meso:${mesoId}:${week}:${day.id}`,
        activityType: "strength_training",
        summary: title.slice(0, 120),
        description: details.length ? details.map((x) => `${x.exercise} ${x.notes}`).join("; ") : `${title}, no sets logged`,
        startedAt: timing.startedAt != null ? new Date(timing.startedAt) : completedAt,
        durationS: timing.elapsedS,
        details: details.length ? JSON.stringify(details) : null,
      })
      .onConflictDoNothing(),
    d.insert(schema.mesoSessions).values(sessionRow),
    ...(mesoCompleted
      ? [d.update(schema.mesocycles).set({ status: "completed", endedDate: new Date().toISOString().slice(0, 10) }).where(eq(schema.mesocycles.id, mesoId))]
      : []),
  ]);

  if (week < L.meso.weeks) await ensureWeek(c, L, week + 1, day);
  return {
    ok: true as const,
    completed: { week, day: dayPos, setsLogged: doneSets.length, workoutId, startedAt: timing.startedAt, completedAt: completedAt.getTime(), elapsedS: timing.elapsedS, avgRestS: timing.avgRestS },
    next: next ? { week: next.week, day: next.day.position, label: next.day.label } : null,
    mesoCompleted,
  };
}

/**
 * Undo completeSessionForUser: the session is open again and the workout it
 * logged is removed. Logged sets and feedback stay (they are the user's data,
 * and completing again re-logs them), and next week's already-planned sets
 * stay too. A mesocycle that finished only because of this session goes back
 * to active, unless another one has been started since.
 */
export async function uncompleteSessionForUser(c: Env, email: string, mesoId: string, week: number, dayPos: number) {
  const L = await loadMeso(c, email, mesoId);
  if (!L) return { error: "no mesocycle with that id" };
  const day = L.days.find((d) => d.position === dayPos);
  if (!day || !(week >= day.firstWeek && week <= L.meso.weeks)) return { error: "no such week/day in this mesocycle" };
  const session = L.sessions.find((s) => s.week === week && s.dayId === day.id);
  if (!session) return { error: "that session isn't complete" };

  const d = db(c);
  const otherActive =
    L.meso.status === "completed"
      ? (await d.select({ id: schema.mesocycles.id }).from(schema.mesocycles).where(and(eq(schema.mesocycles.userEmail, email), eq(schema.mesocycles.status, "active"))).limit(1))[0]
      : undefined;
  const mesoReopened = L.meso.status === "completed" && !otherActive;
  await d.batch([
    d.delete(schema.mesoSessions).where(and(eq(schema.mesoSessions.mesoId, mesoId), eq(schema.mesoSessions.dayId, day.id), eq(schema.mesoSessions.week, week))),
    ...(session.workoutId
      ? [d.delete(schema.workouts).where(and(eq(schema.workouts.id, session.workoutId), eq(schema.workouts.userEmail, email)))]
      : []),
    ...(mesoReopened ? [d.update(schema.mesocycles).set({ status: "active", endedDate: null }).where(eq(schema.mesocycles.id, mesoId))] : []),
  ]);
  L.sessions = L.sessions.filter((s) => s !== session);

  const next = nextSession(L);
  return {
    ok: true as const,
    uncompleted: { week, day: dayPos, workoutRemoved: session.workoutId != null },
    next: next ? { week: next.week, day: next.day.position, label: next.day.label } : null,
    mesoReopened,
  };
}

/** Swap a slot's exercise for this and later weeks (logged sets keep theirs). */
export async function swapExerciseForUser(c: Env, email: string, slotId: string, ref: { exerciseId?: unknown; exerciseName?: unknown }, fromWeek = 1) {
  const d = db(c);
  const slot = (await d.select().from(schema.mesoSlots).where(and(eq(schema.mesoSlots.id, slotId), eq(schema.mesoSlots.userEmail, email))).limit(1))[0];
  if (!slot) return { error: "no slot with that id" };
  const ex = await resolveExercise(c, email, { id: ref.exerciseId, name: ref.exerciseName, muscle: slot.muscle });
  if (!ex) return { error: "no matching exercise in the library" };
  const [, future] = await Promise.all([
    d.update(schema.mesoSlots).set({ exerciseId: ex.id, exerciseName: ex.name, equipment: ex.equipment, muscle: ex.muscle }).where(eq(schema.mesoSlots.id, slotId)),
    d
      .select({ id: schema.mesoSets.id })
      .from(schema.mesoSets)
      .where(and(eq(schema.mesoSets.slotId, slotId), isNull(schema.mesoSets.loggedAt), gte(schema.mesoSets.week, fromWeek))),
  ]);
  const ids = future.map((s) => s.id);
  // A new movement starts fresh: drop the old movement's load targets.
  const parts = chunk(ids, 90);
  if (parts.length) {
    const updates = parts.map((part) =>
      d.update(schema.mesoSets).set({ exerciseName: ex.name, muscle: ex.muscle, targetWeightLb: null }).where(inArray(schema.mesoSets.id, part)),
    );
    await d.batch(updates as unknown as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  }
  return { ok: true as const, slotId, exercise: ex };
}

export async function updateMesocycleForUser(c: Env, email: string, id: string, input: { name?: unknown; notes?: unknown; status?: unknown }) {
  const meso = (await db(c).select().from(schema.mesocycles).where(and(eq(schema.mesocycles.id, id), eq(schema.mesocycles.userEmail, email))).limit(1))[0];
  if (!meso) return { error: "no mesocycle with that id" };
  const set: Partial<Meso> = {};
  if (input.name !== undefined) {
    const name = String(input.name ?? "").trim().slice(0, 80);
    if (!name) return { error: "name cannot be empty" };
    set.name = name;
  }
  if (input.notes !== undefined) set.notes = typeof input.notes === "string" ? input.notes.trim().slice(0, 1000) || null : null;
  if (input.status !== undefined) {
    if (input.status !== "completed" && input.status !== "abandoned") return { error: "status can only be set to completed or abandoned" };
    if (meso.status !== "active") return { error: "only an active mesocycle can be ended" };
    set.status = input.status;
    set.endedDate = new Date().toISOString().slice(0, 10);
  }
  if (!Object.keys(set).length) return { error: "nothing to change" };
  await db(c).update(schema.mesocycles).set(set).where(eq(schema.mesocycles.id, id));
  return { ok: true as const, mesocycle: await getMesocycleForUser(c, email, id) };
}

export async function deleteMesocycleForUser(c: Env, email: string, id: string): Promise<boolean> {
  const meso = (await db(c).select({ id: schema.mesocycles.id }).from(schema.mesocycles).where(and(eq(schema.mesocycles.id, id), eq(schema.mesocycles.userEmail, email))).limit(1))[0];
  if (!meso) return false;
  // The workouts its sessions logged stay: they're real training history.
  const d = db(c);
  await d.batch([
    d.delete(schema.mesoSets).where(eq(schema.mesoSets.mesoId, id)),
    d.delete(schema.mesoFeedback).where(eq(schema.mesoFeedback.mesoId, id)),
    d.delete(schema.mesoSessions).where(eq(schema.mesoSessions.mesoId, id)),
    d.delete(schema.mesoSlots).where(eq(schema.mesoSlots.mesoId, id)),
    d.delete(schema.mesoDays).where(eq(schema.mesoDays.mesoId, id)),
    d.delete(schema.mesocycles).where(eq(schema.mesocycles.id, id)),
  ]);
  return true;
}

// ---- editing the plan: training days and their exercises -------------------

/** The meso for a plan edit, loaded; structure only changes while active. */
async function loadActiveMeso(c: Env, email: string, mesoId: string) {
  const L = await loadMeso(c, email, mesoId);
  if (!L) return { error: "no mesocycle with that id" };
  if (L.meso.status !== "active") return { error: "only an active mesocycle's plan can be changed" };
  return L;
}

/** Week-1-style starting sets for new slots in a week: MEV split across every slot for the muscle, halved on the deload. */
function seedSets(L: Loaded, newSlots: Slot[], week: number) {
  const counts = initialSetCounts([...L.slots, ...newSlots].map((s) => ({ id: s.id, muscle: s.muscle })));
  const rir = rirForWeek(week, L.meso.weeks);
  return newSlots.flatMap((s) => {
    const n = counts.get(s.id) ?? 2;
    const reps = muscleInfo(s.muscle)?.defaultReps ?? 10;
    return Array.from({ length: isDeload(week, L.meso.weeks) ? Math.ceil(n / 2) : n }, (_, k) => newSet(s, week, k + 1, { targetReps: reps, targetWeightLb: null }, rir));
  });
}

function slotRow(L: Loaded, dayId: string, position: number, muscle: string, ex: ExerciseOut): Slot {
  return { id: crypto.randomUUID(), mesoId: L.meso.id, dayId, userEmail: L.meso.userEmail, position, muscle, exerciseId: ex.id, exerciseName: ex.name, equipment: ex.equipment };
}

/** Run writes as one D1 batch (one transaction); a no-op when there are none. */
async function writeAll(c: Env, writes: BatchItem<"sqlite">[]) {
  if (!writes.length) return;
  const [first, ...rest] = writes;
  await db(c).batch([first, ...rest]);
}

/** Updates that give days positions 1..n in the given order. */
function renumberDays(c: Env, days: Day[]) {
  return days.flatMap((x, i) => (x.position === i + 1 ? [] : [db(c).update(schema.mesoDays).set({ position: i + 1 }).where(eq(schema.mesoDays.id, x.id))]));
}

const clampPosition = (v: unknown, max: number) => (v == null || v === "" ? max : Math.min(max, Math.max(1, Math.round(Number(v)) || max)));

/**
 * Add a training day. Mid-mesocycle it starts in the week of the next session
 * due, so its earlier weeks don't count as skipped; sets start at MEV like a
 * new mesocycle's. position (1-based) defaults to the end.
 */
export async function addDayForUser(c: Env, email: string, mesoId: string, input: { label?: unknown; slots?: unknown; position?: unknown }) {
  const L = await loadActiveMeso(c, email, mesoId);
  if ("error" in L) return L;
  if (L.days.length >= MAX_DAYS) return { error: `a mesocycle has at most ${MAX_DAYS} days per week` };
  const plan = await resolveDays(c, email, { days: [{ label: input.label, slots: input.slots }] });
  if ("error" in plan) return { error: plan.error.replace(/^day 1: /, "") };
  const firstWeek = nextSession(L)?.week ?? 1;
  const position = clampPosition(input.position, L.days.length + 1);
  const day: Day = { id: crypto.randomUUID(), mesoId, userEmail: email, position, label: plan[0].label, firstWeek };
  const slots = plan[0].slots.map((s, j) => slotRow(L, day.id, j + 1, s.muscle, s.exercise));
  const ordered = [...L.days];
  ordered.splice(position - 1, 0, day);
  const d = db(c);
  await writeAll(c, [
    d.insert(schema.mesoDays).values(day),
    ...renumberDays(c, ordered),
    d.update(schema.mesocycles).set({ daysPerWeek: ordered.length }).where(eq(schema.mesocycles.id, mesoId)),
    ...chunk(slots).map((r) => d.insert(schema.mesoSlots).values(r)),
    ...chunk(seedSets(L, slots, firstWeek)).map((r) => d.insert(schema.mesoSets).values(r)),
  ]);
  return { ok: true as const, day: { id: day.id, day: position, label: day.label, firstWeek, exercises: slots.map((s) => ({ slotId: s.id, muscle: s.muscle, exerciseName: s.exerciseName })) } };
}

/** Rename a training day or move it to another position in the week. */
export async function updateDayForUser(c: Env, email: string, dayId: string, input: { label?: unknown; position?: unknown }) {
  const day = (await db(c).select().from(schema.mesoDays).where(and(eq(schema.mesoDays.id, dayId), eq(schema.mesoDays.userEmail, email))).limit(1))[0];
  if (!day) return { error: "no training day with that id" };
  const L = await loadActiveMeso(c, email, day.mesoId);
  if ("error" in L) return L;
  if (input.label === undefined && input.position === undefined) return { error: "nothing to change" };
  const d = db(c);
  const writes: BatchItem<"sqlite">[] = [];
  let label = day.label;
  if (input.label !== undefined) {
    label = typeof input.label === "string" ? input.label.trim().slice(0, 40) || null : null;
    writes.push(d.update(schema.mesoDays).set({ label }).where(eq(schema.mesoDays.id, dayId)));
  }
  let position = day.position;
  if (input.position !== undefined) {
    position = clampPosition(input.position, L.days.length);
    const ordered = L.days.filter((x) => x.id !== dayId);
    ordered.splice(position - 1, 0, day);
    writes.push(...renumberDays(c, ordered));
  }
  await writeAll(c, writes);
  return { ok: true as const, day: { id: dayId, day: position, label } };
}

/**
 * Delete a training day from the plan: its exercises, every week's sets and
 * feedback, and its completed-session records. Workouts its finished sessions
 * logged stay, like deleting a mesocycle. The last day can't go; delete or end
 * the mesocycle instead.
 */
export async function deleteDayForUser(c: Env, email: string, dayId: string) {
  const day = (await db(c).select().from(schema.mesoDays).where(and(eq(schema.mesoDays.id, dayId), eq(schema.mesoDays.userEmail, email))).limit(1))[0];
  if (!day) return { error: "no training day with that id" };
  const L = await loadActiveMeso(c, email, day.mesoId);
  if ("error" in L) return L;
  if (L.days.length <= MIN_DAYS) return { error: "that's the mesocycle's only day, delete or end the mesocycle instead" };
  const rest = L.days.filter((x) => x.id !== dayId);
  const d = db(c);
  const loggedSets = L.sets.filter((s) => s.dayId === dayId && s.loggedAt).length;
  const sessionsDone = L.sessions.filter((s) => s.dayId === dayId).length;
  await d.batch([
    d.delete(schema.mesoSets).where(eq(schema.mesoSets.dayId, dayId)),
    d.delete(schema.mesoFeedback).where(and(eq(schema.mesoFeedback.mesoId, day.mesoId), eq(schema.mesoFeedback.dayId, dayId))),
    d.delete(schema.mesoSessions).where(and(eq(schema.mesoSessions.mesoId, day.mesoId), eq(schema.mesoSessions.dayId, dayId))),
    d.delete(schema.mesoSlots).where(eq(schema.mesoSlots.dayId, dayId)),
    d.delete(schema.mesoDays).where(eq(schema.mesoDays.id, dayId)),
    d.update(schema.mesocycles).set({ daysPerWeek: rest.length }).where(eq(schema.mesocycles.id, day.mesoId)),
    ...renumberDays(c, rest),
  ]);
  // Dropping the only unfinished day can leave nothing due: that's a finished meso.
  L.days = rest;
  L.sessions = L.sessions.filter((s) => s.dayId !== dayId);
  const mesoCompleted = !nextSession(L);
  if (mesoCompleted)
    await d.update(schema.mesocycles).set({ status: "completed", endedDate: new Date().toISOString().slice(0, 10) }).where(eq(schema.mesocycles.id, day.mesoId));
  return { ok: true as const, deleted: { id: dayId, day: day.position, label: day.label, loggedSets, sessionsDone }, daysPerWeek: rest.length, mesoCompleted };
}

/**
 * Add an exercise to a training day. It gets starting sets in every week of
 * that day already planned and not yet completed; later weeks progress from
 * those. position (1-based) defaults to the end of the day.
 */
export async function addSlotForUser(c: Env, email: string, dayId: string, input: { muscle?: unknown; exerciseId?: unknown; exerciseName?: unknown; position?: unknown }) {
  const day = (await db(c).select().from(schema.mesoDays).where(and(eq(schema.mesoDays.id, dayId), eq(schema.mesoDays.userEmail, email))).limit(1))[0];
  if (!day) return { error: "no training day with that id" };
  const L = await loadActiveMeso(c, email, day.mesoId);
  if ("error" in L) return L;
  const daySlots = L.slots.filter((s) => s.dayId === dayId);
  if (daySlots.length >= 12) return { error: "a day has at most 12 exercises" };
  let muscle = input.muscle;
  let ex: ExerciseOut | null = null;
  if (input.exerciseId || input.exerciseName) {
    ex = await resolveExercise(c, email, { id: input.exerciseId, name: input.exerciseName, muscle: isMuscle(muscle) ? muscle : undefined });
    if (!ex) return { error: `no exercise matching '${String(input.exerciseId ?? input.exerciseName)}'${isMuscle(muscle) ? ` for ${muscle}` : ""}` };
    muscle ??= ex.muscle;
  }
  if (!isMuscle(muscle)) return { error: `unknown muscle '${String(muscle)}'` };
  if (!ex) {
    ex = defaultExercise(await listExercisesForUser(c, email), muscle, new Set(daySlots.map((s) => s.exerciseId)));
    if (!ex) return { error: `no exercises in the library for ${muscle}` };
  }
  const position = clampPosition(input.position, daySlots.length + 1);
  const slot = slotRow(L, dayId, position, muscle, ex);
  const done = new Set(L.sessions.filter((s) => s.dayId === dayId).map((s) => s.week));
  const weeks = [...new Set(L.sets.filter((s) => s.dayId === dayId).map((s) => s.week))].filter((w) => !done.has(w));
  const sets = weeks.flatMap((w) => seedSets(L, [slot], w));
  const d = db(c);
  await writeAll(c, [
    ...daySlots.filter((s) => s.position >= position).map((s) => d.update(schema.mesoSlots).set({ position: s.position + 1 }).where(eq(schema.mesoSlots.id, s.id))),
    d.insert(schema.mesoSlots).values(slot),
    ...chunk(sets).map((r) => d.insert(schema.mesoSets).values(r)),
  ]);
  return { ok: true as const, slot: { slotId: slot.id, day: day.position, position, muscle, exerciseName: ex.name }, weeksPlanned: weeks.sort((a, b) => a - b) };
}

/**
 * Remove an exercise from its day for the whole mesocycle, sets and all (a
 * finished session's workout keeps what was logged). A day's only exercise
 * can't go; delete the day instead.
 */
export async function deleteSlotForUser(c: Env, email: string, slotId: string) {
  const slot = (await db(c).select().from(schema.mesoSlots).where(and(eq(schema.mesoSlots.id, slotId), eq(schema.mesoSlots.userEmail, email))).limit(1))[0];
  if (!slot) return { error: "no slot with that id" };
  const L = await loadActiveMeso(c, email, slot.mesoId);
  if ("error" in L) return L;
  const daySlots = L.slots.filter((s) => s.dayId === slot.dayId);
  if (daySlots.length <= 1) return { error: "that's the day's only exercise, delete the day instead" };
  const d = db(c);
  await d.batch([
    d.delete(schema.mesoSets).where(eq(schema.mesoSets.slotId, slotId)),
    d.delete(schema.mesoSlots).where(eq(schema.mesoSlots.id, slotId)),
    ...daySlots.filter((s) => s.position > slot.position).map((s) => d.update(schema.mesoSlots).set({ position: s.position - 1 }).where(eq(schema.mesoSlots.id, s.id))),
  ]);
  return { ok: true as const, deleted: { slotId, muscle: slot.muscle, exerciseName: slot.exerciseName, loggedSets: L.sets.filter((s) => s.slotId === slotId && s.loggedAt).length } };
}

/** Grounding lines for the agent prompts. */
export async function trainingLines(c: Env, email: string, opts: { readOnly?: boolean } = {}): Promise<string[]> {
  const id = await activeMesoId(c, email);
  if (!id) return ["- no active mesocycle"];
  const L = await loadMeso(c, email, id);
  if (!L) return ["- no active mesocycle"];
  const s = mesoSummary(L);
  const lines = [`- Active mesocycle "${s.name}" [id ${s.id}], ${s.weeks} weeks (last is deload) x ${s.daysPerWeek} days, ${s.sessionsDone}/${s.sessionsTotal} sessions done, started ${s.startDate}`];
  const next = nextSession(L);
  if (next) {
    // Grounding prompts are a read: plan the next week in memory only unless
    // the caller explicitly allows writes.
    await ensureWeek(c, L, next.week, next.day, opts.readOnly === false);
    const sess = sessionOut(L, next.week, next.day);
    lines.push(
      `- Next session: week ${sess.week} day ${sess.day}${sess.label ? ` (${sess.label})` : ""}, ${sess.deload ? "DELOAD week" : `target ${sess.targetRir} RIR`}: ` +
        sess.exercises
          .map((e) => {
            const logged = e.sets.filter((x) => x.done).length;
            const t = e.sets[0];
            const tgt = t ? `${t.targetWeightLb != null ? `${t.targetWeightLb} lb x ` : ""}${t.targetReps ?? "?"}` : "";
            return `${e.exerciseName} [${e.muscle}] ${e.sets.length} sets${tgt ? ` @ ${tgt}` : ""}${logged ? ` (${logged} logged)` : ""}`;
          })
          .join("; "),
    );
    const p = sess.progress;
    if (p.startedAt != null) {
      const ago = (ms: number) => `${Math.round((Date.now() - ms) / 60_000)} min ago`;
      const avg = p.avgRestS != null ? `, avg rest ${Math.floor(p.avgRestS / 60)}:${String(p.avgRestS % 60).padStart(2, "0")}` : "";
      lines.push(`- In progress: ${p.setsDone}/${p.setsPlanned} sets, ${p.volumeLb} lb moved, first set ${ago(p.startedAt)}, last set ${ago(p.lastSetAt!)}${avg}`);
    }
  }
  return lines;
}
