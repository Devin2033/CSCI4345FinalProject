// X-ray panel for one connected device: path badge, details, live throughput
// chart (hand-drawn SVG), send-buffer gauge, and the ICE candidate table.

import { HIGH_WATER, LOW_WATER } from '../transfer.js';
import { dtlsVersionName } from '../xray.js';
import { formatBytes } from './transfers.js';

const HISTORY = 120; // samples kept (60 s at one sample per 500 ms)
const H = 140; // chart height in CSS pixels; width follows the container
const PAD = { left: 34, right: 8, top: 8, bottom: 18 };
const SVG_NS = 'http://www.w3.org/2000/svg';

const svgEl = (tag, attrs = {}) => {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};

const mbps = (bytesPerSec) => bytesPerSec / 1e6;
const fmtRate = (bps) => `${mbps(bps).toFixed(mbps(bps) < 10 ? 2 : 1)} MB/s`;

// Round an axis max up to 1, 2, or 5 x 10^n so tick labels stay readable.
function niceMax(v) {
  if (v <= 0.05) return 0.05;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 5, 10].map((m) => m * p).find((m) => m >= v);
}

export class XrayPeerPanel {
  constructor(name) {
    this.samples = []; // { t, sent, recv } in bytes/sec
    this.last = null; // previous raw stats, for deltas
    this.hover = null; // sample index under the pointer

    const el = (this.el = document.createElement('div'));
    el.className = 'xray-peer';
    el.innerHTML = `
      <div class="xray-head">
        <strong class="xray-name"></strong>
        <span class="badge"></span>
      </div>
      <dl class="xray-grid">
        <dt>Selected path</dt><dd class="x-path"></dd>
        <dt>Round-trip time</dt><dd class="x-rtt"></dd>
        <dt>Encryption</dt><dd class="x-dtls"></dd>
        <dt>Verification code</dt><dd class="x-code"></dd>
      </dl>
      <div class="xray-chart">
        <div class="chart-title">Throughput, MB/s (last 60 s)</div>
        <div class="legend">
          <span><i class="sw s1"></i>Sent <b class="x-sent"></b></span>
          <span><i class="sw s2"></i>Received <b class="x-recv"></b></span>
        </div>
        <div class="chart-wrap">
          <svg height="${H}" role="img" aria-label="Throughput over the last 60 seconds"></svg>
          <div class="chart-tip" hidden></div>
        </div>
      </div>
      <div class="gauge">
        <div class="gauge-label">Send buffer (flow control): <b class="x-buf"></b></div>
        <div class="gauge-track">
          <div class="gauge-fill"></div>
          <div class="gauge-mark low" title="Resume below ${LOW_WATER / 1024} KB"></div>
        </div>
        <div class="gauge-scale"><span>0</span><span>resume ${LOW_WATER / 1024} KB</span><span>pause ${HIGH_WATER / 1024 ** 2} MB</span></div>
      </div>
      <details class="x-cands">
        <summary></summary>
        <table>
          <thead><tr><th>Side</th><th>Type</th><th>Address</th><th>Port</th><th>Proto</th></tr></thead>
          <tbody></tbody>
        </table>
      </details>`;
    this.q = (sel) => el.querySelector(sel);
    this.q('.xray-name').textContent = name;
    this.q('.gauge-mark.low').style.left = `${(LOW_WATER / HIGH_WATER) * 100}%`;
    this.#setupHover();
  }

  /** Feed one stats snapshot (from collectStats) and redraw. */
  update(s, { name, code }) {
    if (this.last) {
      const dt = (s.time - this.last.time) / 1000;
      if (dt > 0) {
        this.samples.push({
          t: s.time,
          sent: Math.max(0, (s.bytesSent - this.last.bytesSent) / dt),
          recv: Math.max(0, (s.bytesReceived - this.last.bytesReceived) / dt),
        });
        if (this.samples.length > HISTORY) this.samples.shift();
      }
    }
    this.last = s;
    this.stats = s;

    this.q('.xray-name').textContent = name;
    const badge = this.q('.badge');
    badge.textContent = s.path;
    badge.dataset.path = s.path;

    const fmt = (c) => `${c.type} ${c.address}:${c.port} ${c.protocol}`;
    this.q('.x-path').textContent = s.local && s.remote ? `${fmt(s.local)}  ↔  ${fmt(s.remote)}` : '—';
    this.q('.x-rtt').textContent = s.rttMs != null ? `${s.rttMs} ms` : '—';
    this.q('.x-dtls').textContent = s.dtls.state
      ? `${dtlsVersionName(s.dtls.version)} · ${s.dtls.cipher || 'cipher hidden'} · ${s.dtls.state}`
      : '—';
    this.q('.x-code').textContent = code || '—';

    const latest = this.samples.at(-1) ?? { sent: 0, recv: 0 };
    this.q('.x-sent').textContent = fmtRate(latest.sent);
    this.q('.x-recv').textContent = fmtRate(latest.recv);

    const pct = Math.min(100, (s.buffered / HIGH_WATER) * 100);
    this.q('.gauge-fill').style.width = `${pct}%`;
    this.q('.x-buf').textContent = `${formatBytes(s.buffered)}${s.buffered > HIGH_WATER ? ' (paused)' : ''}`;

    const rows = [
      ...s.candidates.local.map((c) => ['local', c]),
      ...s.candidates.remote.map((c) => ['remote', c]),
    ];
    this.q('.x-cands summary').textContent = `ICE candidates (${rows.length})`;
    const sel = (side, c) => {
      const chosen = side === 'local' ? s.local : s.remote;
      return chosen && chosen.address === c.address && chosen.port === c.port;
    };
    this.q('.x-cands tbody').replaceChildren(
      ...rows.map(([side, c]) => {
        const tr = document.createElement('tr');
        if (sel(side, c)) tr.className = 'selected';
        for (const v of [side, c.type, c.address, c.port, c.protocol]) {
          const td = document.createElement('td');
          td.textContent = v;
          tr.append(td);
        }
        return tr;
      }),
    );

    this.#drawChart();
  }

