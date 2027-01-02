import { useEffect, useRef, useState } from "react";
import type { DashboardData, NutritionDay } from "../shared/types";
import { api, todayLocal } from "./api";
import type { Meal, MealAnalysis } from "./api";
import { CACHE_KEYS, mutateCache } from "./cache";
import { compressImage } from "./image";

type Photo = { blob: Blob; preview: string };

// Patch the day's food log and nutrition totals in the same frame the AI
// result arrives, so the user sees the meal before the background revalidation.
function applyOptimisticLog(date: string, result: MealAnalysis) {
  const items = Array.isArray(result.items) ? result.items : null;
  const addedKcal =
    typeof result.totalKcal === "number" ? result.totalKcal : items ? items.reduce((s, i) => s + i.kcal, 0) : null;
  const addedProtein =
    typeof result.totalProteinG === "number"
      ? result.totalProteinG
      : items
        ? items.reduce((s, i) => s + i.proteinG, 0)
        : null;

  if (items && typeof result.mealId === "string" && result.mealId) {
    const mealId = result.mealId;
    mutateCache<Meal[]>(CACHE_KEYS.meals(date), (prev) => {
      if (!prev || prev.some((m) => m.id === mealId)) return prev;
      const tempBase = -Date.now();
      const meal: Meal = {
        id: mealId,
        note: result.note ?? null,
        createdAt: Date.now(),
        photoKeys: Array.isArray(result.photoKeys) ? result.photoKeys : [],
        items: items.map((it, i) => ({ ...it, id: tempBase - i })),
      };
      return [meal, ...prev];
    });
  }

  if (addedKcal == null || addedProtein == null) return;
  mutateCache<DashboardData>(CACHE_KEYS.dashboard(date), (prev) => {
    if (!prev) return prev;
    const n = prev.nutritionToday;
    const nutritionToday: NutritionDay = {
      date: n?.date ?? date,
      kcal: (n?.kcal ?? 0) + addedKcal,
      proteinG: Math.round(((n?.proteinG ?? 0) + addedProtein) * 10) / 10,
      hitProtein: n?.hitProtein ?? null,
      adherence: n?.adherence ?? null,
    };
    return { ...prev, nutritionToday };
  });
}

export function MealAnalyzer({ onLogged }: { onLogged: () => void }) {
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [description, setDescription] = useState("");
  const [compressing, setCompressing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<MealAnalysis | null>(null);
  const previewsRef = useRef<string[]>([]);

  useEffect(() => {
    previewsRef.current = photos.map((p) => p.preview);
  }, [photos]);

  // Revoke every remaining object URL when the sheet closes/unmounts.
  useEffect(
    () => () => {
      previewsRef.current.forEach((u) => URL.revokeObjectURL(u));
      previewsRef.current = [];
    },
    [],
  );

  async function addFiles(incoming: File[]) {
    if (!incoming.length) return;
    setCompressing(true);
    setResult(null);
    setErr(null);
    try {
      // Downscale + re-encode as soon as photos are picked, in parallel.
      const compressed = await Promise.all(incoming.map((f) => compressImage(f)));
      const entries: Photo[] = compressed.map((blob) => ({ blob, preview: URL.createObjectURL(blob) }));
      setPhotos((prev) => {
        const room = Math.max(0, 5 - prev.length);
        const keep = entries.slice(0, room);
        entries.slice(room).forEach((e) => URL.revokeObjectURL(e.preview));
        return [...prev, ...keep];
      });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setCompressing(false);
    }
  }

  function pick(e: React.ChangeEvent<HTMLInputElement>) {
    void addFiles(Array.from(e.target.files ?? []));
    e.target.value = "";
  }

  // Paste an image from the clipboard (screenshot, copied photo) to attach it.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const imgs = Array.from(e.clipboardData?.items ?? [])
        .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
        .map((it) => it.getAsFile())
        .filter((f): f is File => f != null);
      if (imgs.length) {
        e.preventDefault();
        void addFiles(imgs);
      }
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
    // addFiles only touches stable setters/imports.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function clearPhotos() {
    photos.forEach((p) => URL.revokeObjectURL(p.preview));
    previewsRef.current = [];
    setPhotos([]);
  }

  function reset() {
    clearPhotos();
    setDescription("");
    setResult(null);
    setErr(null);
  }

  async function run(fn: (date: string) => Promise<MealAnalysis>) {
    setBusy(true);
    setErr(null);
    const date = todayLocal();
    try {
      const res = await fn(date);
      setResult(res);
      applyOptimisticLog(date, res);
      onLogged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (result) {
    return (
      <div className="form">
        <p className="insight">
          Logged · {result.totalKcal} kcal / {result.totalProteinG}g protein
        </p>
        <div className="rows">
          {result.items.map((it, i) => (
            <div className="crow" key={i}>
              <div className="crow-top">
                <span className="crow-label">{it.name}</span>
                <span className="crow-val">
                  {it.kcal}
                  <span className="unit"> kcal · {Math.round(it.proteinG)}g</span>
                </span>
              </div>
            </div>
          ))}
        </div>
        {result.note && <p className="meta">{result.note}</p>}
        <button className="btn ghost" onClick={reset}>
          Log another meal
        </button>
      </div>
    );
  }

  const hasPhotos = photos.length > 0;
  const hasText = description.trim().length > 0;

  return (
    <div className="form">
      <div className="photo-picks">
        <label className="photo-pick">
          <input type="file" accept="image/*" capture="environment" multiple onChange={pick} hidden />
          <span>Take photo</span>
        </label>
        <label className="photo-pick">
          <input type="file" accept="image/*" multiple onChange={pick} hidden />
          <span>Camera roll</span>
        </label>
      </div>
      {photos.length > 0 && (
        <div className="thumbs">
          {photos.map((p, i) => (
            <img key={i} src={p.preview} className="thumb" alt="" />
          ))}
          <button type="button" className="thumb-clear" onClick={clearPhotos} aria-label="Clear photos">
            ✕
          </button>
        </div>
      )}
      <textarea
        className="describe-input"
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        rows={hasPhotos ? 2 : 4}
        maxLength={2000}
        placeholder={
          hasPhotos
            ? "Add context (optional) — e.g. the white sauce is toum, that's a 12oz steak, ignore the drink"
            : "Describe what you ate (or add a photo) — e.g. chicken breast + toum, skipped most of the salad but had the olives and feta"
        }
      />
      {err && <p className="form-err">{err}</p>}
      <button
        className="btn"
        onClick={() =>
          run(async (date) => {
            const text = description.trim();
            if (hasPhotos) {
              return api.analyzeMeal(date, photos.map((p) => p.blob), text);
            }
            return api.describeMeal(date, text);
          })
        }
        disabled={busy || compressing || (!hasPhotos && !hasText)}
      >
        {busy ? "Analyzing…" : compressing ? "Preparing photos…" : "Analyze with AI"}
      </button>
      <p className="meta">
        {hasPhotos
          ? `${photos.length}/5 photos of one meal — AI estimates calories + protein.`
          : "Add a photo (or paste one), a description, or both — AI estimates calories + protein."}
      </p>
    </div>
  );
}
