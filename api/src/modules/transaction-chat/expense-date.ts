export function resolveExpenseDate(text: string, timeZone: string, now: Date): Date | undefined {
  const input = text?.trim().toLowerCase();
  if (!input) {
    return;
  }

  const relativeDays = [
    ['today', 'hoje'],
    ['yesterday', 'ontem'],
    ['the day before yesterday', 'anteontem'],
  ].findIndex(aliases => aliases.includes(input));
  const brazilianDate = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(input);
  let calendarDate = brazilianDate
    ? `${brazilianDate[3]}-${brazilianDate[2]}-${brazilianDate[1]}`
    : input;

  if (relativeDays >= 0) {
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(now);
    const date = new Date(`${today}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() - relativeDays);
    calendarDate = date.toISOString().slice(0, 10);
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(calendarDate)) {
    return;
  }
  const noon = new Date(`${calendarDate}T12:00:00Z`);
  if (!Number.isFinite(noon.valueOf()) || noon.toISOString().slice(0, 10) !== calendarDate) {
    return;
  }

  const formatter = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'shortOffset' });
  const offset = formatter.formatToParts(noon).find(part => part.type === 'timeZoneName')?.value;
  const match = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/.exec(offset ?? '');
  const minutes = match ? (Number(match[2]) * 60 + Number(match[3] ?? 0)) * (match[1] === '-' ? -1 : 1) : 0;
  return new Date(noon.valueOf() - minutes * 60_000);
}
