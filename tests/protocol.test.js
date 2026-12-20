const test = require('node:test');
const assert = require('node:assert/strict');
const PCT = require('../shared/pct.js');

const SAMPLE_SDP = [
  'v=0',
  'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'a=extmap-allow-mixed',
  'a=msid-semantic: WMS',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:abcd',
  'a=ice-pwd:abcdefghijklmnopqrstuvwx',
  'a=ice-options:trickle',
  'a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00',
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=max-message-size:262144',
  'a=candidate:1 1 udp 2130706431 192.168.1.10 54321 typ host',
  'a=candidate:2 1 udp 1694498815 203.0.113.5 54321 typ srflx raddr 192.168.1.10 rport 54321',
  'a=end-of-candidates',
  'a=ssrc:1234 cname:xyz',
  ''
].join('\r\n');

test('minimizeSdp conserve les lignes essentielles et retire le superflu', () => {
  const out = PCT.minimizeSdp(SAMPLE_SDP);
  assert.match(out, /a=ice-ufrag:abcd/);
  assert.match(out, /a=ice-pwd:abcdefghijklmnopqrstuvwx/);
  assert.match(out, /a=fingerprint:sha-256/);
  assert.match(out, /a=setup:actpass/);
  assert.match(out, /a=mid:0/);
  assert.match(out, /a=sctp-port:5000/);
  assert.match(out, /a=candidate:1 1 udp/);
  assert.match(out, /a=candidate:2 1 udp/);
  assert.match(out, /m=application 9 UDP\/DTLS\/SCTP webrtc-datachannel/);
  assert.doesNotMatch(out, /trickle/);
  assert.doesNotMatch(out, /ssrc/);
  assert.doesNotMatch(out, /extmap-allow-mixed/);
  assert.doesNotMatch(out, /msid-semantic/);
  assert.doesNotMatch(out, /a=group/);
});

test('packSignal/unpackSignal : aller-retour offre et réponse', async () => {
  for (const type of ['offer', 'answer']) {
    const code = await PCT.packSignal({ type, sdp: SAMPLE_SDP });
    assert.match(code, /^PCT1[ZR]\.[A-Za-z0-9_-]+$/);
    const decoded = await PCT.unpackSignal(code);
    assert.equal(decoded.type, type);
    assert.equal(decoded.sdp, PCT.minimizeSdp(SAMPLE_SDP));
  }
});

test('packSignal produit un code compact (compression)', async () => {
  const code = await PCT.packSignal({ type: 'offer', sdp: SAMPLE_SDP });
  assert.ok(code.length < SAMPLE_SDP.length, 'le code doit être plus court que le SDP brut');
});

test('unpackSignal tolère les espaces et sauts de ligne', async () => {
  const code = await PCT.packSignal({ type: 'offer', sdp: SAMPLE_SDP });
  const spaced = code.slice(0, 20) + '\n  ' + code.slice(20);
  const decoded = await PCT.unpackSignal(spaced);
  assert.equal(decoded.type, 'offer');
});

test('unpackSignal rejette les codes invalides', async () => {
  await assert.rejects(() => PCT.unpackSignal('bonjour'), /format PCT1/);
  await assert.rejects(() => PCT.unpackSignal('PCT1R.!!!'), /format PCT1/);
  const notJson = 'PCT1R.' + PCT.bytesToB64url(new TextEncoder().encode('pas du json'));
  await assert.rejects(() => PCT.unpackSignal(notJson), /illisible/);
  const wrongType = 'PCT1R.' + PCT.bytesToB64url(new TextEncoder().encode('{"t":"x","sdp":"v=0"}'));
  await assert.rejects(() => PCT.unpackSignal(wrongType), /inattendu/);
});

test('packSignal refuse un type inconnu', async () => {
  await assert.rejects(() => PCT.packSignal({ type: 'x', sdp: 'v=0' }), /invalide/);
});

test('sha256Hex : vecteur connu et Blob', async () => {
  assert.equal(
    await PCT.sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  );
  const blob = new Blob(['abc']);
  assert.equal(
    await PCT.sha256Hex(blob),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  );
});

test('base64url : aller-retour binaire', () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
  const encoded = PCT.bytesToB64url(bytes);
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(Array.from(PCT.b64urlToBytes(encoded)), Array.from(bytes));
});