  #drawChart() {
    const svg = this.q('svg');
    // Draw in real pixels so text stays the same size at any width.
    const W = svg.clientWidth || 320;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const data = this.samples;
    const peak = Math.max(0, ...data.map((d) => Math.max(d.sent, d.recv)));
    const max = niceMax(mbps(peak));
    const iw = W - PAD.left - PAD.right;
    const ih = H - PAD.top - PAD.bottom;
    // x: newest sample at the right edge, HISTORY slots across.
    const x = (i) => PAD.left + iw - ((data.length - 1 - i) / (HISTORY - 1)) * iw;
    const y = (bps) => PAD.top + ih - (mbps(bps) / max) * ih;

    const nodes = [];
    for (const f of [0, 0.5, 1]) {
      const gy = PAD.top + ih - f * ih;
      nodes.push(svgEl('line', { x1: PAD.left, x2: W - PAD.right, y1: gy, y2: gy, class: f === 0 ? 'axis' : 'grid' }));
      const label = svgEl('text', { x: PAD.left - 4, y: gy + 3, class: 'tick', 'text-anchor': 'end' });
      label.textContent = (max * f).toFixed(max < 1 ? 2 : max < 10 ? 1 : 0);
      nodes.push(label);
    }
    const xl = svgEl('text', { x: PAD.left, y: H - 4, class: 'tick' });
    xl.textContent = '60 s ago';
    const xr = svgEl('text', { x: W - PAD.right, y: H - 4, class: 'tick', 'text-anchor': 'end' });
    xr.textContent = 'now';
    nodes.push(xl, xr);

    if (data.length > 1) {
      for (const [key, cls] of [['recv', 's2'], ['sent', 's1']]) {
        const pts = data.map((d, i) => `${x(i).toFixed(1)},${y(d[key]).toFixed(1)}`).join(' ');
        nodes.push(svgEl('polyline', { points: pts, class: `line ${cls}` }));
      }
    }

    // Hover crosshair + tooltip
    const tip = this.q('.chart-tip');
    if (this.hover != null && data[this.hover]) {
      const d = data[this.hover];
      const hx = x(this.hover);
      nodes.push(svgEl('line', { x1: hx, x2: hx, y1: PAD.top, y2: PAD.top + ih, class: 'crosshair' }));
      for (const [key, cls] of [['sent', 's1'], ['recv', 's2']]) {
        nodes.push(svgEl('circle', { cx: hx, cy: y(d[key]), r: 3.5, class: `dot ${cls}` }));
      }
      const ago = Math.round((data.at(-1).t - d.t) / 1000);
      tip.textContent = `${ago ? `${ago} s ago` : 'now'} · Sent ${fmtRate(d.sent)} · Received ${fmtRate(d.recv)}`;
      tip.hidden = false;
      tip.style.left = `${Math.min(70, Math.max(0, (hx / W) * 100 - 15))}%`;
    } else {
      tip.hidden = true;
    }
    svg.replaceChildren(...nodes);
  }

  #setupHover() {
    const svg = this.q('svg');
    svg.addEventListener('pointermove', (e) => {
      const r = svg.getBoundingClientRect();
      const vx = e.clientX - r.left;
      const iw = r.width - PAD.left - PAD.right;
      const n = this.samples.length;
      if (!n) return;
      const fromRight = Math.round(((PAD.left + iw - vx) / iw) * (HISTORY - 1));
      this.hover = Math.max(0, Math.min(n - 1, n - 1 - fromRight));
      this.#drawChart();
    });
    svg.addEventListener('pointerleave', () => {
      this.hover = null;
      this.#drawChart();
    });
  }
}
