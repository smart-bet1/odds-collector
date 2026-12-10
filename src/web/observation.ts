export const day = (date: Date) => date.toISOString().slice(0, 10);

export function dayOffset(date: string, offset: number) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + offset);
  return day(value);
}

export function archiveDates(end: string) {
  const start = new Date(`${end}T00:00:00Z`);
  const month = start.getUTCMonth();
  start.setUTCFullYear(start.getUTCFullYear() - 5);
  if (start.getUTCMonth() !== month) start.setUTCDate(0);
  const dates = [];
  for (let date = day(start); date < end; date = dayOffset(date, 1)) dates.push(date);
  return dates;
}
