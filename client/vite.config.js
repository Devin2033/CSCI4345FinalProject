import { defineConfig } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';

export default defineConfig({
  // Self-signed HTTPS in dev: phones and iPads need a secure context for
  // WebRTC-related APIs, camera, and clipboard. Accept the warning once per device.
  plugins: [basicSsl()],
  server: {
    host: true, // bind 0.0.0.0 so other devices on the Wi-Fi can open https://<PC IP>:5173
    proxy: {
      // Forward the WebSocket to the Node signaling server, so devices only
      // need one URL. The server sees every dev client as 127.0.0.1 (one group).
      '/ws': { target: 'ws://127.0.0.1:3000', ws: true },
    },
  },
});
