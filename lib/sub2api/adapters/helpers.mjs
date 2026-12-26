export function asDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && Date.parse(value) > 0
    ? new Date(value).toISOString()
    : null;
}

export function asNumber(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function fromEpochSeconds(value) {
  if (!Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function textValue(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function clampPercent(value) {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : null;
}
