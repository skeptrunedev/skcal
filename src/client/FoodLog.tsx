import { useState } from "react";
import type { DashboardData } from "../shared/types";
import { api } from "./api";
import type { Meal } from "./api";
import { CACHE_KEYS, getCached, mutateCache, restoreCache, useResource } from "./cache";
import { dayLabel } from "./dates";

// Subtract a deleted meal/item's totals from the cached dashboard so the
// nutrition bars update in the same frame as the food log.
function subtractNutrition(date: string, kcal: number, proteinG: number) {
  mutateCache<DashboardData>(CACHE_KEYS.dashboard(date), (prev) => {
    if (!prev || !prev.nutritionToday) return prev;
    const n = prev.nutritionToday;
    return {
      ...prev,
      nutritionToday: {
        ...n,
        kcal: n.kcal != null ? Math.max(0, n.kcal - kcal) : n.kcal,
        proteinG: n.proteinG != null ? Math.max(0, Math.round((n.proteinG - proteinG) * 10) / 10) : n.proteinG,
      },
    };
  });
}

// The day shown is owned by the Today view's day-strip; this card just renders
// the meals for whatever day it's given.
export function FoodLog({ date, onChange }: { date: string; onChange: () => void }) {
  const mealsKey = CACHE_KEYS.meals(date);
  const dashKey = CACHE_KEYS.dashboard(date);
  const { data: meals } = useResource<Meal[]>(mealsKey, (signal) => api.meals(date, signal), { staleTime: 30_000 });
  const [err, setErr] = useState<string | null>(null);

  async function removeItem(id: number) {
    const prevMeals = getCached<Meal[]>(mealsKey);
    const prevDash = getCached<DashboardData>(dashKey);
    const item = prevMeals?.flatMap((m) => m.items).find((i) => i.id === id);
    setErr(null);
    mutateCache<Meal[]>(mealsKey, (prev = []) =>
      prev.map((m) => (m.items.some((i) => i.id === id) ? { ...m, items: m.items.filter((i) => i.id !== id) } : m)),
    );
    if (item) subtractNutrition(date, item.kcal, item.proteinG);
    try {
      await api.deleteItem(id);
      onChange();
    } catch (e) {
      restoreCache(mealsKey, prevMeals);
      restoreCache(dashKey, prevDash);
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  async function removeMeal(id: string) {
    const prevMeals = getCached<Meal[]>(mealsKey);
    const prevDash = getCached<DashboardData>(dashKey);
    const meal = prevMeals?.find((m) => m.id === id);
    setErr(null);
    mutateCache<Meal[]>(mealsKey, (prev = []) => prev.filter((m) => m.id !== id));
    if (meal) subtractNutrition(date, meal.items.reduce((s, i) => s + i.kcal, 0), meal.items.reduce((s, i) => s + i.proteinG, 0));
    try {
      await api.deleteMeal(id);
      onChange();
    } catch (e) {
      restoreCache(mealsKey, prevMeals);
      restoreCache(dashKey, prevDash);
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  const label = dayLabel(date);

  return (
    <section className="card foodlog-card">
      <p className="label">Food log / {label}</p>
      {err && <p className="form-err">{err}</p>}
      {!meals ? null : meals.length === 0 ? (
        <p className="empty">{label === "today" ? "no meals logged yet — tap + → nutrition" : "no meals logged this day"}</p>
      ) : (
        <div className="meals">
          {meals.map((m) => {
            const kcal = m.items.reduce((s, i) => s + i.kcal, 0);
            const protein = Math.round(m.items.reduce((s, i) => s + i.proteinG, 0));
            return (
              <div className="meal" key={m.id}>
                <div className="meal-head">
                  {m.photoKeys[0] && (
                    <img
                      className="meal-thumb"
                      src={api.photoUrl(m.photoKeys[0])}
                      alt=""
                      loading="lazy"
                      decoding="async"
                    />
                  )}
                  <div className="meal-sum">
                    <span className="meal-total">{kcal} kcal · {protein}g</span>
                    {m.note && <span className="meal-note">{m.note}</span>}
                  </div>
                  <button className="x" onClick={() => removeMeal(m.id)} aria-label="Remove whole meal">✕</button>
                </div>
                <div className="rows">
                  {m.items.map((it) => (
                    <div className="crow" key={it.id}>
                      <div className="crow-top">
                        <span className="crow-label">{it.name}</span>
                        <span className="item-right">
                          <span className="crow-val">
                            {it.kcal}
                            <span className="unit"> · {Math.round(it.proteinG)}g</span>
                          </span>
                          <button className="x sm" onClick={() => removeItem(it.id)} aria-label="Remove item">✕</button>
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
