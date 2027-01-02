import { useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { kgToLb } from "../shared/types";
import { api } from "./api";
import type { WeightReading } from "./api";
import { CACHE_KEYS, getCached, mutateCache, restoreCache, useResource } from "./cache";

const fmtDate = (ts: number) => new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const PAGE = 7;

export function WeightHistory() {
  const key = CACHE_KEYS.weights;
  const { data: rows } = useResource<WeightReading[]>(key, (signal) => api.weightList(signal), { staleTime: 30_000 });
  const [editing, setEditing] = useState<number | null>(null);
  const editingRef = useRef<number | null>(null);
  const [draft, setDraft] = useState("");
  // 0 = the newest PAGE readings; higher pages walk back in time.
  const [page, setPage] = useState(0);

  const stopEditing = () => {
    editingRef.current = null;
    setEditing(null);
  };

  // Close the editor, persisting only if the note actually changed. Called on
  // Enter, on Save, and on blur (tap/click off) so the input always goes away.
  async function closeNote(id: number, currentNote: string | null) {
    if (editingRef.current !== id) return;
    const next = draft.trim();
    if (next === (currentNote ?? "")) {
      stopEditing();
      return;
    }
    const prev = getCached<WeightReading[]>(key);
    const note = next || null;
    mutateCache<WeightReading[]>(key, (list = []) => list.map((r) => (r.id === id ? { ...r, note } : r)));
    stopEditing();
    try {
      await api.setWeightNote(id, note);
    } catch {
      restoreCache(key, prev);
    }
  }

  if (!rows) return null;

  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const at = Math.min(page, pages - 1);
  const visible = rows.slice(at * PAGE, (at + 1) * PAGE);

  return (
    <section className="card">
      <p className="label">Weigh-ins · tap to note</p>
      {rows.length === 0 ? (
        <p className="empty">no weigh-ins yet</p>
      ) : (
        <div className="rows">
          {visible.map((r) => (
            <div className="crow" key={r.id}>
              <div className="crow-top">
                <span className="crow-label">
                  {fmtDate(r.ts)}
                  {r.source === "scale" ? " · scale" : ""}
                </span>
                <span className="crow-val">
                  {kgToLb(r.weightKg).toFixed(1)}
                  <span className="unit"> lb</span>
                </span>
              </div>
              {editing === r.id ? (
                <div className="note-edit">
                  <input
                    autoFocus
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    placeholder="add a note…"
                    maxLength={500}
                    onBlur={() => closeNote(r.id, r.note)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") closeNote(r.id, r.note);
                      if (e.key === "Escape") stopEditing();
                    }}
                  />
                </div>
              ) : (
                <button
                  className="note-edit-trigger"
                  onClick={() => {
                    editingRef.current = r.id;
                    setEditing(r.id);
                    setDraft(r.note ?? "");
                  }}
                >
                  {r.note ? `“${r.note}”` : "+ add note"}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {pages > 1 && (
        <div className="pager">
          <button className="daynav-btn" onClick={() => setPage(at - 1)} disabled={at === 0} aria-label="Newer weigh-ins">
            <ChevronLeft />
          </button>
          <span className="daynav-label">
            {at * PAGE + 1}–{at * PAGE + visible.length} of {rows.length}
          </span>
          <button className="daynav-btn" onClick={() => setPage(at + 1)} disabled={at === pages - 1} aria-label="Older weigh-ins">
            <ChevronRight />
          </button>
        </div>
      )}
    </section>
  );
}
