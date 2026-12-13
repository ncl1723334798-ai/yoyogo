(() => {
'use strict';
const $ = id => document.getElementById(id);
const PREFIX = 'magicfreeze-';
const ICE = { config: { iceServers: [
  { urls: 'stun:stun.qq.com:3478' },
  { urls: 'stun:stun.miwifi.com:3478' },
  { urls: 'stun:stun.chat.bilibili.com:3478' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  {
    // Open Relay 公共免费 TURN（metered.ca 官方文档公开的演示账号，可能限速/不稳定）
    urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443', 'turns:openrelay.metered.ca:443?transport=tcp'],
    username: 'openrelayproject',
    credential: 'openrelayproject'
  }
] } };
const params = new URLSearchParams(location.search);
const roomParam = params.get('room');

function show(id) { ['home', 'magician', 'audience'].forEach(s => $(s).classList.toggle('hidden', s !== id)); }
function toast(t) { const e = $('toast'); e.textContent = t; e.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => e.classList.remove('show'), 1600); }
async function keepAwake() { try { await navigator.wakeLock?.request('screen'); } catch (e) {} }
function silentStream() { // 无麦克风时的静音轨，保证 WebRTC 通话可建立
  const ac = new (window.AudioContext || window.webkitAudioContext)();
  const osc = ac.createOscillator(), g = ac.createGain(), dst = ac.createMediaStreamDestination();
  g.gain.value = 0.0001; osc.connect(g); g.connect(dst); osc.start();
  return dst.stream;
}
async function safePlayVideo(el, onMutedFallback) {
  el.playsInline = true;
  el.muted = false;
  try { await el.play(); }
  catch (e) {
    // 移动端自动播放拦截带声音视频时，先静音出画面，再引导用户点一下恢复声音
    el.muted = true;
    await el.play().catch(() => {});
    onMutedFallback?.();
  }
}

if (roomParam) { show('audience'); initAudience(roomParam); }
else {
  $('btnMagician').onclick = () => { show('magician'); initMagician(); };
  $('btnAudience').onclick = () => {
    let def = '';
    try { def = localStorage.getItem('mf_last_room') || ''; } catch (e) {}
    const r = prompt('请输入魔术师的固定访问码', def);
    if (r && r.trim()) {
      const code = r.trim();
      try { localStorage.setItem('mf_last_room', code); } catch (e) {}
      show('audience'); initAudience(code);
    }
  };
}

/* ================= 魔术师端 ================= */
async function initMagician() {
  const cv = $('cv'), ctx = cv.getContext('2d', { alpha: false });
  const video = $('src');
  // 必须在点击按钮的同步手势内创建/唤醒 AudioContext，否则 iOS Safari 会被静音挂起
  const AC = window.AudioContext || window.webkitAudioContext;
  const actx = AC ? new AC() : null;
  if (actx && actx.state !== 'running') actx.resume().catch(() => {});

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true }
    });
  } catch (e) { actx?.close(); alert('无法打开摄像头/麦克风：' + e.message + '\n请使用 HTTPS 并允许权限'); show('home'); return; }
  video.srcObject = stream; await video.play().catch(() => {});
  // 等待真实分辨率就绪并画第 1 帧，避免 captureStream 在 300x150 初始化后改尺寸导致远端解码黑屏
  if (!video.videoWidth) {
    await new Promise(res => {
      const done = () => { if (video.videoWidth) { video.removeEventListener('loadedmetadata', done); res(); } };
      video.addEventListener('loadedmetadata', done);
      setTimeout(res, 1500);
    });
  }
  if (video.videoWidth) { cv.width = video.videoWidth; cv.height = video.videoHeight; ctx.drawImage(video, 0, 0, cv.width, cv.height); }
  keepAwake();

  // 输出流：canvas 画面 + 独立克隆的麦克风音轨（闭麦推流时不影响本地声控）
  const out = cv.captureStream(30);
  const sendAudioTracks = stream.getAudioTracks().map(t => t.clone());
  sendAudioTracks.forEach(t => out.addTrack(t));
  let muteOut = false, mutePip = false;

  /* ---- 状态 ---- */
  let frozen = false, mode = 'local', loopMode = true, lumaSync = true;
  let guideOn = false, onionOn = false, guideAlpha = 1, guideSolid = true, edgeFilter = 45;
  let xrayOn = false, xrayAlpha = 0.55, xrayUserSet = false;
  let sel = null;               // 归一化 {x,y,w,h}
  let frozenRect = null, feather = 20, noiseAmt = 6, driftAmp = 0.8;
  let nudgeX = 0, nudgeY = 0;
  const PAD = 4;                // 多裁 4px 边距，防止微漂移露黑边
  const tex = document.createElement('canvas'), maskCv = document.createElement('canvas');
  const tCtx = tex.getContext('2d');
  const guideCv = $('guideCv'), gCtx = guideCv.getContext('2d');
  let edgeCv = null, edgeSolidCv = null, edgeData = null, onionCv = null;

  // 1. 微循环环形缓冲（约 0.5s = 15 帧）
  const RING_MAX = 15;
  let ring = [], ringW = 0, ringH = 0;
  let frozenFrames = [], playIdx = 0, playDir = 1;

  // 2. 预生成实时噪点纹理（128x128，纯 GPU 平铺，零逐像素开销）
  const noiseCv = document.createElement('canvas');
  noiseCv.width = noiseCv.height = 128;
  {
    const nc = noiseCv.getContext('2d'), img = nc.createImageData(128, 128), d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const v = Math.random() < 0.5 ? 255 : 0;
      d[i] = d[i + 1] = d[i + 2] = v;
      d[i + 3] = Math.floor(Math.random() * 140);
    }
    nc.putImageData(img, 0, 0);
  }
  const noisePat = tCtx.createPattern(noiseCv, 'repeat');

  // 3. 周围光影采样（16x16 极速降采样）
  const lumaCv = document.createElement('canvas');
  lumaCv.width = lumaCv.height = 16;
  const lumaCtx = lumaCv.getContext('2d', { willReadFrequently: true });
  let baseLuma = 0, smoothGain = 1;

  function getTargetRect() {
    if (!cv.width) return null;
    if (mode === 'full') return { x: 0, y: 0, w: cv.width, h: cv.height };
    if (!sel) return null;
    const r = { x: Math.round(sel.x * cv.width), y: Math.round(sel.y * cv.height), w: Math.round(sel.w * cv.width), h: Math.round(sel.h * cv.height) };
    r.w = Math.max(2, Math.min(r.w, cv.width - r.x));
    r.h = Math.max(2, Math.min(r.h, cv.height - r.y));
    return r;
  }

  function clearRing() { ring = []; ringW = ringH = 0; }

  function getCapRect(r) {
    const x0 = Math.max(0, r.x - PAD), y0 = Math.max(0, r.y - PAD);
    const x1 = Math.min(cv.width, r.x + r.w + PAD), y1 = Math.min(cv.height, r.y + r.h + PAD);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, padL: r.x - x0, padT: r.y - y0 };
  }

  function pushRing(r) {
    const cr = getCapRect(r);
    if (ringW !== cr.w || ringH !== cr.h) { clearRing(); ringW = cr.w; ringH = cr.h; }
    let f;
    if (ring.length < RING_MAX) {
      f = document.createElement('canvas'); f.width = cr.w; f.height = cr.h;
    } else {
      f = ring.shift();
    }
    f.getContext('2d').drawImage(video, cr.x, cr.y, cr.w, cr.h, 0, 0, cr.w, cr.h);
    f._padL = cr.padL; f._padT = cr.padT;
    ring.push(f);
  }

  function sampleBorderLuma(r) {
    if (mode === 'full' || !cv.width) return 0;
    lumaCtx.drawImage(video, 0, 0, 16, 16);
    const d = lumaCtx.getImageData(0, 0, 16, 16).data;
    const x0 = r.x / cv.width, y0 = r.y / cv.height, x1 = (r.x + r.w) / cv.width, y1 = (r.y + r.h) / cv.height;
    let sum = 0, cnt = 0, fbSum = 0, fbCnt = 0;
    for (let py = 0; py < 16; py++) {
      const ny = (py + 0.5) / 16;
      for (let px = 0; px < 16; px++) {
        const nx = (px + 0.5) / 16;
        if (nx >= x0 && nx <= x1 && ny >= y0 && ny <= y1) continue;
        const i = (py * 16 + px) * 4;
        const y = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        fbSum += y; fbCnt++;
        if (nx >= x0 - 0.18 && nx <= x1 + 0.18 && ny >= y0 - 0.18 && ny <= y1 + 0.18) { sum += y; cnt++; }
      }
    }
    return cnt > 0 ? sum / cnt : (fbCnt > 0 ? fbSum / fbCnt : 0);
  }

  /* ===== 容错 1：解除定格柔化淡出（Cross-Fade） ===== */
  let fadeMs = 200, fade = null, lastDrawX = 0, lastDrawY = 0;
  const fadeCv = document.createElement('canvas');
  function startFade() {
    if (fadeMs <= 0 || !frozenRect || !tex.width) { fade = null; return; }
    fadeCv.width = tex.width; fadeCv.height = tex.height;
    fadeCv.getContext('2d').drawImage(tex, 0, 0);
    fade = { t0: performance.now(), x: lastDrawX, y: lastDrawY };
  }

  /* ===== 容错 2：挥手遮挡自动解除 ===== */
  let waveOn = false, waveThr = 0.35, wave = null;
  const WN = 24;
  const waveCv = document.createElement('canvas'); waveCv.width = waveCv.height = WN;
  const waveCtx = waveCv.getContext('2d', { willReadFrequently: true });
  function sampleWave(r) { // 取定格框中心 60% 区域，降采样 + 去均值（抗自动曝光）
    waveCtx.drawImage(video, r.x + r.w * 0.2, r.y + r.h * 0.2, r.w * 0.6, r.h * 0.6, 0, 0, WN, WN);
    const d = waveCtx.getImageData(0, 0, WN, WN).data;
    const g = new Float32Array(WN * WN); let m = 0;
    for (let i = 0; i < g.length; i++) { const v = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]; g[i] = v; m += v; }
    m /= g.length; for (let i = 0; i < g.length; i++) g[i] -= m;
    return g;
  }
  function diffRatio(a, b) { let c = 0; for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 26) c++; return c / a.length; }
  function waveInit(r) { const s = sampleWave(r); wave = { base: s, prev: s, state: 0, hit: 0, t0: 0, peak: 0, calm: 0, armedAt: performance.now() + 500 }; }
  function waveTick(r) {
    if (!wave) return;
    const cur = sampleWave(r), now = performance.now();
    if (now < wave.armedAt) { wave.prev = cur; return; }   // 刚定格 0.5s 内不检测，避免自己触发
    const dBase = diffRatio(cur, wave.base), dMove = diffRatio(cur, wave.prev);
    wave.prev = cur;
    if (wave.state === 0) {
      if (dBase > waveThr) { if (++wave.hit >= 2) { wave.state = 1; wave.t0 = now; wave.peak = dBase; wave.calm = 0; } }
      else wave.hit = 0;
    } else {
      wave.peak = Math.max(wave.peak, dBase);
      wave.calm = dMove < 0.05 ? wave.calm + 1 : 0;
      if (now - wave.t0 > 5000) { wave.state = 0; wave.hit = 0; wave.base = cur; return; } // 手停太久：重置基准，不误触
      // 已遮挡 ≥150ms，且画面重新稳定（手已离开），且差异相对峰值明显回落
      if (now - wave.t0 > 150 && wave.calm >= 4 && dBase < wave.peak * 0.6) unfreeze();
    }
  }

  /* ===== 容错 3：桌面微晃自动对齐（锚点块匹配 ±8px） ===== */
  let alignOn = true, anchor = null, alignDx = 0, alignDy = 0, lastGuideAlign = '0,0';
  const AP = 24, AR = 4;                 // 半分辨率下：模板 24px，搜索 ±4px（=全分辨率 ±8px）
  const aCv = document.createElement('canvas'); aCv.width = aCv.height = AP + AR * 2;
  const aCtx = aCv.getContext('2d', { willReadFrequently: true });
  const pCv = document.createElement('canvas'), pCtx = pCv.getContext('2d', { willReadFrequently: true });
  function grabAnchor(ax, ay) { // 全分辨率 (ax-8,ay-8,64,64) -> 32x32 灰度去均值
    aCtx.drawImage(video, ax - AR * 2, ay - AR * 2, (AP + AR * 2) * 2, (AP + AR * 2) * 2, 0, 0, AP + AR * 2, AP + AR * 2);
    const d = aCtx.getImageData(0, 0, AP + AR * 2, AP + AR * 2).data, g = new Float32Array(d.length / 4);
    for (let i = 0; i < g.length; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
    return g;
  }
  function pickAnchor(r) {
    if (mode === 'full') return null;
    const q = 4, sw = Math.floor(cv.width / q), sh = Math.floor(cv.height / q), P = 12; // 48px 方块
    pCv.width = sw; pCv.height = sh; pCtx.drawImage(video, 0, 0, sw, sh);
    const d = pCtx.getImageData(0, 0, sw, sh).data, g = new Float32Array(sw * sh);
    for (let i = 0; i < g.length; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
    const rx0 = r.x / q - 4, ry0 = r.y / q - 4, rx1 = (r.x + r.w) / q + 4, ry1 = (r.y + r.h) / q + 4;
    const M = 3; let best = null;
    for (let y = M; y <= sh - P - M; y += 3) for (let x = M; x <= sw - P - M; x += 3) {
      if (x < rx1 && x + P > rx0 && y < ry1 && y + P > ry0) continue; // 不能压到选框（物体会被换走）
      let s = 0;
      for (let j = 0; j < P - 1; j++) for (let i = 0; i < P - 1; i++) {
        const k = (y + j) * sw + x + i;
        s += Math.abs(g[k + 1] - g[k]) + Math.abs(g[k + sw] - g[k]);
      }
      const cx = x + P / 2 - (rx0 + rx1) / 2, cy = y + P / 2 - (ry0 + ry1) / 2;
      const score = s / (1 + Math.hypot(cx, cy) / Math.max(sw, sh) * 1.5); // 略偏好靠近选框的块
      if (!best || score > best.score) best = { score, avg: s / (P * P), x: x * q, y: y * q };
    }
    return best && best.avg > 7 ? best : null;
  }
  function alignInit(r) {
    anchor = null; alignDx = alignDy = 0;
    const a = alignOn && cv.width ? pickAnchor(r) : null;
    if (a) { a.tpl = grabAnchor(a.x, a.y); a.cw = cv.width; anchor = a; }
    $('alignState').textContent = !alignOn ? '自动对齐：已关闭' : (a ? '自动对齐：已锁定锚点 ✔' : (mode === 'full' ? '自动对齐：全屏模式不支持' : '自动对齐：未找到高对比锚点（桌面太素/框太大）'));
  }
  function alignTick() {
    if (!anchor || !alignOn || cv.width !== anchor.cw) return;
    const cur = grabAnchor(anchor.x, anchor.y), S = AP + AR * 2, tpl = anchor.tpl;
    // 模板：取 tpl 中心 AP×AP 并去均值
    let tm = 0; for (let j = 0; j < AP; j++) for (let i = 0; i < AP; i++) tm += tpl[(j + AR) * S + i + AR]; tm /= AP * AP;
    let best = 1e9, bx = 0, by = 0;
    for (let oy = -AR; oy <= AR; oy++) for (let ox = -AR; ox <= AR; ox++) {
      let cm = 0;
      for (let j = 0; j < AP; j++) for (let i = 0; i < AP; i++) cm += cur[(j + AR + oy) * S + i + AR + ox];
      cm /= AP * AP;
      let sad = 0;
      for (let j = 0; j < AP; j++) for (let i = 0; i < AP; i++)
        sad += Math.abs((cur[(j + AR + oy) * S + i + AR + ox] - cm) - (tpl[(j + AR) * S + i + AR] - tm));
      if (sad < best) { best = sad; bx = ox; by = oy; }
    }
    if (best / (AP * AP) > 14) return;   // 匹配太差（手挡住了锚点/大幅变光）：保持上一次补偿
    const tx = bx * 2, ty = by * 2;      // 半分辨率 -> 全分辨率
    alignDx = alignDx * 0.6 + tx * 0.4; alignDy = alignDy * 0.6 + ty * 0.4;
    if (Math.abs(alignDx) < 0.6) alignDx = 0; if (Math.abs(alignDy) < 0.6) alignDy = 0;
    const key = Math.round(alignDx) + ',' + Math.round(alignDy);
    if (key !== lastGuideAlign) { lastGuideAlign = key; drawGuide(); }
  }

  /* ---- 渲染循环 ---- */
  function loop() {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (vw && (cv.width !== vw || cv.height !== vh)) { cv.width = vw; cv.height = vh; layoutBox(); clearRing(); }
    if (vw) {
      ctx.drawImage(video, 0, 0, cv.width, cv.height);
      if (!frozen) {
        if (!drag) { const r = getTargetRect(); if (r) pushRing(r); }
        if (fade) {   // 解除定格后：贴图在 fadeMs 内淡出
          const k = 1 - (performance.now() - fade.t0) / fadeMs;
          if (k <= 0) fade = null;
          else { ctx.globalAlpha = k * k * (3 - 2 * k); ctx.drawImage(fadeCv, fade.x, fade.y); ctx.globalAlpha = 1; }
        }
      } else if (frozenRect && frozenFrames.length) {
        fade = null;
        if (lumaSync && mode !== 'full' && baseLuma > 0) {
          const cur = sampleBorderLuma(frozenRect);
          if (cur > 0) {
            const target = Math.max(0.72, Math.min(1.35, cur / Math.max(8, baseLuma)));
            smoothGain = smoothGain * 0.85 + target * 0.15;
          }
        } else {
          smoothGain = 1;
        }
        if (alignOn) alignTick();
        renderFrozenFrame();
        let dx = 0, dy = 0;
        if (driftAmp > 0) {
          const sec = performance.now() * 0.001;
          dx = driftAmp * (0.65 * Math.sin(sec * 0.73) + 0.35 * Math.sin(sec * 1.61 + 1.2));
          dy = driftAmp * (0.65 * Math.sin(sec * 0.59 + 2.4) + 0.35 * Math.sin(sec * 1.37 + 0.5));
        }
        // 全屏或贴近画布边缘时，仅在安全余量内偏移，防止贴边选框被拉出一条缝
        const touchL = frozenRect.x <= 4, touchR = frozenRect.x + frozenRect.w >= cv.width - 4;
        const touchT = frozenRect.y <= 4, touchB = frozenRect.y + frozenRect.h >= cv.height - 4;
        let drawX = mode === 'full' ? 0 : frozenRect.x + nudgeX + dx + (anchor ? alignDx : 0);
        let drawY = mode === 'full' ? 0 : frozenRect.y + nudgeY + dy + (anchor ? alignDy : 0);
        if (touchL && touchR) drawX = 0;
        else if (touchL) drawX = Math.min(0, drawX);
        else if (touchR) drawX = Math.max(cv.width - frozenRect.w, drawX);
        if (touchT && touchB) drawY = 0;
        else if (touchT) drawY = Math.min(0, drawY);
        else if (touchB) drawY = Math.max(cv.height - frozenRect.h, drawY);
        lastDrawX = drawX; lastDrawY = drawY;
        ctx.drawImage(tex, drawX, drawY);
        if (waveOn && frozen) waveTick(frozenRect);
      }
    }
    audioTick();
  }
  // rAF 驱动 + 定时器兜底：页面切后台/rAF 被暂停时仍持续往 canvas 出帧，避免推流黑屏
  let lastTick = 0;
  function rafLoop() { lastTick = performance.now(); loop(); requestAnimationFrame(rafLoop); }
  setInterval(() => { if (performance.now() - lastTick > 120) { lastTick = performance.now(); loop(); } }, 66);

  /* ---- 羽化蒙版 / 活体合成 ---- */
  function buildMask() {
    if (!frozenRect) return;
    const { x: rx, y: ry, w, h } = frozenRect;
    maskCv.width = w; maskCv.height = h;
    const m = maskCv.getContext('2d');
    const f = mode === 'full' ? 0 : Math.min(feather, (Math.min(w, h) / 2) - 1);
    // 贴近画布四条外边界的边不做羽化，100% 实心封死到最边缘，彻底不漏边
    const fL = rx <= 4 ? 0 : f;
    const fR = (rx + w >= cv.width - 4) ? 0 : f;
    const fT = ry <= 4 ? 0 : f;
    const fB = (ry + h >= cv.height - 4) ? 0 : f;
    if (fL < 1 && fR < 1 && fT < 1 && fB < 1) { m.fillStyle = '#fff'; m.fillRect(0, 0, w, h); return; }
    const img = m.createImageData(w, h), d = img.data;
    for (let y = 0; y < h; y++) {
      const aT = fT >= 1 ? Math.min(1, (y + 0.5) / fT) : 1;
      const aB = fB >= 1 ? Math.min(1, (h - y - 0.5) / fB) : 1;
      const ay = Math.min(aT, aB);
      for (let x = 0; x < w; x++) {
        const aL = fL >= 1 ? Math.min(1, (x + 0.5) / fL) : 1;
        const aR = fR >= 1 ? Math.min(1, (w - x - 0.5) / fR) : 1;
        const a = Math.min(aL, aR) * ay;
        const p = (y * w + x) * 4;
        d[p] = d[p + 1] = d[p + 2] = 255;
        d[p + 3] = Math.round(255 * a * a * (3 - 2 * a));
      }
    }
    m.putImageData(img, 0, 0);
  }

  function renderFrozenFrame() {
    const { w, h } = frozenRect;
    if (tex.width !== w || tex.height !== h) { tex.width = w; tex.height = h; }

    let src;
    if (loopMode && frozenFrames.length > 1) {
      src = frozenFrames[playIdx];
      playIdx += playDir;
      if (playIdx >= frozenFrames.length - 1) { playIdx = frozenFrames.length - 1; playDir = -1; }
      else if (playIdx <= 0) { playIdx = 0; playDir = 1; }
    } else {
      src = frozenFrames[frozenFrames.length - 1];
    }

    tCtx.globalCompositeOperation = 'copy';
    tCtx.globalAlpha = 1;
    const padL = src._padL || 0, padT = src._padT || 0;
    // 从多裁 4px 边距的源帧中截取核心区域；全屏模式下将微漂移吃进源图采样偏移，防止露黑边
    let sx = padL, sy = padT, sw = w, sh = h;
    if (mode === 'full' && driftAmp > 0) {
      const sec = performance.now() * 0.001;
      const p = Math.min(4, Math.ceil(driftAmp));
      sx = p + driftAmp * (0.65 * Math.sin(sec * 0.73) + 0.35 * Math.sin(sec * 1.61 + 1.2));
      sy = p + driftAmp * (0.65 * Math.sin(sec * 0.59 + 2.4) + 0.35 * Math.sin(sec * 1.37 + 0.5));
      sw = w - p * 2; sh = h - p * 2;
    }
    tCtx.drawImage(src, sx, sy, sw, sh, 0, 0, w, h);

    // 实时动态噪点（ISO 颗粒）
    if (noiseAmt > 0 && noisePat) {
      const ox = -Math.floor(Math.random() * 128), oy = -Math.floor(Math.random() * 128);
      tCtx.save();
      tCtx.globalCompositeOperation = 'overlay';
      tCtx.globalAlpha = noiseAmt / 100;
      tCtx.fillStyle = noisePat;
      tCtx.translate(ox, oy);
      tCtx.fillRect(-ox, -oy, w, h);
      tCtx.restore();
    }

    // 周围光影同步补偿（100% 兼容 iOS/Android，不依赖 ctx.filter）
    if (lumaSync && Math.abs(smoothGain - 1) > 0.008) {
      tCtx.save();
      if (smoothGain > 1) {
        tCtx.globalCompositeOperation = 'lighter';
        tCtx.globalAlpha = Math.min(0.32, (smoothGain - 1) * 0.65);
        tCtx.fillStyle = '#fff';
      } else {
        tCtx.globalCompositeOperation = 'source-atop';
        tCtx.globalAlpha = Math.min(0.4, (1 - smoothGain) * 0.85);
        tCtx.fillStyle = '#000';
      }
      tCtx.fillRect(0, 0, w, h);
      tCtx.restore();
    }

    // 羽化裁剪（保证噪点与光影补偿不溢出边缘）
    if (mode !== 'full' && feather >= 1) {
      tCtx.globalCompositeOperation = 'destination-in';
      tCtx.globalAlpha = 1;
      tCtx.drawImage(maskCv, 0, 0);
    }
    tCtx.globalCompositeOperation = 'source-over';
  }

  function renderEdgeCanvases() {
    if (!edgeData) { edgeCv = null; edgeSolidCv = null; return; }
    const { gw, gh, nms, avg } = edgeData;
    // 轮廓过滤 10~95 映射为自适应阈值倍率（兼顾白色明暗边与彩色边，同时保留 NMS 去宽阴影）
    const ratio = 0.55 + Math.pow(edgeFilter / 100, 1.6) * 4.5;
    const thr = Math.max(18, avg * ratio);
    const hit = new Uint8Array(gw * gh);

    const tmp = document.createElement('canvas'); tmp.width = gw; tmp.height = gh;
    const tc = tmp.getContext('2d'), outId = tc.createImageData(gw, gh), od = outId.data;
    for (let y = 1; y < gh - 1; y++) {
      for (let x = 1; x < gw - 1; x++) {
        const i = y * gw + x;
        if (nms[i] > thr) {
          hit[i] = 1;
          const p = i * 4;
          od[p] = 0; od[p + 1] = 255; od[p + 2] = 204; od[p + 3] = 240;
        }
      }
    }
    tc.putImageData(outId, 0, 0);
    edgeCv = tmp;

    // 超清纯实线版：1px 黑底描边 + 100% 不透明高亮纯青色实线
    const stmp = document.createElement('canvas'); stmp.width = gw; stmp.height = gh;
    const stc = stmp.getContext('2d'), sid = stc.createImageData(gw, gh), sd = sid.data;
    for (let y = 1; y < gh - 1; y++) {
      for (let x = 1; x < gw - 1; x++) {
        const i = y * gw + x, p = i * 4;
        if (hit[i]) {
          sd[p] = 0; sd[p + 1] = 255; sd[p + 2] = 204; sd[p + 3] = 255;
        } else if (hit[i - 1] || hit[i + 1] || hit[i - gw] || hit[i + gw]) {
          sd[p] = 0; sd[p + 1] = 0; sd[p + 2] = 0; sd[p + 3] = 230;
        }
      }
    }
    stc.putImageData(sid, 0, 0);
    edgeSolidCv = stmp;
  }

  function buildEdgeAndOnion(src, r) {
    const padL = src._padL || 0, padT = src._padT || 0;
    const oc = document.createElement('canvas'); oc.width = r.w; oc.height = r.h;
    oc.getContext('2d').drawImage(src, padL, padT, r.w, r.h, 0, 0, r.w, r.h);
    onionCv = oc;

    // 降采样到最大边 320px：3x3 高斯去噪 + 亮度/色彩双梯度 + NMS 细化（压制阴影和木纹）
    const maxS = 320, sc = Math.min(1, maxS / Math.max(r.w, r.h));
    const gw = Math.max(8, Math.round(r.w * sc)), gh = Math.max(8, Math.round(r.h * sc));
    const tmp = document.createElement('canvas'); tmp.width = gw; tmp.height = gh;
    const tc = tmp.getContext('2d'); tc.drawImage(oc, 0, 0, gw, gh);
    const d = tc.getImageData(0, 0, gw, gh).data, N = gw * gh;

    const Y0 = new Float32Array(N), RG0 = new Float32Array(N), BY0 = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const r0 = d[i * 4], g0 = d[i * 4 + 1], b0 = d[i * 4 + 2];
      const y = 0.299 * r0 + 0.587 * g0 + 0.114 * b0;
      Y0[i] = y; RG0[i] = r0 - g0; BY0[i] = b0 - y;
    }

    // 3x3 高斯平滑，抹掉桌面细木纹与相机噪点
    const blur = arr => {
      const out = new Float32Array(N);
      for (let y = 1; y < gh - 1; y++) {
        for (let x = 1; x < gw - 1; x++) {
          const i = y * gw + x;
          out[i] = (arr[i - gw - 1] + 2 * arr[i - gw] + arr[i - gw + 1] +
                    2 * arr[i - 1] + 4 * arr[i] + 2 * arr[i + 1] +
                    arr[i + gw - 1] + 2 * arr[i + gw] + arr[i + gw + 1]) * 0.0625;
        }
      }
      return out;
    };
    const Y = blur(Y0), RG = blur(RG0), BY = blur(BY0);

    const mag = new Float32Array(N), gxA = new Float32Array(N), gyA = new Float32Array(N);
    let sum = 0, cnt = 0;
    const sobel = (arr, i) => {
      const gx = -arr[i - gw - 1] + arr[i - gw + 1] - 2 * arr[i - 1] + 2 * arr[i + 1] - arr[i + gw - 1] + arr[i + gw + 1];
      const gy = -arr[i - gw - 1] - 2 * arr[i - gw] - arr[i - gw + 1] + arr[i + gw - 1] + 2 * arr[i + gw] + arr[i + gw + 1];
      return [gx, gy];
    };
    for (let y = 2; y < gh - 2; y++) {
      for (let x = 2; x < gw - 2; x++) {
        const i = y * gw + x;
        const [gxY, gyY] = sobel(Y, i);
        const [gx1, gy1] = sobel(RG, i);
        const [gx2, gy2] = sobel(BY, i);
        const mY = Math.hypot(gxY, gyY);
        const mC = (Math.hypot(gx1, gy1) + Math.hypot(gx2, gy2)) * 0.75;
        const m = Math.max(mY, mC); // 取亮度边与色彩边最大值，避免彩色图案压掉白色扑克牌边框
        mag[i] = m; gxA[i] = gxY; gyA[i] = gyY;
        sum += m; cnt++;
      }
    }

    // 4 方向非极大值抑制（NMS）：把宽阴影过渡带削成单像素锐利脊线
    const nms = new Float32Array(N);
    for (let y = 2; y < gh - 2; y++) {
      for (let x = 2; x < gw - 2; x++) {
        const i = y * gw + x, m = mag[i];
        if (m <= 0) continue;
        const ax = Math.abs(gxA[i]), ay = Math.abs(gyA[i]);
        let a, b;
        if (ax > ay * 2.414) { a = mag[i - 1]; b = mag[i + 1]; }
        else if (ay > ax * 2.414) { a = mag[i - gw]; b = mag[i + gw]; }
        else if ((gxA[i] > 0) === (gyA[i] > 0)) { a = mag[i - gw - 1]; b = mag[i + gw + 1]; }
        else { a = mag[i - gw + 1]; b = mag[i + gw - 1]; }
        if (m >= a && m >= b) nms[i] = m;
      }
    }

    edgeData = { gw, gh, nms, avg: sum / Math.max(1, cnt) };
    renderEdgeCanvases();
  }

  function drawGuide() {
    const W = innerWidth, H = innerHeight;
    if (guideCv.width !== W || guideCv.height !== H) { guideCv.width = W; guideCv.height = H; }
    gCtx.clearRect(0, 0, W, H);
    if (!guideOn && !onionOn) return;
    const c = content();

    // 确定显示矩形在屏幕上的位置
    let gx, gy, gw, gh;
    if (frozen && frozenRect && cv.width) {
      const ox = mode === 'full' ? 0 : nudgeX + (anchor ? alignDx : 0), oy = mode === 'full' ? 0 : nudgeY + (anchor ? alignDy : 0);
      gx = c.x + ((frozenRect.x + ox) / cv.width) * c.w;
      gy = c.y + ((frozenRect.y + oy) / cv.height) * c.h;
      gw = (frozenRect.w / cv.width) * c.w;
      gh = (frozenRect.h / cv.height) * c.h;
    } else if (sel && mode === 'local') {
      gx = c.x + sel.x * c.w; gy = c.y + sel.y * c.h;
      gw = sel.w * c.w; gh = sel.h * c.h;
    } else if (mode === 'full') {
      gx = c.x; gy = c.y; gw = c.w; gh = c.h;
    } else {
      return;
    }

    // 1. 洋葱皮高清原图残像（仅定格时且开启开关）
    if (frozen && onionOn && onionCv) {
      gCtx.save();
      gCtx.globalAlpha = xrayAlpha;
      gCtx.drawImage(onionCv, gx, gy, gw, gh);
      gCtx.restore();
    }

    if (!guideOn) return;

    // 2. 自动提取的物体边缘轮廓线（定格时）
    const curEdge = guideSolid ? edgeSolidCv : edgeCv;
    if (frozen && curEdge) {
      gCtx.save();
      gCtx.globalAlpha = guideSolid ? 1 : guideAlpha;
      gCtx.imageSmoothingEnabled = !guideSolid;
      gCtx.drawImage(curEdge, gx, gy, gw, gh);
      gCtx.restore();
    }

    // 3. 中心十字准星（选框存在时始终显示，方便摆物对准）
    const cx = gx + gw / 2, cy = gy + gh / 2, arm = Math.min(18, Math.min(gw, gh) * 0.22);
    gCtx.save();
    if (guideSolid) {
      gCtx.globalAlpha = 0.9;
      gCtx.strokeStyle = '#000';
      gCtx.lineWidth = 3.2;
      gCtx.beginPath();
      gCtx.moveTo(cx - arm, cy); gCtx.lineTo(cx + arm, cy);
      gCtx.moveTo(cx, cy - arm); gCtx.lineTo(cx, cy + arm);
      gCtx.stroke();
    }
    gCtx.globalAlpha = guideSolid ? 1 : 0.65 * guideAlpha;
    gCtx.strokeStyle = '#00ffcc';
    gCtx.lineWidth = guideSolid ? 1.6 : 1.2;
    gCtx.beginPath();
    gCtx.moveTo(cx - arm, cy); gCtx.lineTo(cx + arm, cy);
    gCtx.moveTo(cx, cy - arm); gCtx.lineTo(cx, cy + arm);
    gCtx.stroke();
    gCtx.restore();
  }

  function freeze() {
    if (!cv.width) return;
    const r = getTargetRect();
    if (!r) { toast('请先在画面上框选定格区'); return; }
    const cr = getCapRect(r);
    if (ring.length && ringW === cr.w && ringH === cr.h) {
      frozenFrames = ring.slice();
    } else {
      const c = document.createElement('canvas'); c.width = cr.w; c.height = cr.h;
      c.getContext('2d').drawImage(video, cr.x, cr.y, cr.w, cr.h, 0, 0, cr.w, cr.h);
      c._padL = cr.padL; c._padT = cr.padT;
      frozenFrames = [c];
    }
    playIdx = 0; playDir = 1;
    frozenRect = r;
    baseLuma = sampleBorderLuma(r);
    smoothGain = 1;
    buildMask();
    buildEdgeAndOnion(frozenFrames[frozenFrames.length - 1], r);
    fade = null;
    alignInit(r);
    if (waveOn) waveInit(r);
    frozen = true;
    refreshUI();
  }
  function unfreeze() {
    if (frozen) startFade();
    frozen = false; frozenFrames = []; edgeCv = null; edgeSolidCv = null; edgeData = null; onionCv = null;
    wave = null; anchor = null; alignDx = alignDy = 0; lastGuideAlign = '0,0';
    clearRing(); refreshUI();
  }
  function toggle() { frozen ? unfreeze() : freeze(); }
  function syncXray() {
    const active = frozen && xrayOn && !document.body.classList.contains('pure');
    cv.style.opacity = active ? String(xrayAlpha) : '1';
    $('selbox').classList.toggle('xray-on', active);
    $('xrayBadge').classList.toggle('hidden', !active);
  }
  function refreshUI() {
    $('dot').className = frozen ? 'frozen' : 'live';
    $('selbox').classList.toggle('locked', frozen);
    syncXray();
    drawGuide();
  }
  $('btnToggle').onclick = toggle;
  $('hid').onclick = toggle;

  /* ---- 模式 / 滑块 ---- */
  function setMode(m) {
    if (frozen) unfreeze();
    mode = m;
    clearRing();
    $('mLocal').classList.toggle('on', m === 'local'); $('mFull').classList.toggle('on', m === 'full');
    layoutBox();
  }
  $('mLocal').onclick = () => setMode('local'); $('mFull').onclick = () => setMode('full');
  $('mLoop').onclick = () => { loopMode = true; $('mLoop').classList.add('on'); $('mSingle').classList.remove('on'); };
  $('mSingle').onclick = () => { loopMode = false; $('mSingle').classList.add('on'); $('mLoop').classList.remove('on'); };
  $('btnLuma').onclick = () => { lumaSync = !lumaSync; $('btnLuma').classList.toggle('on', lumaSync); };
  $('fadeMs').oninput = e => { fadeMs = +e.target.value; $('fadeV').textContent = fadeMs; };
  $('btnWave').onclick = () => { waveOn = !waveOn; $('btnWave').classList.toggle('on', waveOn); if (frozen && frozenRect) { if (waveOn) waveInit(frozenRect); else wave = null; } };
  $('waveThr').oninput = e => { waveThr = +e.target.value / 100; $('waveV').textContent = e.target.value; };
  $('btnAlign').onclick = () => { alignOn = !alignOn; $('btnAlign').classList.toggle('on', alignOn); if (frozen && frozenRect) alignInit(frozenRect); else $('alignState').textContent = alignOn ? '自动对齐：定格时自动锁定锚点' : '自动对齐：已关闭'; };
  $('btnGuide').onclick = () => { guideOn = !guideOn; $('btnGuide').classList.toggle('on', guideOn); drawGuide(); };
  $('btnOnion').onclick = () => { onionOn = !onionOn; $('btnOnion').classList.toggle('on', onionOn); drawGuide(); };
  $('btnXray').onclick = () => { xrayUserSet = true; xrayOn = !xrayOn; $('btnXray').classList.toggle('on', xrayOn); syncXray(); };
  $('xrayAlpha').oninput = e => { xrayAlpha = +e.target.value / 100; $('xrayV').textContent = e.target.value; syncXray(); drawGuide(); };
  function syncGuideUI() {
    const v = +$('guideAlpha').value;
    guideSolid = v > 100;
    guideAlpha = Math.min(1, v / 100);
    $('guideV').textContent = guideSolid ? '纯实线' : (v + '%');
    $('selbox').classList.toggle('solid', guideSolid);
    drawGuide();
  }
  $('guideAlpha').oninput = syncGuideUI;
  syncGuideUI();
  $('edgeFilter').oninput = e => { edgeFilter = +e.target.value; $('edgeFV').textContent = edgeFilter; if (frozen && edgeData) { renderEdgeCanvases(); drawGuide(); } };
  $('feather').oninput = e => { feather = +e.target.value; $('featV').textContent = feather; if (frozen) buildMask(); };
  $('noise').oninput = e => { noiseAmt = +e.target.value; $('noiseV').textContent = noiseAmt; };
  $('drift').oninput = e => { driftAmp = +e.target.value; $('driftV').textContent = driftAmp.toFixed(1); };
  function updateNudge() { $('nReset').textContent = '归零 ' + nudgeX + ',' + nudgeY; drawGuide(); }
  $('nLeft').onclick = () => { nudgeX--; updateNudge(); };
  $('nRight').onclick = () => { nudgeX++; updateNudge(); };
  $('nUp').onclick = () => { nudgeY--; updateNudge(); };
  $('nDown').onclick = () => { nudgeY++; updateNudge(); };
  $('nReset').onclick = () => { nudgeX = 0; nudgeY = 0; updateNudge(); };
  $('gear').onclick = () => $('panel').classList.toggle('open');

  /* ---- 框选交互（纯 HTML 层） ---- */
  function content() { // 基于真实渲染框计算 canvas 在屏幕上的实际内容区域（contain）
    const b = cv.getBoundingClientRect();
    const W = b.width || innerWidth, H = b.height || innerHeight;
    const cw = cv.width || 16, ch = cv.height || 9;
    const s = Math.min(W / cw, H / ch), w = cw * s, h = ch * s;
    return { x: b.left + (W - w) / 2, y: b.top + (H - h) / 2, w, h };
  }
  function snapEdge(v) { return v < 0.028 ? 0 : (v > 0.972 ? 1 : v); }
  function snapSel() {
    if (!sel) return;
    const x0 = snapEdge(sel.x), y0 = snapEdge(sel.y);
    const x1 = snapEdge(sel.x + sel.w), y1 = snapEdge(sel.y + sel.h);
    sel = { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
  }
  function layoutBox() {
    const b = $('selbox');
    if (!sel || mode === 'full') { b.classList.add('hidden'); drawGuide(); return; }
    const c = content();
    b.classList.remove('hidden');
    b.style.left = c.x + sel.x * c.w + 'px'; b.style.top = c.y + sel.y * c.h + 'px';
    b.style.width = sel.w * c.w + 'px'; b.style.height = sel.h * c.h + 'px';
    drawGuide();
  }
  addEventListener('resize', layoutBox);
  const clamp = v => Math.max(0, Math.min(1, v));
  const norm = e => { const c = content(); return { x: clamp((e.clientX - c.x) / c.w), y: clamp((e.clientY - c.y) / c.h) }; };
  const rectFrom = (a, b) => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });

  let drag = null, lastTap = 0;
  const ov = $('overlay'), box = $('selbox');
  function inside(p) { return sel && p.x >= sel.x && p.x <= sel.x + sel.w && p.y >= sel.y && p.y <= sel.y + sel.h; }
  ov.addEventListener('pointerdown', e => {
    if (document.body.classList.contains('pure')) return;
    if ($('panel').classList.contains('open')) $('panel').classList.remove('open');
    if (frozen || mode === 'full') return;
    const p = norm(e), h = e.target.dataset?.h;
    ov.setPointerCapture(e.pointerId);
    if (h) {
      const opp = { nw: [1, 1], ne: [0, 1], sw: [1, 0], se: [0, 0] }[h];
      drag = { t: 'resize', fx: sel.x + sel.w * opp[0], fy: sel.y + sel.h * opp[1] };
    } else if (inside(p)) drag = { t: 'move', dx: p.x - sel.x, dy: p.y - sel.y };
    else drag = { t: 'draw', a: p };
  });
  // 手柄在 selbox 上（selbox 本身 pointer-events:none，手柄 auto），事件会落在手柄上 -> 转给 overlay 逻辑
  box.querySelectorAll('.hd').forEach(el => el.addEventListener('pointerdown', e => {
    if (frozen || document.body.classList.contains('pure')) return;
    e.stopPropagation();
    const h = el.dataset.h, opp = { nw: [1, 1], ne: [0, 1], sw: [1, 0], se: [0, 0] }[h];
    drag = { t: 'resize', fx: sel.x + sel.w * opp[0], fy: sel.y + sel.h * opp[1] };
    ov.setPointerCapture(e.pointerId);
  }));
  ov.addEventListener('pointermove', e => {
    if (!drag) return;
    const p = norm(e);
    if (drag.t === 'draw') sel = rectFrom(drag.a, p);
    else if (drag.t === 'resize') sel = rectFrom({ x: drag.fx, y: drag.fy }, p);
    else { sel.x = clamp(Math.min(p.x - drag.dx, 1 - sel.w)); sel.y = clamp(Math.min(p.y - drag.dy, 1 - sel.h)); if (sel.x < 0) sel.x = 0; }
    snapSel();
    layoutBox();
  });
  const endDrag = () => { if (drag && sel && (sel.w < 0.03 || sel.h < 0.03)) { sel = null; layoutBox(); } if (drag) clearRing(); drag = null; };
  ov.addEventListener('pointerup', e => {
    endDrag();
    // 纯净模式下双击恢复 UI
    if (document.body.classList.contains('pure')) {
      const n = Date.now(); if (n - lastTap < 350) exitPure(); lastTap = n;
    }
  });
  ov.addEventListener('pointercancel', endDrag);

  /* ---- 纯净全屏 ---- */
  function enterPure() {
    $('panel').classList.remove('open');
    document.body.classList.add('pure');
    syncXray();
    document.documentElement.requestFullscreen?.().catch(() => {});
  }
  function exitPure() {
    document.body.classList.remove('pure');
    syncXray();
    if (document.fullscreenElement) document.exitFullscreen?.();
  }
  $('btnPure').onclick = enterPure;

  /* ---- 键盘 / 蓝牙遥控 ---- */
  addEventListener('keydown', e => {
    if (['Enter', ' ', 'Spacebar', 'AudioVolumeUp', 'AudioVolumeDown', 'VolumeUp', 'VolumeDown', 'MediaPlayPause'].includes(e.key) ||
        e.keyCode === 13 || e.keyCode === 175 || e.keyCode === 174) {
      if (e.target.tagName === 'INPUT') return;
      e.preventDefault(); if (!e.repeat) trigger('key');
    }
  });

  /* ---- 声控（只认响指 + 语音暗号可同时存在，独立开关） ---- */
  let snapOn = true, wordOn = false;
  let analyser = null, buf = null, freqBuf = null, hiBase = 0.02, lastTrig = 0, level = 0;
  let loS = 4, loE = 48, hiS = 90, hiE = 340;
  if (actx && stream.getAudioTracks().length) {
    analyser = actx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.15; // 保留极短促响指高频瞬态
    actx.createMediaStreamSource(stream).connect(analyser);
    buf = new Uint8Array(analyser.fftSize);
    freqBuf = new Uint8Array(analyser.frequencyBinCount);
    const binHz = (actx.sampleRate || 48000) / analyser.fftSize;
    loS = Math.max(1, Math.round(120 / binHz));
    loE = Math.min(freqBuf.length - 1, Math.round(1200 / binHz));
    hiS = Math.min(freqBuf.length - 1, Math.round(2200 / binHz));
    hiE = Math.min(freqBuf.length - 1, Math.round(8000 / binHz));
    const resume = () => { if (actx.state !== 'running') actx.resume().catch(() => {}); };
    ['pointerdown', 'touchend', 'click'].forEach(ev => addEventListener(ev, resume));
    resume();
  }
  const METER_MAX = 0.7;
  const thr = () => 0.06 + 0.54 * Math.pow(1 - $('sens').value / 100, 1.8);
  function updateThr() {
    $('sensV').textContent = $('sens').value;
    $('meterThr').style.left = Math.min(98, (thr() / METER_MAX) * 100) + '%';
  }
  $('sens').oninput = updateThr; updateThr();

  function audioTick() {
    if (!snapOn || !analyser || actx.state !== 'running') return;
    analyser.getByteTimeDomainData(buf);
    analyser.getByteFrequencyData(freqBuf);
    let pk = 0, sq = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;
      const av = Math.abs(v);
      if (av > pk) pk = av;
      sq += v * v;
    }
    const rms = Math.sqrt(sq / buf.length);
    const crest = pk / (rms + 1e-4); // 波峰因数：响指是极短尖刺(>4.2)，说话/s/sh擦音较平缓(<3.5)

    let loSum = 0, hiSum = 0;
    for (let i = loS; i <= loE; i++) loSum += freqBuf[i];
    for (let i = hiS; i <= hiE; i++) hiSum += freqBuf[i];
    const loAvg = loSum / Math.max(1, (loE - loS + 1) * 255);
    const hiAvg = hiSum / Math.max(1, (hiE - hiS + 1) * 255);

    // 三重响指校验：1) 尖锐冲击波(crest>4.2)  2) 高频占比高于人声低频  3) 明确振幅
    const isSnapTone = crest > 4.2 && hiAvg > loAvg * 0.8 && pk > 0.12;
    const snapScore = isSnapTone ? hiAvg : 0;
    level = Math.max(snapScore, level * 0.82);
    if ($('panel').classList.contains('open')) $('meterBar').style.width = Math.min(100, (level / METER_MAX) * 100) + '%';

    const now = performance.now();
    if (isSnapTone && hiAvg > thr() && hiAvg > hiBase * 2.6 && now - lastTrig > 1300) {
      lastTrig = now;
      trigger('snap');
    }
    hiBase = hiBase * 0.95 + hiAvg * 0.05;
  }
  function trigger() { toggle(); }

  /* ---- 语音暗号（SpeechRecognition） ---- */
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let recog = null, lastWordTrig = 0, lastConsumed = '';
  try {
    const sf = localStorage.getItem('mf_wFreeze2'), so = localStorage.getItem('mf_wOpen2');
    if (sf) $('wordFreeze').value = sf;
    if (so) $('wordOpen').value = so;
  } catch (e) {}
  const saveWords = () => {
    try { localStorage.setItem('mf_wFreeze2', $('wordFreeze').value); localStorage.setItem('mf_wOpen2', $('wordOpen').value); } catch (e) {}
  };
  $('wordFreeze').oninput = saveWords; $('wordOpen').oninput = saveWords;
  const parseWords = s => s.split(/[,，、\s]+/).map(x => x.trim()).filter(Boolean);
  // 同音/近音字归一化（解决不分四声、芝麻定→芝麻钉/丁/顶 等误识别）
  const normSpeech = s => s
    .replace(/[钉丁顶订鼎盯]/g, '定')
    .replace(/[便边遍辩辨扁]/g, '变')
    .replace(/[凯慨楷铠]/g, '开')
    .replace(/[数树竖书属]/g, '术')
    .replace(/[知之支只织枝]/g, '芝')
    .replace(/[吗马妈骂嘛玛]/g, '麻')
    .replace(/[摸模莫磨末]/g, '魔')
    .replace(/[生声升深申伸]/g, '身')
    .replace(/[出初除楚]/g, '出')
    .replace(/[来莱赖]/g, '来');

  function stopWordRecog() {
    if (recog) { try { recog.onend = null; recog.stop(); } catch (e) {} recog = null; }
  }
  function startWordRecog() {
    stopWordRecog();
    if (!SR) { $('wordState').textContent = '当前浏览器不支持语音暗号（请改用「只认响指」或「挥手解除」）'; return; }
    recog = new SR();
    recog.lang = 'zh-CN';
    recog.continuous = true;
    recog.interimResults = true;
    recog.onstart = () => { $('wordState').textContent = '暗号监听中（说出定格/解除暗号即可触发）'; };
    recog.onerror = e => {
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      $('wordState').textContent = '语音监听受限（' + e.error + '），若在连线中麦克风被占用可改用「只认响指」或「挥手解除」';
    };
    recog.onresult = e => {
      let txt = '';
      for (let i = e.resultIndex; i < e.results.length; i++) txt += e.results[i][0].transcript;
      txt = txt.trim();
      if (!txt) return;
      $('wordState').textContent = '听到：' + txt.slice(-16);
      const now = performance.now();
      if (now - lastTrig < 1300) return;
      const delta = txt.startsWith(lastConsumed) ? txt.slice(lastConsumed.length) : txt;
      const nDelta = normSpeech(delta);
      const list = parseWords(frozen ? $('wordOpen').value : $('wordFreeze').value);
      const hit = list.find(w => delta.includes(w) || nDelta.includes(normSpeech(w)));
      if (hit) {
        lastTrig = now;
        lastConsumed = txt;
        toast((frozen ? '暗号解除：' : '暗号定格：') + hit);
        frozen ? unfreeze() : freeze();
      }
    };
    recog.onend = () => {
      lastConsumed = '';
      if (wordOn) setTimeout(() => { if (wordOn) startWordRecog(); }, 250);
    };
    try { recog.start(); } catch (e) { $('wordState').textContent = '启动语音暗号失败：' + e.message; }
  }

  $('aSnap').onclick = () => {
    snapOn = !snapOn;
    $('aSnap').classList.toggle('on', snapOn);
    $('snapBox').classList.toggle('hidden', !snapOn);
  };
  $('aWord').onclick = () => {
    wordOn = !wordOn;
    $('aWord').classList.toggle('on', wordOn);
    $('wordBox').classList.toggle('hidden', !wordOn);
    if (wordOn) startWordRecog(); else stopWordRecog();
  };
  if (wordOn) startWordRecog();

  /* ---- 录制 ---- */
  let rec = null, chunks = [];
  $('btnRec').onclick = () => {
    if (rec) { rec.stop(); return; }
    if (!window.MediaRecorder) { toast('此浏览器不支持录制'); return; }
    const mime = ['video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'].find(m => MediaRecorder.isTypeSupported?.(m));
    rec = new MediaRecorder(out, mime ? { mimeType: mime } : undefined); chunks = [];
    rec.ondataavailable = e => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      const type = rec.mimeType || 'video/webm';
      const url = URL.createObjectURL(new Blob(chunks, { type }));
      const a = document.createElement('a'); a.href = url; a.download = 'magic.' + (type.includes('mp4') ? 'mp4' : 'webm');
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      rec = null; $('btnRec').textContent = '录制'; $('btnRec').classList.remove('rec');
    };
    rec.start(1000); $('btnRec').textContent = '停止'; $('btnRec').classList.add('rec');
  };

  /* ---- PeerJS 连线（支持固定访问码，永久链接免重发） ---- */
  let peer = null, curCall = null, retryTimer = null;
  let room = '';
  try { room = localStorage.getItem('mf_room') || ''; } catch (e) {}
  if (!room) {
    room = Math.random().toString(36).slice(2, 8);
    try { localStorage.setItem('mf_room', room); } catch (e) {}
  }
  $('roomCode').value = room;
  const sanitizeRoom = s => s.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);

  $('btnConnect').onclick = () => {
    if (typeof Peer === 'undefined') { toast('连线组件加载失败，请刷新或检查网络'); return; }
    if (peer) { $('linkBox').classList.toggle('hidden'); return; }
    startPeer();
  };
  $('btnApplyRoom').onclick = () => {
    const next = sanitizeRoom($('roomCode').value);
    if (!next) { toast('访问码仅支持字母、数字、下划线或短横线'); return; }
    room = next;
    $('roomCode').value = room;
    try { localStorage.setItem('mf_room', room); } catch (e) {}
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (peer) { try { peer.destroy(); } catch (e) {} peer = null; }
    startPeer();
    toast('已切换固定码：' + room);
  };
  addEventListener('pagehide', () => { try { peer?.destroy(); } catch (e) {} });

  function startPeer() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    $('linkBox').classList.remove('hidden');
    const url = location.origin + location.pathname + '?room=' + room;
    $('linkTxt').value = url;
    $('peerState').textContent = '正在连接固定房间 [' + room + ']…';
    peer = new Peer(PREFIX + room, ICE);
    peer.on('open', () => {
      $('linkTxt').value = url;
      $('peerState').textContent = '固定房间 [' + room + '] 已就绪！亲友直接点开固定链接即可接入';
    });
    peer.on('disconnected', () => {
      if (peer && !peer.destroyed) peer.reconnect();
    });
    peer.on('error', err => {
      if (err.type === 'unavailable-id') {
        try { peer.destroy(); } catch (e) {}
        peer = null;
        $('peerState').textContent = '固定码 [' + room + '] 刚断开释放中，2 秒后自动重连（或换一个固定码）…';
        retryTimer = setTimeout(startPeer, 2000);
        return;
      }
      $('peerState').textContent = '连线失败（' + err.type + '），若在国内网络可尝试切换 Wi-Fi/流量或用微信共享屏幕';
      peer = null;
    });
    peer.on('call', call => {
      curCall?.close(); curCall = call;
      $('peerState').textContent = '亲友正在接入…';
      if (!out.getVideoTracks().length) { $('peerState').textContent = '本机浏览器不支持画布推流（captureStream），请改用微信「共享屏幕」'; }
      call.answer(out);
      call.on('stream', rs => {
        const p = $('pip'); p.srcObject = rs;
        const hasVid = rs.getVideoTracks().length > 0;
        p.classList.toggle('hidden', !hasVid);
        if (!xrayUserSet && !xrayOn) {
          xrayOn = true; $('btnXray').classList.add('on'); syncXray();
          toast('已开启透视预览（对面看定格，你可透视换物）');
        }
        if (mutePip) { p.muted = true; p.play().catch(() => {}); }
        else {
          safePlayVideo(p, () => {
            toast('点一下屏幕开启亲友声音');
            addEventListener('pointerdown', () => { if (!mutePip) p.muted = false; p.play().catch(() => {}); }, { once: true });
          });
        }
      });
      // 发送端体检：每 2 秒读取实际发出的视频帧数；连续 3 次为 0 则换一路 captureStream 并 replaceTrack 自救
      let zeroCnt = 0, fixed = false, lastFrames = -1;
      const iv = setInterval(async () => {
        const pc = call.peerConnection;
        if (!pc || pc.connectionState === 'closed' || pc.signalingState === 'closed') { clearInterval(iv); return; }
        let frames = 0, kb = 0, found = false;
        try {
          (await pc.getStats()).forEach(r => {
            if (r.type === 'outbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) { found = true; frames = r.framesEncoded || 0; kb = Math.round((r.bytesSent || 0) / 1024); }
          });
        } catch (e) { return; }
        if (!found) { $('peerState').textContent = '已接入，但未发现视频发送通道'; return; }
        $('peerState').textContent = '已发送帧 ' + frames + '（' + kb + 'KB）｜ICE:' + pc.iceConnectionState + (fixed ? ' [已重建推流]' : '');
        zeroCnt = (frames === 0 || frames === lastFrames) ? zeroCnt + 1 : 0;
        lastFrames = frames;
        if (zeroCnt >= 3 && !fixed) {
          fixed = true; zeroCnt = 0;
          try {
            const nt = cv.captureStream().getVideoTracks()[0];
            const sender = pc.getSenders().find(s => s.track && s.track.kind === 'video');
            if (sender && nt) sender.replaceTrack(nt);
          } catch (e) {}
        }
      }, 2000);
      call.peerConnection?.addEventListener('iceconnectionstatechange', () => {
        const st = call.peerConnection.iceConnectionState;
        if (st === 'failed') $('peerState').textContent = 'P2P 穿透失败（双方网络限制），建议改用微信「共享屏幕」';
      });
      call.on('close', () => { clearInterval(iv); $('pip').classList.add('hidden'); $('peerState').textContent = '亲友已离开，等待重新接入…'; });
    });
  }
  $('btnCopy').onclick = async () => {
    const t = $('linkTxt').value;
    try { await navigator.clipboard.writeText(t); toast('已复制，去微信粘贴发送'); }
    catch (e) { $('linkTxt').select(); document.execCommand('copy'); toast('已复制'); }
  };
  $('btnMuteOut').onclick = () => {
    muteOut = !muteOut;
    sendAudioTracks.forEach(t => { t.enabled = !muteOut; });
    $('btnMuteOut').classList.toggle('on', muteOut);
    $('btnMuteOut').textContent = muteOut ? '已闭麦(声控仍可用)' : '闭麦(仅推画)';
  };
  $('btnMutePip').onclick = () => {
    mutePip = !mutePip;
    $('pip').muted = mutePip;
    $('btnMutePip').classList.toggle('on', mutePip);
    $('btnMutePip').textContent = mutePip ? '已静音对方' : '静音对方';
  };

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && peer && !peer.destroyed && peer.disconnected) peer.reconnect();
    if (!document.hidden) keepAwake();
  });

  rafLoop();
}

