(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PCT = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  const PROTOCOL_VERSION = 'pct/1';
  const CHUNK_SIZE = 16 * 1024;
  const BUFFER_HIGH = 1024 * 1024;
  const BUFFER_LOW = 256 * 1024;
  const CACHE_LIVE = 'pct-app';
  const CACHE_STAGING = 'pct-staging';
  const META_CACHE = 'pct-meta';
  const MANIFEST_PATH = '__manifest.json';
  const CONFIG_PATH = '__pct-config.json';
  const SIGNAL_PREFIX = 'PCT1';

  const MIME_TYPES = {
    html: 'text/html; charset=utf-8',
    css: 'text/css; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    mjs: 'text/javascript; charset=utf-8',
    json: 'application/json; charset=utf-8',
    csv: 'text/csv; charset=utf-8',
    txt: 'text/plain; charset=utf-8',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    ico: 'image/x-icon',
    woff: 'font/woff',
    woff2: 'font/woff2',
    mp3: 'audio/mpeg',
    mp4: 'video/mp4',
    pdf: 'application/pdf',
    wasm: 'application/wasm'
  };

  function mimeFor(path) {
    const ext = String(path).split('.').pop().toLowerCase();
    return MIME_TYPES[ext] || 'application/octet-stream';
  }

  function isValidPath(p) {
    if (typeof p !== 'string' || p.length === 0 || p.length > 300) return false;
    if (p.startsWith('/') || p.includes('\\') || p.includes('\0')) return false;
    if (p === MANIFEST_PATH) return false;
    return p.split('/').every(seg => seg.length > 0 && seg !== '..' && seg !== '.');
  }

  function appFileUrl(baseUrl, path) {
    return new URL('app/' + path, baseUrl).href;
  }

  const SDP_KEEP_PREFIXES = [
    'v=', 'o=', 's=', 't=', 'c=', 'm=',
    'a=ice-ufrag:', 'a=ice-pwd:', 'a=fingerprint:', 'a=setup:', 'a=mid:',
    'a=sctp-port:', 'a=max-message-size:', 'a=candidate:', 'a=end-of-candidates'
  ];

  function minimizeSdp(sdp) {
    const kept = [];
    for (const line of String(sdp).split(/\r?\n/)) {
      if (!line) continue;
      if (SDP_KEEP_PREFIXES.some(prefix => line.startsWith(prefix))) kept.push(line);
    }
    return kept.join('\r\n') + '\r\n';
  }

  function bytesToB64url(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64urlToBytes(text) {
    const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  async function deflate(bytes) {
    if (typeof CompressionStream === 'undefined') return null;
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function inflate(bytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('Décompression non supportée par ce navigateur');
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function packSignal(signal) {
    if (signal.type !== 'offer' && signal.type !== 'answer') {
      throw new Error('Type de signal invalide: ' + signal.type);
    }
    const json = JSON.stringify({ t: signal.type, sdp: minimizeSdp(signal.sdp) });
    const raw = new TextEncoder().encode(json);
    const compressed = await deflate(raw);
    if (compressed && compressed.length < raw.length) {
      return SIGNAL_PREFIX + 'Z.' + bytesToB64url(compressed);
    }
    return SIGNAL_PREFIX + 'R.' + bytesToB64url(raw);
  }

  async function unpackSignal(text) {
    const compact = String(text).trim().replace(/\s+/g, '');
    const match = /^PCT1([ZR])\.([A-Za-z0-9_-]+)$/.exec(compact);
    if (!match) throw new Error('Code invalide : format PCT1 attendu');
    let bytes = b64urlToBytes(match[2]);
    if (match[1] === 'Z') bytes = await inflate(bytes);
    let obj;
    try {
      obj = JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) {
      throw new Error('Code invalide : contenu illisible');
    }
    if (!obj || (obj.t !== 'offer' && obj.t !== 'answer') || typeof obj.sdp !== 'string') {
      throw new Error('Code invalide : signal inattendu');
    }
    return { type: obj.t, sdp: obj.sdp };
  }

  async function sha256Hex(data) {
    let buffer;
    if (data instanceof ArrayBuffer) buffer = data;
    else if (ArrayBuffer.isView(data)) {
      buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    } else if (data && typeof data.arrayBuffer === 'function') {
      buffer = await data.arrayBuffer();
    } else {
      buffer = new TextEncoder().encode(String(data)).buffer;
    }
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  }

  function splitChunks(buffer, size = CHUNK_SIZE) {
    const chunks = [];
    for (let offset = 0; offset < buffer.byteLength; offset += size) {
      chunks.push(buffer.slice(offset, Math.min(offset + size, buffer.byteLength)));
    }
    return chunks;
  }

  function buildManifest(entries, options) {
    const manifest = {
      v: PROTOCOL_VERSION,
      app: options.app || 'collection',
      version: String(options.version || ''),
      mode: options.mode === 'replace' ? 'replace' : 'merge',
      seq: Number.isInteger(options.seq) && options.seq >= 0 ? options.seq : 0,
      files: entries.map(e => ({ p: e.path, size: e.size, h: e.hash })),
      total: entries.reduce((sum, e) => sum + e.size, 0)
    };
    validateManifest(manifest);
    return manifest;
  }

  function validateManifest(manifest) {
    if (!manifest || manifest.v !== PROTOCOL_VERSION) {
      throw new Error('Manifeste invalide : version de protocole');
    }
    if (manifest.mode !== 'replace' && manifest.mode !== 'merge') {
      throw new Error('Manifeste invalide : mode');
    }
    if (!Number.isInteger(manifest.seq) || manifest.seq < 0) {
      throw new Error('Manifeste invalide : séquence');
    }
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
      throw new Error('Manifeste invalide : aucun fichier');
    }
    const seen = new Set();
    for (const f of manifest.files) {
      if (!f || !isValidPath(f.p)) throw new Error('Manifeste invalide : chemin ' + (f && f.p));
      if (seen.has(f.p)) throw new Error('Manifeste invalide : doublon ' + f.p);
      seen.add(f.p);
      if (!Number.isInteger(f.size) || f.size < 0) {
        throw new Error('Manifeste invalide : taille ' + f.p);
      }
      if (typeof f.h !== 'string' || !/^[0-9a-f]{64}$/.test(f.h)) {
        throw new Error('Manifeste invalide : empreinte ' + f.p);
      }
    }
    return manifest;
  }

  return {
    PROTOCOL_VERSION,
    CHUNK_SIZE,
    BUFFER_HIGH,
    BUFFER_LOW,
    CACHE_LIVE,
    CACHE_STAGING,
    META_CACHE,
    MANIFEST_PATH,
    CONFIG_PATH,
    mimeFor,
    isValidPath,
    appFileUrl,
    minimizeSdp,
    bytesToB64url,
    b64urlToBytes,
    packSignal,
    unpackSignal,
    sha256Hex,
    splitChunks,
    buildManifest,
    validateManifest
  };
});
