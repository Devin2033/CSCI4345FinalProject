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

// The server closes with this code when the same browser connected again from
// another tab or the installed app (newest wins; see server/index.js).
const REPLACED_CODE = 4000;

/**
 * @param {object} opts
 * @param {() => {name: string, deviceType: string}} opts.getInfo  sent in "hello" on every (re)connect
 * @param {(id: string) => void} opts.onWelcome
 * @param {(name: string) => void} opts.onNamed  the name the server gave us (may add a number)
 * @param {(peers: Array<{id,name,deviceType}>) => void} opts.onPeers
 * @param {(from: string, data: object) => void} opts.onSignal
 * @param {(connected: boolean) => void} opts.onStatus
 * @param {() => void} opts.onReplaced  another tab/app of this browser took over
 */
export function connectSignaling({ getInfo, onWelcome, onNamed, onPeers, onSignal, onStatus, onReplaced }) {
  let ws;
  let pongTimer = null;
  let replaced = false; // true while another tab/app holds this device's spot

  function open() {
    // Same host and port as the page. wss:// when the page is HTTPS.
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const sock = new WebSocket(`${proto}://${location.host}/ws`);
    ws = sock;

    sock.onopen = () => {
      onStatus(true);
      sock.send(JSON.stringify({ type: 'hello', ...getInfo() }));
    };

    sock.onmessage = (event) => {
      if (sock !== ws) return; // a message from an old socket
      const msg = JSON.parse(event.data);
      if (msg.type === 'pong') {
        clearTimeout(pongTimer);
        pongTimer = null;
      } else if (msg.type === 'welcome') onWelcome(msg.id);
      else if (msg.type === 'named') onNamed(msg.name);
      else if (msg.type === 'peers') onPeers(msg.peers);
      else if (msg.type === 'signal') onSignal(msg.from, msg.data);
    };

    sock.onclose = (event) => {
      if (sock !== ws) return; // an old socket closing after we moved on
      clearTimeout(pongTimer);
      pongTimer = null;
      if (event.code === REPLACED_CODE) {
        replaced = true; // don't reconnect, or the two tabs would take turns kicking each other off
        onReplaced?.();
      }
      onStatus(false);
      onPeers([]);
      if (!replaced) setTimeout(open, RECONNECT_MS); // server restarted or Wi-Fi blipped: try again
    };
  }

  /** Ping the server; if no pong arrives in time, drop this socket and reconnect now. */
  function checkAlive() {
    if (replaced || ws.readyState !== WebSocket.OPEN || pongTimer) return;
    ws.send(JSON.stringify({ type: 'ping' }));
    pongTimer = setTimeout(() => {
      pongTimer = null;
      if (replaced) return;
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
    /** "Use here": take this device's spot back from the other tab/app. */
    resume() {
      if (!replaced) return;
      replaced = false;
      open();
    },
    /** Re-send hello, e.g. after renaming this device. */
    updateInfo() {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'hello', ...getInfo() }));
      }
    },
  };
}
