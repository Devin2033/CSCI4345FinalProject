# Cross-Device Drop

Final project for CSCI 4345 Computer Networks.

A browser app for sending files and text between Windows, macOS, Android, and iPad on the same Wi-Fi. No install, no account, no cloud upload.

**Live demo:** https://crossdrop-gwjb.onrender.com (first load may take up to a minute). Open it on two devices on the same Wi-Fi.

## How it works

A small Node.js WebSocket server introduces devices on the same network and relays connection setup messages. The browsers then connect directly with WebRTC, so data goes device to device (SCTP over DTLS over UDP), never through the server. Each received file is checked with SHA-256.

## Class concepts

- **Client–server and peer-to-peer.** WebSockets handle discovery and signaling. WebRTC carries files and text between peers.
- **IP addressing and NAT.** Discovery groups devices by shared public IPv4 address or IPv6 subnet. ICE tests available paths, and STUN helps discover public-facing addresses.
- **Reliable transport over UDP.** The DataChannel uses SCTP over DTLS over UDP for reliable, ordered, encrypted delivery.
- **Chunking and flow control.** Files are sent in 16 KB chunks. The sender pauses when its buffer fills and resumes as the buffer drains.
- **Integrity and packet analysis.** SHA-256 checks the received file. Wireshark shows the connection setup and encrypted traffic between devices.

## Run it

Requires Node.js 20+.

```sh
npm run setup        # install dependencies
npm run dev:server   # terminal 1: signaling server (port 3000)
npm run dev:client   # terminal 2: website at https://localhost:5173
```

On other devices on the same Wi-Fi, open `https://<this computer's IP>:5173` and accept the self-signed certificate warning. If a device can't load the page, allow Node.js through the firewall on private networks.

Production: `npm run build`, then `npm start` (serves the site and signaling on `PORT`).

## Code

- `server/index.js`: signaling server (groups devices by public IP, relays messages)
- `client/src/peer.js`: WebRTC connection and DataChannel
- `client/src/transfer.js`: file and text transfer: 16 KB chunks, flow control, SHA-256 check
- `client/src/signaling.js`: WebSocket client
- `client/src/main.js`: UI and wiring
