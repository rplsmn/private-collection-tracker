(function () {
  const $ = id => document.getElementById(id);
  const state = {
    scope: null,
    pc: null,
    sender: null,
    inbox: null,
    manifest: null,
    staging: null,
    pendingConfig: null
  };

  function env() {
    return { caches, scope: state.scope, fetchFn: (...args) => fetch(...args) };
  }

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

  async function readInstalledManifest() {
    const { manifest } = await PCTRelay.readMeta(env());
    if (manifest) return manifest;
    const live = await caches.open(PCT.CACHE_LIVE);
    const hit = await live.match(PCT.appFileUrl(state.scope, PCT.MANIFEST_PATH));
    return hit ? await hit.json() : null;
  }

  async function refreshInstalled() {
    try {
      const m = await readInstalledManifest();
      if (!m) {
        $('installed').style.display = 'none';
        return;
      }
      $('installed-version').textContent = m.version || '(sans version)';
      $('installed-files').textContent =
        m.files.length + ' fichier(s) — ' + formatBytes(m.total || 0) +
        ' · seq ' + (m.seq || 0);
      $('installed-date').textContent = m.savedAt
        ? 'Reçue le ' + new Date(m.savedAt).toLocaleString('fr-FR')
        : '';
      $('installed').style.display = 'block';
    } catch (e) {
      log('Lecture cache impossible: ' + e.message);
    }
  }

  async function refreshRelayStatus() {
    try {
      const { config } = await PCTRelay.readMeta(env());
      if (!config || !config.relay) {
        $('relay-card').style.display = 'none';
        return;
      }
      $('relay-url-label').textContent = config.relay;
      $('relay-seq').textContent = String(config.seq || 0);
      $('relay-lastcheck').textContent = config.lastCheck
        ? new Date(config.lastCheck).toLocaleString('fr-FR')
        : 'jamais';
      $('relay-lasterror').textContent = config.lastError || '';
      $('relay-card').style.display = 'block';
    } catch (e) {
      log('Statut relais illisible: ' + e.message);
    }
  }

  async function init() {
    state.scope = new URL('./', location.href).href;
    if ('serviceWorker' in navigator) {
      try {
        const reg = await navigator.serviceWorker.register('sw.js');
        state.scope = reg.scope;
        $('sw-status').textContent =
          'Service worker actif : l\'app reçue fonctionnera hors-ligne et vérifiera les mises à jour toute seule.';
      } catch (e) {
        $('sw-status').textContent = 'Service worker impossible : ' + e.message;
      }
    } else {
      $('sw-status').textContent = 'Service worker non supporté par ce navigateur.';
    }
    await refreshInstalled();
    await refreshRelayStatus();
  }

  async function acceptOffer(text) {
    try {
      const signal = await PCT.unpackSignal(text);
      if (signal.type !== 'offer') throw new Error("Ce n'est pas un code d'offre.");
      state.pc = NET.createPeer($('stun').value);
      state.pc.addEventListener('connectionstatechange', () => {
        log('Connexion: ' + state.pc.connectionState);
      });
      state.pc.addEventListener('datachannel', e => wireChannel(e.channel));
      await state.pc.setRemoteDescription(signal);
      const answer = await state.pc.createAnswer();
      await state.pc.setLocalDescription(answer);
      setStatus('Préparation du QR de réponse…');
      await NET.waitIceComplete(state.pc);
      const code = await PCT.packSignal({ type: 'answer', sdp: state.pc.localDescription.sdp });
      $('answer-code').value = code;
      QR.show($('answer-qr'), code);
      $('answer-section').style.display = 'block';
      setStatus("Montre ce QR à l'expéditeur pour établir la connexion.");
    } catch (e) {
      log('Erreur offre: ' + e.message);
      setStatus('❌ ' + e.message);
    }
  }

  function wireChannel(dc) {
    dc.binaryType = 'arraybuffer';
    state.sender = NET.createSender(dc);
    state.inbox = NET.createInbox(dc);
    dc.addEventListener('open', () => {
      setStatus('Connecté ! Réception en cours…');
      run().catch(e => {
        log('Erreur: ' + e.message);
        setStatus('❌ ' + e.message);
      });
    });
    dc.addEventListener('close', () => setStatus('Canal fermé.'));
  }

  async function computeSkip(manifest) {
    if (manifest.mode !== 'merge') return [];
    const skip = [];
    try {
      const old = await readInstalledManifest();
      if (!old) return [];
      const oldHashes = new Map((old.files || []).map(f => [f.p, f.h]));
      const live = await caches.open(PCT.CACHE_LIVE);
      for (const f of manifest.files) {
        if (oldHashes.get(f.p) !== f.h) continue;
        if (await live.match(PCT.appFileUrl(state.scope, f.p))) skip.push(f.p);
      }
    } catch (e) {
      log('Ancien manifeste illisible, renvoi complet.');
    }
    return skip;
  }

  async function finishFile(file) {
    try {
      const blob = new Blob(file.chunks, { type: PCT.mimeFor(file.p) });
      if (blob.size !== file.size) throw new Error('taille incorrecte');
      const hash = await PCT.sha256Hex(blob);
      if (hash !== file.h) throw new Error('empreinte incorrecte');
      await state.staging.put(PCT.appFileUrl(state.scope, file.p), new Response(blob));
      await state.sender.sendJson({ t: 'file-ack', p: file.p, ok: true });
    } catch (e) {
      await state.sender.sendJson({ t: 'file-ack', p: file.p, ok: false, error: e.message });
      throw new Error(file.p + ': ' + e.message);
    }
  }

  async function finalize(version) {
    setStatus('Finalisation…');
    if (state.manifest.mode === 'replace') await caches.delete(PCT.CACHE_LIVE);
    const live = await caches.open(PCT.CACHE_LIVE);
    for (const request of await state.staging.keys()) {
      const response = await state.staging.match(request);
      await live.put(request, response);
    }
    await live.delete(PCT.appFileUrl(state.scope, PCT.MANIFEST_PATH)).catch(() => {});
    const stored = Object.assign({}, state.manifest, {
      version: version || state.manifest.version,
      savedAt: new Date().toISOString()
    });
    const meta = await caches.open(PCT.META_CACHE);
    await meta.put(
      PCT.appFileUrl(state.scope, PCT.MANIFEST_PATH),
      new Response(JSON.stringify(stored), {
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      })
    );
    if (state.pendingConfig && state.pendingConfig.relay && state.pendingConfig.key) {
      const config = {
        v: 1,
        relay: state.pendingConfig.relay,
        key: state.pendingConfig.key,
        seq: stored.seq || 0,
        lastCheck: null,
        lastError: null
      };
      await PCTRelay.writeConfig(env(), meta, config);
      log('Relais configuré : ' + config.relay + ' (seq ' + config.seq + ').');
    }
    await caches.delete(PCT.CACHE_STAGING);
    await state.sender.sendJson({ t: 'done-ack', ok: true, version: stored.version });
    setStatus('✅ Version « ' + stored.version + ' » installée ! Ouvre l\'app dans le cadre ci-dessus.');
    log('Installation terminée.');
    await refreshInstalled();
    await refreshRelayStatus();
  }

  async function run() {
    const hello = await state.inbox.waitFor('hello');
    if (hello.v !== PCT.PROTOCOL_VERSION) {
      throw new Error('Protocole incompatible: ' + hello.v);
    }
    state.pendingConfig = hello.config || null;
    const msgManifest = await state.inbox.waitFor('manifest');
    state.manifest = PCT.validateManifest(msgManifest.manifest);
    await caches.delete(PCT.CACHE_STAGING);
    state.staging = await caches.open(PCT.CACHE_STAGING);
    const skip = await computeSkip(state.manifest);
    await state.sender.sendJson({ t: 'skip', paths: skip });
    const remaining = state.manifest.files.length - skip.length;
    setStatus('Réception : ' + remaining + ' fichier(s) à recevoir…');
    log('Version entrante: ' + state.manifest.version +
      ' (' + state.manifest.mode + ', seq ' + state.manifest.seq + ')');

    let receiving = null;
    while (true) {
      const msg = await state.inbox.waitAny(120000);
      if (msg.t === 'binary') {
        if (!receiving) throw new Error('Données binaires hors fichier');
        receiving.chunks.push(msg.data);
        receiving.received += msg.data.byteLength;
        $('progress').value = receiving.size ? receiving.received / receiving.size : 0;
        continue;
      }
      if (msg.t === 'file-start') {
        receiving = { p: msg.p, size: msg.size, h: msg.h, chunks: [], received: 0 };
        setStatus('Réception: ' + msg.p);
        $('progress').value = 0;
        continue;
      }
      if (msg.t === 'file-end') {
        await finishFile(receiving);
        log('✓ ' + receiving.p);
        receiving = null;
        continue;
      }
      if (msg.t === 'done') {
        await finalize(msg.version);
        return;
      }
      if (msg.t === 'error') throw new Error('Expéditeur: ' + msg.message);
    }
  }

  $('btn-offer-paste').addEventListener('click', () => acceptOffer($('offer-code').value));
  $('btn-scan-offer').addEventListener('click', () => {
    const scanner = QR.scan($('video'), $('canvas'), setStatus);
    scanner.done
      .then(text => {
        $('offer-code').value = text;
        acceptOffer(text);
      })
      .catch(e => log(e.message));
  });
  $('btn-copy-answer').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('answer-code').value);
      log('Code copié.');
    } catch (e) {
      $('answer-code').select();
      log('Copie automatique impossible : texte sélectionné, copiez-le manuellement.');
    }
  });
  $('btn-check-now').addEventListener('click', async () => {
    setStatus('Vérification du relais…');
    const res = await PCTRelay.checkForUpdate(Object.assign(env(), { force: true }));
    log('Relais: ' + JSON.stringify(res));
    if (res.status === 'updated') {
      setStatus('✅ Mise à jour seq ' + res.seq + ' installée — rouvre l\'app pour la voir.');
    } else if (res.status === 'error') {
      setStatus('❌ ' + res.error);
    } else {
      setStatus('Relais : ' + res.status);
    }
    await refreshInstalled();
    await refreshRelayStatus();
  });

  init();
})();
