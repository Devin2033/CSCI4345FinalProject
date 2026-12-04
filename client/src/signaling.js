// WebSocket connection to the signaling server.
//
// NAT blocks inbound connections to devices on a home network, so each device
// connects OUT to the server (rendezvous), the same idea as an SSH reverse
// tunnel. The server then relays WebRTC setup messages between devices.

const RECONNECT_MS = 2000;

// Heartbeat. After an iPad or phone sleeps, the OS kills its connections, but
// Safari can keep reporting the WebSocket as open with no close event (a
// half-open connection: one side thinks it's up, the other has dropped it).
// The server has already removed us, so other devices can't see us. When the
// page becomes visible again (and every so often), send a ping; no pong in
// time means the connection is dead, so reconnect.
const HEARTBEAT_MS = 25000;
const PONG_TIMEOUT_MS = 5000;

/**
 * @param {object} opts
 * @param {() => {name: string, deviceType: string}} opts.getInfo  sent in "hello" on every (re)connect
 * @param {(id: string) => void} opts.onWelcome
 * @param {(name: string) => void} opts.onNamed  the name the server gave us (may add a number)
 * @param {(peers: Array<{id,name,deviceType}>) => void} opts.onPeers
 * @param {(from: string, data: object) => void} opts.onSignal
 * @param {(connected: boolean) => void} opts.onStatus
 */
export function connectSignaling({ getInfo, onWelcome, onNamed, onPeers, onSignal, onStatus }) {
  let ws;
  let pongTimer = null;

  function open() {
    // Same host and port as the page. wss:// when the page is HTTPS.
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws`);

    ws.onopen = () => {
      onStatus(true);
      ws.send(JSON.stringify({ type: 'hello', ...getInfo() }));
    };

    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === 'pong') {
        clearTimeout(pongTimer);
        pongTimer = null;
      } else if (msg.type === 'welcome') onWelcome(msg.id);
      else if (msg.type === 'named') onNamed(msg.name);
      else if (msg.type === 'peers') onPeers(msg.peers);
      else if (msg.type === 'signal') onSignal(msg.from, msg.data);
    };

    ws.onclose = () => {
      clearTimeout(pongTimer);
      pongTimer = null;
      onStatus(false);
      onPeers([]);
      setTimeout(open, RECONNECT_MS); // server restarted or Wi-Fi blipped: try again
    };
  }

  /** Ping the server; if no pong arrives in time, drop this socket and reconnect now. */
  function checkAlive() {
    if (ws.readyState !== WebSocket.OPEN || pongTimer) return;
    ws.send(JSON.stringify({ type: 'ping' }));
    pongTimer = setTimeout(() => {
      pongTimer = null;
      const dead = ws;
      dead.onclose = dead.onmessage = null; // a dead socket may never fire close
      try { dead.close(); } catch {}
      onStatus(false);
      onPeers([]);
      open();
    }, PONG_TIMEOUT_MS);
  }

  open();
  setInterval(checkAlive, HEARTBEAT_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkAlive(); // woke up / tab shown
  });
  window.addEventListener('pageshow', checkAlive); // restored from Safari's back/forward cache
  window.addEventListener('online', checkAlive); // network came back

  return {
    /** Send an offer/answer/candidate to one peer, relayed by the server. */
    sendSignal(to, data) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'signal', to, data }));
      }
    },
    /** Re-send hello, e.g. after renaming this device. */
    updateInfo() {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'hello', ...getInfo() }));
      }
    },
  };
}
