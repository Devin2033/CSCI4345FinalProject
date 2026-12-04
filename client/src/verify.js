// Verification codes: detect a man-in-the-middle on the signaling path.
//
// DTLS encrypts the DataChannel with a Diffie-Hellman style key exchange, and
// each side proves its identity with a certificate whose fingerprint is
// carried in the SDP ("a=fingerprint:sha-256 AB:CD:..."). But the SDP travels
// through the signaling server. A malicious server could swap in its OWN
// fingerprints and sit in the middle of two separate DTLS connections; both
// devices would happily encrypt... to the attacker. That's Diffie-Hellman's
// classic loophole: it agrees on a key, but not on WHO you agreed it with
// (Nov 3 lecture, SSH keys).
//
// Fix: both devices hash the two fingerprints they actually see and show the
// result as short words. Without an attacker, both see the same pair and show
// the same code. With one, A sees (A, attacker1) and B sees (attacker2, B), so
// the codes differ. Comparing codes out loud is the "check the host-key
// fingerprint" step from SSH, done by humans over a channel the server can't touch.
//
// What it costs: a human has to actually compare. And 32 bits is short; a
// well-resourced attacker who can generate many certificates during the
// handshake could try to grind a matching code. Real protocols (Bluetooth
// pairing, ZRTP) add a commitment step to stop that. Good enough here, and
// listed as future work in the report.

// 256 short, distinct words: each one encodes one byte of the hash.
const WORDS = `
acorn actor alarm album alley amber anchor angel ankle apple apron arrow
atlas attic autumn badge bagel baker bamboo banana banjo barrel basket
beach beacon beard beaver berry bicycle bishop blanket blossom boat bonfire
border bottle boulder branch bread breeze brick bridge broom bucket
bundle butter button cabin cactus camel camera candle canoe canyon
carpet carrot castle cello chalk cherry chess chimney circle citrus clay cliff
clock cloud clover comet compass copper coral cotton cougar crayon
cricket crystal cup curtain daisy desert diamond dolphin donkey dragon drum
eagle earth easel elbow ember engine falcon feather fern fiddle field flame
flute forest fossil fountain fox galaxy garden garlic gecko geyser ginger
glacier globe goose granite grape gravel guitar hammer harbor harp hazel
helmet heron hill honey horizon hornet iceberg igloo island ivory jacket
jaguar jasmine jelly jungle kayak kettle kitten koala ladder lagoon lantern
lemon lily lion lizard llama lobster magnet mango maple marble meadow melon
meteor mint mirror mitten monkey moose moss mountain muffin mushroom
needle nest noodle oak oasis ocean olive onion orbit orchid otter owl paddle
palm panda paper parrot peach peanut pebble pelican pencil pepper piano
pickle pigeon pillow pine pirate planet plum pocket pony puzzle quartz quill
rabbit radar rainbow raven reef ribbon river robin rocket saddle salmon
sandal scarf seal shadow shell silver sketch sled snail spider sponge squid
stamp star stone sugar summit swan tablet teapot tiger timber toast tomato
torch tower tulip tundra turtle valley velvet violin volcano wagon
walnut whale whistle willow window wizard wolf yarn zebra zipper
`.trim().split(/\s+/);

if (WORDS.length !== 256) console.warn(`verify.js: word list has ${WORDS.length} words, expected 256`);

/** "a=fingerprint:sha-256 AB:CD:..." -> "AB:CD:..." (uppercase), or null. */
export function fingerprintFromSdp(sdp) {
  const m = /^a=fingerprint:sha-256\s+([0-9A-Fa-f:]+)/m.exec(sdp || '');
  return m ? m[1].toUpperCase() : null;
}

/**
 * Same code on both devices: sort the two fingerprints (so order doesn't
 * matter), SHA-256 them, and turn the first 4 bytes into 4 words.
 * Returns { words: [..4], text: "tiger · maple · river · stone", local, remote } or null.
 */
export async function verificationCode(pc) {
  const local = fingerprintFromSdp(pc.localDescription?.sdp);
  const remote = fingerprintFromSdp(pc.remoteDescription?.sdp);
  if (!local || !remote) return null;
  const input = new TextEncoder().encode([local, remote].sort().join('|'));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  const words = [...hash.slice(0, 4)].map((b) => WORDS[b % WORDS.length]);
  return { words, text: words.join(' · '), local, remote };
}
