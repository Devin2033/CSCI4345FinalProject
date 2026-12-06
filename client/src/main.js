// Wiring + UI state: discover nearby devices, connect on demand, send and
// receive text and files.

import { connectSignaling } from './signaling.js';
import { Peer } from './peer.js';
import { TransferSession, MAX_FILE_SIZE } from './transfer.js';
import { detectDeviceType, defaultName, loadCustomName, saveCustomName, deviceKey } from './names.js';
import { createBatchCard, updateBatchCard, formatBytes, tagLabel, timeLabel } from './ui/transfers.js';
import { verificationCode } from './verify.js';
import { collectStats, describePath } from './xray.js';
import { XrayPeerPanel } from './ui/xray-panel.js';
import { updateActivity, alertIncoming } from './ui/activity.js';

const CONNECT_TIMEOUT_MS = 20_000;

const deviceType = detectDeviceType();
let customName = loadCustomName(); // null = use the device type
let myName = customName ?? defaultName(deviceType); // what we ask the server for
let shownName = myName; // what the server gave us (may be numbered: "iPad 2")
const myKey = deviceKey(); // shared by this browser's tabs, so the device is listed once
let myId = null;
let nearby = []; // [{ id, name, deviceType }] from the server
const conns = new Map(); // remoteId -> Peer (peer.session = its TransferSession)
const openWaiters = new Map(); // remoteId -> [{ resolve }] waiting for a DataChannel to open
const knownNames = new Map(); // id -> name, kept after a device leaves so old rows stay readable
let lastTarget = null; // device last tapped, used for paste

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// Log panel (also mirrored to the console)
// ---------------------------------------------------------------------------

function log(message) {
  const line = `${new Date().toLocaleTimeString()}  ${message}`;
  console.log(line);
  const el = $('log');
  el.textContent += line + '\n';
  el.scrollTop = el.scrollHeight;
}

/** "iPad 2" stays as is; a custom name gets its type: "Devin's laptop · Windows PC". */
function label(name, type) {
  const typeName = defaultName(type);
  return name.startsWith(typeName) ? name : `${name} · ${typeName}`;
}

function nameOf(id) {
  const p = nearby.find((x) => x.id === id);
  if (p) knownNames.set(id, p.name);
  return knownNames.get(id) ?? id;
}

// ---------------------------------------------------------------------------
// Signaling
// ---------------------------------------------------------------------------

const signaling = connectSignaling({
  getInfo: () => ({ name: myName, deviceType, key: myKey }),
  onNamed(name) {
    shownName = name;
    renderPeers();
  },
  onWelcome(id) {
    myId = id;
    log(`Connected to signaling server, my id = ${id}`);
    // A reconnect means a new id, so old connections can't be renegotiated.
    for (const peer of conns.values()) peer.close();
    conns.clear();
  },
  onPeers(list) {
    nearby = list;
    for (const p of list) knownNames.set(p.id, p.name);
    for (const [id, peer] of conns) {
      if (!list.some((p) => p.id === id)) peer.close(); // device left
    }
    renderPeers();
  },
  onSignal: handleSignal,
  onStatus(connected) {
    const dot = $('status');
    dot.className = 'dot ' + (connected ? 'on' : 'off');
    dot.title = `Signaling server: ${connected ? 'connected' : 'disconnected, retrying'}`;
    if (!connected && $('replaced-banner').hidden) log('Signaling server disconnected, retrying…');
  },
  // Another tab (or the installed app) of this browser connected, and the
  // server keeps only the newest. Step aside until the user taps "Use here".
  onReplaced() {
    $('replaced-banner').hidden = false;
    $('status').title = 'Signaling server: in use by another tab or window';
    log('This device is now open in another tab or window; this one is paused.');
  },
});

$('use-here').onclick = () => {
  $('replaced-banner').hidden = true;
  log('Taking over from the other tab or window…');
  signaling.resume();
};

// ---------------------------------------------------------------------------
// Peer connections (made on demand, then reused)
// ---------------------------------------------------------------------------

