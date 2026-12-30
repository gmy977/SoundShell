(function () {
  'use strict';

  const { inspectMp4, extractAudioToM4a } = window.SoundShellRemux;
  const $ = (id) => document.getElementById(id);

  const stepPickCard = $('stepPickCard');
  const fileInput = $('fileInput');
  const pickBtn = $('pickBtn');
  const demoBtn = $('demoBtn');
  const busyBox = $('busyBox');
  const errorBox = $('errorBox');
  const resultCard = $('resultCard');
  const statusBanner = $('statusBanner');
  const statusTitle = $('statusTitle');
  const statusSub = $('statusSub');
  const trackPickerRow = $('trackPickerRow');
  const trackSelect = $('trackSelect');
  const previewAudio = $('previewAudio');
  const tagTitle = $('tagTitle');
  const tagArtist = $('tagArtist');
  const tagAlbum = $('tagAlbum');
  const exportBtn = $('exportBtn');
  const shareBtn = $('shareBtn');
  const resetBtn = $('resetBtn');
  const savedToast = $('savedToast');
  const trimDrawer = $('trimDrawer');
  const trimStart = $('trimStart');
  const trimEnd = $('trimEnd');
  const trimStartLabel = $('trimStartLabel');
  const trimEndLabel = $('trimEndLabel');
  const applyTrimBtn = $('applyTrimBtn');
  const resetTrimBtn = $('resetTrimBtn');
  const metaDrawer = $('metaDrawer');
  const coverPreview = $('coverPreview');
  const grabFrameBtn = $('grabFrameBtn');
  const pickCoverBtn = $('pickCoverBtn');
  const coverInput = $('coverInput');
  const clearCoverBtn = $('clearCoverBtn');
  const frameSliderRow = $('frameSliderRow');
  const frameTime = $('frameTime');
  const frameTimeLabel = $('frameTimeLabel');
  const proDrawer = $('proDrawer');
  const analyzeBtn = $('analyzeBtn');
  const analysisBox = $('analysisBox');
  const hiddenVideo = $('hiddenVideo');
  const frameCanvas = $('frameCanvas');

  const state = {
    mode: null, // 'lossless-m4a' | 'compat-wav'
    file: null,
    sourceBytes: null,
    sourceName: '',
    mp4Info: null,
    trackIndex: 0,
    decodedBuffer: null,
    fullDurationSec: 0,
    trimStartSec: 0,
    trimEndSec: 0,
    outBytes: null,
    outMime: 'audio/mp4',
    outExt: 'm4a',
    outInfo: null,
    videoUrl: '',
    audioUrl: '',
    coverBytes: null,
    coverMime: 'image/jpeg',
    coverUrl: '',
    rebuildTimer: null,
  };

  function showBusy(msg) {
    busyBox.textContent = msg;
    busyBox.classList.remove('hidden');
  }
  function hideBusy() { busyBox.classList.add('hidden'); }
  function showError(msg) {
    errorBox.textContent = msg;
    errorBox.classList.remove('hidden');
  }
  function clearError() {
    errorBox.textContent = '';
    errorBox.classList.add('hidden');
  }
  function revoke(key) {
    if (state[key]) { URL.revokeObjectURL(state[key]); state[key] = ''; }
  }
  function stripExt(name) { return (name || '我的歌曲').replace(/\.[^.]+$/, '') || '我的歌曲'; }
  function sanitizeName(name) { return (name || '歌曲').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || '歌曲'; }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return '—';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatDuration(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return '—';
    const s = Math.max(0, Math.round(sec));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  function qualityLabel(codecRaw, bitrateKbps, isWav) {
    if (isWav) return '通用原声';
    if (codecRaw === 'alac') return '无损原声';
    if (bitrateKbps >= 250) return '很清晰';
    if (bitrateKbps >= 155) return '较高';
    if (bitrateKbps >= 95) return '标准';
    return '偏普通';
  }

  function channelsLabel(ch) {
    return ch === 1 ? '单声道' : ch === 2 ? '立体声' : `${ch} 声道`;
  }

  async function sha256Hex(u8) {
    if (!window.crypto || !window.crypto.subtle) return null;
    const digest = await window.crypto.subtle.digest('SHA-256', u8);
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  function encodeWav16(buffer, startSec, endSec) {
    const sr = buffer.sampleRate;
    const numCh = Math.min(2, buffer.numberOfChannels);
    const startFrame = Math.max(0, Math.floor((startSec || 0) * sr));
    const endFrame = endSec && endSec > startSec
      ? Math.min(buffer.length, Math.ceil(endSec * sr))
      : buffer.length;
    const frameCount = Math.max(1, endFrame - startFrame);
    const dataBytes = frameCount * numCh * 2;
    const out = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(out);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, numCh, true);
    view.setUint32(24, sr, true);
    view.setUint32(28, sr * numCh * 2, true);
    view.setUint16(32, numCh * 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataBytes, true);

    const chData = [];
    for (let ch = 0; ch < numCh; ch++) chData.push(buffer.getChannelData(ch));
    let off = 44;
    for (let i = startFrame; i < startFrame + frameCount; i++) {
      for (let ch = 0; ch < numCh; ch++) {
        const sample = Math.max(-1, Math.min(1, chData[ch][i] || 0));
        view.setInt16(off, sample < 0 ? sample * 0x8000 : sample * 0x7FFF, true);
        off += 2;
      }
    }
    return new Uint8Array(out);
  }

  function resetAll() {
    clearError();
    hideBusy();
    savedToast.classList.add('hidden');
    analysisBox.classList.add('hidden');
    frameSliderRow.classList.add('hidden');
    clearCover(false);
    revoke('videoUrl');
    revoke('audioUrl');
    hiddenVideo.removeAttribute('src');
    previewAudio.removeAttribute('src');
    state.mode = null;
    state.file = null;
    state.sourceBytes = null;
    state.mp4Info = null;
    state.decodedBuffer = null;
    state.outBytes = null;
    state.outInfo = null;
    stepPickCard.classList.remove('hidden');
    resultCard.classList.add('hidden');
    trimDrawer.classList.add('hidden');
    metaDrawer.classList.add('hidden');
    proDrawer.classList.add('hidden');
    trimDrawer.open = false;
    metaDrawer.open = false;
    proDrawer.open = false;
  }

  function initTrimSliders(durSec) {
    state.fullDurationSec = Math.max(0.1, durSec);
    state.trimStartSec = 0;
    state.trimEndSec = state.fullDurationSec;
    const maxVal = (Math.floor(state.fullDurationSec * 10) / 10).toFixed(1);
    trimStart.min = '0';
    trimStart.max = maxVal;
    trimStart.value = '0';
    trimEnd.min = '0';
    trimEnd.max = maxVal;
    trimEnd.value = maxVal;
    trimStartLabel.textContent = '0.0 秒';
    trimEndLabel.textContent = `${Number(maxVal).toFixed(1)} 秒`;
  }

  function setupVideoForCover(file, hasVideo) {
    revoke('videoUrl');
    if (hasVideo && file) {
      state.videoUrl = URL.createObjectURL(file);
      hiddenVideo.src = state.videoUrl;
      hiddenVideo.onloadedmetadata = () => {
        const maxT = Math.max(0.2, Math.floor((hiddenVideo.duration || 1) * 10) / 10);
        frameTime.max = String(maxT);
        const def = Math.min(0.5, maxT / 2);
        frameTime.value = String(def);
        frameTimeLabel.textContent = `${def.toFixed(1)} 秒`;
      };
      grabFrameBtn.disabled = false;
    } else {
      hiddenVideo.removeAttribute('src');
      grabFrameBtn.disabled = true;
    }
  }

  function updateShareButton() {
    if (!state.outBytes || !navigator.canShare || !navigator.share) {
      shareBtn.classList.add('hidden');
      return;
    }
    try {
      const f = new File([state.outBytes], `${sanitizeName(tagTitle.value)}.${state.outExt}`, { type: state.outMime });
      if (navigator.canShare({ files: [f] })) shareBtn.classList.remove('hidden');
      else shareBtn.classList.add('hidden');
    } catch (_) {
      shareBtn.classList.add('hidden');
    }
  }

  async function processFile(file, displayName) {
    if (!file) return;
    resetAll();
    showBusy('正在读取声音，马上好…');
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      state.file = file;
      state.sourceBytes = bytes;
      state.sourceName = displayName || file.name || '我的歌曲';
      tagTitle.value = stripExt(state.sourceName);
      tagArtist.value = '';
      tagAlbum.value = '';

      // Path 1: Try instant zero-loss MP4/MOV/fMP4 stream copy first!
      let mp4Info = null;
      try {
        mp4Info = inspectMp4(bytes);
      } catch (_) {
        mp4Info = null;
      }

      if (mp4Info && mp4Info.audioTracks.length && mp4Info.audioTracks[0].compatibleForM4a) {
        state.mode = 'lossless-m4a';
        state.mp4Info = mp4Info;
        state.trackIndex = 0;
        setupVideoForCover(file, mp4Info.hasVideo);
        initTrimSliders(mp4Info.audioTracks[0].durationSec);

        if (mp4Info.audioTracks.length > 1) {
          trackSelect.innerHTML = '';
          mp4Info.audioTracks.forEach((t, i) => {
            const o = document.createElement('option');
            o.value = String(i);
            o.textContent = `声音 ${i + 1} · ${formatDuration(t.durationSec)} · ${qualityLabel(t.codecRaw, t.bitrateKbps, false)}`;
            trackSelect.appendChild(o);
          });
          trackPickerRow.classList.remove('hidden');
        } else {
          trackPickerRow.classList.add('hidden');
        }

        await buildLosslessM4a();
      } else {
        // Path 2: Universal compatibility mode (Opus / WebM / MKV / MP3 / OGG / etc.) -> WAV
        if (bytes.byteLength > 150 * 1024 * 1024) {
          throw new Error('这个文件超过 150 MB，且不是常见 MP4 格式，手机浏览器内存可能吃不消。建议换成常规 MP4 再试。');
        }
        showBusy('这个视频格式有点特殊，正在用兼容模式帮你取出声音…');
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) throw new Error('当前浏览器不支持读取这种特殊格式，建议用新版 Chrome 或 Edge 打开。');
        const ctx = new AudioCtx();
        let decoded;
        try {
          decoded = await ctx.decodeAudioData(bytes.slice().buffer);
        } finally {
          await ctx.close();
        }
        if (decoded.duration > 720) {
          throw new Error('这段音频超过 12 分钟，兼容模式导出文件会很大，建议换成常规 MP4 视频。');
        }
        state.mode = 'compat-wav';
        state.decodedBuffer = decoded;
        state.mp4Info = mp4Info;
        trackPickerRow.classList.add('hidden');
        setupVideoForCover(file, false);
        initTrimSliders(decoded.duration);
        buildCompatWav();
      }

      stepPickCard.classList.add('hidden');
      resultCard.classList.remove('hidden');
      trimDrawer.classList.remove('hidden');
      metaDrawer.classList.toggle('hidden', state.mode !== 'lossless-m4a');
      proDrawer.classList.remove('hidden');
      hideBusy();
    } catch (err) {
      hideBusy();
      const rawMsg = err && err.message ? err.message : String(err);
      if (/Unable to decode|decodeAudioData|EncodingError/i.test(rawMsg)) {
        showError('没能从这个文件里读出声音，可能是文件本身没声音、没下载完，或格式太冷门。');
      } else {
        showError(rawMsg);
      }
    }
  }

  async function buildLosslessM4a() {
    const startSec = state.trimStartSec > 0.05 ? state.trimStartSec : 0;
    const endSec = state.trimEndSec < state.fullDurationSec - 0.05 ? state.trimEndSec : 0;

    const res = extractAudioToM4a(state.sourceBytes, {
      trackIndex: state.trackIndex,
      title: tagTitle.value,
      artist: tagArtist.value,
      album: tagAlbum.value,
      coverBytes: state.coverBytes,
      coverMime: state.coverMime,
      startSec,
      endSec,
    });

    state.outBytes = res.bytes;
    state.outMime = 'audio/mp4';
    state.outExt = 'm4a';
    state.outInfo = res;

    statusBanner.className = 'status-banner ok';
    statusTitle.textContent = res.trimmed ? '已剪好并原音质取出' : '原音质已取出，没有变糊';
    statusSub.textContent = res.fromFragmented
      ? '已自动整理好分段视频里的原声，没做二次压缩。'
      : '已直接取出视频里原本的声音，没有重新压缩。';

    $('qDuration').textContent = formatDuration(res.track.durationSec);
    $('qSize').textContent = formatBytes(res.outputFileBytes);
    $('qQuality').textContent = qualityLabel(res.track.codecRaw, res.track.bitrateKbps, false);

    $('mCodec').textContent = `${res.track.codec} (${res.track.codecRaw})`;
    $('mBitrate').textContent = `${res.track.bitrateKbps.toFixed(1)} kbps`;
    $('mRate').textContent = `${(res.track.sampleRate / 1000).toFixed(res.track.sampleRate % 1000 === 0 ? 0 : 1)} kHz · ${channelsLabel(res.track.channels)}`;
    $('mSizes').textContent = `${formatBytes(res.sourceFileBytes)} → ${formatBytes(res.outputFileBytes)}${res.savedPercent > 0 ? ` (省${res.savedPercent}%)` : ''}`;

    const srcHash = await sha256Hex(res.audioPayloadBytes);
    const reCheck = extractAudioToM4a(res.bytes, { trackIndex: 0 });
    const outHash = await sha256Hex(reCheck.audioPayloadBytes);
    if (srcHash && outHash && srcHash === outHash) {
      $('verifyHash').textContent = `零重编码校验通过 · SHA-256: ${outHash}`;
      exportBtn.disabled = false;
    } else if (!srcHash) {
      $('verifyHash').textContent = `已原样封装 ${formatBytes(res.audioPayloadBytes.byteLength)} 原生音频数据`;
      exportBtn.disabled = false;
    } else {
      $('verifyHash').textContent = '校验不一致，请重新选文件';
      exportBtn.disabled = true;
    }

    revoke('audioUrl');
    state.audioUrl = URL.createObjectURL(new Blob([res.bytes], { type: 'audio/mp4' }));
    previewAudio.src = state.audioUrl;
    updateShareButton();
  }

  function buildCompatWav() {
    const startSec = state.trimStartSec > 0.05 ? state.trimStartSec : 0;
    const endSec = state.trimEndSec < state.fullDurationSec - 0.05 ? state.trimEndSec : state.decodedBuffer.duration;
    const wavBytes = encodeWav16(state.decodedBuffer, startSec, endSec);
    const durSec = Math.max(0.1, endSec - startSec);

    state.outBytes = wavBytes;
    state.outMime = 'audio/wav';
    state.outExt = 'wav';
    state.outInfo = { track: { bitrateKbps: Math.round((wavBytes.byteLength * 8) / durSec / 1000) } };

    statusBanner.className = 'status-banner warn';
    statusTitle.textContent = '已用兼容模式取出（.wav 通用原声）';
    statusSub.textContent = '这个视频的封装较特殊，已转成所有播放器都能认的清晰格式，文件会大一些。';

    $('qDuration').textContent = formatDuration(durSec);
    $('qSize').textContent = formatBytes(wavBytes.byteLength);
    $('qQuality').textContent = '通用原声';

    const srcTrack = state.mp4Info && state.mp4Info.audioTracks[0];
    $('mCodec').textContent = srcTrack ? `${srcTrack.codec} → PCM 16-bit` : '浏览器解码 → PCM 16-bit';
    $('mBitrate').textContent = `${state.decodedBuffer.sampleRate / 1000} kHz 无压缩`;
    $('mRate').textContent = `${(state.decodedBuffer.sampleRate / 1000).toFixed(1)} kHz · ${channelsLabel(Math.min(2, state.decodedBuffer.numberOfChannels))}`;
    $('mSizes').textContent = `${formatBytes(state.sourceBytes.byteLength)} → ${formatBytes(wavBytes.byteLength)}`;
    $('verifyHash').textContent = '兼容模式输出为 16-bit PCM WAV，主流安卓播放器均可直接扫描识别。';
    exportBtn.disabled = false;

    revoke('audioUrl');
    state.audioUrl = URL.createObjectURL(new Blob([wavBytes], { type: 'audio/wav' }));
    previewAudio.src = state.audioUrl;
    updateShareButton();
  }

  function scheduleMetaRebuild() {
    if (state.mode !== 'lossless-m4a') { updateShareButton(); return; }
    clearTimeout(state.rebuildTimer);
    state.rebuildTimer = setTimeout(() => { buildLosslessM4a().catch((e) => showError(e.message)); }, 240);
  }

  function setCover(bytes, mime) {
    revoke('coverUrl');
    state.coverBytes = bytes;
    state.coverMime = mime;
    state.coverUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
    coverPreview.innerHTML = '';
    const img = document.createElement('img');
    img.src = state.coverUrl;
    img.alt = '封面预览';
    coverPreview.appendChild(img);
    clearCoverBtn.classList.remove('hidden');
  }

  function clearCover(shouldRebuild = true) {
    revoke('coverUrl');
    state.coverBytes = null;
    coverPreview.innerHTML = '<span class="muted small">无封面</span>';
    clearCoverBtn.classList.add('hidden');
    if (shouldRebuild && state.mode === 'lossless-m4a') buildLosslessM4a().catch((e) => showError(e.message));
  }

  async function captureFrame(timeSec) {
    if (!state.videoUrl) return;
    if (hiddenVideo.readyState < 1) {
      await new Promise((resolve, reject) => {
        hiddenVideo.addEventListener('loadedmetadata', resolve, { once: true });
        hiddenVideo.addEventListener('error', () => reject(new Error('视频画面读取失败')), { once: true });
      });
    }
    if (Math.abs(hiddenVideo.currentTime - timeSec) >= 0.02 || hiddenVideo.readyState < 2) {
      await new Promise((resolve, reject) => {
        const onSeeked = () => { cleanup(); resolve(); };
        const onErr = () => { cleanup(); reject(new Error('截取画面失败')); };
        const cleanup = () => {
          hiddenVideo.removeEventListener('seeked', onSeeked);
          hiddenVideo.removeEventListener('error', onErr);
        };
        hiddenVideo.addEventListener('seeked', onSeeked, { once: true });
        hiddenVideo.addEventListener('error', onErr, { once: true });
        hiddenVideo.currentTime = timeSec;
      });
    }
    const side = Math.min(hiddenVideo.videoWidth, hiddenVideo.videoHeight);
    if (!side) throw new Error('没读到视频画面尺寸');
    frameCanvas.width = 512;
    frameCanvas.height = 512;
    frameCanvas.getContext('2d').drawImage(
      hiddenVideo,
      (hiddenVideo.videoWidth - side) / 2,
      (hiddenVideo.videoHeight - side) / 2,
      side, side, 0, 0, 512, 512,
    );
    const blob = await new Promise((resolve) => frameCanvas.toBlob(resolve, 'image/jpeg', 0.88));
    if (!blob) throw new Error('封面生成失败');
    setCover(new Uint8Array(await blob.arrayBuffer()), 'image/jpeg');
    await buildLosslessM4a();
  }

  function toDb(lin) { return lin <= 1e-7 ? -99 : 20 * Math.log10(lin); }

  async function computeBandRms(buffer, type, freq, q) {
    const sr = buffer.sampleRate;
    const frames = Math.min(buffer.length, sr * 30);
    const off = new OfflineAudioContext(1, frames, sr);
    const src = off.createBufferSource();
    src.buffer = buffer;
    const filter = off.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = freq;
    if (q) filter.Q.value = q;
    src.connect(filter);
    filter.connect(off.destination);
    src.start(0);
    const data = (await off.startRendering()).getChannelData(0);
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
    return Math.sqrt(sum / Math.max(1, data.length));
  }

  async function runAcousticCheck() {
    if (!state.outBytes) return;
    analyzeBtn.disabled = true;
    analyzeBtn.textContent = '正在测算…';
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      const decoded = await ctx.decodeAudioData(state.outBytes.slice().buffer);
      await ctx.close();

      let peak = 0; let sumSq = 0; let count = 0; let clipped = 0;
      for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
        const data = decoded.getChannelData(ch);
        for (let i = 0; i < data.length; i++) {
          const v = Math.abs(data[i]);
          if (v > peak) peak = v;
          if (v >= 0.999) clipped++;
          sumSq += data[i] * data[i];
          count++;
        }
      }
      const peakDb = toDb(peak);
      const rmsDb = toDb(Math.sqrt(sumSq / Math.max(1, count)));
      const crestDb = peakDb - rmsDb;

      const [lowRms, midRms, highRms] = await Promise.all([
        computeBandRms(decoded, 'lowpass', 250),
        computeBandRms(decoded, 'bandpass', 1200, 0.7),
        computeBandRms(decoded, 'highpass', 4000),
      ]);
      const totalE = lowRms * lowRms + midRms * midRms + highRms * highRms || 1;
      const lowPct = Math.round((lowRms * lowRms / totalE) * 100);
      const midPct = Math.round((midRms * midRms / totalE) * 100);
      const highPct = Math.max(0, 100 - lowPct - midPct);

      $('aPeak').textContent = `${peakDb.toFixed(1)} dBFS`;
      $('aRms').textContent = `${rmsDb.toFixed(1)} dBFS`;
      $('aCrest').textContent = `${crestDb.toFixed(1)} dB`;
      $('aClip').textContent = `${clipped.toLocaleString()} 点`;
      $('bandLow').style.width = `${lowPct}%`;
      $('bandMid').style.width = `${midPct}%`;
      $('bandHigh').style.width = `${highPct}%`;
      $('bandLowVal').textContent = `${lowPct}%`;
      $('bandMidVal').textContent = `${midPct}%`;
      $('bandHighVal').textContent = `${highPct}%`;

      const hints = [];
      if (crestDb < 9) hints.push('响度压得比较满，短听容易觉得“更抓耳更炸”，其实并不一定码率更高');
      else if (crestDb >= 14) hints.push('声音起伏比较自然，没有被过度压响');
      if (clipped > 20) hints.push(`检测到 ${clipped} 个爆音削波点`);
      if (state.mode === 'lossless-m4a' && state.outInfo) {
        hints.push(`源码率约 ${state.outInfo.track.bitrateKbps.toFixed(0)} kbps，本次未做二次压缩`);
      }
      $('analysisNote').textContent = `${hints.join('；')}。`;
      analysisBox.classList.remove('hidden');
    } catch (err) {
      showError(`音质检测失败：${err && err.message ? err.message : String(err)}`);
    } finally {
      analyzeBtn.disabled = false;
      analyzeBtn.textContent = '测一下响度与频段分布';
    }
  }

  function saveFile() {
    if (!state.audioUrl) return;
    const a = document.createElement('a');
    a.href = state.audioUrl;
    a.download = `${sanitizeName(tagTitle.value)}.${state.outExt}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    savedToast.classList.remove('hidden');
  }

  async function shareFile() {
    if (!state.outBytes || !navigator.share) return;
    try {
      const f = new File([state.outBytes], `${sanitizeName(tagTitle.value)}.${state.outExt}`, { type: state.outMime });
      await navigator.share({ files: [f], title: tagTitle.value || '音频' });
    } catch (err) {
      if (err && err.name !== 'AbortError') showError('系统分享未完成，直接点「保存到手机」就行。');
    }
  }

  // Events
  pickBtn.addEventListener('click', (e) => { e.stopPropagation(); fileInput.click(); });
  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files[0]) processFile(fileInput.files[0]);
    fileInput.value = '';
  });

  demoBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    clearError();
    showBusy('正在加载示例视频…');
    try {
      const resp = await fetch('./demo_chord.mp4');
      if (!resp.ok) throw new Error('示例视频加载失败，请直接选手机里的视频试试。');
      const blob = await resp.blob();
      await processFile(new File([blob], '音壳示例和弦.mp4', { type: 'video/mp4' }), '音壳示例和弦.mp4');
    } catch (err) {
      hideBusy();
      showError(err && err.message ? err.message : String(err));
    }
  });

  ['dragenter', 'dragover'].forEach((ev) => {
    stepPickCard.addEventListener(ev, (e) => { e.preventDefault(); stepPickCard.classList.add('dragover'); });
  });
  ['dragleave', 'drop'].forEach((ev) => {
    stepPickCard.addEventListener(ev, (e) => { e.preventDefault(); stepPickCard.classList.remove('dragover'); });
  });
  stepPickCard.addEventListener('drop', (e) => {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) processFile(f);
  });

  resetBtn.addEventListener('click', resetAll);
  exportBtn.addEventListener('click', saveFile);
  shareBtn.addEventListener('click', shareFile);
  analyzeBtn.addEventListener('click', runAcousticCheck);

  trackSelect.addEventListener('change', () => {
    state.trackIndex = Number(trackSelect.value) || 0;
    if (state.mp4Info) {
      initTrimSliders(state.mp4Info.audioTracks[state.trackIndex].durationSec);
      buildLosslessM4a().catch((e) => showError(e.message));
    }
  });

  [tagTitle, tagArtist, tagAlbum].forEach((el) => el.addEventListener('input', scheduleMetaRebuild));

  trimStart.addEventListener('input', () => {
    if (Number(trimStart.value) >= Number(trimEnd.value) - 0.1) {
      trimStart.value = String(Math.max(0, Number(trimEnd.value) - 0.2));
    }
    trimStartLabel.textContent = `${Number(trimStart.value).toFixed(1)} 秒`;
  });
  trimEnd.addEventListener('input', () => {
    if (Number(trimEnd.value) <= Number(trimStart.value) + 0.1) {
      trimEnd.value = String(Math.min(state.fullDurationSec, Number(trimStart.value) + 0.2));
    }
    trimEndLabel.textContent = `${Number(trimEnd.value).toFixed(1)} 秒`;
  });
  applyTrimBtn.addEventListener('click', async () => {
    clearError();
    state.trimStartSec = Number(trimStart.value) || 0;
    state.trimEndSec = Number(trimEnd.value) || state.fullDurationSec;
    try {
      if (state.mode === 'lossless-m4a') await buildLosslessM4a();
      else buildCompatWav();
      analysisBox.classList.add('hidden');
    } catch (err) {
      showError(err && err.message ? err.message : String(err));
    }
  });
  resetTrimBtn.addEventListener('click', async () => {
    initTrimSliders(state.fullDurationSec);
    if (state.mode === 'lossless-m4a') await buildLosslessM4a();
    else buildCompatWav();
  });

  grabFrameBtn.addEventListener('click', async () => {
    frameSliderRow.classList.remove('hidden');
    try { await captureFrame(Number(frameTime.value) || 0.5); } catch (e) { showError(e.message); }
  });
  frameTime.addEventListener('input', () => { frameTimeLabel.textContent = `${(Number(frameTime.value) || 0).toFixed(1)} 秒`; });
  frameTime.addEventListener('change', async () => {
    try { await captureFrame(Number(frameTime.value) || 0); } catch (e) { showError(e.message); }
  });

  pickCoverBtn.addEventListener('click', () => coverInput.click());
  coverInput.addEventListener('change', async () => {
    const f = coverInput.files && coverInput.files[0];
    if (!f) return;
    setCover(new Uint8Array(await f.arrayBuffer()), f.type === 'image/png' ? 'image/png' : 'image/jpeg');
    await buildLosslessM4a();
    coverInput.value = '';
  });
  clearCoverBtn.addEventListener('click', () => clearCover(true));

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    window.addEventListener('load', () => { navigator.serviceWorker.register('./sw.js').catch(() => {}); });
  }
})();
