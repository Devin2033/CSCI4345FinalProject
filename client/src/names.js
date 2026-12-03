// Friendly device names ("Blue Falcon") and device-type detection.

const COLORS = ['Blue', 'Red', 'Green', 'Gold', 'Silver', 'Purple', 'Orange', 'Teal', 'Coral', 'Amber'];
const ANIMALS = ['Falcon', 'Otter', 'Fox', 'Panda', 'Tiger', 'Heron', 'Lynx', 'Koala', 'Raven', 'Gecko'];
const NAME_KEY = 'crossdrop-name';

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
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
export function loadDeviceName() {
  try {
    const saved = localStorage.getItem(NAME_KEY);
    if (saved) return saved;
  } catch {}
  const name = `${pick(COLORS)} ${pick(ANIMALS)}`;
  saveDeviceName(name);
  return name;
}

export function saveDeviceName(name) {
  try {
    localStorage.setItem(NAME_KEY, name);
  } catch {}
}