function createPeer(remoteId) {
  const peer = new Peer(remoteId, (data) => signaling.sendSignal(remoteId, data), {
    onLog: (m) => log(`[${nameOf(remoteId)}] ${m}`),
    async onOpen() {
      renderPeers();
      for (const w of openWaiters.get(remoteId) ?? []) w.resolve(peer);
      openWaiters.delete(remoteId);
      peer.code = await verificationCode(peer.pc).catch(() => null);
      if (peer.code) log(`[${nameOf(remoteId)}] verification code: ${peer.code.text}`);
      renderPeers();
      const stats = await collectStats(peer).catch(() => null);
      if (stats) log(`[${nameOf(remoteId)}] path: ${describePath(stats)}`);
    },
    onMessage: (data) => peer.session.handleMessage(data),
    onClose() {
      peer.session.closed();
      if (conns.get(remoteId) === peer) conns.delete(remoteId);
      renderPeers();
    },
  });
  peer.session = new TransferSession(peer, {
    onOffer: (offer) => queueOffer(remoteId, peer.session, offer),
    onOfferWithdrawn: (id) => withdrawOffer(remoteId, id),
    onText: (content) => showReceivedText(remoteId, content),
    onItem: scheduleTransferRender,
    log: (m) => log(`[${nameOf(remoteId)}] ${m}`),
  });
  conns.set(remoteId, peer);
  return peer;
}

/** Resolve with an open Peer to this device, connecting first if needed. */
function openPeer(remoteId) {
  const existing = conns.get(remoteId);
  if (existing?.isOpen) return Promise.resolve(existing);
  if (!existing) {
    createPeer(remoteId).start().catch((err) => log(`[${nameOf(remoteId)}] error: ${err.message}`));
    renderPeers();
  }
  return new Promise((resolve, reject) => {
    const list = openWaiters.get(remoteId) ?? [];
    list.push({ resolve });
    openWaiters.set(remoteId, list);
    setTimeout(() => reject(new Error(
      "Couldn't connect directly. This Wi-Fi may block device-to-device traffic (client isolation), or a firewall is dropping UDP.",
    )), CONNECT_TIMEOUT_MS);
  });
}

