# Sources

Running list for the report's citations (IEEE style).

## Standards

- M. Petit-Huguenin et al., "Session Traversal Utilities for NAT (STUN)," RFC 8489, Feb. 2020. Used for STUN / srflx candidates.
- A. Keranen, C. Holmberg, and J. Rosenberg, "Interactive Connectivity Establishment (ICE)," RFC 8445, Jul. 2018. Used for candidate gathering and path selection.
- R. Jesup, S. Loreto, and M. Tüxen, "WebRTC Data Channels," RFC 8831, Jan. 2021. Used for the DataChannel (SCTP over DTLS over UDP).
- I. Fette and A. Melnikov, "The WebSocket Protocol," RFC 6455, Dec. 2011. Used for the signaling connection.

## Documentation

- MDN Web Docs, "WebRTC API," https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API. Used for RTCPeerConnection, trickle ICE, DataChannel, and getStats.
- MDN Web Docs, "Perfect negotiation," https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Perfect_negotiation. Used for the polite/impolite idea behind the offer-collision ("glare") handling in `main.js`.
- MDN Web Docs, "RTCDataChannel: bufferedAmountLowThreshold," https://developer.mozilla.org/en-US/docs/Web/API/RTCDataChannel/bufferedAmountLowThreshold. Used for flow control in `transfer.js`.
- MDN Web Docs, "SubtleCrypto: digest()," https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto/digest. Used for the SHA-256 integrity check.
- Render, "Deploy a Node Express app" / Blueprint spec, https://render.com/docs/blueprint-spec. Used for `render.yaml`.
- MDN Web Docs, "RTCPeerConnection: getStats()," https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/getStats. Used for the X-ray panel (`xray.js`).
- W3C, "Identifiers for WebRTC's Statistics API," https://www.w3.org/TR/webrtc-stats/. Candidate-pair, transport, and candidate stats fields.
- E. Rescorla, "WebRTC Security Architecture," RFC 8827, Jan. 2021. DTLS fingerprints in SDP and the signaling-server MITM risk behind the verification codes.
- ws (Node.js WebSocket library), https://github.com/websockets/ws. Used for the signaling server and ping/pong keepalive.
- MDN Web Docs, "Screen Wake Lock API," https://developer.mozilla.org/en-US/docs/Web/API/Screen_Wake_Lock_API. Used to keep the screen on during transfers (`ui/activity.js`).
- MDN Web Docs, "Web application manifest," https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest. Used to make the site installable (`client/public/manifest.webmanifest`).
- Vite, https://vite.dev. Used for the dev server, HTTPS dev certificate (`@vitejs/plugin-basic-ssl`), WebSocket proxy, and build.

## Course

- J. F. Kurose and K. W. Ross, *Computer Networking: A Top-Down Approach*. Pearson. (Add edition.)
- CSCI 4345 lectures: NAT (Nov 10), SSH reverse tunneling (Nov 12), P2P (Sep 24). Used for rendezvous / NAT framing in the signaling server.

## Prior art (cited, no code used)

- Snapdrop, https://github.com/RobinLinus/snapdrop
- PairDrop, https://github.com/schlagmichdoch/PairDrop
