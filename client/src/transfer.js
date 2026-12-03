// Transfer protocol on top of one DataChannel per device pair.
//
// Control messages are JSON strings; file data is binary 16 KB chunks.
//   text       {content}                                one-off text or link
//   offer      {id, files: [{name, size, mime}]}        sender asks to send a batch
//   accept     {id}  /  decline {id}                    receiver's answer (one prompt per batch)
//   file-start {id, index, name, size, mime, sha256}    then the file's binary chunks
//   file-end   {id, index}
//   done       {id, index, ok}                          receiver's SHA-256 result
//   cancel     {id}                                     either side, any time
//
// The channel is reliable and ordered (SCTP retransmits lost packets), so the
// chunks arrive complete and in order; we don't need our own sequence numbers
// or ACKs. SHA-256 is an end-to-end check on top: it proves the reassembled
// file matches the original, like a checksum but at the application layer.
// Files in a batch go one after another on the same channel.

export const CHUNK_SIZE = 16 * 1024; // safe message size across Chrome and Safari
export const HIGH_WATER = 1024 * 1024; // pause sending when 1 MB is waiting in the buffer
export const LOW_WATER = 256 * 1024; // resume when it drains below 256 KB

const FINAL = new Set(['verified', 'failed', 'declined', 'cancelled']);

export function isFinal(item) {
  return FINAL.has(item.status);
}

export async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function newId() {
  return Math.random().toString(36).slice(2, 10);
}

// FLOW CONTROL (Oct 20 lecture): the sender must not outrun the network.
// dc.send() never blocks; it queues data in the browser, and bufferedAmount
// tells us how much is still waiting. Above the high-water mark we stop and
// wait for the "bufferedamountlow" event, so memory stays bounded and SCTP's
// congestion control sets the actual pace on the wire.
function waitForDrain(dc) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      dc.removeEventListener('bufferedamountlow', onLow);
      dc.removeEventListener('close', onClose);
    };
    const onLow = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); reject(new Error('connection closed')); };
    dc.addEventListener('bufferedamountlow', onLow);
    dc.addEventListener('close', onClose);
  });
}

/**
 * All transfers with one remote device.
 * Items are plain objects the UI renders:
 *   { key, id, index, peerId, direction: 'in'|'out', name, size, mime,
 *     status, bytes, speed, startedAt, sha256, url, error }
 * status: queued -> waiting -> hashing -> sending/receiving -> checking -> verified
 *         (or failed / declined / cancelled)
 */
export class TransferSession {
  constructor(peer, { onOffer, onText, onItem, log }) {
    this.peer = peer;
    this.onOffer = onOffer;
    this.onText = onText;
    this.onItem = onItem;
    this.log = log;
    this.items = new Map(); // "id/index" -> item
    this.waitingForAnswer = new Map(); // batch id -> resolve('accept' | 'decline' | 'cancel' | 'closed')
    this.accepted = new Set(); // incoming batch ids we said yes to
    this.cancelled = new Set();
    this.incoming = null; // the file currently being received
    this.queue = Promise.resolve(); // outgoing batches run one at a time
  }

  // ---- sending -------------------------------------------------------------

  sendText(content) {
    this.#send({ type: 'text', content });
  }

  sendFiles(files) {
    const id = newId();
    const metas = files.map((f) => ({ name: f.name, size: f.size, mime: f.type || 'application/octet-stream' }));
    const items = metas.map((m, index) => this.#addItem({ id, index, direction: 'out', ...m, status: 'queued' }));
    this.queue = this.queue
      .then(() => this.#sendBatch(id, files, metas, items))
      .catch((err) => {
        this.log(`send failed: ${err.message}`);
        for (const item of items) if (!isFinal(item)) this.#update(item, { status: 'failed', error: err.message });
      });
    return id;
  }

  async #sendBatch(id, files, metas, items) {
    if (this.cancelled.has(id)) return;
    const answer = new Promise((resolve) => this.waitingForAnswer.set(id, resolve));
    for (const item of items) this.#update(item, { status: 'waiting' });
    this.#send({ type: 'offer', id, files: metas });

    const reply = await answer;
    if (reply !== 'accept') {
      const status = reply === 'decline' ? 'declined' : reply === 'closed' ? 'failed' : 'cancelled';
      const error = reply === 'closed' ? 'connection lost' : null;
      for (const item of items) if (!isFinal(item)) this.#update(item, { status, error });
      return;
    }
    for (let i = 0; i < files.length && !this.cancelled.has(id); i++) {
      await this.#sendFile(files[i], items[i]);
    }
  }

  async #sendFile(file, item) {
    const { id, index } = item;
    this.#update(item, { status: 'hashing' });
    // Whole file in memory: simple, and lets us hash before sending. The cost
    // is a size limit set by browser memory (a streaming hash would fix it).
    const buf = await file.arrayBuffer();
    const sha256 = await sha256Hex(buf);
    if (this.cancelled.has(id)) return;

    const dc = this.peer.channel;
    dc.bufferedAmountLowThreshold = LOW_WATER;
    this.#send({ type: 'file-start', id, index, name: item.name, size: item.size, mime: item.mime, sha256 });
    this.#update(item, { status: 'sending', sha256, bytes: 0, startedAt: performance.now() });

    let offset = 0;
    while (offset < buf.byteLength) {
      if (this.cancelled.has(id)) return;
      if (dc.readyState !== 'open') throw new Error('connection closed');
      if (dc.bufferedAmount > HIGH_WATER) {
        await waitForDrain(dc); // flow control: pause until the buffer drains
        continue;
      }
      const chunk = buf.slice(offset, offset + CHUNK_SIZE);
      dc.send(chunk);
      offset += chunk.byteLength;
      // Bytes actually handed to the network = queued so far minus what's still buffered.
      this.#progress(item, Math.max(0, offset - dc.bufferedAmount));
    }
    this.#send({ type: 'file-end', id, index });
    this.#update(item, { status: 'checking' }); // until the receiver reports its hash result
  }

