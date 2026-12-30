// Persist opaque IDs only. Never block account selection in private browsing.
export function readSelection(key, fallback = null) {
  try { return localStorage.getItem(key)?.trim() || fallback; }
  catch { return fallback; }
}

export function saveSelection(key, id) {
  try { localStorage.setItem(key, id); }
  catch { /* The current session still remembers the selection. */ }
}
