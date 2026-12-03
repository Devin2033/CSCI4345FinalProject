// One RTCPeerConnection + DataChannel to one remote device.
//
// Setup (all messages relayed by the signaling server):
//   1. Caller creates the DataChannel and an SDP offer -> sends it.
//   2. Callee sets the offer as its remote description, replies with an answer.
//   3. Both sides "trickle" ICE candidates (possible IP:port addresses) as they
//      are found: "host" = the device's own LAN address, "srflx" = the public
//      address the NAT gave it, learned by asking the STUN server.
//   4. ICE tests candidate pairs and picks a working path. DTLS encrypts it.
//   5. The DataChannel opens: SCTP over DTLS over UDP, reliable and ordered.
// After step 5 the server is out of the loop; data goes device to device.

// STUN only matters when peers are behind different NATs. On one Wi-Fi the
// "host" candidates are enough.
const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];

export class Peer {
  /**
   * @param {string} remoteId
   * @param {(data: object) => void} sendSignal  sends to this remote via the server
   * @param {object} handlers  { onOpen, onMessage, onClose, onLog }
   */
  constructor(remoteId, sendSignal, { onOpen, onMessage, onClose, onLog }) {
    this.remoteId = remoteId;
    this.sendSignal = sendSignal;
    this.onOpen = onOpen;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.log = onLog;
    this.channel = null;
    this.closed = false;
    // Candidates can arrive before the offer/answer has been applied, and
    // addIceCandidate fails without a remote description. Queue them until then.
    this.pendingCandidates = [];

    const pc = (this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS }));

    pc.onicecandidate = (e) => {
      if (!e.candidate) return; // null = gathering finished
      this.log(`local candidate: ${describeCandidate(e.candidate.candidate)}`);
      this.sendSignal({ type: 'candidate', candidate: e.candidate.toJSON() });
    };

    pc.oniceconnectionstatechange = () => this.log(`ICE state: ${pc.iceConnectionState}`);

    pc.onconnectionstatechange = () => {
      this.log(`connection state: ${pc.connectionState}`);
      if (pc.connectionState === 'failed') {
        this.log("Couldn't connect directly. This Wi-Fi may block device-to-device traffic (client isolation), or a firewall is dropping UDP.");
        this.close();
      }
    };

    // Callee side: the caller's DataChannel shows up here.
    pc.ondatachannel = (e) => this.#setupChannel(e.channel);
  }

  /** Caller side: create the DataChannel and send the offer. */
  async start() {
    // Default options = reliable + ordered (SCTP retransmits lost packets).
    this.#setupChannel(this.pc.createDataChannel('drop'));
    await this.pc.setLocalDescription(await this.pc.createOffer());
    this.log('sent offer');
    this.sendSignal({ type: 'offer', sdp: this.pc.localDescription.sdp });
  }

  /** Handle an offer/answer/candidate relayed from the remote device. */
  async handleSignal(data) {
    const pc = this.pc;
    if (data.type === 'offer') {
      this.log('got offer');
      await pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
      await this.#flushCandidates();
      await pc.setLocalDescription(await pc.createAnswer());
      this.log('sent answer');
      this.sendSignal({ type: 'answer', sdp: pc.localDescription.sdp });
    } else if (data.type === 'answer') {
      this.log('got answer');
      await pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
      await this.#flushCandidates();
    } else if (data.type === 'candidate') {
      this.log(`remote candidate: ${describeCandidate(data.candidate.candidate)}`);
      if (pc.remoteDescription) await pc.addIceCandidate(data.candidate);
      else this.pendingCandidates.push(data.candidate);
    }
  }

  get isOpen() {
    return this.channel?.readyState === 'open';
  }

  send(message) {
    this.channel.send(message);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.channel?.close();
    this.pc.close();
    this.onClose?.();
  }

  /**
   * Which path ICE picked, from getStats(). host-host = direct on the LAN;
   * srflx = through NAT (public address learned from STUN).
   */
  async selectedPath() {
    const stats = await this.pc.getStats();
    let pair;
    stats.forEach((s) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId);
    });
    // Firefox has no transport stats; fall back to the nominated succeeded pair.
    if (!pair) stats.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
    if (!pair) return null;
    const local = stats.get(pair.localCandidateId);
    const remote = stats.get(pair.remoteCandidateId);
    // Browsers may hide local IPs for privacy (mDNS ".local" names or blank).
    const fmt = (c) => `${c.candidateType} ${c.address || c.ip || '(hidden)'}:${c.port}/${c.protocol}`;
    const direct = local.candidateType === 'host' && remote.candidateType === 'host';
    return {
      local: fmt(local),
      remote: fmt(remote),
      label: direct ? 'Direct LAN' : 'Through NAT',
      rttMs: pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null,
    };
  }

  #setupChannel(channel) {
    this.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.onopen = () => {
      this.log('DataChannel open');
      this.onOpen?.();
    };
    channel.onmessage = (e) => this.onMessage?.(e.data);
    channel.onclose = () => {
      this.log('DataChannel closed');
      this.close();
    };
  }

  async #flushCandidates() {
    const queued = this.pendingCandidates;
    this.pendingCandidates = [];
    for (const c of queued) {
      // A stale candidate (e.g. from a collided offer) is rejected; skip it.
      await this.pc.addIceCandidate(c).catch((err) => this.log(`skipped candidate: ${err.message}`));
    }
  }
}

// "candidate:1 1 udp 2122260223 192.168.1.20 54321 typ host ..." -> "host 192.168.1.20:54321 udp"
function describeCandidate(line) {
  const parts = line.split(' ');
  const typ = parts[parts.indexOf('typ') + 1];
  return `${typ} ${parts[4]}:${parts[5]} ${parts[2]}`;
}
