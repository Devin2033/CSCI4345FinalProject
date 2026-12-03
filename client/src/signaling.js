// WebSocket connection to the signaling server.
//
// NAT blocks inbound connections to devices on a home network, so each device
// connects OUT to the server (rendezvous), the same idea as an SSH reverse
// tunnel. The server then relays WebRTC setup messages between devices.

const RECONNECT_MS = 2000;

/**
 * @param {object} opts
 * @param {() => {name: string, deviceType: string}} opts.getInfo  sent in "hello" on every (re)connect
 * @param {(id: string) => void} opts.onWelcome
 * @param {(peers: Array<{id,name,deviceType}>) => void} opts.onPeers
 * @param {(from: string, data: object) => void} opts.onSignal
 * @param {(connected: boolean) => void} opts.onStatus
 */
export function connectSignaling({ getInfo, onWelcome, onPeers, onSignal, onStatus }) {
  let ws;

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
      if (msg.type === 'welcome') onWelcome(msg.id);
      else if (msg.type === 'peers') onPeers(msg.peers);
      else if (msg.type === 'signal') onSignal(msg.from, msg.data);
    };

    ws.onclose = () => {
      onStatus(false);
      onPeers([]);
      setTimeout(open, RECONNECT_MS); // server restarted or Wi-Fi blipped: try again
    };
  }

  open();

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
