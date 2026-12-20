(function (root, factory) {
  const pct = root.PCT || (typeof require !== 'undefined' ? require('./pct.js') : null);
  const api = factory(pct);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PCTRelay = api;
})(typeof self !== 'undefined' ? self : globalThis, function (PCT) {
  const RELAY_VERSION = 'pct-relay/1';
  const PAYLOAD_VERSION = 'pct-payload/1';
  const CHECK_INTERVAL_MS = 60 * 1000;

  function generateFamilyKey() {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return PCT.bytesToB64url(bytes);
  }

  async function importKey(keyB64) {
    const raw = PCT.b64urlToBytes(String(keyB64 || ''));
    if (raw.length !== 32) throw new Error('Clé invalide : 32 octets attendus');
    return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }

  async function encryptPayload(payloadObj, keyB64) {
    const key = await importKey(keyB64);
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    const data = new TextEncoder().encode(JSON.stringify(payloadObj));
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
    const out = new Uint8Array(iv.length + cipher.byteLength);
    out.set(iv, 0);
    out.set(new Uint8Array(cipher), iv.length);
    return out.buffer;
  }

  async function decryptPayload(buffer, keyB64) {
    const key = await importKey(keyB64);
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 13) throw new Error('Blob trop court');
    const iv = bytes.slice(0, 12);
    const cipher = bytes.slice(12);
    let plain;
    try {
      plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
    } catch (e) {
      throw new Error('Déchiffrement impossible : mauvaise clé ou blob corrompu');
    }
    return JSON.parse(new TextDecoder().decode(plain));
  }

  async function buildUpdatePayload(manifest, files) {
    PCT.validateManifest(manifest);
    const entries = [];
    for (const f of files) {
      entries.push({
        p: f.p,
        h: await PCT.sha256Hex(f.bytes),
        data: PCT.bytesToB64url(new Uint8Array(f.bytes))
      });
    }
    return { v: PAYLOAD_VERSION, manifest, files: entries };
  }

  async function verifyUpdatePayload(payload) {
    if (!payload || payload.v !== PAYLOAD_VERSION) throw new Error('Payload relais invalide');
    const manifest = PCT.validateManifest(payload.manifest);
    if (!Array.isArray(payload.files)) throw new Error('Payload relais : fichiers absents');
    const files = [];
    for (const f of payload.files) {
      if (!f || !PCT.isValidPath(f.p)) throw new Error('Payload relais : chemin invalide');
      const bytes = PCT.b64urlToBytes(f.data || '').buffer;
      const h = await PCT.sha256Hex(bytes);
      if (h !== f.h) throw new Error('Payload relais : empreinte incorrecte pour ' + f.p);
      const meta = manifest.files.find(m => m.p === f.p);
      if (!meta || meta.h !== h) {
        throw new Error('Payload relais : ' + f.p + ' absent du manifeste ou différent');
      }
      files.push({ p: f.p, bytes, h });
    }
    return { manifest, files };
  }

  function diffManifests(previousManifest, entries) {
    if (!previousManifest || !Array.isArray(previousManifest.files)) return entries;
    const old = new Map(previousManifest.files.map(f => [f.p, f.h]));
    return entries.filter(e => old.get(e.path) !== e.hash);
  }

  async function buildLatest(manifest, ciphertext) {
    return {
      v: RELAY_VERSION,
      seq: manifest.seq,
      version: manifest.version,
      file: 'update-seq' + manifest.seq + '.bin',
      size: ciphertext.byteLength,
      sha256: await PCT.sha256Hex(ciphertext)
    };
  }

  function parseLatest(obj) {
    if (!obj || obj.v !== RELAY_VERSION || !Number.isInteger(obj.seq) || obj.seq < 0) {
      throw new Error('latest.json invalide');
    }
    if (obj.seq > 0) {
      if (typeof obj.file !== 'string' || !/^[A-Za-z0-9._-]+$/.test(obj.file)) {
        throw new Error('latest.json : nom de fichier invalide');
      }
      if (typeof obj.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(obj.sha256)) {
        throw new Error('latest.json : empreinte invalide');
      }
      if (!Number.isInteger(obj.size) || obj.size <= 0) {
        throw new Error('latest.json : taille invalide');
      }
    }
    return obj;
  }

  async function readMeta(env) {
    const meta = await env.caches.open(PCT.META_CACHE);
    const cfgRes = await meta.match(PCT.appFileUrl(env.scope, PCT.CONFIG_PATH));
    const manRes = await meta.match(PCT.appFileUrl(env.scope, PCT.MANIFEST_PATH));
    return {
      meta,
      config: cfgRes ? await cfgRes.json() : null,
      manifest: manRes ? await manRes.json() : null
    };
  }

  async function writeConfig(env, meta, config) {
    await meta.put(
      PCT.appFileUrl(env.scope, PCT.CONFIG_PATH),
      new Response(JSON.stringify(config), {
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      })
    );
  }

  async function checkForUpdate(env) {
    const { meta, config } = await readMeta(env);
    if (!config || !config.relay || !config.key) return { status: 'no-config' };
    const now = Date.now();
    if (!env.force && config.lastCheck &&
        now - Date.parse(config.lastCheck) < CHECK_INTERVAL_MS) {
      return { status: 'throttled' };
    }
    config.lastCheck = new Date(now).toISOString();
    try {
      const latestRes = await env.fetchFn(config.relay + 'latest.json', { cache: 'no-store' });
      if (!latestRes.ok) throw new Error('latest.json HTTP ' + latestRes.status);
      const latest = parseLatest(await latestRes.json());
      if (latest.seq <= (config.seq || 0)) {
        config.lastError = null;
        await writeConfig(env, meta, config);
        return { status: 'uptodate', seq: config.seq || 0 };
      }
      let applied = 0;
      while ((config.seq || 0) < latest.seq) {
        const nextSeq = (config.seq || 0) + 1;
        const res = await env.fetchFn(config.relay + 'update-seq' + nextSeq + '.bin', {
          cache: 'no-store'
        });
        if (!res.ok) {
          throw new Error('Blob seq ' + nextSeq + ' introuvable (HTTP ' + res.status +
            ') — relais incomplet, ré-installe en live');
        }
        const buf = await res.arrayBuffer();
        if (nextSeq === latest.seq) {
          const h = await PCT.sha256Hex(buf);
          if (h !== latest.sha256 || buf.byteLength !== latest.size) {
            throw new Error('Blob final corrompu (empreinte ou taille)');
          }
        }
        const payload = await decryptPayload(buf, config.key);
        const { manifest, files } = await verifyUpdatePayload(payload);
        if (manifest.seq !== nextSeq) {
          throw new Error('Séquence inattendue : ' + manifest.seq + ' au lieu de ' + nextSeq);
        }
        const live = await env.caches.open(PCT.CACHE_LIVE);
        for (const f of files) {
          await live.put(PCT.appFileUrl(env.scope, f.p), new Response(f.bytes, {
            headers: { 'Content-Type': PCT.mimeFor(f.p) }
          }));
        }
        await meta.put(
          PCT.appFileUrl(env.scope, PCT.MANIFEST_PATH),
          new Response(JSON.stringify(Object.assign({}, manifest, {
            savedAt: new Date().toISOString()
          })), { headers: { 'Content-Type': 'application/json; charset=utf-8' } })
        );
        config.seq = nextSeq;
        applied++;
      }
      config.lastError = null;
      await writeConfig(env, meta, config);
      return { status: 'updated', seq: config.seq, applied };
    } catch (e) {
      config.lastError = e.message;
      try { await writeConfig(env, meta, config); } catch (ignore) {}
      return { status: 'error', error: e.message };
    }
  }

  return {
    RELAY_VERSION,
    PAYLOAD_VERSION,
    CHECK_INTERVAL_MS,
    generateFamilyKey,
    importKey,
    encryptPayload,
    decryptPayload,
    buildUpdatePayload,
    verifyUpdatePayload,
    diffManifests,
    buildLatest,
    parseLatest,
    readMeta,
    writeConfig,
    checkForUpdate
  };
});
