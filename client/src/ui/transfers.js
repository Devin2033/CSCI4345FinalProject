// Rendering for transfers: one card per batch (one Accept), updated in place.
// A batch card has an overall progress bar, a one-line status, Save / Save all,
// a thumbnail grid for photos, and a collapsible per-file list.

import { isFinal } from '../transfer.js';

// Decimal units (1 MB = 1,000,000 bytes), matching what iPadOS, macOS and
// Android show for file sizes and the MB/s speed. (Windows uses 1024s.)
export function formatBytes(n) {
  if (n < 1000) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let i = -1;
  do {
    n /= 1000;
    i++;
  } while (n >= 1000 && i < units.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

/** "SENT → iPad" / "RECEIVED ← Android": who sent what, at a glance. */
export function tagLabel(direction, peerName) {
  return direction === 'out' ? `SENT → ${peerName}` : `RECEIVED ← ${peerName}`;
}

export function timeLabel(date = new Date()) {
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function formatDuration(seconds) {
  if (!isFinite(seconds) || seconds < 0) return '';
  if (seconds < 60) return `${Math.ceil(seconds)} s`;
  return `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`;
}

const ACTIVE = new Set(['hashing', 'sending', 'receiving', 'checking']);

/** Status of one file (used in the per-file list). */
function fileStatus(item) {
  switch (item.status) {
    case 'queued': return 'Queued';
    case 'waiting': return 'Waiting';
    case 'hashing': return 'Computing SHA-256…';
    case 'sending':
    case 'receiving': return `${item.size ? Math.floor((item.bytes / item.size) * 100) : 100}%`;
    case 'checking': return 'Checking SHA-256…';
    case 'verified': return '✓ Verified';
    case 'failed': return `✗ ${item.error || 'Failed'}`;
    case 'declined': return 'Declined';
    case 'cancelled': return 'Cancelled';
    default: return item.status;
  }
}

/** One-line status for the whole batch. */
function batchStatus(batch, peerName) {
  const { items, direction } = batch;
  const n = items.length;
  const count = (s) => items.filter((i) => i.status === s).length;
  const verified = count('verified');

  if (items.every(isFinal)) {
    if (verified === n) return n === 1 ? '✓ Verified (SHA-256)' : `✓ All ${n} verified (SHA-256)`;
    if (count('declined') === n) return `Declined by ${peerName}`;
    if (count('cancelled') === n) {
      const why = items[0].error;
      return why ? `Cancelled (${why.replace('sender', peerName)})` : 'Cancelled';
    }
    const parts = [];
    if (verified) parts.push(`${verified} verified`);
    if (count('failed')) {
      const err = items.find((i) => i.status === 'failed').error;
      parts.push(`${count('failed')} failed${n === 1 && err ? `: ${err}` : ''}`);
    }
    if (count('cancelled')) parts.push(`${count('cancelled')} cancelled`);
    return parts.join(' · ');
  }
  if (items.some((i) => i.status === 'waiting')) return `Waiting for ${peerName} to accept…`;

  const current = items.find((i) => ACTIVE.has(i.status));
  if (!current) return 'Queued';
  const position = n > 1 ? ` ${current.index + 1} of ${n}` : '';
  if (current.status === 'hashing') return `Computing SHA-256${position ? ` for${position}` : ''}…`;
  if (current.status === 'checking' && !items.some((i) => i.status === 'sending' || i.status === 'receiving')) {
    return direction === 'out' ? `Sent. Waiting for ${peerName} to check SHA-256…` : 'Checking SHA-256…';
  }
  const verb = direction === 'out' ? 'Sending' : 'Receiving';
  const { done, total } = totals(batch);
  const pct = total ? Math.floor((done / total) * 100) : 100;
  if (!current.speed) return `${verb}${position} · ${pct}%`;
  const eta = (total - done) / current.speed;
  return `${verb}${position} · ${pct}% · ${(current.speed / 1e6).toFixed(1)} MB/s · ${formatDuration(eta)} left`;
}

function totals(batch) {
  let done = 0;
  let total = 0;
  for (const i of batch.items) {
    total += i.size;
    done += i.status === 'verified' ? i.size : i.bytes;
  }
  return { done, total };
}

/**
 * Build the card for a batch once.
 * handlers: { onCancel(batch), onSaveAll(batch), onRetry(batch) }
 */
export function createBatchCard(batch, { onCancel, onSaveAll, onRetry }) {
  const li = document.createElement('li');
  li.className = 'transfer';
  li.dataset.dir = batch.direction;
  li.innerHTML = `
    <div class="t-head">
      <span class="tag"></span>
      <span class="t-time"></span>
    </div>
    <div class="t-top">
      <span class="t-name"></span>
      <span class="t-size"></span>
    </div>
    <progress></progress>
    <div class="t-bottom">
      <span class="t-status"></span>
      <span class="t-actions">
        <a class="t-save button primary" hidden>Save</a>
        <button class="t-save-all primary" type="button" hidden>Save all</button>
        <button class="t-retry primary" type="button" hidden>Retry</button>
        <button class="t-cancel" type="button">Cancel</button>
      </span>
    </div>
    <div class="t-thumbs"></div>
    <details class="t-files" hidden>
      <summary></summary>
      <ul class="t-file-list"></ul>
    </details>`;
  li.querySelector('.t-time').textContent = timeLabel();
  li.querySelector('.t-cancel').onclick = () => onCancel(batch);
  li.querySelector('.t-save-all').onclick = () => onSaveAll(batch);
  li.querySelector('.t-retry').onclick = () => onRetry(batch);
  return li;
}

/** Refresh a batch card from its items (called up to once per frame). */
export function updateBatchCard(li, batch, peerName) {
  const { items, direction } = batch;
  const n = items.length;
  const { done, total } = totals(batch);
  const verified = items.filter((i) => i.status === 'verified' && i.url);

  li.querySelector('.tag').textContent = tagLabel(direction, peerName);
  li.querySelector('.t-name').textContent = n === 1 ? items[0].name : `${n} files`;
  li.querySelector('.t-size').textContent = formatBytes(total);

  const bar = li.querySelector('progress');
  bar.max = total || 1;
  bar.value = total ? done : items.every((i) => i.status === 'verified') ? 1 : 0;

  const status = li.querySelector('.t-status');
  status.textContent = batchStatus(batch, peerName);
  status.title = n === 1 && items[0].sha256 ? `SHA-256 ${items[0].sha256}` : '';
  const allFinal = items.every(isFinal);
  li.dataset.status = !allFinal ? 'active'
    : items.every((i) => i.status === 'verified') ? 'verified'
    : items.some((i) => i.status === 'failed') ? 'failed' : 'stopped';

  li.querySelector('.t-cancel').hidden = allFinal;

  // Retry (sender only): send the failed files again from the start, e.g.
  // after the other device slept and the connection dropped.
  const retry = li.querySelector('.t-retry');
  const failed = items.filter((i) => i.status === 'failed' && i.file).length;
  retry.hidden = !(direction === 'out' && allFinal && failed && !batch.retried);
  retry.textContent = failed > 1 && failed < n ? `Retry ${failed} failed` : 'Retry';

  // Save (one file) or Save all (batch). Only verified files can be saved.
  const save = li.querySelector('.t-save');
  const saveAll = li.querySelector('.t-save-all');
  if (n === 1 && verified.length && save.hidden) {
    save.href = verified[0].url;
    save.download = verified[0].name;
    save.hidden = false;
  }
  if (n > 1) {
    saveAll.hidden = !verified.length;
    saveAll.textContent = verified.length === n ? 'Save all' : `Save ${verified.length} verified`;
  }

  // Thumbnails for received photos; tap one to save just that photo.
  const thumbs = li.querySelector('.t-thumbs');
  for (const item of verified) {
    if (!item.mime.startsWith('image/') || thumbs.querySelector(`[data-key="${item.key}"]`)) continue;
    const a = document.createElement('a');
    a.dataset.key = item.key;
    a.href = item.url;
    a.download = item.name;
    a.title = `Save ${item.name}`;
    const img = document.createElement('img');
    img.alt = item.name;
    img.onerror = () => a.remove(); // formats this browser can't show (e.g. HEIC on Windows)
    img.src = item.url;
    a.append(img);
    // Keep thumbnails in file order.
    const next = [...thumbs.children].find((c) => Number(c.dataset.key.split('/')[1]) > item.index);
    thumbs.insertBefore(a, next ?? null);
  }

  // Per-file list, collapsed by default (only for batches).
  const files = li.querySelector('.t-files');
  if (n > 1) {
    files.hidden = false;
    files.querySelector('summary').textContent = `Show ${n} files`;
    if (files.open) renderFileList(files.querySelector('.t-file-list'), items);
    else files.ontoggle = () => files.open && renderFileList(files.querySelector('.t-file-list'), items);
  }
}

function renderFileList(ul, items) {
  ul.replaceChildren(
    ...items.map((item) => {
      const row = document.createElement('li');
      const name = document.createElement('span');
      name.className = 't-file-name';
      name.textContent = item.name;
      const meta = document.createElement('span');
      meta.className = 'state';
      meta.textContent = `${formatBytes(item.size)} · ${fileStatus(item)}`;
      row.append(name, meta);
      if (item.url) {
        const a = document.createElement('a');
        a.href = item.url;
        a.download = item.name;
        a.textContent = 'Save';
        row.append(a);
      }
      return row;
    }),
  );
}
