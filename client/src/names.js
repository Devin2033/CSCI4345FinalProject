// Device names and device-type detection.
//
// The default name is the device type ("iPad", "Windows PC"), so a device has
// the same name on every address and in private tabs. If two devices of the
// same type are online, the server numbers the newer one ("iPad 2").
// Tap the name to set your own; it's saved in localStorage.

const NAME_KEY = 'crossdrop-custom-name';

const TYPE_NAMES = { Windows: 'Windows PC', Linux: 'Linux PC' };

/** Default name for a device type: "Windows" -> "Windows PC", "iPad" -> "iPad". */
export function defaultName(deviceType) {
  return TYPE_NAMES[deviceType] ?? deviceType;
}

export function detectDeviceType() {
  const ua = navigator.userAgent;
  // iPadOS Safari pretends to be a Mac; a touchscreen gives it away.
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android' : 'Android tablet';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Linux/.test(ua)) return 'Linux';
  return 'Device';
}

// localStorage can throw (private mode, blocked storage), so wrap every access.
/** The name the user chose, or null to use the default. */
export function loadCustomName() {
  try {
    return localStorage.getItem(NAME_KEY) || null;
  } catch {
    return null;
  }
}

/**
 * A random key for this browser, kept in localStorage, which every tab of the
 * same browser shares (on Android, the installed app shares it with Chrome too).
 * The server keeps one entry per key, newest connection wins, so the device is
 * listed once even if the site is open in several tabs, and a device that
 * reconnects after sleep replaces its own stale entry instead of showing up as
 * "iPad" and "iPad 2". Falls back to a per-tab key if storage is blocked.
 */
const randomKey = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

export function deviceKey() {
  for (const store of ['localStorage', 'sessionStorage']) {
    try {
      let key = window[store].getItem('crossdrop-device');
      if (!key) {
        key = randomKey();
        window[store].setItem('crossdrop-device', key);
      }
      return key;
    } catch {}
  }
  return randomKey();
}

/** Save a custom name; an empty name goes back to the default. */
export function saveCustomName(name) {
  try {
    if (name) localStorage.setItem(NAME_KEY, name);
    else localStorage.removeItem(NAME_KEY);
  } catch {}
}
