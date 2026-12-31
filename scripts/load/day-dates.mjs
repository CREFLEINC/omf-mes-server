export function shiftDate(isoDate, days) {
  return shiftInstant(isoDate + 'T00:00:00.000Z', days).slice(0, 10);
}

export function shiftInstant(iso, days) {
  const date = new Date(iso);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString();
}

export function pathTemplate(path) {
  return path.split('?')[0].replace(/\/\d+(?=\/|:|$)/g, '/:id');
}
