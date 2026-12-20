(function () {
  const $ = id => document.getElementById(id);
  const state = { files: [], pc: null, dc: null, sender: null, inbox: null };

  $('version').value = new Date().toISOString().slice(0, 10);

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
      log("Ajoutez d'abord des fichiers (démo ou dossier).");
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
      setStatus("Offre prête : votre proche scanne ce QR avec sa page de réception.");
    } catch (e) {
      log('Erreur offre: ' + e.message);
      setStatus('❌ ' + e.message);
    }
  }

  async function acceptAnswer(text) {
    try {
      const signal = await PCT.unpackSignal(text);
      if (signal.type !== 'answer') throw new Error("Ce n'est pas un code de réponse.");
      if (!state.pc) throw new Error("Créez d'abord l'offre (étape 3).");
      await state.pc.setRemoteDescription(signal);
      setStatus('Réponse acceptée, connexion en cours…');
    } catch (e) {
      log('Erreur réponse: ' + e.message);
    }
  }

  async function startSend() {
    const version = $('version').value.trim() || new Date().toISOString().slice(0, 10);
    const mode = document.querySelector('input[name=mode]:checked').value;
    const entries = [];
    for (const f of state.files) {
      entries.push({ path: f.path, size: f.size, hash: await PCT.sha256Hex(f.blob) });
    }
    const manifest = PCT.buildManifest(entries, { app: 'collection', version, mode });
    await state.sender.sendJson({
      t: 'hello', v: PCT.PROTOCOL_VERSION, app: manifest.app, version, mode
    });
    await state.sender.sendJson({ t: 'manifest', manifest });

    const skipMsg = await state.inbox.waitFor('skip');
    const skip = new Set(skipMsg.paths || []);
    const toSend = state.files.filter(f => !skip.has(f.path));
    log(toSend.length + ' fichier(s) à envoyer, ' + skip.size + ' déjà présent(s) chez le destinataire.');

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
    setStatus('✅ Terminé — version « ' + version + ' » installée chez votre proche.');
    log('Transfert terminé.');
  }

  $('btn-demo').addEventListener('click', loadDemo);
  $('btn-pick').addEventListener('click', () => $('input-dir').click());
  $('input-dir').addEventListener('change', e => pickFiles(e.target.files));
  $('btn-offer').addEventListener('click', createOffer);
  $('btn-answer-paste').addEventListener('click', () => acceptAnswer($('answer-code').value));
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
})();
