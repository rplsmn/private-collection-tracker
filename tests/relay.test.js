const test = require('node:test');
const assert = require('node:assert/strict');
const PCT = require('../shared/pct.js');
const PCTRelay = require('../shared/pct-relay.js');

class FakeCache {
  constructor() {
    this.map = new Map();
  }
  keyOf(key) {
    return typeof key === 'string' ? key : key.url;
  }
  async match(key) {
    const res = this.map.get(this.keyOf(key));
    return res ? res.clone() : undefined;
  }
  async put(key, response) {
    this.map.set(this.keyOf(key), response);
  }
  async delete(key) {
    return this.map.delete(this.keyOf(key));
  }
  async keys() {
    return Array.from(this.map.keys()).map(u => new Request(u));
  }
}

function fakeCaches() {
  const stores = new Map();
  return {
    open: async name => {
      if (!stores.has(name)) stores.set(name, new FakeCache());
      return stores.get(name);
    },
    delete: async name => stores.delete(name),
    stores
  };
}

function fakeFetch(rows) {
  return async url => {
    const row = rows[url];
    if (!row) return new Response('not found', { status: 404 });
    return typeof row === 'function' ? row() : row.clone();
  };
}

function bytes(text) {
  return new TextEncoder().encode(text).buffer;
}

async function makeEntries(files) {
  const entries = [];
  for (const [path, content] of Object.entries(files)) {
    const b = bytes(content);
    entries.push({ path, size: b.byteLength, hash: await PCT.sha256Hex(b) });
  }
  return entries;
}

async function makeManifest(files, seq, version) {
  return PCT.buildManifest(await makeEntries(files), {
    app: 'collection', version: version || ('v' + seq), mode: 'merge', seq
  });
}

async function makeRelayBlob(key, manifest, files) {
    const payload = await PCTRelay.buildUpdatePayload(manifest, files);
    const cipher = await PCTRelay.encryptPayload(payload, key);
    const latest = await PCTRelay.buildLatest(manifest, cipher);
    return { cipher, latest };
}

async function makeDevice(key, seq, manifest, files) {
  const caches = fakeCaches();
  const scope = 'https://ex.test/receiver/';
  const live = await caches.open(PCT.CACHE_LIVE);
  for (const [path, content] of Object.entries(files)) {
    await live.put(PCT.appFileUrl(scope, path), new Response(content));
  }
  const meta = await caches.open(PCT.META_CACHE);
  await meta.put(PCT.appFileUrl(scope, PCT.MANIFEST_PATH), new Response(JSON.stringify(manifest)));
  await meta.put(PCT.appFileUrl(scope, PCT.CONFIG_PATH), new Response(JSON.stringify({
    v: 1, relay: 'https://relay.test/', key, seq, lastCheck: null, lastError: null
  })));
  return { caches, scope };
}

async function cachedText(caches, scope, path) {
  const live = await caches.open(PCT.CACHE_LIVE);
  const res = await live.match(PCT.appFileUrl(scope, path));
  return res ? await res.text() : null;
}

test('generateFamilyKey : 32 octets base64url, deux clés différentes', () => {
  const a = PCTRelay.generateFamilyKey();
  const b = PCTRelay.generateFamilyKey();
  assert.equal(PCT.b64urlToBytes(a).length, 32);
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
});

test('encryptPayload/decryptPayload : aller-retour et refus mauvaise clé', async () => {
  const key = PCTRelay.generateFamilyKey();
  const other = PCTRelay.generateFamilyKey();
  const obj = { hello: 'world', n: 42 };
  const cipher = await PCTRelay.encryptPayload(obj, key);
  assert.deepEqual(await PCTRelay.decryptPayload(cipher, key), obj);
  await assert.rejects(() => PCTRelay.decryptPayload(cipher, other), /Déchiffrement/);
  const tampered = new Uint8Array(cipher.slice(0));
  tampered[tampered.length - 1] ^= 0xff;
  await assert.rejects(() => PCTRelay.decryptPayload(tampered.buffer, key), /Déchiffrement/);
});

test('buildUpdatePayload/verifyUpdatePayload : aller-retour et détection altération', async () => {
  const manifest = await makeManifest({ 'index.html': 'contenu v1' }, 1);
  const payload = await PCTRelay.buildUpdatePayload(manifest, [
    { p: 'index.html', bytes: bytes('contenu v1') }
  ]);
  const { manifest: m, files } = await PCTRelay.verifyUpdatePayload(payload);
  assert.equal(m.seq, 1);
  assert.equal(files.length, 1);
  assert.equal(new TextDecoder().decode(files[0].bytes), 'contenu v1');

  const tampered = JSON.parse(JSON.stringify(payload));
  tampered.files[0].data = PCT.bytesToB64url(new Uint8Array(bytes('autre contenu')));
  await assert.rejects(() => PCTRelay.verifyUpdatePayload(tampered), /empreinte incorrecte/);

  const orphan = JSON.parse(JSON.stringify(payload));
  orphan.files[0].p = 'inconnu.html';
  await assert.rejects(() => PCTRelay.verifyUpdatePayload(orphan), /chemin invalide|absent du manifeste/);

  await assert.rejects(() => PCTRelay.verifyUpdatePayload({ v: 'autre' }), /invalide/);
});

