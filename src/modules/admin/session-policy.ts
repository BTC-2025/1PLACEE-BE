// Only the local demo server can issue renewable staff sessions.
export function localStaffSession() {
  return (!process.env.NODE_ENV || process.env.NODE_ENV === "development") && process.env.LOCAL_CATALOG_PUBLISH === "true";
}

export const localLifetimeMs = 365 * 24 * 60 * 60 * 1000;
export function staffIdleInterval() {
  return localStaffSession() ? "365 days" : "15 minutes";
}