async function handleSignal(from, data) {
  let peer = conns.get(from);

  if (data.type === 'offer') {
    if (peer && peer.pc.signalingState !== 'stable') {
      // "Glare": both devices sent an offer at the same moment. Only one can
      // win, so the device with the smaller id gives up its own offer.
      if (myId > from) {
        log(`[${nameOf(from)}] offers collided; keeping mine`);
        return;
      }
      log(`[${nameOf(from)}] offers collided; using theirs`);
    }
    peer?.close(); // any existing connection is replaced by the new negotiation
    peer = createPeer(from);
  }

  if (!peer) return; // e.g. a late candidate for a connection we already closed
  try {
    await peer.handleSignal(data);
  } catch (err) {
    log(`[${nameOf(from)}] signaling error: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

async function sendFilesTo(remoteId, files) {
  // Size cap (see MAX_FILE_SIZE in transfer.js): refuse up front, explain why.
  const tooBig = files.filter((f) => f.size > MAX_FILE_SIZE);
  if (tooBig.length) {
    const list = tooBig.map((f) => `• ${f.name} (${formatBytes(f.size)})`).join('\n');
    const msg = `Too large to send (limit ${formatBytes(MAX_FILE_SIZE)} per file):\n${list}\n\n` +
      'This app keeps each file in browser memory so it can check its SHA-256, ' +
      'and browsers can’t hold files this big.' +
      (tooBig.length < files.length ? ' The other files will still be sent.' : '');
    log(msg.replace(/\n+/g, ' '));
    alert(msg);
    files = files.filter((f) => f.size <= MAX_FILE_SIZE);
  }
  if (!files.length) return;
  lastTarget = remoteId;
  try {
    const peer = await openPeer(remoteId);
    peer.session.sendFiles(files);
    log(`[${nameOf(remoteId)}] offering ${files.length} file(s)`);
  } catch (err) {
    log(`[${nameOf(remoteId)}] ${err.message}`);
    alert(err.message);
  }
}

async function sendTextTo(remoteId, content) {
  lastTarget = remoteId;
  try {
    const peer = await openPeer(remoteId);
    peer.session.sendText(content);
    addTextCard('out', remoteId, content);
    log(`[${nameOf(remoteId)}] sent text (${content.length} chars)`);
  } catch (err) {
    log(`[${nameOf(remoteId)}] ${err.message}`);
    alert(err.message);
  }
}

// One shared file picker; remember which device it's for.
let fileTarget = null;
$('file-input').onchange = (e) => {
  const files = [...e.target.files];
  e.target.value = ''; // allow picking the same file again
  if (fileTarget) sendFilesTo(fileTarget, files);
};

function pickFilesFor(remoteId) {
  fileTarget = remoteId;
  $('file-input').click(); // must run inside the tap handler (iOS rule)
  openPeer(remoteId).catch(() => {}); // start connecting while the user picks
}

// Text dialog
let textTarget = null;
function openTextDialog(remoteId, prefill = '') {
  textTarget = remoteId;
  lastTarget = remoteId;
  $('text-title').textContent = `Send text to ${nameOf(remoteId)}`;
  $('text-input').value = prefill;
  $('text-dialog').showModal();
  $('text-input').focus();
  openPeer(remoteId).catch(() => {});
}
$('text-dialog').addEventListener('close', () => {
  const content = $('text-input').value;
  if ($('text-dialog').returnValue === 'send' && content.trim() && textTarget) sendTextTo(textTarget, content);
});

// Ctrl/Cmd+V anywhere (outside a text box): paste files or text to the last device tapped.
document.addEventListener('paste', (e) => {
  if (e.target.closest?.('input, textarea')) return;
  const target = nearby.some((p) => p.id === lastTarget) ? lastTarget : nearby.length === 1 ? nearby[0].id : null;
  if (!target) {
    log('Paste: tap a device first so I know where to send it.');
    return;
  }
  const files = [...(e.clipboardData?.files ?? [])];
  const text = e.clipboardData?.getData('text') ?? '';
  if (files.length) sendFilesTo(target, files);
  else if (text) openTextDialog(target, text);
});

// ---------------------------------------------------------------------------
// Receiving: Accept / Decline prompt, received text
// ---------------------------------------------------------------------------

const offerQueue = []; // offers wait here so two senders don't overwrite each other's prompt

function queueOffer(remoteId, session, offer) {
  offerQueue.push({ remoteId, session, offer });
  alertIncoming(`📥 ${nameOf(remoteId)} is sending files`);
  showNextOffer();
}

function showNextOffer() {
  const dialog = $('offer-dialog');
  if (dialog.open || !offerQueue.length) return;
  const { remoteId, offer, session } = offerQueue[0];
  const total = offer.files.reduce((sum, f) => sum + f.size, 0);
  const codeEl = $('offer-code');
  const peer = session.peer;
  codeEl.textContent = '';
  (peer.code ? Promise.resolve(peer.code) : verificationCode(peer.pc)).then((code) => {
    if (code && offerQueue[0]?.offer === offer) {
      codeEl.textContent = `Verification code: ${code.text}. Check that ${nameOf(remoteId)} shows the same words.`;
    }
  }).catch(() => {});
  const count = offer.files.length;
  $('offer-title').textContent =
    `${nameOf(remoteId)} wants to send ${count === 1 ? 'a file' : `${count} files`} (${formatBytes(total)})`;
  $('offer-files').replaceChildren(
    ...offer.files.map((f) => {
      const li = document.createElement('li');
      li.textContent = `${f.name} · ${formatBytes(f.size)}`;
      return li;
    }),
  );
  dialog.showModal();
}

// The sender cancelled while its offer was waiting: drop the prompt.
function withdrawOffer(remoteId, id) {
  const i = offerQueue.findIndex((e) => e.remoteId === remoteId && e.offer.id === id);
  if (i < 0) return;
  offerQueue.splice(i, 1);
  log(`[${nameOf(remoteId)}] cancelled before you answered`);
  if (i === 0 && $('offer-dialog').open) {
    $('offer-dialog').close();
    showNextOffer();
  }
}

function answerOffer(accepted) {
  const entry = offerQueue.shift();
  $('offer-dialog').close();
  if (entry) {
    if (accepted) entry.session.accept(entry.offer.id, entry.offer.files);
    else entry.session.decline(entry.offer.id);
    log(`[${nameOf(entry.remoteId)}] ${accepted ? 'accepted' : 'declined'} ${entry.offer.files.length} file(s)`);
  }
  showNextOffer();
}
$('offer-accept').onclick = () => answerOffer(true);
$('offer-decline').onclick = () => answerOffer(false);
$('offer-dialog').addEventListener('cancel', (e) => {
  e.preventDefault(); // Esc = Decline
  answerOffer(false);
});

function showReceivedText(remoteId, content) {
  log(`[${nameOf(remoteId)}] received text (${content.length} chars)`);
  addTextCard('in', remoteId, content);
  alertIncoming(`💬 Text from ${nameOf(remoteId)}`);
}

// Text cards share the Transfers feed with file cards (same SENT/RECEIVED tags).
function addTextCard(direction, remoteId, content) {
  const li = document.createElement('li');
  li.className = 'text-card';
  li.dataset.dir = direction;
  const from = document.createElement('div');
  from.className = 't-head';
  const tag = document.createElement('span');
  tag.className = 'tag';
  tag.textContent = `${tagLabel(direction, nameOf(remoteId))} · TEXT`;
  const time = document.createElement('span');
  time.className = 't-time';
  time.textContent = timeLabel();
  from.append(tag, time);
  const body = document.createElement('div');
  body.className = 'text-body';
  body.textContent = content;
  const actions = document.createElement('div');
  actions.className = 'dialog-actions';
  const copy = document.createElement('button');
  copy.textContent = 'Copy';
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(content);
      copy.textContent = 'Copied';
    } catch {
      copy.textContent = 'Copy failed';
    }
  };
  actions.append(copy);
  if (/^https?:\/\/\S+$/i.test(content.trim())) {
    const open = document.createElement('a');
    open.className = 'button primary';
    open.href = content.trim();
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    open.textContent = 'Open link';
    actions.append(open);
  }
  li.append(from, body, actions);
  showInFeed(li);
}

/** Newest first, so the latest activity is always at the top. */
function showInFeed(li) {
  $('transfers').prepend(li);
  $('transfers-section').hidden = false;
  li.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); // phones: keep new cards on screen
}

// Remove finished cards. Received files that weren't saved are gone after
// this, so ask first; freeing them also returns their memory (useful on iPad).
$('clear-finished').onclick = () => {
  const done = [...batches.values()].filter((b) => b.li.dataset.status !== 'active');
  const unsaved = done.filter((b) => b.direction === 'in' && b.items.some((i) => i.url)).length;
  if (unsaved && !confirm(`Clear finished transfers? Received files you haven't saved will be removed from this page.`)) return;
  for (const b of done) {
    for (const item of b.items) {
      if (item.url) URL.revokeObjectURL(item.url);
      item.url = item.blob = null;
      conns.get(b.peerId)?.session.items.delete(item.key);
    }
    b.li.remove();
    batches.delete(b.key);
  }
  for (const li of $('transfers').querySelectorAll('.text-card')) li.remove();
  $('transfers-section').hidden = $('transfers').children.length === 0;
  log(`Cleared ${done.length} finished transfer(s)`);
};

// ---------------------------------------------------------------------------
// Rendering (textContent only, so names and file names can't inject HTML)
// ---------------------------------------------------------------------------

$('my-name').onclick = () => {
  const typeName = defaultName(deviceType);
  const name = prompt(`Name this device (leave empty to use "${typeName}")`, customName ?? '');
  if (name === null) return; // Cancel
  customName = name.trim().slice(0, 40) || null;
  saveCustomName(customName);
  myName = customName ?? typeName;
  shownName = myName;
  signaling.updateInfo();
  renderPeers();
};

function renderPeers() {
  $('my-name').textContent = label(shownName, deviceType);
  $('empty').hidden = nearby.length > 0;

  $('peers').replaceChildren(
    ...nearby.map((p) => {
      const li = document.createElement('li');
      li.className = 'peer';

      const info = document.createElement('div');
      const title = document.createElement('div');
      title.textContent = label(p.name, p.deviceType);
      const state = document.createElement('div');
      state.className = 'state';
      const conn = conns.get(p.id);
      state.textContent = conn?.isOpen ? 'Connected (P2P)' : conn ? 'Connecting…' : 'Ready';
      info.append(title, state);
      if (conn?.isOpen && conn.code) {
        // Same words on both screens = no one in the middle (see verify.js).
        const code = document.createElement('div');
        code.className = 'code';
        code.title = 'Check that the other device shows the same words';
        code.textContent = `🔒 ${conn.code.text}`;
        info.append(code);
      }

      const actions = document.createElement('div');
      actions.className = 'peer-actions';
      const filesBtn = document.createElement('button');
      filesBtn.className = 'primary';
      filesBtn.textContent = 'Send files';
      filesBtn.onclick = () => pickFilesFor(p.id);
      const textBtn = document.createElement('button');
      textBtn.textContent = 'Send text';
      textBtn.onclick = () => openTextDialog(p.id);
      actions.append(filesBtn, textBtn);

      // Desktop: drag files onto a device card.
      li.ondragover = (e) => {
        e.preventDefault();
        li.classList.add('drop');
      };
      li.ondragleave = () => li.classList.remove('drop');
      li.ondrop = (e) => {
        e.preventDefault();
        li.classList.remove('drop');
        sendFilesTo(p.id, [...e.dataTransfer.files]);
      };

      li.append(info, actions);
      return li;
    }),
  );
}

// Transfers are shown as one card per batch (all files from one Accept).
// Cards are created once, then updated in place at most once per animation
// frame (progress events fire for every 16 KB chunk).
const batches = new Map(); // "direction:peerId:batchId" -> { li, direction, peerId, id, items: [] }
const dirty = new Set();
let frameQueued = false;

function scheduleTransferRender(item) {
  const key = `${item.direction}:${item.peerId}:${item.id}`;
  let batch = batches.get(key);
  if (!batch) {
    batch = { key, direction: item.direction, peerId: item.peerId, id: item.id, items: [] };
    batch.li = createBatchCard(batch, {
      onCancel: (b) => conns.get(b.peerId)?.session.cancel(b.id),
      onSaveAll: saveAll,
      onRetry: retryBatch,
    });
    batches.set(key, batch);
    showInFeed(batch.li);
  }
  if (!batch.items.includes(item)) {
    batch.items.push(item);
    batch.items.sort((a, b) => a.index - b.index);
  }
  dirty.add(batch);
  if (!frameQueued) {
    frameQueued = true;
    requestAnimationFrame(flushTransfers);
  }
}

function flushTransfers() {
  frameQueued = false;
  for (const batch of dirty) updateBatchCard(batch.li, batch, nameOf(batch.peerId));
  dirty.clear();
  updateActivity([...batches.values()].flatMap((b) => b.items)); // wake lock, title %, leave warning
}

// Send a batch's failed files again, from the start (no partial resume).
// If the device slept or reloaded it comes back with a new id (new WebSocket),
// so fall back to finding it by its saved name.
function retryBatch(batch) {
  const files = batch.items.filter((i) => i.status === 'failed' && i.file).map((i) => i.file);
  const name = nameOf(batch.peerId);
  const target = nearby.find((p) => p.id === batch.peerId) ?? nearby.find((p) => p.name === name);
  if (!target) {
    alert(`${name} isn't connected right now. Open the site on it and keep its screen on, then tap Retry again.`);
    return;
  }
  batch.retried = true;
  updateBatchCard(batch.li, batch, name);
  log(`[${target.name}] retrying ${files.length} file(s)`);
  sendFilesTo(target.id, files);
}

// Save every verified file in a batch.
// iPad/iPhone: Safari handles many downloads poorly, so use the share sheet,
// which offers "Save N Images" to Photos and "Save to Files".
// Elsewhere: trigger one download per file (Chrome asks once to allow multiple downloads).
async function saveAll(batch) {
  const ready = batch.items.filter((i) => i.status === 'verified' && i.url);
  if (!ready.length) return;
  if (deviceType === 'iPad' || deviceType === 'iPhone') {
    const files = ready.map((i) => new File([i.blob], i.name, { type: i.mime }));
    if (navigator.canShare?.({ files })) {
      try {
        await navigator.share({ files });
        return;
      } catch (err) {
        if (err.name === 'AbortError') return; // user closed the share sheet
        log(`Share sheet failed (${err.message}); downloading one by one instead`);
      }
    }
  }
  for (const item of ready) {
    const a = document.createElement('a');
    a.href = item.url;
    a.download = item.name;
    document.body.append(a);
    a.click();
    a.remove();
    await new Promise((r) => setTimeout(r, 300)); // browsers drop downloads fired too close together
  }
  log(`Saved ${ready.length} file(s) from ${nameOf(batch.peerId)}`);
}

// ---------------------------------------------------------------------------
// Network X-ray panel: polls getStats() for each open connection while visible
// ---------------------------------------------------------------------------

const XRAY_POLL_MS = 500;
const XRAY_KEY = 'crossdrop-xray';
const xrayPanels = new Map(); // remoteId -> XrayPeerPanel
const latestStats = new Map(); // remoteId -> last collectStats() result
let xrayTimer = null;

function setXray(on) {
  $('xray').hidden = !on;
  $('xray-toggle').setAttribute('aria-pressed', String(on));
  try { localStorage.setItem(XRAY_KEY, on ? '1' : '0'); } catch {}
  clearInterval(xrayTimer);
  xrayTimer = on ? setInterval(pollXray, XRAY_POLL_MS) : null;
  if (on) pollXray();
}

let polling = false;
async function pollXray() {
  if (polling) return; // previous getStats() still running
  polling = true;
  try {
    await pollXrayOnce();
  } finally {
    polling = false;
  }
}

async function pollXrayOnce() {
  const open = [...conns.values()].filter((p) => p.isOpen);
  for (const [id, panel] of xrayPanels) {
    if (!open.some((p) => p.remoteId === id)) {
      panel.el.remove();
      xrayPanels.delete(id);
      latestStats.delete(id);
    }
  }
  for (const peer of open) {
    let panel = xrayPanels.get(peer.remoteId);
    if (!panel) {
      panel = new XrayPeerPanel(nameOf(peer.remoteId));
      xrayPanels.set(peer.remoteId, panel);
      $('xray-peers').append(panel.el);
    }
    const stats = await collectStats(peer).catch(() => null);
    if (!stats) continue;
    latestStats.set(peer.remoteId, stats);
    const p = nearby.find((x) => x.id === peer.remoteId);
    panel.update(stats, {
      name: p ? label(p.name, p.deviceType) : nameOf(peer.remoteId),
      code: peer.code?.text,
    });
  }
  $('xray-empty').hidden = open.length > 0;
}

// Plain-text snapshot for the report / bug reports.
$('xray-copy').onclick = async () => {
  const lines = [
    `Cross-Device Drop diagnostics · ${new Date().toISOString()}`,
    `This device: ${label(shownName, deviceType)} · ${navigator.userAgent}`,
  ];
  for (const [id, s] of latestStats) {
    const peer = conns.get(id);
    lines.push('', `== ${nameOf(id)} ==`);
    lines.push(`Path: ${describePath(s)}`);
    lines.push(`DTLS: ${s.dtls.version ?? '?'} ${s.dtls.cipher ?? ''} state=${s.dtls.state ?? '?'} role=${s.dtls.role ?? '?'}`);
    if (peer?.code) {
      lines.push(`Verification code: ${peer.code.text}`);
      lines.push(`Local DTLS fingerprint:  ${peer.code.local}`);
      lines.push(`Remote DTLS fingerprint: ${peer.code.remote}`);
    }
    lines.push(`Bytes sent/received: ${s.bytesSent} / ${s.bytesReceived}; send buffer ${s.buffered} B`);
    for (const c of s.candidates.local) lines.push(`  local  ${c.type.padEnd(5)} ${c.address}:${c.port} ${c.protocol}`);
    for (const c of s.candidates.remote) lines.push(`  remote ${c.type.padEnd(5)} ${c.address}:${c.port} ${c.protocol}`);
  }
  const text = lines.join('\n');
  try {
    await navigator.clipboard.writeText(text);
    $('xray-copy').textContent = 'Copied';
  } catch {
    $('xray-copy').textContent = 'Copy failed (see log)';
    log(text);
  }
  setTimeout(() => ($('xray-copy').textContent = 'Copy diagnostics'), 2000);
};

$('xray-toggle').onclick = () => setXray($('xray').hidden);

// "How it works" explainer (static content in index.html).
$('how-toggle').onclick = () => $('how-dialog').showModal();
$('how-dialog').addEventListener('click', (e) => {
  if (e.target === $('how-dialog')) $('how-dialog').close(); // tap outside to close
});

// Theme: Auto (follow the device) -> Light -> Dark. Lets screenshots match.
const THEMES = ['auto', 'light', 'dark'];
// Small inline icons (currentColor): half circle = auto, sun = light, moon = dark.
const THEME_ICONS = {
  auto: '<circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/>',
  light: '<circle cx="12" cy="12" r="4" fill="currentColor"/><g stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></g>',
  dark: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" fill="currentColor"/>',
};
function showTheme(theme) {
  if (theme === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  const name = theme[0].toUpperCase() + theme.slice(1);
  $('theme-toggle').innerHTML = `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${THEME_ICONS[theme]}</svg><span>${name}</span>`;
  $('theme-toggle').setAttribute('aria-label', `Theme: ${theme}`);
}
let theme = document.documentElement.dataset.theme ?? 'auto';
showTheme(theme);
$('theme-toggle').onclick = () => {
  theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
  showTheme(theme);
  try {
    localStorage.setItem('crossdrop-theme', theme);
  } catch {}
};
try {
  if (localStorage.getItem(XRAY_KEY) === '1') setXray(true);
} catch {}

renderPeers();
log(`This device: ${label(myName, deviceType)}`);
