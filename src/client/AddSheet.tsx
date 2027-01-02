import { lazy, Suspense, useState } from "react";
import { lbToKg, inToCm, MEASUREMENT_SITES, SITE_LABELS } from "../shared/types";
import type { DashboardData } from "../shared/types";
import { api, todayLocal } from "./api";
import type { WeightReading } from "./api";
import { CACHE_KEYS, getCached, mutateCache, restoreCache } from "./cache";
import { Select } from "./Select";

const MealAnalyzer = lazy(() => import("./MealAnalyzer").then((m) => ({ default: m.MealAnalyzer })));

type Tab = "weight" | "measure" | "nutrition";

export function AddSheet({
  onClose,
  onChange,
  defaultTab = "weight",
  date,
}: {
  onClose: () => void;
  onChange: () => void;
  defaultTab?: Tab;
  date?: string;
}) {
  const [tab, setTab] = useState<Tab>(defaultTab);
  const [err, setErr] = useState<string | null>(null);
  // weight
  const [lb, setLb] = useState("");
  const [bf, setBf] = useState("");
  const [note, setNote] = useState("");
  // measure
  const [site, setSite] = useState<string>("shoulders");
  const [inches, setInches] = useState("");

  function save() {
    setErr(null);
    const day = date ?? todayLocal();
    const dashKey = CACHE_KEYS.dashboard(day);
    try {
      if (tab === "weight") {
        const v = parseFloat(lb);
        if (!isFinite(v) || v < 30 || v > 700) throw new Error("Enter a weight between 30 and 700 lb");
        const bfv = bf ? parseFloat(bf) : null;
        if (bfv != null && (!isFinite(bfv) || bfv < 1 || bfv > 80)) throw new Error("Body fat % must be 1–80");
        const kg = lbToKg(v);
        const noteText = note.trim() || null;
        const ts = Date.now();
        const weightsKey = CACHE_KEYS.weights;
        const prevWeights = getCached<WeightReading[]>(weightsKey);
        const prevDash = getCached<DashboardData>(dashKey);
        // Optimistic: prepend the reading and refresh the dashboard hero now.
        mutateCache<WeightReading[]>(weightsKey, (list = []) => [
          { id: -ts, ts, weightKg: kg, bodyFatPct: bfv, note: noteText, source: "manual" },
          ...list,
        ]);
        mutateCache<DashboardData>(dashKey, (prev) => {
          if (!prev) return prev;
          const w = prev.weight;
          const trend = [...w.trend, { ts, kg }];
          const cut = ts - 7 * 86_400_000;
          const win = trend.filter((p) => p.ts >= cut);
          const weeklyAvgKg = win.length ? win.reduce((s, p) => s + p.kg, 0) / win.length : w.weeklyAvgKg;
          return { ...prev, weight: { ...w, latestKg: kg, bodyFatPct: bfv, note: noteText, trend, weeklyAvgKg } };
        });
        onClose();
        api
          .addWeight(kg, bfv, noteText)
          .then(() => onChange())
          .catch((e) => {
            restoreCache(weightsKey, prevWeights);
            restoreCache(dashKey, prevDash);
            console.error(e);
          });
      } else if (tab === "measure") {
        const v = parseFloat(inches);
        if (!isFinite(v) || v < 1 || v > 120) throw new Error("Enter a measurement between 1 and 120 in");
        const valueCm = inToCm(v);
        const ts = Date.now();
        const prevDash = getCached<DashboardData>(dashKey);
        mutateCache<DashboardData>(dashKey, (prev) => {
          if (!prev) return prev;
          const measurementsLatest = [...prev.measurementsLatest.filter((m) => m.site !== site), { site, valueCm, ts }];
          const shoulders = measurementsLatest.find((m) => m.site === "shoulders")?.valueCm;
          const waist = measurementsLatest.find((m) => m.site === "waist")?.valueCm;
          return {
            ...prev,
            measurementsLatest,
            shoulderToWaist: shoulders && waist ? shoulders / waist : null,
          };
        });
        onClose();
        api
          .addMeasurement(site, valueCm)
          .then(() => onChange())
          .catch((e) => {
            restoreCache(dashKey, prevDash);
            console.error(e);
          });
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="tabs">
          {(["weight", "measure", "nutrition"] as Tab[]).map((t) => (
            <button key={t} className={`tab ${tab === t ? "active" : ""}`} onClick={() => { setTab(t); setErr(null); }}>
              {t}
            </button>
          ))}
        </div>

        {tab === "weight" && (
          <div className="form">
            <label className="field">
              <span>Weight (lb)</span>
              <input inputMode="decimal" value={lb} onChange={(e) => setLb(e.target.value)} placeholder="lb" />
            </label>
            <label className="field">
              <span>Body fat % (optional, noisy)</span>
              <input inputMode="decimal" value={bf} onChange={(e) => setBf(e.target.value)} placeholder="optional" />
            </label>
            <label className="field">
              <span>Note (optional)</span>
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="post-workout, dehydrated, …" maxLength={500} />
            </label>
          </div>
        )}

        {tab === "measure" && (
          <div className="form">
            <div className="field">
              <span>Site</span>
              <Select
                value={site}
                onChange={setSite}
                ariaLabel="Measurement site"
                options={MEASUREMENT_SITES.map((s) => ({ value: s, label: SITE_LABELS[s] }))}
              />
            </div>
            <label className="field">
              <span>Measurement (in)</span>
              <input inputMode="decimal" value={inches} onChange={(e) => setInches(e.target.value)} placeholder="in" />
            </label>
          </div>
        )}

        {tab === "nutrition" && (
          <Suspense fallback={<p className="meta">loading…</p>}>
            <MealAnalyzer onLogged={onChange} />
          </Suspense>
        )}

        {tab !== "nutrition" && err && <p className="form-err">{err}</p>}

        <div className="sheet-actions">
          {tab === "nutrition" ? (
            <button className="btn ghost" onClick={onClose}>
              Done
            </button>
          ) : (
            <>
              <button className="btn ghost" onClick={onClose}>
                Cancel
              </button>
              <button className="btn" onClick={save} disabled={tab === "weight" ? !lb.trim() : !inches.trim()}>
                Save
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
