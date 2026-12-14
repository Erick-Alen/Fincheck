const DAY = 86_400_000;

export function calendarFormatter(timeZone: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
}

export function utcDay(day: string) {
  return new Date(`${day}T00:00:00Z`);
}
export function startOfLocalDay(day: string, format: Intl.DateTimeFormat) {
  const midnight = utcDay(day).getTime();
  let low = midnight - DAY;
  let high = midnight + DAY;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (format.format(mid) < day) low = mid + 1;
    else high = mid;
  }
  return new Date(low);
}