test('diffManifests : nouveau, inchangé, modifié', async () => {
  const prev = await makeManifest({ 'a.txt': 'aaa', 'b.txt': 'bbb' }, 1);
  const entries = await makeEntries({ 'a.txt': 'aaa', 'b.txt': 'CHANGED', 'c.txt': 'ccc' });
  const diff = PCTRelay.diffManifests(prev, entries);
  assert.deepEqual(diff.map(e => e.path).sort(), ['b.txt', 'c.txt']);
  assert.equal(PCTRelay.diffManifests(null, entries).length, 3);
});

test('buildLatest/parseLatest : aller-retour et validations', async () => {
  const manifest = await makeManifest({ 'index.html': 'x' }, 3);
  const cipher = await PCTRelay.encryptPayload({ v: 'pct-payload/1' }, PCTRelay.generateFamilyKey());
  const latest = await PCTRelay.buildLatest(manifest, cipher);
  assert.equal(latest.file, 'update-seq3.bin');
  assert.equal(latest.size, cipher.byteLength);
  assert.deepEqual(PCTRelay.parseLatest(JSON.parse(JSON.stringify(latest))), latest);
  assert.deepEqual(PCTRelay.parseLatest({ v: 'pct-relay/1', seq: 0 }), { v: 'pct-relay/1', seq: 0 });
  assert.throws(() => PCTRelay.parseLatest({ v: 'pct-relay/1', seq: -1 }), /invalide/);
  assert.throws(() => PCTRelay.parseLatest({ v: 'pct-relay/1', seq: 2 }), /fichier invalide/);
  assert.throws(() => PCTRelay.parseLatest({
    v: 'pct-relay/1', seq: 2, file: '../evil.bin', sha256: 'a'.repeat(64), size: 10
  }), /fichier invalide/);
});

test('checkForUpdate : device à jour ne télécharge rien', async () => {
  const key = PCTRelay.generateFamilyKey();
  const manifest = await makeManifest({ 'index.html': 'v1' }, 0);
  const device = await makeDevice(key, 0, manifest, { 'index.html': 'v1' });
  let fetched = [];
  const fetchFn = async url => {
    fetched.push(url);
    return new Response(JSON.stringify({ v: 'pct-relay/1', seq: 0 }), {
      headers: { 'Content-Type': 'application/json' }
    });
  };
  const res = await PCTRelay.checkForUpdate({
    caches: device.caches, scope: device.scope, fetchFn, force: true
  });
  assert.equal(res.status, 'uptodate');
  assert.deepEqual(fetched, ['https://relay.test/latest.json']);
});

test('checkForUpdate : installe une maj chiffrée (seq 0 -> 1)', async () => {
  const key = PCTRelay.generateFamilyKey();
  const m0 = await makeManifest({ 'index.html': 'v1', 'style.css': 'body{}' }, 0);
  const device = await makeDevice(key, 0, m0, { 'index.html': 'v1', 'style.css': 'body{}' });

  const newFiles = { 'index.html': 'v2', 'style.css': 'body{}', 'covers/nouveau.svg': '<svg/>' };
  const m1 = await makeManifest(newFiles, 1);
  const entries1 = await makeEntries(newFiles);
  const changed = PCTRelay.diffManifests(m0, entries1);
  assert.deepEqual(changed.map(e => e.path).sort(), ['covers/nouveau.svg', 'index.html']);
  const files1 = changed.map(e => ({ p: e.path, bytes: bytes(newFiles[e.path]) }));
  const { cipher, latest } = await makeRelayBlob(key, m1, files1);

  const fetchFn = fakeFetch({
    'https://relay.test/latest.json': new Response(JSON.stringify(latest)),
    'https://relay.test/update-seq1.bin': new Response(cipher)
  });
  const res = await PCTRelay.checkForUpdate({
    caches: device.caches, scope: device.scope, fetchFn, force: true
  });
  assert.deepEqual(res, { status: 'updated', seq: 1, applied: 1 });
  assert.equal(await cachedText(device.caches, device.scope, 'index.html'), 'v2');
  assert.equal(await cachedText(device.caches, device.scope, 'style.css'), 'body{}');
  assert.equal(await cachedText(device.caches, device.scope, 'covers/nouveau.svg'), '<svg/>');

  const { config, manifest } = await PCTRelay.readMeta({
    caches: device.caches, scope: device.scope
  });
  assert.equal(config.seq, 1);
  assert.equal(config.lastError, null);
  assert.equal(manifest.seq, 1);
  assert.equal(manifest.files.length, 3);
});

