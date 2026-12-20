(function (root) {
  function show(container, text) {
    container.innerHTML = '';
    try {
      const qr = qrcode(0, 'M');
      qr.addData(text);
      qr.make();
      container.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 16 });
      const svg = container.querySelector('svg');
      if (svg) {
        svg.style.maxWidth = '100%';
        svg.style.height = 'auto';
      }
      return true;
    } catch (e) {
      container.innerHTML = '';
      const p = document.createElement('p');
      p.className = 'erreur';
      p.textContent = 'Code trop dense pour un QR unique : utilisez le code texte ci-dessous.';
      container.appendChild(p);
      return false;
    }
  }

  function scan(video, canvas, onStatus) {
    let stream = null;
    let timer = null;
    let stopped = false;

    const done = new Promise((resolve, reject) => {
      function cleanup() {
        stopped = true;
        if (timer) clearInterval(timer);
        if (stream) stream.getTracks().forEach(t => t.stop());
        video.srcObject = null;
        video.style.display = 'none';
      }

      navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false
      }).then(s => {
        if (stopped) { s.getTracks().forEach(t => t.stop()); return; }
        stream = s;
        video.srcObject = s;
        video.style.display = 'block';
        return video.play();
      }).then(() => {
        if (stopped || !stream) return;
        if (onStatus) onStatus('Caméra active — visez le QR code');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        timer = setInterval(() => {
          if (stopped || !video.videoWidth) return;
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          ctx.drawImage(video, 0, 0);
          const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const result = jsQR(image.data, image.width, image.height, {
            inversionAttempts: 'dontInvert'
          });
          if (result && result.data) {
            cleanup();
            resolve(result.data);
          }
        }, 300);
      }).catch(err => {
        cleanup();
        reject(new Error('Caméra indisponible : ' + err.message + ' — utilisez le code texte.'));
      });
    });

    return {
      done,
      cancel() {
        stopped = true;
        if (timer) clearInterval(timer);
        if (stream) stream.getTracks().forEach(t => t.stop());
        video.srcObject = null;
        video.style.display = 'none';
      }
    };
  }

  root.QR = { show, scan };
})(typeof self !== 'undefined' ? self : globalThis);
