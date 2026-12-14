export const formatDate = (date: Date, timeZone?: string) =>
  new Intl.DateTimeFormat('en-US', {
    year: 'numeric', month: 'short', day: 'numeric', timeZone,
  }).format(date);
