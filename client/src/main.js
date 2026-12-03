// Wiring + UI state. M1: discover nearby devices and say "hello" over a
// WebRTC DataChannel.

import { connectSignaling } from './signaling.js';
import { Peer } from './peer.js';
import { detectDeviceType, loadDeviceName, saveDeviceName } from './names.js';

const deviceType = detectDeviceType();
let myName = loadDeviceName();
let myId = null;
let nearby = []; // [{ id, name, deviceType }] from the server
const conns = new Map(); // remoteId -> Peer
const helloQueue = new Set(); // remoteIds to greet as soon as their channel opens

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// Log panel (also mirrored to the console for chrome://webrtc-internals sessions)
// ---------------------------------------------------------------------------

function log(message) {
  const line = `${new Date().toLocaleTimeString()}  ${message}`;
  console.log(line);
  const el = $('log');
  el.textContent += line + '\n';
  el.scrollTop = el.scrollHeight;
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
    // Drop connections to devices that left.
    for (const [id, peer] of conns) {
      if (!list.some((p) => p.id === id)) peer.close();
    }
    render();
  },
  onSignal: handleSignal,
  onStatus(connected) {
    const dot = $('status');
    dot.className = 'dot ' + (connected ? 'on' : 'off');
    dot.title = `Signaling server: ${connected ? 'connected' : 'disconnected, retrying'}`;
    if (!connected) log('Signaling server disconnected, retrying…');
  },
});

const knownNames = new Map(); // id -> name, kept after a device leaves so late log lines stay readable

function nameOf(id) {
  const p = nearby.find((x) => x.id === id);
  if (p) knownNames.set(id, p.name);
  return knownNames.get(id) ?? id;
}

function createPeer(remoteId) {
  const peer = new Peer(remoteId, (data) => signaling.sendSignal(remoteId, data), {
    onLog: (m) => log(`[${nameOf(remoteId)}] ${m}`),
    async onOpen() {
      render();
      if (helloQueue.delete(remoteId)) sayHello(peer);
      const path = await peer.selectedPath().catch(() => null);
      if (path) {
        log(`[${nameOf(remoteId)}] path: ${path.label}  local ${path.local} <-> remote ${path.remote}` +
          (path.rttMs != null ? `  RTT ${path.rttMs} ms` : ''));
      }
    },
    onMessage(data) {
      if (typeof data !== 'string') return; // binary chunks come in M2
      const msg = JSON.parse(data);
      if (msg.type === 'text') log(`[${nameOf(remoteId)}] says: "${msg.content}"`);
    },
    onClose() {
      if (conns.get(remoteId) === peer) conns.delete(remoteId);
      render();
    },
  });
  conns.set(remoteId, peer);
  return peer;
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
    // Any existing connection is replaced by the new negotiation.
    peer?.close();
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
// Actions
// ---------------------------------------------------------------------------

function sayHello(peer) {
  const content = `hello from ${myName} (${deviceType})`;
  peer.send(JSON.stringify({ type: 'text', content }));
  log(`[${nameOf(peer.remoteId)}] sent: "${content}"`);
}

function onHelloClick(remoteId) {
  const peer = conns.get(remoteId);
  if (peer?.isOpen) {
    sayHello(peer);
    return;
  }
  helloQueue.add(remoteId);
  if (!peer) {
    createPeer(remoteId).start().catch((err) => log(`[${nameOf(remoteId)}] error: ${err.message}`));
    render();
  }
}

$('my-name').onclick = () => {
  const name = prompt('Name this device', myName)?.trim();
  if (!name) return;
  myName = name.slice(0, 40);
  saveDeviceName(myName);
  signaling.updateInfo();
  render();
};

// ---------------------------------------------------------------------------
// Rendering (textContent only, so a device name can't inject HTML)
// ---------------------------------------------------------------------------

function render() {
  $('my-name').textContent = `${myName} · ${deviceType}`;
  $('empty').hidden = nearby.length > 0;

  const ul = $('peers');
  ul.replaceChildren(
    ...nearby.map((p) => {
      const li = document.createElement('li');
      const info = document.createElement('div');
      const title = document.createElement('div');
      title.textContent = `${p.name} · ${p.deviceType}`;
      const state = document.createElement('div');
      state.className = 'state';
      const conn = conns.get(p.id);
      state.textContent = conn?.isOpen ? 'Connected (P2P)' : conn ? 'Connecting…' : 'Not connected';
      info.append(title, state);

      const btn = document.createElement('button');
      btn.textContent = 'Say hello';
      btn.onclick = () => onHelloClick(p.id);
      li.append(info, btn);
      return li;
    }),
  );
}

render();
log(`This device: ${myName} · ${deviceType}`);
