(function (root) {
  function iceConfig(stunText) {
    const urls = String(stunText || '')
      .split(/[\s,;]+/)
      .map(s => s.trim())
      .filter(Boolean);
    return { iceServers: urls.length ? [{ urls }] : [] };
  }

  function createPeer(stunText) {
    return new RTCPeerConnection(iceConfig(stunText));
  }

  function waitIceComplete(pc, timeoutMs = 9000) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(finish, timeoutMs);
      function finish() {
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', check);
        resolve();
      }
      function check() {
        if (pc.iceGatheringState === 'complete') finish();
      }
      pc.addEventListener('icegatheringstatechange', check);
    });
  }

  function createSender(dc) {
    dc.bufferedAmountLowThreshold = PCT.BUFFER_LOW;
    return {
      async send(data) {
        if (dc.readyState !== 'open') throw new Error('Canal fermé');
        if (dc.bufferedAmount > PCT.BUFFER_HIGH) {
          await new Promise(resolve => {
            const timer = setTimeout(done, 8000);
            function done() {
              clearTimeout(timer);
              dc.removeEventListener('bufferedamountlow', check);
              resolve();
            }
            function check() {
              if (dc.bufferedAmount <= PCT.BUFFER_LOW) done();
            }
            dc.addEventListener('bufferedamountlow', check);
          });
        }
        dc.send(data);
      },
      sendJson(obj) {
        return this.send(JSON.stringify(obj));
      }
    };
  }

  function createInbox(dc) {
    const queued = [];
    const waiters = [];
    dc.addEventListener('message', event => {
      let msg = event.data;
      if (typeof msg === 'string') {
        try { msg = JSON.parse(msg); } catch (e) { return; }
      } else {
        msg = { t: 'binary', data: event.data };
      }
      const index = waiters.findIndex(w => w.type === null || w.type === msg.t);
      if (index >= 0) {
        const [waiter] = waiters.splice(index, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      } else {
        queued.push(msg);
      }
    });

    function next(type, timeoutMs) {
      if (type === null && queued.length) return Promise.resolve(queued.shift());
      if (type !== null) {
        const index = queued.findIndex(m => m.t === type);
        if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0]);
      }
      return new Promise((resolve, reject) => {
        const waiter = { type, resolve, timer: null };
        waiter.timer = setTimeout(() => {
          const i = waiters.indexOf(waiter);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error('Délai dépassé en attendant: ' + (type || 'message')));
        }, timeoutMs);
        waiters.push(waiter);
      });
    }

    return {
      waitFor: (type, timeoutMs = 30000) => next(type, timeoutMs),
      waitAny: (timeoutMs = 120000) => next(null, timeoutMs)
    };
  }

  root.NET = { iceConfig, createPeer, waitIceComplete, createSender, createInbox };
})(typeof self !== 'undefined' ? self : globalThis);