/* ================= 观众端 ================= */
function initAudience(room) {
  const msg = t => $('aMsg').textContent = t;
  $('btnJoin').onclick = async () => {
    if (typeof Peer === 'undefined') { msg('连线组件加载失败，请刷新或换浏览器打开'); return; }
    $('btnJoin').classList.add('hidden'); msg('正在连接…');
    let local;
    const aCfg = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    try { local = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 480 } }, audio: aCfg }); }
    catch (e) {
      try { local = await navigator.mediaDevices.getUserMedia({ audio: aCfg }); }
      catch (e2) { local = silentStream(); }
    }
    if (local.getVideoTracks().length) { $('mine').srcObject = local; $('mine').style.display = 'block'; }
    const peer = new Peer(undefined, ICE);
    peer.on('disconnected', () => {
      if (peer && !peer.destroyed) peer.reconnect();
    });
    peer.on('error', err => { msg(err.type === 'peer-unavailable' ? '房间不存在或魔术师未开始，请稍后重试' : '连线错误：' + err.type); $('btnJoin').classList.remove('hidden'); });
    peer.on('open', () => {
      let call = null, retried = false;
      const place = () => {
        call = peer.call(PREFIX + room, local);
        call.on('stream', rs => {
          const r = $('remote'); r.srcObject = rs;
          $('btnMic').classList.remove('hidden');
          safePlayVideo(r, () => {
            msg('轻触屏幕开启声音');
            addEventListener('pointerdown', () => { r.muted = false; r.play().catch(() => {}); msg(''); }, { once: true });
          });
        });
        call.peerConnection?.addEventListener('iceconnectionstatechange', () => {
          const st = call.peerConnection.iceConnectionState;
          if (st === 'failed') {
            msg('P2P 穿透失败（网络限制），请让魔术师改用微信「共享屏幕」');
            $('btnJoin').classList.remove('hidden');
          } else if (st === 'disconnected') msg('网络波动，正在恢复…');
          else if (st === 'checking') msg('正在建立连接…');
        });
        call.on('close', () => { msg('连线已结束'); });
      };
      place();
      // 每 2 秒体检：读取已解码的视频帧；6 秒仍为 0 自动重拨一次（无需魔术师刷新）；再失败则显示诊断数据
      let n = 0;
      const iv = setInterval(async () => {
        const pc = call?.peerConnection;
        if (!pc) return;
        const r = $('remote');
        let dec = 0, rx = 0, found = false;
        try {
          (await pc.getStats()).forEach(s => {
            if (s.type === 'inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) { found = true; dec = s.framesDecoded || 0; rx = Math.round((s.bytesReceived || 0) / 1024); }
          });
        } catch (e) { return; }
        if (dec > 0 || r.videoWidth) { msg(''); n = 0; return; }
        n++;
        if (n === 3 && !retried && pc.iceConnectionState !== 'failed') {
          retried = true; msg('暂无画面，正在自动重新连接…');
          try { call.close(); } catch (e) {}
          setTimeout(place, 500); n = 0; return;
        }
        if (n >= 3) msg('未收到画面｜ICE:' + pc.iceConnectionState + ' 连接:' + pc.connectionState + '｜视频通道:' + (found ? '有' : '无') + '｜已收 ' + rx + 'KB｜解码 ' + dec + ' 帧。请把这行告诉开发者');
      }, 2000);
    });
    $('btnMic').onclick = () => {
      const t = local.getAudioTracks()[0]; if (!t) return;
      t.enabled = !t.enabled; $('btnMic').textContent = t.enabled ? '🎤' : '🔇';
    };
  };
}
})();
