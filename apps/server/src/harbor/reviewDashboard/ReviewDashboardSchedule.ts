const PT_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  weekday: "short",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/**
 * Returns a deterministic slot key when `nowMs` falls inside the 5:00 AM - 10:00 PM Pacific Time
 * refresh window: every 15 minutes on weekdays (Mon-Fri), and every 2 hours on weekends (Sat-Sun).
 * Returns null outside 5am-10pm PT (before 05:00 or from 22:15 PT onwards).
 */
export function pacificSyncSlot(nowMs: number): string | null {
  const parts = PT_FORMATTER.formatToParts(nowMs);
  let weekday = "";
  let year = "";
  let month = "";
  let day = "";
  let hour = -1;
  let minute = -1;
  for (const part of parts) {
    if (part.type === "weekday") weekday = part.value;
    else if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
  }
  if (!weekday || !year || !month || !day || !Number.isFinite(hour) || !Number.isFinite(minute)) {
    return null;
  }
  if (hour < 5 || hour > 22) return null;
  // Allow the 22:00 slot to fire up to 22:14 PT, then stay quiet overnight.
  if (hour === 22 && minute >= 15) return null;

  const isWeekend = weekday === "Sat" || weekday === "Sun";
  if (isWeekend) {
    const slotHour = 5 + Math.floor((hour - 5) / 2) * 2;
    return `${year}-${month}-${day}T${String(slotHour).padStart(2, "0")}:00-PT`;
  }
  const slotMinute = minute - (minute % 15);
  return `${year}-${month}-${day}T${String(hour).padStart(2, "0")}:${String(slotMinute).padStart(2, "0")}-PT`;
}
