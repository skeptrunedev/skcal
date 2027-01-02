import { X } from "lucide-react";
import { api } from "./api";
import type { Reminder } from "./api";
import { CACHE_KEYS, getCached, mutateCache, restoreCache, useResource } from "./cache";

type RemindersData = { reminders: Reminder[]; phoneLinked: boolean };

// Hoisted formatters: building an Intl.DateTimeFormat is expensive and this
// card formats one timestamp per reminder on every render.
const zoneFormatters = new Map<string, Intl.DateTimeFormat>();
function zoneOf(tz: string): string {
  let f = zoneFormatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat(undefined, { timeZone: tz, timeZoneName: "short" });
    zoneFormatters.set(tz, f);
  }
  return f.formatToParts(new Date()).find((p) => p.type === "timeZoneName")?.value ?? tz;
}

// "08:00" in the reminder's tz → "8:00 AM PT" style display for the viewer.
function fmtTime(r: Reminder): string {
  const [h, m] = r.time.split(":").map(Number);
  const ampm = h! >= 12 ? "PM" : "AM";
  const h12 = h! % 12 || 12;
  return `${h12}:${String(m).padStart(2, "0")} ${ampm} ${zoneOf(r.tz)}`;
}

function fmtDays(r: Reminder): string {
  if (r.onceDate) return `once, ${r.onceDate}`;
  return r.days;
}

// Reminders the agents set up (or will nudge about) — visible and manageable
// from the dashboard. Creation stays conversational: ask the agent.
export function Reminders() {
  const key = CACHE_KEYS.reminders;
  const { data } = useResource<RemindersData>(key, (signal) => api.listReminders(signal), { staleTime: 30_000 });

  if (!data) return null;

  const toggle = async (r: Reminder) => {
    const prev = getCached<RemindersData>(key);
    const nextEnabled = !r.enabled;
    mutateCache<RemindersData>(key, (d) =>
      d ? { ...d, reminders: d.reminders.map((x) => (x.id === r.id ? { ...x, enabled: nextEnabled } : x)) } : d,
    );
    try {
      await api.setReminderEnabled(r.id, nextEnabled);
    } catch {
      restoreCache(key, prev);
    }
  };
  const remove = async (r: Reminder) => {
    if (!confirm(`Delete this reminder?\n\n“${r.instruction}”`)) return;
    const prev = getCached<RemindersData>(key);
    mutateCache<RemindersData>(key, (d) =>
      d ? { ...d, reminders: d.reminders.filter((x) => x.id !== r.id) } : d,
    );
    try {
      await api.deleteReminder(r.id);
    } catch {
      restoreCache(key, prev);
    }
  };

  return (
    <section className="card">
      <p className="label">Reminders · texted from skcal</p>
      {data.reminders.length === 0 ? (
        <p className="empty">none yet — ask the agent, “remind me to log lunch at noon”</p>
      ) : (
        <div className="rows">
          {data.reminders.map((r) => (
            <div className="crow" key={r.id}>
              <div className="crow-top">
                <span className={r.enabled ? "crow-label reminder-text" : "crow-label reminder-text reminder-off"}>
                  {r.instruction}
                </span>
                <span className="reminder-actions">
                  <button
                    className="reminder-toggle"
                    onClick={() => toggle(r)}
                    aria-label={r.enabled ? "Pause reminder" : "Resume reminder"}
                  >
                    {r.enabled ? "on" : "off"}
                  </button>
                  <button
                    className="reminder-delete"
                    onClick={() => remove(r)}
                    aria-label="Delete reminder"
                  >
                    <X />
                  </button>
                </span>
              </div>
              <span className="reminder-when">
                {fmtTime(r)} · {fmtDays(r)}
              </span>
            </div>
          ))}
        </div>
      )}
      {!data.phoneLinked && data.reminders.length > 0 && (
        <p className="reminder-warn">No phone linked yet — these can’t be delivered until you link one.</p>
      )}
    </section>
  );
}
