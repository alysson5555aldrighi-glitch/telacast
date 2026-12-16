(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const QUALITY = {
    '1080p60': { w: 1920, h: 1080, fps: 60 },
    '1080p30': { w: 1920, h: 1080, fps: 30 },
    '720p60': { w: 1280, h: 720, fps: 60 },
    '720p30': { w: 1280, h: 720, fps: 30 },
  };

  // Ordem de preferência quando o codec está em "Automático":
  // H.264 costuma ter codificação por hardware (leve em 1080p60); depois VP9.
  const AUTO_CODEC_ORDER = ['video/h264', 'video/vp9', 'video/av1', 'video/vp8'];

  let ws = null;
  let myId = null;
  let roomId = null;
  let intentionalClose = false;
  let reconnectTimer = null;
  let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  let localStream = null;
  let wakeLock = null;

  const peers = new Map(); // id -> { pc, makingOffer, ignoreOffer, polite, senders, stream }
  const tiles = new Map(); // key ('local' | peerId) -> { el, video, stats }
  const lastBytes = new Map();

  // ---------- util ----------
  function toast(msg, ms = 3500) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toast.t);
    toast.t = setTimeout(() => el.classList.remove('show'), ms);
  }

  function setStatus(on, text) {
    $('conn-dot').classList.toggle('on', on);
    $('conn-text').textContent = text;
  }

  function send(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  function currentQuality() {
    return { ...QUALITY[$('quality').value], bitrate: Number($('bitrate').value) };
  }

  function canShare() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
  }

  function randomRoom() {
    return Math.random().toString(36).slice(2, 8);
  }

  // ---------- conexão com o servidor de sinalização ----------
  function connect() {
    clearTimeout(reconnectTimer);
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}`);
    setStatus(false, 'conectando…');

    ws.onopen = () => send({ type: 'join', room: roomId });

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      handleServerMessage(msg);
    };

    ws.onclose = () => {
      closeAllPeers();
      setStatus(false, 'desconectado');
      if (!intentionalClose && roomId) {
        setStatus(false, 'reconectando…');
        reconnectTimer = setTimeout(connect, 2000);
      }
    };

    ws.onerror = () => {};
  }

  function handleServerMessage(msg) {
    switch (msg.type) {
      case 'joined':
        myId = msg.id;
        setStatus(true, 'conectado');
        for (const pid of msg.peers) createPeer(pid);
        updateUI();
        break;
      case 'peer-joined':
        createPeer(msg.id);
        updateUI();
        break;
      case 'peer-left':
        closePeer(msg.id);
        updateUI();
        break;
      case 'signal':
        onSignal(msg.from, msg.data);
        break;
      case 'error':
        toast(msg.message || 'Erro');
        leaveRoom();
        break;
    }
  }

  // ---------- WebRTC (negociação perfeita) ----------
  function createPeer(id) {
    if (peers.has(id)) return peers.get(id);

    const pc = new RTCPeerConnection({ iceServers });
    const p = {
      pc,
      makingOffer: false,
      ignoreOffer: false,
      polite: myId > id,
      senders: [],
      stream: null,
    };
    peers.set(id, p);

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) send({ type: 'signal', to: id, data: { candidate } });
    };

    pc.onnegotiationneeded = async () => {
      try {
        p.makingOffer = true;
        await pc.setLocalDescription();
        send({ type: 'signal', to: id, data: { description: pc.localDescription } });
      } catch (e) {
        console.error('negotiation', e);
      } finally {
        p.makingOffer = false;
      }
    };

    pc.ontrack = ({ track, streams }) => {
      const stream = streams[0] || new MediaStream([track]);
      p.stream = stream;
      showRemote(id, stream);
      track.onended = () => {
        if (stream.getTracks().every((t) => t.readyState === 'ended')) removeTile(id);
      };
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        p.senders.forEach(tuneSender);
      } else if (pc.connectionState === 'failed') {
        pc.restartIce();
      }
    };

    if (localStream) addLocalTracks(p);
    return p;
  }

  function closePeer(id) {
    const p = peers.get(id);
    if (!p) return;
    try { p.pc.close(); } catch {}
    peers.delete(id);
    removeTile(id);
    lastBytes.delete('in' + id);
  }

  function closeAllPeers() {
    for (const id of [...peers.keys()]) closePeer(id);
  }

  async function onSignal(from, data) {
    if (data && data.state === 'stopped') {
      removeTile(from);
      return;
    }

    const p = peers.get(from) || createPeer(from);
    const { pc } = p;

    try {
      if (data.description) {
        const desc = data.description;
        const collision = desc.type === 'offer' && (p.makingOffer || pc.signalingState !== 'stable');
        p.ignoreOffer = !p.polite && collision;
        if (p.ignoreOffer) return;

        await pc.setRemoteDescription(desc);
        if (desc.type === 'offer') {
          await pc.setLocalDescription();
          send({ type: 'signal', to: from, data: { description: pc.localDescription } });
        }
      } else if (data.candidate) {
        try {
          await pc.addIceCandidate(data.candidate);
        } catch (e) {
          if (!p.ignoreOffer) throw e;
        }
      }
    } catch (e) {
      console.error('signal', e);
    }
  }

  // ---------- envio da tela ----------
  function applyCodecPrefs(transceiver) {
    if (!window.RTCRtpSender || !RTCRtpSender.getCapabilities) return;
    const caps = RTCRtpSender.getCapabilities('video');
    if (!caps) return;

    const choice = $('codec').value.toLowerCase();
    const order = choice === 'auto' ? AUTO_CODEC_ORDER : [choice];
    const sorted = [];
    for (const mime of order) {
      sorted.push(...caps.codecs.filter((c) => c.mimeType.toLowerCase() === mime));
    }
    if (!sorted.length) {
      if (choice !== 'auto') toast('Este navegador não suporta esse codec; usando o padrão.');
      return;
    }
    const rest = caps.codecs.filter((c) => !sorted.includes(c));
    try {
      transceiver.setCodecPreferences([...sorted, ...rest]);
    } catch (e) {
      console.warn('setCodecPreferences', e);
    }
  }

  function addLocalTracks(p) {
    const q = currentQuality();
    p.senders = [];
    for (const track of localStream.getTracks()) {
      if (track.kind === 'video') {
        const tr = p.pc.addTransceiver(track, {
          direction: 'sendonly',
          streams: [localStream],
          sendEncodings: [{ maxBitrate: q.bitrate * 1000, maxFramerate: q.fps }],
        });
        applyCodecPrefs(tr);
        p.senders.push(tr.sender);
      } else {
        p.senders.push(p.pc.addTrack(track, localStream));
      }
    }
  }

  async function tuneSender(sender) {
    if (!sender.track || sender.track.kind !== 'video') return;
    try {
      const q = currentQuality();
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      const enc = params.encodings[0];
      enc.maxBitrate = q.bitrate * 1000;
      enc.maxFramerate = q.fps;
      enc.scaleResolutionDownBy = 1;
      enc.priority = 'high';
      enc.networkPriority = 'high';
      params.degradationPreference =
        $('hint').value === 'detail' ? 'maintain-resolution' : 'maintain-framerate';
      await sender.setParameters(params);
    } catch (e) {
      console.warn('setParameters', e);
    }
  }

  async function startShare() {
    if (!canShare()) {
      toast('Este navegador não consegue transmitir a tela.');
      return;
    }
    const q = currentQuality();

    try {
      localStream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: q.w },
          height: { ideal: q.h },
          frameRate: { ideal: q.fps },
        },
        audio: $('audio').checked
          ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
          : false,
        selfBrowserSurface: 'exclude',
        systemAudio: 'include',
        surfaceSwitching: 'include',
      });
    } catch (e) {
      localStream = null;
      if (e.name !== 'NotAllowedError') toast('Não foi possível capturar a tela: ' + e.message);
      return;
    }

    const vt = localStream.getVideoTracks()[0];
    if (vt) {
      vt.contentHint = $('hint').value; // 'motion' | 'detail'
      vt.onended = stopShare; // botão "Parar compartilhamento" do navegador
    }

    showLocal(localStream);
    for (const p of peers.values()) addLocalTracks(p);
    updateUI();
  }

  function stopShare() {
    if (!localStream) return;
    localStream.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    for (const [id, p] of peers) {
      for (const s of p.senders) {
        try { p.pc.removeTrack(s); } catch {}
      }
      p.senders = [];
      send({ type: 'signal', to: id, data: { state: 'stopped' } });
    }
    localStream = null;
    removeTile('local');
    updateUI();
  }

  async function applyLiveSettings() {
    if (!localStream) return;
    const q = currentQuality();
    const vt = localStream.getVideoTracks()[0];
    if (vt) {
      vt.contentHint = $('hint').value;
      try {
        await vt.applyConstraints({
          width: { ideal: q.w },
          height: { ideal: q.h },
          frameRate: { ideal: q.fps },
        });
      } catch (e) {
        console.warn('applyConstraints', e);
      }
    }
    for (const p of peers.values()) p.senders.forEach(tuneSender);
  }

  // ---------- interface: tiles ----------
  function makeTile(key, label) {
    removeTile(key);
    const el = document.createElement('div');
    el.className = 'tile';

    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;

    const tag = document.createElement('div');
    tag.className = 'tag';
    tag.textContent = label;

    const stats = document.createElement('div');
    stats.className = 'stats';
    stats.textContent = '…';

    const fs = document.createElement('button');
    fs.className = 'fs secondary';
    fs.textContent = '⛶';
    fs.title = 'Tela cheia';
    const goFull = () => {
      const fn = video.requestFullscreen || video.webkitRequestFullscreen || video.webkitEnterFullscreen;
      if (fn) fn.call(video);
    };
    fs.onclick = goFull;
    video.ondblclick = goFull;

    el.append(video, tag, stats, fs);
    $('stage').appendChild(el);
    const tile = { el, video, stats };
    tiles.set(key, tile);
    updateUI();
    return tile;
  }

  function showLocal(stream) {
    const t = makeTile('local', 'Sua tela (prévia)');
    t.video.muted = true;
    t.video.srcObject = stream;
  }

  function showRemote(id, stream) {
    let t = tiles.get(id);
    if (!t) t = makeTile(id, 'Tela de ' + id.slice(0, 4));
    if (t.video.srcObject !== stream) t.video.srcObject = stream;
    const play = t.video.play();
    if (play && play.catch) {
      play.catch(() => {
        t.video.muted = true;
        t.video.play().catch(() => {});
        toast('Toque no vídeo para ativar o som.');
        t.video.onclick = () => {
          t.video.muted = false;
          t.video.onclick = null;
        };
      });
    }
  }

  function removeTile(key) {
    const t = tiles.get(key);
    if (!t) return;
    t.video.srcObject = null;
    t.el.remove();
    tiles.delete(key);
    updateUI();
  }

  // ---------- interface: estado geral ----------
  function updateUI() {
    const inRoom = !!roomId;
    $('setup').hidden = inRoom;
    $('session').hidden = !inRoom;

    $('btn-share').hidden = !!localStream;
    $('btn-stop').hidden = !localStream;
    $('btn-share').disabled = !canShare();
    $('empty').hidden = tiles.size > 0;

    const n = peers.size + 1;
    $('peer-count').textContent = n === 1 ? '1 pessoa' : n + ' pessoas';
    $('room-label').textContent = roomId || '';

    const notice = $('notice');
    if (!canShare()) {
      notice.hidden = false;
      notice.textContent =
        'Este navegador não permite transmitir a tela (normal em celulares). Você pode assistir normalmente.';
    } else {
      notice.hidden = true;
    }
  }

  // ---------- estatísticas ----------
  let polling = false;
  async function pollStats() {
    if (polling || !roomId) return;
    polling = true;
    try {
      for (const [id, p] of peers) {
        const tile = tiles.get(id);
        if (!tile) continue;
        const report = await p.pc.getStats();
        const codecs = {};
        report.forEach((r) => { if (r.type === 'codec') codecs[r.id] = r.mimeType; });
        report.forEach((r) => {
          if (r.type !== 'inbound-rtp' || r.kind !== 'video') return;
          const key = 'in' + id;
          const prev = lastBytes.get(key);
          lastBytes.set(key, { b: r.bytesReceived, t: r.timestamp });
          const kbps = prev ? ((r.bytesReceived - prev.b) * 8) / (r.timestamp - prev.t) : 0;
          const codec = (codecs[r.codecId] || '').replace('video/', '');
          tile.stats.textContent =
            `${r.frameWidth || '?'}×${r.frameHeight || '?'} · ${Math.round(r.framesPerSecond || 0)} fps · ` +
            `${(kbps / 1000).toFixed(1)} Mbps${codec ? ' · ' + codec : ''}`;
        });
      }

      const local = tiles.get('local');
      if (local && localStream) {
        for (const p of peers.values()) {
          if (!p.senders.length) continue;
          const report = await p.pc.getStats();
          let line = null;
          report.forEach((r) => {
            if (r.type !== 'outbound-rtp' || r.kind !== 'video') return;
            const key = 'out' + r.id;
            const prev = lastBytes.get(key);
            lastBytes.set(key, { b: r.bytesSent, t: r.timestamp });
            const kbps = prev ? ((r.bytesSent - prev.b) * 8) / (r.timestamp - prev.t) : 0;
            const limit =
              r.qualityLimitationReason && r.qualityLimitationReason !== 'none'
                ? ` · limitado por ${r.qualityLimitationReason === 'cpu' ? 'CPU' : 'rede'}`
                : '';
            line =
              `${r.frameWidth || '?'}×${r.frameHeight || '?'} · ${Math.round(r.framesPerSecond || 0)} fps · ` +
              `${(kbps / 1000).toFixed(1)} Mbps${limit}`;
          });
          if (line) {
            local.stats.textContent = 'Enviando: ' + line;
            break;
          }
        }
      }
    } catch (e) {
      console.warn('stats', e);
    } finally {
      polling = false;
    }
  }
  setInterval(pollStats, 1000);

  // ---------- sala ----------
  async function acquireWakeLock() {
    try {
      if ('wakeLock' in navigator && !wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch {}
  }

  function joinRoom(code) {
    code = (code || '').trim().toLowerCase();
    if (!code) {
      toast('Digite um código de sala.');
      return;
    }
    roomId = code;
    intentionalClose = false;
    history.replaceState(null, '', '#' + encodeURIComponent(code));
    updateUI();
    connect();
    acquireWakeLock();
  }

  function leaveRoom() {
    intentionalClose = true;
    clearTimeout(reconnectTimer);
    stopShare();
    closeAllPeers();
    if (ws) { try { ws.close(); } catch {} ws = null; }
    if (wakeLock) { try { wakeLock.release(); } catch {} wakeLock = null; }
    roomId = null;
    myId = null;
    history.replaceState(null, '', location.pathname);
    setStatus(false, 'desconectado');
    updateUI();
  }

  // ---------- eventos ----------
  $('btn-join').onclick = () => joinRoom($('room').value);
  $('room').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom($('room').value); });
  $('btn-new').onclick = () => {
    const code = randomRoom();
    $('room').value = code;
    joinRoom(code);
  };
  $('btn-share').onclick = startShare;
  $('btn-stop').onclick = stopShare;
  $('btn-leave').onclick = leaveRoom;
  $('btn-copy').onclick = async () => {
    const link = `${location.origin}/#${encodeURIComponent(roomId)}`;
    try {
      await navigator.clipboard.writeText(link);
      toast('Link copiado!');
    } catch {
      prompt('Copie o link:', link);
    }
  };
  ['quality', 'bitrate', 'hint'].forEach((id) => $(id).addEventListener('change', applyLiveSettings));
  $('codec').addEventListener('change', () => {
    if (localStream) toast('O codec novo vale na próxima vez que você compartilhar.');
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && roomId) acquireWakeLock();
  });

  // ---------- início ----------
  fetch('/config')
    .then((r) => r.json())
    .then((c) => { if (c.iceServers && c.iceServers.length) iceServers = c.iceServers; })
    .catch(() => {});

  const hash = decodeURIComponent(location.hash.replace(/^#/, ''));
  if (hash) $('room').value = hash;

  updateUI();
})();
