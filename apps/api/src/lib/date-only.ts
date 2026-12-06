export function parseDateOnly(value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Expected date in YYYY-MM-DD format');
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new Error('Invalid calendar date');
  return date;
}

export function formatDateOnly(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export function dateOnlyDayNumber(value: string | Date): number {
  return Math.floor(Date.parse(`${typeof value === 'string' ? value.slice(0, 10) : formatDateOnly(value)}T00:00:00.000Z`) / 86400000);
}

export function nightsBetween(from: string | Date, to: string | Date): number {
  return dateOnlyDayNumber(to) - dateOnlyDayNumber(from);
}

// Occupancy intervals use [check-in, checkout); another guest may arrive on checkout day.
export function dateIntervalsOverlap(aStart: string | Date, aEnd: string | Date, bStart: string | Date, bEnd: string | Date): boolean {
  return dateOnlyDayNumber(aStart) < dateOnlyDayNumber(bEnd) && dateOnlyDayNumber(bStart) < dateOnlyDayNumber(aEnd);
}

export function unionNightCount(intervals: { start: string | Date; end: string | Date }[]): number {
  const sorted = intervals
    .map(({ start, end }) => ({ start: dateOnlyDayNumber(start), end: dateOnlyDayNumber(end) }))
    .filter(interval => interval.end > interval.start)
    .sort((a, b) => a.start - b.start);
  let total = 0, currentStart: number | undefined, currentEnd: number | undefined;
  for (const interval of sorted) {
    if (currentStart === undefined || currentEnd === undefined) {
      currentStart = interval.start;
      currentEnd = interval.end;
    } else if (interval.start <= currentEnd) {
      currentEnd = Math.max(currentEnd, interval.end);
    } else {
      total += currentEnd - currentStart;
      currentStart = interval.start;
      currentEnd = interval.end;
    }
  }
  return total + (currentStart === undefined || currentEnd === undefined ? 0 : currentEnd - currentStart);
}

export function hotelDateToday(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Addis_Ababa', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const part = (type: string) => parts.find(value => value.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}
