// Network X-ray: what the connection is actually doing, from pc.getStats().
//
// - ICE candidates: every address (IP:port) each side offered.
//     host  = the device's own address on the LAN (DHCP-assigned private IP,
//             or a random "*.local" mDNS name that hides it for privacy)
//     srflx = "server reflexive": the public IP:port the NAT mapped us to,
//             learned by asking the STUN server
//     prflx = "peer reflexive": an address discovered during connectivity checks
//     relay = traffic through a TURN server (we don't run one)
// - The selected candidate pair: the path ICE actually chose.
// - RTT of that path, bytes sent/received (-> throughput), DTLS details.
// - The DataChannel's send buffer (what our flow control watches).

/** Summarize one candidate stat. */
function candidate(c) {
  return {
    type: c.candidateType,
    address: c.address || c.ip || '(hidden)',
    port: c.port,
    protocol: c.protocol,
    network: c.networkType || null,
  };
}

/**
 * "Direct LAN" when neither side went through the NAT's public mapping or a
 * relay (host/prflx on both ends). Any srflx = the path crosses a NAT.
 */
function pathLabel(local, remote) {
  if (!local || !remote) return 'Not connected';
  const types = [local.candidateType, remote.candidateType];
  if (types.includes('relay')) return 'Relayed (TURN)';
  if (types.includes('srflx')) return 'Through NAT';
  return 'Direct LAN';
}

export async function collectStats(peer) {
  const stats = await peer.pc.getStats();
  let transport = null;
  let pair = null;
  const locals = [];
  const remotes = [];
  stats.forEach((s) => {
    if (s.type === 'transport') transport = s;
    else if (s.type === 'local-candidate') locals.push(s);
    else if (s.type === 'remote-candidate') remotes.push(s);
  });
  if (transport?.selectedCandidatePairId) pair = stats.get(transport.selectedCandidatePairId);
  // Firefox has no transport stats: fall back to the nominated, succeeded pair.
  if (!pair) stats.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });

  const lc = pair ? stats.get(pair.localCandidateId) : null;
  const rc = pair ? stats.get(pair.remoteCandidateId) : null;
  return {
    time: performance.now(),
    path: pathLabel(lc, rc),
    local: lc ? candidate(lc) : null,
    remote: rc ? candidate(rc) : null,
    rttMs: pair?.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null,
    bytesSent: pair?.bytesSent ?? 0,
    bytesReceived: pair?.bytesReceived ?? 0,
    candidates: {
      local: locals.map(candidate),
      remote: remotes.map(candidate),
    },
    dtls: {
      state: transport?.dtlsState ?? null,
      version: transport?.tlsVersion ?? null, // hex code, e.g. "FEFD" = DTLS 1.2
      cipher: transport?.dtlsCipher ?? null,
      role: transport?.dtlsRole ?? null,
    },
    buffered: peer.channel?.bufferedAmount ?? 0,
  };
}

/** One-line text for the log: "Direct LAN  host a:1/udp <-> host b:2/udp  RTT 3 ms" */
export function describePath(s) {
  const fmt = (c) => `${c.type} ${c.address}:${c.port}/${c.protocol}`;
  if (!s.local || !s.remote) return s.path;
  return `${s.path}  local ${fmt(s.local)} <-> remote ${fmt(s.remote)}` + (s.rttMs != null ? `  RTT ${s.rttMs} ms` : '');
}

export function dtlsVersionName(hex) {
  return { FEFD: 'DTLS 1.2', FEFC: 'DTLS 1.3' }[String(hex).toUpperCase()] ?? (hex ? `0x${hex}` : '?');
}
