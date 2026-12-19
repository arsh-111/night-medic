const pad = (value: number): string => String(value).padStart(2, "0");

/** YYYY-MM-DD in local time. */
export function localDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The hour (local time) at which a new night starts. Runs before it belong to the previous evening's night. */
export const NIGHT_START_HOUR = 12;

/** The night a moment belongs to, named after the evening it started: 2026-12-19 18:00 and 2026-12-20 03:00 are both night 2026-12-19. */
export function nightIdFor(date: Date): string {
  const shifted = new Date(date);
  if (shifted.getHours() < NIGHT_START_HOUR) shifted.setDate(shifted.getDate() - 1);
  return localDate(shifted);
}

/** The local start and end (exclusive) of a night. */
export function nightWindow(nightId: string): { start: Date; end: Date } {
  const [year, month, day] = nightId.split("-").map(Number) as [number, number, number];
  const start = new Date(year, month - 1, day, NIGHT_START_HOUR, 0, 0, 0);
  const end = new Date(year, month - 1, day + 1, NIGHT_START_HOUR, 0, 0, 0);
  return { start, end };
}

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolveSleep) => {
    if (signal?.aborted) return resolveSleep();
    const timer = setTimeout(resolveSleep, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolveSleep();
    }, { once: true });
  });
