// Numbers and dates for display. The browser's own locale formats them, so a
// user sees the separators they expect; the data itself stays plain numbers.

const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const whole = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

export const formatMoney = (value: number) => money.format(value);
export const formatCount = (value: number) => whole.format(value);

/** "2026-03-31" as a short local date. Parsed as UTC so the day never shifts. */
export function formatDate(iso: string): string {
  const date = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}
