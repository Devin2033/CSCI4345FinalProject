// Wiring + UI state: discover nearby devices, connect on demand, send and
// receive text and files.

import { connectSignaling } from './signaling.js';
import { Peer } from './peer.js';
import { TransferSession } from './transfer.js';
import { detectDeviceType, loadDeviceName, saveDeviceName } from './names.js';
import { createBatchCard, updateBatchCard, formatBytes } from './ui/transfers.js';

const CONNECT_TIMEOUT_MS = 20_000;

const deviceType = detectDeviceType();
let myName = loadDeviceName();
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

function nameOf(id) {
  const p = nearby.find((x) => x.id === id);
  if (p) knownNames.set(id, p.name);
  return knownNames.get(id) ?? id;
}

// ---------------------------------------------------------------------------
// Signaling
// ---------------------------------------------------------------------------

const signaling = connectSignaling({
  getInfo: () => ({ name: myName, deviceType }),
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
    if (!connected) log('Signaling server disconnected, retrying…');
  },
});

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
      const path = await peer.selectedPath().catch(() => null);
      if (path) {
        log(`[${nameOf(remoteId)}] path: ${path.label}  local ${path.local} <-> remote ${path.remote}` +
          (path.rttMs != null ? `  RTT ${path.rttMs} ms` : ''));
      }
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
  showNextOffer();
}

function showNextOffer() {
  const dialog = $('offer-dialog');
  if (dialog.open || !offerQueue.length) return;
  const { remoteId, offer } = offerQueue[0];
  const total = offer.files.reduce((sum, f) => sum + f.size, 0);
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
  const li = document.createElement('li');
  li.className = 'text-card';
  const from = document.createElement('div');
  from.className = 'state';
  from.textContent = `From ${nameOf(remoteId)} · ${new Date().toLocaleTimeString()}`;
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
  $('texts').prepend(li);
  $('texts-section').hidden = false;
}

// ---------------------------------------------------------------------------
// Rendering (textContent only, so names and file names can't inject HTML)
// ---------------------------------------------------------------------------

$('my-name').onclick = () => {
  const name = prompt('Name this device', myName)?.trim();
  if (!name) return;
  myName = name.slice(0, 40);
  saveDeviceName(myName);
  signaling.updateInfo();
  renderPeers();
};

function renderPeers() {
  $('my-name').textContent = `${myName} · ${deviceType}`;
  $('empty').hidden = nearby.length > 0;

  $('peers').replaceChildren(
    ...nearby.map((p) => {
      const li = document.createElement('li');
      li.className = 'peer';

      const info = document.createElement('div');
      const title = document.createElement('div');
      title.textContent = `${p.name} · ${p.deviceType}`;
      const state = document.createElement('div');
      state.className = 'state';
      const conn = conns.get(p.id);
      state.textContent = conn?.isOpen ? 'Connected (P2P)' : conn ? 'Connecting…' : 'Ready';
      info.append(title, state);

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
    });
    batches.set(key, batch);
    $('transfers').append(batch.li);
    $('transfers-section').hidden = false;
    batch.li.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); // phones: keep new cards on screen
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

renderPeers();
log(`This device: ${myName} · ${deviceType}`);
