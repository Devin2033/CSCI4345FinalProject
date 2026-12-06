// Page-level helpers while transfers run: keep the screen awake, warn before
// leaving, show progress in the tab title, and flag incoming offers when the
// tab isn't in view. None of this touches the network; it keeps the page
// alive so the DataChannel isn't cut off.

import { isFinal } from '../transfer.js';

const BASE_TITLE = document.title;
let active = false; // any transfer not yet finished?
let progressTitle = BASE_TITLE;
let flashTimer = null;
let wakeLock = null;

/** Call after transfer items change, with every item on the page. */
export function updateActivity(items) {
  const running = items.filter((i) => !isFinal(i));
  active = running.length > 0;

  // Overall % of everything still in flight (bytes done / bytes total).
  const total = running.reduce((sum, i) => sum + (i.size || 0), 0);
  const done = running.reduce((sum, i) => sum + Math.min(i.bytes || 0, i.size || 0), 0);
  progressTitle = active && total > 0 ? `${Math.floor((done / total) * 100)}% · ${BASE_TITLE}` : BASE_TITLE;
  if (!flashTimer) document.title = progressTitle;

  if (active) keepAwake();
  else releaseWake();
}

// Screen Wake Lock: if a phone or iPad locks its screen, the browser suspends
// the page and the DataChannel drops mid-file. Hold the screen on while a
// transfer runs. The browser releases the lock whenever the tab is hidden, so
// ask again when it comes back.
async function keepAwake() {
  if (wakeLock || !('wakeLock' in navigator) || document.hidden) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => (wakeLock = null));
  } catch {
    wakeLock = null; // not allowed right now (e.g. battery saver); harmless
  }
}

function releaseWake() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

// Closing or reloading the tab mid-transfer kills the connection, and there is
// no resume, so ask first. Browsers show their own generic "Leave site?" text.
window.addEventListener('beforeunload', (e) => {
  if (!active) return;
  e.preventDefault();
  e.returnValue = '';
});

/** An offer or text arrived: flash the tab title if hidden, buzz on Android. */
export function alertIncoming(message) {
  try {
    navigator.vibrate?.([200, 100, 200]); // ignored where unsupported (iOS, desktop)
  } catch {}
  if (!document.hidden || flashTimer) return;
  let on = false;
  flashTimer = setInterval(() => {
    on = !on;
    document.title = on ? message : progressTitle;
  }, 1000);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  clearInterval(flashTimer);
  flashTimer = null;
  document.title = progressTitle;
  if (active) keepAwake();
});
