import { calendarFormatter, startOfLocalDay, utcDay } from 'src/shared/dates/local-calendar';
import { resolveExpenseDate } from './expense-date';

export { calendarFormatter } from 'src/shared/dates/local-calendar';

const DAY = 86_400_000;


function offsetDays(day: string, count: number) {
  return new Date(utcDay(day).getTime() + count * DAY).toISOString().slice(0, 10);
}

function offsetMonths(day: string, count: number) {
  const date = utcDay(day);
  date.setUTCMonth(date.getUTCMonth() + count);
  return date.toISOString().slice(0, 10);
}


export function chatPeriod(text: string | null | undefined, endText: string | null | undefined, timeZone: string, now = new Date()) {
  const format = calendarFormatter(timeZone);
  const today = format.format(now);
  const month = `${today.slice(0, 7)}-01`;
  const input = text?.trim().toLowerCase() || 'this month';
  const end = endText?.trim().toLowerCase();
  if (input === 'all time' || input === 'todo o período') {
    return end ? undefined : { label: 'All time', where: undefined };
  }

  let startDay: string;
  let nextDay: string;
  const explicitMonth = /^(?:([1-9]\d{3})-)?(0[1-9]|1[0-2])$/.exec(input);
  if (['this month', 'last month', 'este mês', 'mês passado'].includes(input)) {
    startDay = offsetMonths(month, ['last month', 'mês passado'].includes(input) ? -1 : 0);
    nextDay = offsetMonths(startDay, 1);
  } else if (['this week', 'last week', 'esta semana', 'semana passada'].includes(input)) {
    const dayOfWeek = (utcDay(today).getUTCDay() + 6) % 7;
    startDay = offsetDays(today, -dayOfWeek - (['last week', 'semana passada'].includes(input) ? 7 : 0));
    nextDay = offsetDays(startDay, 7);
  } else if (explicitMonth) {
    startDay = `${explicitMonth[1] ?? today.slice(0, 4)}-${explicitMonth[2]}-01`;
    nextDay = offsetMonths(startDay, 1);
  } else if (/^[1-9]\d{3}$/.test(input)) {
    startDay = `${input}-01-01`;
    nextDay = offsetMonths(startDay, 12);
  } else {
    const date = resolveExpenseDate(input, timeZone, now);
    if (!date) return undefined;
    startDay = format.format(date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDay)) return undefined;
    nextDay = offsetDays(startDay, 1);
  }
  if (end) {
    const date = resolveExpenseDate(end, timeZone, now);
    if (!date || format.format(date) < startDay) return undefined;
    nextDay = offsetDays(format.format(date), 1);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDay)) return undefined;
  const lastDay = offsetDays(nextDay, -1);
  return {
    label: startDay === lastDay ? startDay : `${startDay} to ${lastDay}`,
    where: { gte: startOfLocalDay(startDay, format), lt: startOfLocalDay(nextDay, format) },
  };
}