test('checkForUpdate : rattrape plusieurs seq à la chaîne (0 -> 2)', async () => {
  const key = PCTRelay.generateFamilyKey();
  const m0 = await makeManifest({ 'index.html': 'v1' }, 0);
  const device = await makeDevice(key, 0, m0, { 'index.html': 'v1' });

  const f1 = { 'index.html': 'v2' };
  const m1 = await makeManifest(f1, 1);
  const b1 = await makeRelayBlob(key, m1, [{ p: 'index.html', bytes: bytes('v2') }]);
  const f2 = { 'index.html': 'v3', 'extra.txt': 'nouveau' };
  const m2 = await makeManifest(f2, 2);
  const b2 = await makeRelayBlob(key, m2, [
    { p: 'index.html', bytes: bytes('v3') },
    { p: 'extra.txt', bytes: bytes('nouveau') }
  ]);

  const fetchFn = fakeFetch({
    'https://relay.test/latest.json': new Response(JSON.stringify(b2.latest)),
    'https://relay.test/update-seq1.bin': new Response(b1.cipher),
    'https://relay.test/update-seq2.bin': new Response(b2.cipher)
  });
  const res = await PCTRelay.checkForUpdate({
    caches: device.caches, scope: device.scope, fetchFn, force: true
  });
  assert.deepEqual(res, { status: 'updated', seq: 2, applied: 2 });
  assert.equal(await cachedText(device.caches, device.scope, 'index.html'), 'v3');
  assert.equal(await cachedText(device.caches, device.scope, 'extra.txt'), 'nouveau');
});

test('checkForUpdate : blob intermédiaire manquant -> erreur explicite', async () => {
  const key = PCTRelay.generateFamilyKey();
  const m0 = await makeManifest({ 'index.html': 'v1' }, 0);
  const device = await makeDevice(key, 0, m0, { 'index.html': 'v1' });
  const m2 = await makeManifest({ 'index.html': 'v3' }, 2);
  const b2 = await makeRelayBlob(key, m2, [{ p: 'index.html', bytes: bytes('v3') }]);
  const fetchFn = fakeFetch({
    'https://relay.test/latest.json': new Response(JSON.stringify(b2.latest))
  });
  const res = await PCTRelay.checkForUpdate({
    caches: device.caches, scope: device.scope, fetchFn, force: true
  });
  assert.equal(res.status, 'error');
  assert.match(res.error, /relais incomplet/);
  const { config } = await PCTRelay.readMeta({ caches: device.caches, scope: device.scope });
  assert.equal(config.seq, 0);
  assert.match(config.lastError, /relais incomplet/);
});

test('checkForUpdate : mauvaise clé -> erreur, cache intact', async () => {
  const key = PCTRelay.generateFamilyKey();
  const m0 = await makeManifest({ 'index.html': 'v1' }, 0);
  const device = await makeDevice(PCTRelay.generateFamilyKey(), 0, m0, { 'index.html': 'v1' });
  const m1 = await makeManifest({ 'index.html': 'v2' }, 1);
  const b1 = await makeRelayBlob(key, m1, [{ p: 'index.html', bytes: bytes('v2') }]);
  const fetchFn = fakeFetch({
    'https://relay.test/latest.json': new Response(JSON.stringify(b1.latest)),
    'https://relay.test/update-seq1.bin': new Response(b1.cipher)
  });
  const res = await PCTRelay.checkForUpdate({
    caches: device.caches, scope: device.scope, fetchFn, force: true
  });
  assert.equal(res.status, 'error');
  assert.match(res.error, /Déchiffrement/);
  assert.equal(await cachedText(device.caches, device.scope, 'index.html'), 'v1');
});

test('checkForUpdate : pas de config -> no-config, throttle sans force', async () => {
  const caches = fakeCaches();
  const scope = 'https://ex.test/receiver/';
  const res = await PCTRelay.checkForUpdate({
    caches, scope, fetchFn: fakeFetch({}), force: true
  });
  assert.equal(res.status, 'no-config');

  const key = PCTRelay.generateFamilyKey();
  const m0 = await makeManifest({ 'index.html': 'v1' }, 0);
  const device = await makeDevice(key, 0, m0, { 'index.html': 'v1' });
  const meta = await device.caches.open(PCT.META_CACHE);
  await meta.put(PCT.appFileUrl(device.scope, PCT.CONFIG_PATH), new Response(JSON.stringify({
    v: 1, relay: 'https://relay.test/', key, seq: 0,
    lastCheck: new Date().toISOString(), lastError: null
  })));
  const throttled = await PCTRelay.checkForUpdate({
    caches: device.caches, scope: device.scope, fetchFn: fakeFetch({})
  });
  assert.equal(throttled.status, 'throttled');
});
