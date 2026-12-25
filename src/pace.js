// Burn rate against the Claude plan windows, from the anthropic-ratelimit-unified-* headers.
const HOUR_MS = 60 * 60 * 1000;
const WINDOWS = { "5h": 5 * HOUR_MS, "7d": 7 * 24 * HOUR_MS };
// Too early in a window, one large turn would project a wildly high rate.
const MIN_ELAPSED_FRACTION = 0.05;
const LEVELS = ["safe", "hot", "critical"];

function resetMs(value) {
  const text = String(value ?? "").trim();
  return /^\d+(\.\d+)?$/.test(text) ? Number(text) * 1000 : Date.parse(text);
}

// One window, or null when there is no reading for it or it has already reset.
export function windowPace(span, headers, now = Date.now()) {
  const text = String(headers?.[`${span}-utilization`] ?? "").trim();
  const utilization = Number(text);
  const resetAt = resetMs(headers?.[`${span}-reset`]);
  const length = WINDOWS[span];
  if (!text || !Number.isFinite(utilization) || utilization < 0 || !(resetAt > now)) return null;
  const remainingMs = resetAt - now;
  const elapsedMs = Math.max(0, length - remainingMs);
  const elapsedFraction = elapsedMs / length;
  const projectable = elapsedFraction >= MIN_ELAPSED_FRACTION;
  const burnPerHour = projectable ? utilization / (elapsedMs / HOUR_MS) : null;
  const projectedUtilization = projectable ? utilization / elapsedFraction : null;
  const msToLimit = utilization >= 1 ? 0 : burnPerHour > 0 ? ((1 - utilization) / burnPerHour) * HOUR_MS : null;
  let level = "safe";
  if (utilization >= 0.9 || projectedUtilization >= 1.25) level = "critical";
  else if (utilization >= 0.75 || projectedUtilization > 1) level = "hot";
  return {
    span,
    utilization,
    resetAt,
    remainingMs,
    elapsedFraction,
    burnPerHour,
    projectedUtilization,
    msToLimit,
    limitBeforeReset: msToLimit != null && msToLimit < remainingMs,
    level,
  };
}

export function computePace(rateLimit, now = Date.now()) {
  const windows = Object.keys(WINDOWS).map((span) => windowPace(span, rateLimit?.headers, now)).filter(Boolean);
  if (!windows.length) return null;
  const level = LEVELS[Math.max(...windows.map((item) => LEVELS.indexOf(item.level)))];
  return { level, windows, observedAt: rateLimit.at };
}

// True once the 5h window is at or past the configured share. With no current reading, nothing is throttled.
export function autoOffloadActive(config, now = Date.now()) {
  const threshold = config.settings?.subscriptionPassthrough?.autoOffloadAtUtilization;
  if (typeof threshold !== "number") return false;
  const window = windowPace("5h", config.runtime?.claudeRateLimit?.headers, now);
  return Boolean(window) && window.utilization >= threshold;
}
