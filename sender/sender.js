(function () {
  const $ = id => document.getElementById(id);
  const STATE_KEY = 'pct-state-v1';
  const DEFAULT_RELAY = 'https://rplsmn.github.io/private-collection-tracker/relay/';
  const state = { files: [], pc: null, dc: null, sender: null, inbox: null, store: null };

  function loadStore() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(STATE_KEY)); } catch (e) {}
    if (!s || typeof s !== 'object') s = {};
    if (!s.key) s.key = PCTRelay.generateFamilyKey();
    if (!s.relay) s.relay = DEFAULT_RELAY;
    if (!Number.isInteger(s.seq) || s.seq < 0) s.seq = 0;
    if (!s.lastRelayManifest) s.lastRelayManifest = null;
    return s;
  }

  function saveStore() {
    localStorage.setItem(STATE_KEY, JSON.stringify(state.store));
  }

  function refreshConfigUI() {
    $('family-key').value = state.store.key;
    $('relay-url').value = state.store.relay;
    $('seq-label').textContent = String(state.store.seq);
  }

  $('version').value = new Date().toISOString().slice(0, 10);
  state.store = loadStore();
  saveStore();
  refreshConfigUI();

  function log(message) {
    $('log').textContent += message + '\n';
    $('log').scrollTop = $('log').scrollHeight;
  }

  function setStatus(message) {
    $('status').textContent = message;
  }

  function formatBytes(n) {
    if (n < 1024) return n + ' o';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' Ko';
    return (n / 1024 / 1024).toFixed(2) + ' Mo';
  }

  function refreshFileList() {
    const list = $('file-list');
    list.innerHTML = '';
    for (const f of state.files) {
      const li = document.createElement('li');
      li.textContent = f.path + ' — ' + formatBytes(f.size);
      list.appendChild(li);
    }
    const total = state.files.reduce((sum, f) => sum + f.size, 0);
    $('total-size').textContent = state.files.length
      ? state.files.length + ' fichier(s), ' + formatBytes(total) + ' au total'
      : '';
  }

  async function loadDemo() {
    try {
      const res = await fetch('../demo/manifest.json');
      const listing = await res.json();
      const files = [];
      for (const path of listing.files) {
        const r = await fetch('../demo/' + path);
        if (!r.ok) throw new Error('démo: ' + path + ' introuvable');
        const blob = await r.blob();
        files.push({ path, blob, size: blob.size });
      }
      state.files = files;
      refreshFileList();
      log('Démo chargée : ' + files.length + ' fichier(s).');
    } catch (e) {
      log('Erreur démo: ' + e.message);
    }
  }

  function pickFiles(fileList) {
    const files = [];
    for (const f of fileList) {
      let path = f.webkitRelativePath || f.name;
      if (f.webkitRelativePath) path = path.split('/').slice(1).join('/');
      if (!path) continue;
      files.push({ path, blob: f, size: f.size });
    }
    state.files = files;
    refreshFileList();
    log(files.length + ' fichier(s) sélectionné(s).');
  }

  async function computeEntries() {
    const entries = [];
    for (const f of state.files) {
      entries.push({ path: f.path, size: f.size, hash: await PCT.sha256Hex(f.blob) });
    }
    return entries;
  }

  function wireChannel(dc) {
    state.sender = NET.createSender(dc);
    state.inbox = NET.createInbox(dc);
    dc.addEventListener('open', () => {
      setStatus('Connecté ! Envoi en cours…');
      startSend().catch(e => {
        log('Erreur: ' + e.message);
        setStatus('❌ ' + e.message);
      });
    });
    dc.addEventListener('close', () => setStatus('Canal fermé.'));
    state.pc.addEventListener('connectionstatechange', () => {
      log('Connexion: ' + state.pc.connectionState);
    });
  }

  async function createOffer() {
    if (!state.files.length) {
      log("Ajoute d'abord des fichiers (démo ou dossier).");
      return;
    }
    try {
      state.pc = NET.createPeer($('stun').value);
      state.dc = state.pc.createDataChannel('pct', { ordered: true });
      wireChannel(state.dc);
      const offer = await state.pc.createOffer();
      await state.pc.setLocalDescription(offer);
      setStatus('Récolte des candidats réseau…');
      await NET.waitIceComplete(state.pc);
      const code = await PCT.packSignal({ type: 'offer', sdp: state.pc.localDescription.sdp });
      $('offer-code').value = code;
      QR.show($('offer-qr'), code);
      setStatus("Offre prête : ton proche scanne ce QR avec sa page de réception.");
    } catch (e) {
      log('Erreur offre: ' + e.message);
      setStatus('❌ ' + e.message);
    }
  }

  async function acceptAnswer(text) {
    try {
      const signal = await PCT.unpackSignal(text);
      if (signal.type !== 'answer') throw new Error("Ce n'est pas un code de réponse.");
      if (!state.pc) throw new Error("Crée d'abord l'offre (étape 4).");
      await state.pc.setRemoteDescription(signal);
      setStatus('Réponse acceptée, connexion en cours…');
    } catch (e) {
      log('Erreur réponse: ' + e.message);
    }
  }

  async function startSend() {
    const version = $('version').value.trim() || new Date().toISOString().slice(0, 10);
    const mode = document.querySelector('input[name=mode]:checked').value;
    const entries = await computeEntries();
    const manifest = PCT.buildManifest(entries, {
      app: 'collection', version, mode, seq: state.store.seq
    });
    await state.sender.sendJson({
      t: 'hello',
      v: PCT.PROTOCOL_VERSION,
      app: manifest.app,
      version,
      mode,
      config: { relay: state.store.relay, key: state.store.key }
    });
    await state.sender.sendJson({ t: 'manifest', manifest });

    const skipMsg = await state.inbox.waitFor('skip');
    const skip = new Set(skipMsg.paths || []);
    const toSend = state.files.filter(f => !skip.has(f.path));
    log(toSend.length + ' fichier(s) à envoyer, ' + skip.size + ' déjà présent(s).');

    const totalBytes = toSend.reduce((sum, f) => sum + f.size, 0);
    let sentBytes = 0;
    for (const f of toSend) {
      const entry = entries.find(e => e.path === f.path);
      setStatus('Envoi: ' + f.path);
      await state.sender.sendJson({ t: 'file-start', p: f.path, size: f.size, h: entry.hash });
      const buffer = await f.blob.arrayBuffer();
      for (const chunk of PCT.splitChunks(buffer)) {
        await state.sender.send(chunk);
        sentBytes += chunk.byteLength;
        $('progress').value = totalBytes ? sentBytes / totalBytes : 0;
      }
      await state.sender.sendJson({ t: 'file-end', p: f.path });
      const ack = await state.inbox.waitFor('file-ack');
      if (!ack.ok || ack.p !== f.path) {
        throw new Error('Échec côté réception: ' + f.path + (ack.error ? ' — ' + ack.error : ''));
      }
      log('✓ ' + f.path);
    }

    await state.sender.sendJson({ t: 'done', version });
    const doneAck = await state.inbox.waitFor('done-ack', 60000);
    if (!doneAck.ok) throw new Error('Finalisation refusée: ' + (doneAck.error || ''));
    $('progress').value = 1;
    setStatus('✅ Terminé — version « ' + version + ' » installée chez ton proche.');
    log('Transfert terminé. Clé famille et relais configurés sur son téléphone.');
  }

  function download(name, blob) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  async function publishRelay() {
    const label = $('publish-status');
    try {
      if (!state.files.length) throw new Error('Choisis d\'abord un dossier (étape 1).');
      const version = $('version').value.trim() || new Date().toISOString().slice(0, 10);
      const entries = await computeEntries();
      const seq = state.store.seq + 1;
      const manifest = PCT.buildManifest(entries, {
        app: 'collection', version, mode: 'merge', seq
      });
      const changed = PCTRelay.diffManifests(state.store.lastRelayManifest, entries);
      const files = [];
      for (const e of changed) {
        const f = state.files.find(x => x.path === e.path);
        files.push({ p: f.path, bytes: await f.blob.arrayBuffer() });
      }
      const payload = await PCTRelay.buildUpdatePayload(manifest, files);
      const cipher = await PCTRelay.encryptPayload(payload, state.store.key);
      const latest = await PCTRelay.buildLatest(manifest, cipher);
      download('update-seq' + seq + '.bin', new Blob([cipher]));
      download('latest.json', new Blob([JSON.stringify(latest, null, 2) + '\n']));
      state.store.seq = seq;
      state.store.lastRelayManifest = manifest;
      saveStore();
      refreshConfigUI();
      label.textContent =
        'Seq ' + seq + ' générée : ' + files.length + ' fichier(s) dans le blob (' +
        formatBytes(cipher.byteLength) + ' chiffré). Dépose update-seq' + seq +
        '.bin et latest.json dans relay/ de ton hébergement, sans supprimer les anciens blobs.';
      log('Publication relais seq ' + seq + ' : ' + files.length + ' fichier(s), ' +
        formatBytes(cipher.byteLength) + '.');
    } catch (e) {
      label.textContent = '❌ ' + e.message;
      log('Erreur publication: ' + e.message);
    }
  }

  $('btn-demo').addEventListener('click', loadDemo);
  $('btn-pick').addEventListener('click', () => $('input-dir').click());
  $('input-dir').addEventListener('change', e => pickFiles(e.target.files));
  $('btn-offer').addEventListener('click', createOffer);
  $('btn-answer-paste').addEventListener('click', () => acceptAnswer($('answer-code').value));
  $('btn-publish').addEventListener('click', publishRelay);
  $('btn-scan-answer').addEventListener('click', () => {
    const scanner = QR.scan($('video'), $('canvas'), setStatus);
    scanner.done
      .then(text => {
        $('answer-code').value = text;
        acceptAnswer(text);
      })
      .catch(e => log(e.message));
  });
  $('btn-copy-offer').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('offer-code').value);
      log('Code copié.');
    } catch (e) {
      $('offer-code').select();
      log('Copie automatique impossible : texte sélectionné, copiez-le manuellement.');
    }
  });
  $('btn-new-key').addEventListener('click', () => {
    if (!confirm('Générer une NOUVELLE clé famille ? Il faudra ré-installer en live sur CHAQUE téléphone.')) return;
    state.store.key = PCTRelay.generateFamilyKey();
    saveStore();
    refreshConfigUI();
    log('Nouvelle clé famille générée. Ré-installe en live chez tes proches.');
  });
  $('btn-copy-key').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(state.store.key);
      log('Clé copiée.');
    } catch (e) {
      log('Copie impossible : sélectionne la clé manuellement.');
    }
  });
  $('family-key').addEventListener('change', () => {
    const value = $('family-key').value.trim();
    try {
      if (PCT.b64urlToBytes(value).length !== 32) throw new Error('longueur');
      state.store.key = value;
      saveStore();
      log('Clé famille importée.');
    } catch (e) {
      log('Clé invalide (32 octets base64url attendus), valeur ignorée.');
      refreshConfigUI();
    }
  });
  $('relay-url').addEventListener('change', () => {
    let value = $('relay-url').value.trim();
    if (value && !value.endsWith('/')) value += '/';
    state.store.relay = value;
    saveStore();
    refreshConfigUI();
    log('Relais: ' + value);
  });
})();
