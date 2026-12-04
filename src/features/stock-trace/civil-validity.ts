/// <reference lib="es2022.intl" />

const civil = /^(\d{4})-(\d{2})-(\d{2})$/;
const zones = new Set(['UTC', ...Intl.supportedValuesOf('timeZone')]);
export const traceNow = () => new Date();

export function isCivilDate(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 10) return false;
  const parsed = civil.exec(value);
  if (!parsed) return false;
  const [, y, m, d] = parsed;
  const year = Number(y),
    month = Number(m),
    day = Number(d);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year > 0 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
}

export function isOperationalZone(value: unknown): value is string {
  return typeof value === 'string' && zones.has(value);
}

export function localCivilDay(now: Date, zone: unknown): string | null {
  if (!isOperationalZone(zone) || !Number.isFinite(now.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      era: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value;
    const day = `${get('year')?.padStart(4, '0')}-${get('month')}-${get('day')}`;
    return get('era') === 'AD' && isCivilDate(day) ? day : null;
  } catch {
    return null;
  }
}

export function currentCivilExpiry(expiry: unknown, today: string | null) {
  if (!isCivilDate(today) || !isCivilDate(expiry)) return 'undetermined';
  return expiry < today ? 'expired' : 'within_label_date';
}