  // ---- receiving -----------------------------------------------------------

  accept(id, files) {
    this.accepted.add(id);
    files.forEach((m, index) => this.#addItem({ id, index, direction: 'in', ...m, status: 'queued' }));
    this.#send({ type: 'accept', id });
  }

  decline(id) {
    this.#send({ type: 'decline', id });
  }

  handleMessage(data) {
    if (typeof data !== 'string') {
      this.#onChunk(data);
      return;
    }
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    switch (msg.type) {
      case 'text':
        this.onText(String(msg.content ?? ''));
        break;
      case 'offer':
        if (!Array.isArray(msg.files) || !msg.files.length) return;
        this.onOffer({
          id: msg.id,
          files: msg.files.map((f) => ({ name: String(f.name), size: Number(f.size) || 0, mime: String(f.mime || '') })),
        });
        break;
      case 'accept':
      case 'decline':
        this.waitingForAnswer.get(msg.id)?.(msg.type);
        this.waitingForAnswer.delete(msg.id);
        break;
      case 'file-start': {
        if (!this.accepted.has(msg.id) || this.cancelled.has(msg.id)) return;
        const item = this.items.get(`${msg.id}/${msg.index}`);
        if (!item) return;
        this.incoming = { item, sha256: msg.sha256, chunks: [], received: 0 };
        this.#update(item, { status: 'receiving', bytes: 0, startedAt: performance.now() });
        break;
      }
      case 'file-end':
        if (this.incoming && this.incoming.item.id === msg.id && this.incoming.item.index === msg.index) {
          this.#finishIncoming(this.incoming);
        }
        break;
      case 'done': {
        const item = this.items.get(`${msg.id}/${msg.index}`);
        if (!item || isFinal(item)) return;
        if (msg.ok) this.#update(item, { status: 'verified', bytes: item.size });
        else this.#update(item, { status: 'failed', error: 'receiver reported SHA-256 mismatch' });
        break;
      }
      case 'cancel':
        this.#markCancelled(msg.id, 'cancelled by the other device');
        break;
    }
  }

  #onChunk(chunk) {
    const inc = this.incoming;
    if (!inc) return; // leftover chunks of a cancelled file
    inc.chunks.push(chunk);
    inc.received += chunk.byteLength;
    this.#progress(inc.item, inc.received);
  }

  async #finishIncoming(inc) {
    this.incoming = null;
    const { item } = inc;
    this.#update(item, { status: 'checking', bytes: inc.received });
    try {
      const blob = new Blob(inc.chunks, { type: item.mime });
      inc.chunks = null;
      let ok = blob.size === item.size;
      let error = ok ? null : `size mismatch (${blob.size} of ${item.size} bytes)`;
      let hash = '';
      if (ok) {
        hash = await sha256Hex(await blob.arrayBuffer());
        ok = hash === inc.sha256;
        if (!ok) error = 'SHA-256 mismatch: file was corrupted';
      }
      this.#send({ type: 'done', id: item.id, index: item.index, ok });
      if (ok) this.#update(item, { status: 'verified', sha256: hash, blob, url: URL.createObjectURL(blob) });
      else this.#update(item, { status: 'failed', error });
    } catch (err) {
      this.#send({ type: 'done', id: item.id, index: item.index, ok: false });
      this.#update(item, { status: 'failed', error: err.message });
    }
  }

  // ---- cancel / teardown ---------------------------------------------------

  cancel(id) {
    if (this.cancelled.has(id)) return;
    this.#send({ type: 'cancel', id });
    this.#markCancelled(id, null);
  }

  /** The connection closed: anything unfinished has failed. */
  closed() {
    for (const resolve of this.waitingForAnswer.values()) resolve('closed');
    this.waitingForAnswer.clear();
    this.incoming = null;
    for (const item of this.items.values()) {
      if (!isFinal(item)) this.#update(item, { status: 'failed', error: 'connection lost' });
    }
  }

  #markCancelled(id, error) {
    this.cancelled.add(id);
    this.waitingForAnswer.get(id)?.('cancel');
    this.waitingForAnswer.delete(id);
    if (this.incoming?.item.id === id) this.incoming = null;
    for (const item of this.items.values()) {
      if (item.id === id && !isFinal(item)) this.#update(item, { status: 'cancelled', error });
    }
  }

  // ---- helpers -------------------------------------------------------------

  #send(msg) {
    if (this.peer.isOpen) this.peer.send(JSON.stringify(msg));
  }

  #addItem(fields) {
    const item = { key: `${fields.id}/${fields.index}`, peerId: this.peer.remoteId, bytes: 0, speed: 0, ...fields };
    this.items.set(item.key, item);
    this.onItem(item);
    return item;
  }

  #update(item, patch) {
    Object.assign(item, patch);
    this.onItem(item);
  }

  #progress(item, bytes) {
    item.bytes = bytes;
    const seconds = (performance.now() - item.startedAt) / 1000;
    item.speed = seconds > 0.2 ? bytes / seconds : 0; // average bytes per second
    this.onItem(item);
  }
}