test('splitChunks découpe correctement', () => {
  const buffer = new Uint8Array(40000).buffer;
  const chunks = PCT.splitChunks(buffer, 16384);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].byteLength, 16384);
  assert.equal(chunks[1].byteLength, 16384);
  assert.equal(chunks[2].byteLength, 40000 - 2 * 16384);
  const reassembled = new Uint8Array(40000);
  let offset = 0;
  for (const chunk of chunks) {
    reassembled.set(new Uint8Array(chunk), offset);
    offset += chunk.byteLength;
  }
  assert.equal(offset, 40000);
  assert.deepEqual(Array.from(reassembled), Array.from(new Uint8Array(buffer)));
});

test('mimeFor : types courants et défaut', () => {
  assert.equal(PCT.mimeFor('index.html'), 'text/html; charset=utf-8');
  assert.equal(PCT.mimeFor('covers/01.webp'), 'image/webp');
  assert.equal(PCT.mimeFor('data.JSON'), 'application/json; charset=utf-8');
  assert.equal(PCT.mimeFor('fichier.bin'), 'application/octet-stream');
});

test('isValidPath : refuse les chemins dangereux', () => {
  assert.equal(PCT.isValidPath('index.html'), true);
  assert.equal(PCT.isValidPath('covers/01.png'), true);
  assert.equal(PCT.isValidPath('../secret'), false);
  assert.equal(PCT.isValidPath('/absolu'), false);
  assert.equal(PCT.isValidPath('a/../../b'), false);
  assert.equal(PCT.isValidPath('a//b'), false);
  assert.equal(PCT.isValidPath('__manifest.json'), false);
  assert.equal(PCT.isValidPath(''), false);
});

test('appFileUrl : joint la base et le chemin', () => {
  assert.equal(
    PCT.appFileUrl('https://exemple.test/receiver/', 'index.html'),
    'https://exemple.test/receiver/app/index.html'
  );
  assert.equal(
    PCT.appFileUrl('https://exemple.test/receiver/', 'covers/01.png'),
    'https://exemple.test/receiver/app/covers/01.png'
  );
});

test('buildManifest/validateManifest : manifeste valide', () => {
  const h = 'a'.repeat(64);
  const manifest = PCT.buildManifest(
    [{ path: 'index.html', size: 123, hash: h }],
    { app: 'collection', version: '2026-12-20', mode: 'merge' }
  );
  assert.equal(manifest.v, 'pct/1');
  assert.equal(manifest.mode, 'merge');
  assert.equal(manifest.seq, 0);
  assert.equal(manifest.total, 123);
  assert.equal(PCT.validateManifest(manifest), manifest);
  const sequenced = PCT.buildManifest(
    [{ path: 'index.html', size: 123, hash: h }],
    { app: 'collection', version: 'v2', mode: 'merge', seq: 7 }
  );
  assert.equal(sequenced.seq, 7);
});

test('validateManifest : rejette les manifestes invalides', () => {
  const h = 'a'.repeat(64);
  const base = { v: 'pct/1', mode: 'merge', seq: 0, files: [{ p: 'index.html', size: 1, h }] };
  assert.throws(() => PCT.validateManifest({ ...base, v: 'pct/2' }), /protocole/);
  assert.throws(() => PCT.validateManifest({ ...base, mode: 'x' }), /mode/);
  assert.throws(() => PCT.validateManifest({ ...base, seq: -1 }), /séquence/);
  assert.throws(() => PCT.validateManifest({ ...base, seq: '1' }), /séquence/);
  assert.throws(() => PCT.validateManifest({ ...base, seq: undefined }), /séquence/);
  assert.throws(() => PCT.validateManifest({ ...base, files: [] }), /aucun fichier/);
  assert.throws(
    () => PCT.validateManifest({ ...base, files: [{ p: '../x', size: 1, h }] }),
    /chemin/
  );
  assert.throws(
    () => PCT.validateManifest({ ...base, files: [{ p: 'a', size: 1, h: 'xyz' }] }),
    /empreinte/
  );
  assert.throws(
    () => PCT.validateManifest({
      ...base,
      files: [{ p: 'a', size: 1, h }, { p: 'a', size: 2, h }]
    }),
    /doublon/
  );
});
