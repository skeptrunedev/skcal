import { api } from "./api";
import type { Workout } from "./api";
import { CACHE_KEYS, getCached, mutateCache, restoreCache, useResource } from "./cache";
import { dayLabel } from "./dates";

// The day shown is owned by the Today view's day-strip; this card just renders
// the workouts for whatever day it's given (logged via the coach/agents).
export function WorkoutLog({ date }: { date: string }) {
  const key = CACHE_KEYS.workouts(date);
  const { data: workouts } = useResource<Workout[]>(key, (signal) => api.workouts(date, signal), { staleTime: 30_000 });

  async function remove(id: string) {
    const prev = getCached<Workout[]>(key);
    mutateCache<Workout[]>(key, (list = []) => list.filter((w) => w.id !== id));
    try {
      await api.deleteWorkout(id);
    } catch {
      restoreCache(key, prev);
    }
  }

  const label = dayLabel(date);

  return (
    <section className="card">
      <p className="label">Workouts / {label}</p>
      {!workouts ? null : workouts.length === 0 ? (
        <p className="empty">{label === "today" ? "no workouts logged yet — tell the coach what you did" : "no workouts logged this day"}</p>
      ) : (
        <div className="rows">
          {workouts.map((w) => (
            <div className="crow" key={w.id}>
              <div className="crow-top">
                <span className="crow-label">{w.summary}</span>
                <button className="x sm" onClick={() => remove(w.id)} aria-label="Remove workout">✕</button>
              </div>
              {w.description !== w.summary && <p className="meta">{w.description}</p>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
