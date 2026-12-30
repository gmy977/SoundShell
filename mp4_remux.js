/*
 * SoundShell mp4_remux.js
 * Pure, zero-dependency ISO BMFF (MP4/MOV & fragmented fMP4) audio inspector
 * and lossless remuxer (.m4a) with optional sample-accurate trim.
 * Copies native audio packet bytes verbatim (equivalent to `ffmpeg -vn -c:a copy`).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.SoundShellRemux = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const encoder = new TextEncoder();

  const FOURCC = {
    NAM: new Uint8Array([0xA9, 0x6E, 0x61, 0x6D]), // ©nam
    ART: new Uint8Array([0xA9, 0x41, 0x52, 0x54]), // ©ART
    ALB: new Uint8Array([0xA9, 0x61, 0x6C, 0x62]), // ©alb
    TOO: new Uint8Array([0xA9, 0x74, 0x6F, 0x6F]), // ©too
    COVR: asciiBytes('covr'),
  };

  function asciiBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0x7F;
    return out;
  }

  function readAscii(view, offset, len) {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(view.getUint8(offset + i));
    return s;
  }

  function readU64(view, offset) {
    return view.getUint32(offset, false) * 4294967296 + view.getUint32(offset + 4, false);
  }

  function readI64(view, offset) {
    const hi = view.getInt32(offset, false);
    const lo = view.getUint32(offset + 4, false);
    return hi * 4294967296 + lo;
  }

  function writeU32(out, offset, val) {
    out[offset] = (val >>> 24) & 0xFF;
    out[offset + 1] = (val >>> 16) & 0xFF;
    out[offset + 2] = (val >>> 8) & 0xFF;
    out[offset + 3] = val & 0xFF;
  }

  function writeU64(out, offset, val) {
    writeU32(out, offset, Math.floor(val / 4294967296));
    writeU32(out, offset + 4, val >>> 0);
  }

  function concatBytes(parts) {
    let total = 0;
    for (const p of parts) total += p.byteLength;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of parts) {
      out.set(p, pos);
      pos += p.byteLength;
    }
    return out;
  }

  function makeBox(type, ...payloads) {
    const typeBytes = typeof type === 'string' ? asciiBytes(type) : type;
    let bodyLen = 0;
    for (const p of payloads) bodyLen += p.byteLength;
    const total = 8 + bodyLen;
    const out = new Uint8Array(total);
    writeU32(out, 0, total);
    out.set(typeBytes, 4);
    let pos = 8;
    for (const p of payloads) {
      out.set(p, pos);
      pos += p.byteLength;
    }
    return out;
  }

  function makeFullBox(type, version, flags, ...payloads) {
    const hdr = new Uint8Array(4);
    hdr[0] = version & 0xFF;
    hdr[1] = (flags >>> 16) & 0xFF;
    hdr[2] = (flags >>> 8) & 0xFF;
    hdr[3] = flags & 0xFF;
    return makeBox(type, hdr, ...payloads);
  }

  function toU8(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    throw new TypeError('输入必须是 ArrayBuffer 或 Uint8Array');
  }

  function parseBoxes(u8, start, end) {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const boxes = [];
    let pos = start;
    while (pos + 8 <= end) {
      let size = view.getUint32(pos, false);
      const type = readAscii(view, pos + 4, 4);
      let headerSize = 8;
      if (size === 1) {
        if (pos + 16 > end) break;
        size = readU64(view, pos + 8);
        headerSize = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < headerSize || pos + size > end) break;
      boxes.push({ type, start: pos, headerSize, bodyStart: pos + headerSize, end: pos + size, size });
      pos += size;
    }
    return boxes;
  }

  function findBox(boxes, type) {
    return boxes.find((b) => b.type === type) || null;
  }

  function findBoxes(boxes, type) {
    return boxes.filter((b) => b.type === type);
  }

  function parseFtyp(u8, box) {
    if (!box) return { majorBrand: '', compatibleBrands: [] };
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const majorBrand = box.bodyStart + 4 <= box.end ? readAscii(view, box.bodyStart, 4).trim() : '';
    const compatibleBrands = [];
    for (let p = box.bodyStart + 8; p + 4 <= box.end; p += 4) {
      compatibleBrands.push(readAscii(view, p, 4).trim());
    }
    return { majorBrand, compatibleBrands };
  }

  function parseMvhd(u8, box) {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const b = box.bodyStart;
    const version = view.getUint8(b);
    return version === 1
      ? { version, timescale: view.getUint32(b + 20, false), duration: readU64(view, b + 24) }
      : { version, timescale: view.getUint32(b + 12, false), duration: view.getUint32(b + 16, false) };
  }

  function parseTkhd(u8, box) {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const b = box.bodyStart;
    const version = view.getUint8(b);
    return version === 1
      ? { version, trackId: view.getUint32(b + 20, false), duration: readU64(view, b + 28) }
      : { version, trackId: view.getUint32(b + 12, false), duration: view.getUint32(b + 20, false) };
  }

  function parseMdhd(u8, box) {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const b = box.bodyStart;
    const version = view.getUint8(b);
    return version === 1
      ? { version, timescale: view.getUint32(b + 20, false), duration: readU64(view, b + 24), language: view.getUint16(b + 32, false) }
      : { version, timescale: view.getUint32(b + 12, false), duration: view.getUint32(b + 16, false), language: view.getUint16(b + 20, false) };
  }

  function parseHdlr(u8, box) {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    return box.bodyStart + 12 <= box.end ? readAscii(view, box.bodyStart + 8, 4) : '';
  }

  function extractAudioSpecificConfig(u8, esdsBox) {
    const freqTable = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    let p = esdsBox.bodyStart + 4;
    const end = esdsBox.end;
    function readDescrLen() {
      let len = 0;
      for (let i = 0; i < 4 && p < end; i++) {
        const byte = u8[p++];
        len = (len << 7) | (byte & 0x7F);
        if ((byte & 0x80) === 0) break;
      }
      return len;
    }
    while (p < end) {
      const tag = u8[p++];
      const len = readDescrLen();
      if (tag === 0x03) {
        if (p + 3 > end) return null;
        const flags = u8[p + 2];
        p += 3;
        if (flags & 0x80) p += 2;
        if (flags & 0x40) p += 1 + u8[p];
        if (flags & 0x20) p += 2;
      } else if (tag === 0x04) {
        p += 13;
      } else if (tag === 0x05) {
        if (len < 2 || p + 2 > end) return null;
        const b0 = u8[p];
        const b1 = u8[p + 1];
        const objType = b0 >> 3;
        const freqIdx = ((b0 & 0x07) << 1) | (b1 >> 7);
        const chanCfg = (b1 >> 3) & 0x0F;
        let sampleRate = freqIdx < freqTable.length ? freqTable[freqIdx] : 0;
        let channels = chanCfg;
        if (freqIdx === 0x0F && p + 5 <= end) {
          sampleRate = ((b1 & 0x7F) << 17) | (u8[p + 2] << 9) | (u8[p + 3] << 1) | (u8[p + 4] >> 7);
          channels = (u8[p + 4] >> 3) & 0x0F;
        }
        return { objType, sampleRate, channels };
      } else {
        p += len;
      }
    }
    return null;
  }

  function parseAudioSampleEntry(u8, stsdBox) {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const b = stsdBox.bodyStart;
    const entryCount = view.getUint32(b + 4, false);
    if (entryCount < 1) return null;
    const entryStart = b + 8;
    const entrySize = view.getUint32(entryStart, false);
    const codecRaw = readAscii(view, entryStart + 4, 4);
    const entryEnd = Math.min(stsdBox.end, entryStart + entrySize);
    const eb = entryStart + 8;
    const soundVersion = eb + 10 <= entryEnd ? view.getUint16(eb + 8, false) : 0;
    const channels = eb + 18 <= entryEnd ? view.getUint16(eb + 16, false) : 2;
    const sampleSizeBits = eb + 20 <= entryEnd ? view.getUint16(eb + 18, false) : 16;
    const sampleRate = eb + 28 <= entryEnd ? view.getUint32(eb + 24, false) / 65536 : 0;

    let actualSampleRate = sampleRate;
    let actualChannels = channels;
    if (codecRaw === 'mp4a') {
      const subStart = eb + 28 + (soundVersion === 1 ? 16 : soundVersion === 2 ? 36 : 0);
      if (subStart + 8 <= entryEnd) {
        const esds = findBox(parseBoxes(u8, subStart, entryEnd), 'esds');
        if (esds) {
          const asc = extractAudioSpecificConfig(u8, esds);
          if (asc) {
            if (asc.sampleRate) actualSampleRate = asc.sampleRate;
            if (asc.channels) actualChannels = asc.channels;
          }
        }
      }
    }
    return { codecRaw, codec: friendlyCodecName(codecRaw), channels: actualChannels, sampleSizeBits, sampleRate: Math.round(actualSampleRate) };
  }

  function friendlyCodecName(fourcc) {
    const map = {
      mp4a: 'AAC',
      alac: 'ALAC 无损',
      fLaC: 'FLAC 无损',
      Opus: 'Opus',
      '.mp3': 'MP3',
      'ac-3': 'AC-3',
      'ec-3': 'E-AC-3',
      samr: 'AMR-NB',
      sawb: 'AMR-WB',
    };
    return map[fourcc] || fourcc || '未知';
  }

  function isM4aCompatible(codecRaw) {
    return codecRaw === 'mp4a' || codecRaw === 'alac';
  }

  function parseStts(u8, box) {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const count = view.getUint32(box.bodyStart + 4, false);
    const entries = [];
    let totalSamples = 0;
    let totalDelta = 0;
    let p = box.bodyStart + 8;
    for (let i = 0; i < count && p + 8 <= box.end; i++) {
      const sc = view.getUint32(p, false);
      const sd = view.getUint32(p + 4, false);
      entries.push({ count: sc, delta: sd });
      totalSamples += sc;
      totalDelta += sc * sd;
      p += 8;
    }
    return { entries, totalSamples, totalDelta };
  }

  function parseStsc(u8, box) {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const count = view.getUint32(box.bodyStart + 4, false);
    const entries = [];
    let p = box.bodyStart + 8;
    for (let i = 0; i < count && p + 12 <= box.end; i++) {
      entries.push({
        firstChunk: view.getUint32(p, false),
        samplesPerChunk: view.getUint32(p + 4, false),
        sampleDescriptionIndex: view.getUint32(p + 8, false),
      });
      p += 12;
    }
    return entries;
  }

  function parseStsz(u8, box) {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const defaultSize = view.getUint32(box.bodyStart + 4, false);
    const sampleCount = view.getUint32(box.bodyStart + 8, false);
    const sizes = new Uint32Array(sampleCount);
    let totalBytes = 0;
    if (defaultSize > 0) {
      sizes.fill(defaultSize);
      totalBytes = defaultSize * sampleCount;
    } else {
      let p = box.bodyStart + 12;
      for (let i = 0; i < sampleCount; i++) {
        if (p + 4 > box.end) throw new Error('文件索引损坏或未下载完整');
        const sz = view.getUint32(p, false);
        sizes[i] = sz;
        totalBytes += sz;
        p += 4;
      }
    }
    return { defaultSize, sampleCount, sizes, totalBytes };
  }

  function parseChunkOffsets(u8, stblBoxes) {
    const stco = findBox(stblBoxes, 'stco');
    const co64 = findBox(stblBoxes, 'co64');
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (stco) {
      const count = view.getUint32(stco.bodyStart + 4, false);
      const offsets = new Float64Array(count);
      let p = stco.bodyStart + 8;
      for (let i = 0; i < count; i++) offsets[i] = view.getUint32(p + i * 4, false);
      return offsets;
    }
    if (co64) {
      const count = view.getUint32(co64.bodyStart + 4, false);
      const offsets = new Float64Array(count);
      let p = co64.bodyStart + 8;
      for (let i = 0; i < count; i++) offsets[i] = readU64(view, p + i * 8);
      return offsets;
    }
    return new Float64Array(0);
  }

  function parseTrexDefaults(u8, moovChildren) {
    const defaults = new Map();
    const mvex = findBox(moovChildren, 'mvex');
    if (!mvex) return defaults;
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    for (const box of findBoxes(parseBoxes(u8, mvex.bodyStart, mvex.end), 'trex')) {
      const b = box.bodyStart;
      if (b + 24 > box.end) continue;
      defaults.set(view.getUint32(b + 4, false), {
        sampleDescIndex: view.getUint32(b + 8, false),
        sampleDuration: view.getUint32(b + 12, false),
        sampleSize: view.getUint32(b + 16, false),
      });
    }
    return defaults;
  }

  function collectFragmentSamples(u8, topBoxes, trackId, trexDefaults) {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const samples = []; // { offset, size, duration }
    const def = trexDefaults.get(trackId) || { sampleDuration: 1024, sampleSize: 0 };

    for (const moof of findBoxes(topBoxes, 'moof')) {
      const moofChildren = parseBoxes(u8, moof.bodyStart, moof.end);
      for (const traf of findBoxes(moofChildren, 'traf')) {
        const trafChildren = parseBoxes(u8, traf.bodyStart, traf.end);
        const tfhd = findBox(trafChildren, 'tfhd');
        if (!tfhd) continue;
        const tb = tfhd.bodyStart;
        const tfhdFlags = (view.getUint8(tb + 1) << 16) | (view.getUint8(tb + 2) << 8) | view.getUint8(tb + 3);
        const tfTrackId = view.getUint32(tb + 4, false);
        if (tfTrackId !== trackId) continue;

        let p = tb + 8;
        let baseDataOffset = moof.start;
        if (tfhdFlags & 0x000001) { baseDataOffset = readU64(view, p); p += 8; }
        if (tfhdFlags & 0x000002) { p += 4; } // sample_description_index
        let defaultDuration = def.sampleDuration;
        if (tfhdFlags & 0x000008) { defaultDuration = view.getUint32(p, false); p += 4; }
        let defaultSize = def.sampleSize;
        if (tfhdFlags & 0x000010) { defaultSize = view.getUint32(p, false); p += 4; }
        if (tfhdFlags & 0x000020) { p += 4; } // default_sample_flags

        let cursor = baseDataOffset;
        for (const trun of findBoxes(trafChildren, 'trun')) {
          const rb = trun.bodyStart;
          const trunFlags = (view.getUint8(rb + 1) << 16) | (view.getUint8(rb + 2) << 8) | view.getUint8(rb + 3);
          const sampleCount = view.getUint32(rb + 4, false);
          let rp = rb + 8;
          if (trunFlags & 0x000001) {
            const dataOffset = view.getInt32(rp, false);
            rp += 4;
            cursor = baseDataOffset + dataOffset;
          }
          if (trunFlags & 0x000004) rp += 4; // first_sample_flags

          for (let i = 0; i < sampleCount; i++) {
            const dur = (trunFlags & 0x000100) ? view.getUint32(rp, false) : defaultDuration;
            if (trunFlags & 0x000100) rp += 4;
            const sz = (trunFlags & 0x000200) ? view.getUint32(rp, false) : defaultSize;
            if (trunFlags & 0x000200) rp += 4;
            if (trunFlags & 0x000400) rp += 4; // sample_flags
            if (trunFlags & 0x000800) rp += 4; // sample_cto
            samples.push({ offset: cursor, size: sz, duration: dur });
            cursor += sz;
          }
        }
      }
    }
    return samples;
  }

  function buildSampleListRegular(raw) {
    const { stsc, stsz, stts, chunkOffsets } = raw;
    if (!stsc.length || !chunkOffsets.length) return [];
    // Expand stts run-length durations on demand
    let sttsIdx = 0;
    let sttsUsed = 0;
    function nextDuration() {
      while (sttsIdx < stts.entries.length) {
        const entry = stts.entries[sttsIdx];
        if (sttsUsed < entry.count) {
          sttsUsed++;
          return entry.delta;
        }
        sttsIdx++;
        sttsUsed = 0;
      }
      return stts.entries.length ? stts.entries[stts.entries.length - 1].delta : 1024;
    }

    const samples = [];
    let sampleIdx = 0;
    for (let chunkIdx = 0; chunkIdx < chunkOffsets.length && sampleIdx < stsz.sampleCount; chunkIdx++) {
      const chunkNum = chunkIdx + 1;
      let spc = stsc[0].samplesPerChunk;
      for (let i = 0; i < stsc.length; i++) {
        if (stsc[i].firstChunk <= chunkNum) spc = stsc[i].samplesPerChunk;
        else break;
      }
      let offset = chunkOffsets[chunkIdx];
      for (let s = 0; s < spc && sampleIdx < stsz.sampleCount; s++) {
        const size = stsz.sizes[sampleIdx++];
        samples.push({ offset, size, duration: nextDuration() });
        offset += size;
      }
    }
    if (sampleIdx !== stsz.sampleCount) {
      throw new Error(`样本映射不完整（${sampleIdx}/${stsz.sampleCount}）`);
    }
    return samples;
  }

  function parseTrack(u8, trakBox, topBoxes, isFragmented, trexDefaults) {
    const children = parseBoxes(u8, trakBox.bodyStart, trakBox.end);
    const tkhdBox = findBox(children, 'tkhd');
    const mdiaBox = findBox(children, 'mdia');
    const edtsBox = findBox(children, 'edts');
    if (!tkhdBox || !mdiaBox) return null;

    const mdiaChildren = parseBoxes(u8, mdiaBox.bodyStart, mdiaBox.end);
    const hdlrBox = findBox(mdiaChildren, 'hdlr');
    const mdhdBox = findBox(mdiaChildren, 'mdhd');
    const minfBox = findBox(mdiaChildren, 'minf');
    if (!hdlrBox || !mdhdBox || !minfBox) return null;

    const handler = parseHdlr(u8, hdlrBox);
    if (handler !== 'soun' && handler !== 'vide') return null;

    const minfChildren = parseBoxes(u8, minfBox.bodyStart, minfBox.end);
    const stblBox = findBox(minfChildren, 'stbl');
    if (!stblBox) return null;
    const stblChildren = parseBoxes(u8, stblBox.bodyStart, stblBox.end);

    if (handler === 'vide') {
      const stsd = findBox(stblChildren, 'stsd');
      let vCodec = 'unknown';
      if (stsd && stsd.bodyStart + 16 <= stsd.end) {
        vCodec = readAscii(new DataView(u8.buffer, u8.byteOffset, u8.byteLength), stsd.bodyStart + 12, 4);
      }
      return { kind: 'vide', codecRaw: vCodec };
    }

    const stsdBox = findBox(stblChildren, 'stsd');
    const sttsBox = findBox(stblChildren, 'stts');
    const stscBox = findBox(stblChildren, 'stsc');
    const stszBox = findBox(stblChildren, 'stsz');
    if (!stsdBox || !sttsBox || !stscBox || !stszBox) return null;

    const tkhd = parseTkhd(u8, tkhdBox);
    const mdhd = parseMdhd(u8, mdhdBox);
    const entry = parseAudioSampleEntry(u8, stsdBox);
    if (!entry) return null;
    const stts = parseStts(u8, sttsBox);
    const stsc = parseStsc(u8, stscBox);
    const stsz = parseStsz(u8, stszBox);
    const chunkOffsets = parseChunkOffsets(u8, stblChildren);

    let samples;
    if (isFragmented && stsz.sampleCount === 0) {
      samples = collectFragmentSamples(u8, topBoxes, tkhd.trackId, trexDefaults);
    } else {
      samples = buildSampleListRegular({ stsc, stsz, stts, chunkOffsets });
    }

    let totalBytes = 0;
    let totalTicks = 0;
    for (const s of samples) {
      totalBytes += s.size;
      totalTicks += s.duration;
    }
    const durationSec = mdhd.timescale > 0 ? totalTicks / mdhd.timescale : 0;
    const bitrateKbps = durationSec > 0 ? (totalBytes * 8) / durationSec / 1000 : 0;

    return {
      kind: 'soun',
      trackId: tkhd.trackId,
      codecRaw: entry.codecRaw,
      codec: entry.codec,
      compatibleForM4a: isM4aCompatible(entry.codecRaw),
      sampleRate: entry.sampleRate,
      channels: entry.channels,
      sampleSizeBits: entry.sampleSizeBits,
      durationSec,
      sampleCount: samples.length,
      totalBytes,
      bitrateKbps: Math.round(bitrateKbps * 10) / 10,
      _raw: {
        tkhdBox,
        edtsBox,
        mdhd,
        hdlrBox,
        stsdBox,
        samples,
        dinfBox: findBox(minfChildren, 'dinf'),
        smhdBox: findBox(minfChildren, 'smhd'),
      },
    };
  }

  function inspectMp4(input) {
    const u8 = toU8(input);
    if (u8.byteLength < 16) throw new Error('文件太小，不是有效的视频或音频文件');
    const topBoxes = parseBoxes(u8, 0, u8.byteLength);
    const ftypBox = findBox(topBoxes, 'ftyp');
    if (!ftypBox) throw new Error('不是常规 MP4/MOV 视频封装');
    const ftyp = parseFtyp(u8, ftypBox);
    const isFragmented = findBoxes(topBoxes, 'moof').length > 0;
    const moovBox = findBox(topBoxes, 'moov');
    if (!moovBox) throw new Error('视频文件索引不完整，可能没下载完');

    const moovChildren = parseBoxes(u8, moovBox.bodyStart, moovBox.end);
    const mvhdBox = findBox(moovChildren, 'mvhd');
    if (!mvhdBox) throw new Error('视频文件缺少基础时间信息');
    const mvhd = parseMvhd(u8, mvhdBox);
    const trexDefaults = parseTrexDefaults(u8, moovChildren);

    const audioTracks = [];
    let hasVideo = false;
    let videoCodec = '';

    for (const tb of findBoxes(moovChildren, 'trak')) {
      const parsed = parseTrack(u8, tb, topBoxes, isFragmented, trexDefaults);
      if (!parsed) continue;
      if (parsed.kind === 'vide') {
        hasVideo = true;
        videoCodec = parsed.codecRaw;
      } else {
        audioTracks.push(parsed);
      }
    }

    const publicTracks = audioTracks.map(({ _raw, kind, ...rest }) => rest);
    return {
      fileBytes: u8.byteLength,
      majorBrand: ftyp.majorBrand,
      compatibleBrands: ftyp.compatibleBrands,
      isFragmented,
      hasVideo,
      videoCodec,
      audioTracks: publicTracks,
      _internal: { mvhd, audioTracks },
    };
  }

  function buildSttsFromSamples(samples) {
    const runs = [];
    for (const s of samples) {
      if (runs.length && runs[runs.length - 1].delta === s.duration) {
        runs[runs.length - 1].count++;
      } else {
        runs.push({ count: 1, delta: s.duration });
      }
    }
    const payload = new Uint8Array(4 + runs.length * 8);
    writeU32(payload, 0, runs.length);
    for (let i = 0; i < runs.length; i++) {
      writeU32(payload, 4 + i * 8, runs[i].count);
      writeU32(payload, 8 + i * 8, runs[i].delta);
    }
    return makeFullBox('stts', 0, 0, payload);
  }

  function buildStszFromSamples(samples) {
    const payload = new Uint8Array(8 + samples.length * 4);
    writeU32(payload, 0, 0); // variable sample sizes
    writeU32(payload, 4, samples.length);
    for (let i = 0; i < samples.length; i++) {
      writeU32(payload, 8 + i * 4, samples[i].size);
    }
    return makeFullBox('stsz', 0, 0, payload);
  }

  function buildMdhd(mdhd, durationTicks) {
    const useV1 = durationTicks > 0xFFFFFFFF;
    const body = new Uint8Array(useV1 ? 32 : 20);
    if (useV1) {
      writeU32(body, 16, mdhd.timescale);
      writeU64(body, 20, durationTicks);
      body[28] = (mdhd.language >>> 8) & 0xFF;
      body[29] = mdhd.language & 0xFF;
      return makeFullBox('mdhd', 1, 0, body);
    }
    writeU32(body, 8, mdhd.timescale);
    writeU32(body, 12, durationTicks >>> 0);
    body[16] = (mdhd.language >>> 8) & 0xFF;
    body[17] = mdhd.language & 0xFF;
    return makeFullBox('mdhd', 0, 0, body);
  }

  function makeTextTag(fourccBytes, text) {
    return makeBox(fourccBytes, makeFullBox('data', 0, 1, new Uint8Array(4), encoder.encode(text)));
  }

  function makeCoverTag(coverBytes, coverMime) {
    return makeBox(FOURCC.COVR, makeFullBox('data', 0, coverMime === 'image/png' ? 14 : 13, new Uint8Array(4), toU8(coverBytes)));
  }

  function buildUdta(options) {
    const items = [];
    if (options.title) items.push(makeTextTag(FOURCC.NAM, options.title));
    if (options.artist) items.push(makeTextTag(FOURCC.ART, options.artist));
    if (options.album) items.push(makeTextTag(FOURCC.ALB, options.album));
    items.push(makeTextTag(FOURCC.TOO, 'SoundShell lossless stream copy'));
    if (options.coverBytes && options.coverBytes.byteLength > 0) {
      items.push(makeCoverTag(options.coverBytes, options.coverMime || 'image/jpeg'));
    }
    const hdlrPayload = concatBytes([
      new Uint8Array(4), asciiBytes('mdir'), asciiBytes('appl'), new Uint8Array(8), new Uint8Array([0]),
    ]);
    return makeBox('udta', makeFullBox('meta', 0, 0, makeFullBox('hdlr', 0, 0, hdlrPayload), makeBox('ilst', ...items)));
  }

  function buildCleanMvhd(timescale, durationTicks) {
    const matrix = new Uint8Array([
      0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0x40, 0x00, 0x00, 0x00,
    ]);
    const useV1 = durationTicks > 0xFFFFFFFF;
    const body = new Uint8Array(useV1 ? 108 : 96);
    if (useV1) {
      writeU32(body, 16, timescale);
      writeU64(body, 20, durationTicks);
      writeU32(body, 28, 0x00010000);
      body[32] = 0x01;
      body.set(matrix, 44);
      writeU32(body, 104, 2);
      return makeFullBox('mvhd', 1, 0, body);
    }
    writeU32(body, 8, timescale);
    writeU32(body, 12, durationTicks >>> 0);
    writeU32(body, 16, 0x00010000);
    body[20] = 0x01;
    body.set(matrix, 32);
    writeU32(body, 92, 2);
    return makeFullBox('mvhd', 0, 0, body);
  }

  function buildCleanTkhd(durationTicks) {
    const matrix = new Uint8Array([
      0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0x40, 0x00, 0x00, 0x00,
    ]);
    const useV1 = durationTicks > 0xFFFFFFFF;
    const body = new Uint8Array(useV1 ? 92 : 80);
    if (useV1) {
      writeU32(body, 16, 1);
      writeU64(body, 24, durationTicks);
      body[44] = 0x01;
      body.set(matrix, 48);
      return makeFullBox('tkhd', 1, 0x000003, body);
    }
    writeU32(body, 8, 1);
    writeU32(body, 16, durationTicks >>> 0);
    body[32] = 0x01;
    body.set(matrix, 36);
    return makeFullBox('tkhd', 0, 0x000003, body);
  }

  function buildCleanEdtsIfSafe(u8, edtsBox, audioDurationTicks, isTrimmed) {
    if (!edtsBox || isTrimmed) return null;
    const elst = findBox(parseBoxes(u8, edtsBox.bodyStart, edtsBox.end), 'elst');
    if (!elst) return null;
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const version = view.getUint8(elst.bodyStart);
    if (view.getUint32(elst.bodyStart + 4, false) !== 1) return null;
    const b = elst.bodyStart + 8;
    const mediaTime = version === 1 ? readI64(view, b + 8) : view.getInt32(b + 4, false);
    if (mediaTime < 0) return null;
    const rate = version === 1 ? view.getUint32(b + 16, false) : view.getUint32(b + 8, false);
    const segDur = Math.min(audioDurationTicks, version === 1 ? readU64(view, b) : view.getUint32(b, false));
    if (version === 1) {
      const payload = new Uint8Array(24);
      writeU32(payload, 0, 1);
      writeU64(payload, 4, segDur);
      writeU64(payload, 12, mediaTime);
      writeU32(payload, 20, rate);
      return makeBox('edts', makeFullBox('elst', 1, 0, payload));
    }
    const payload = new Uint8Array(16);
    writeU32(payload, 0, 1);
    writeU32(payload, 4, segDur >>> 0);
    writeU32(payload, 8, mediaTime >>> 0);
    writeU32(payload, 12, rate);
    return makeBox('edts', makeFullBox('elst', 0, 0, payload));
  }

  function buildStscAndChunkOffsets(samples, samplesPerChunk = 50) {
    const chunkRelOffsets = [];
    const stscEntries = [];
    let relOffset = 0;
    let chunkNum = 0;
    let prevSpc = -1;

    for (let i = 0; i < samples.length; i += samplesPerChunk) {
      const spc = Math.min(samplesPerChunk, samples.length - i);
      chunkNum++;
      chunkRelOffsets.push(relOffset);
      if (spc !== prevSpc) {
        stscEntries.push({ firstChunk: chunkNum, samplesPerChunk: spc, sdi: 1 });
        prevSpc = spc;
      }
      for (let j = 0; j < spc; j++) relOffset += samples[i + j].size;
    }

    const stscPayload = new Uint8Array(4 + stscEntries.length * 12);
    writeU32(stscPayload, 0, stscEntries.length);
    for (let i = 0; i < stscEntries.length; i++) {
      writeU32(stscPayload, 4 + i * 12, stscEntries[i].firstChunk);
      writeU32(stscPayload, 8 + i * 12, stscEntries[i].samplesPerChunk);
      writeU32(stscPayload, 12 + i * 12, stscEntries[i].sdi);
    }
    return { stscBox: makeFullBox('stsc', 0, 0, stscPayload), chunkRelOffsets };
  }

  function buildStco(chunkOffsets, baseOffset) {
    const maxOffset = baseOffset + (chunkOffsets.length ? chunkOffsets[chunkOffsets.length - 1] : 0);
    if (maxOffset > 0xFFFFFFFF) {
      const payload = new Uint8Array(4 + chunkOffsets.length * 8);
      writeU32(payload, 0, chunkOffsets.length);
      for (let i = 0; i < chunkOffsets.length; i++) writeU64(payload, 4 + i * 8, baseOffset + chunkOffsets[i]);
      return makeFullBox('co64', 0, 0, payload);
    }
    const payload = new Uint8Array(4 + chunkOffsets.length * 4);
    writeU32(payload, 0, chunkOffsets.length);
    for (let i = 0; i < chunkOffsets.length; i++) writeU32(payload, 4 + i * 4, (baseOffset + chunkOffsets[i]) >>> 0);
    return makeFullBox('stco', 0, 0, payload);
  }

  function buildDinfDefault() {
    const count = new Uint8Array(4);
    writeU32(count, 0, 1);
    return makeBox('dinf', makeFullBox('dref', 0, 0, count, makeFullBox('url ', 0, 0x000001)));
  }

  function sliceSamplesByTime(samples, timescale, startSec, endSec) {
    const hasStart = Number.isFinite(startSec) && startSec > 0;
    const hasEnd = Number.isFinite(endSec) && endSec > 0;
    if (!hasStart && !hasEnd) return { selected: samples, trimmed: false };
    const startTick = hasStart ? Math.round(startSec * timescale) : 0;
    const endTick = hasEnd ? Math.round(endSec * timescale) : Infinity;
    if (endTick <= startTick) throw new Error('结束时间必须大于开始时间');

    const selected = [];
    let tick = 0;
    for (const s of samples) {
      const sEnd = tick + s.duration;
      if (sEnd > startTick && tick < endTick) selected.push(s);
      tick = sEnd;
    }
    if (!selected.length) throw new Error('所选时间片段里没有音频内容');
    return { selected, trimmed: selected.length !== samples.length };
  }

  function extractAudioToM4a(input, options = {}) {
    const u8 = toU8(input);
    const info = inspectMp4(u8);
    if (!info._internal.audioTracks.length) {
      throw new Error('这个视频里没有声音');
    }
    const trackIndex = options.trackIndex || 0;
    const track = info._internal.audioTracks[trackIndex];
    if (!track) throw new Error('找不到所选音轨');
    if (!track.compatibleForM4a) {
      throw new Error(`该音轨编码为 ${track.codec}（${track.codecRaw}），不适合直接封装为 .m4a`);
    }

    const raw = track._raw;
    const { selected, trimmed } = sliceSamplesByTime(
      raw.samples,
      raw.mdhd.timescale || track.sampleRate || 48000,
      options.startSec,
      options.endSec,
    );

    let totalAudioBytes = 0;
    let totalTicks = 0;
    for (const s of selected) {
      if (s.offset < 0 || s.offset + s.size > u8.byteLength) {
        throw new Error('音频数据不完整，文件可能损坏或没下完');
      }
      totalAudioBytes += s.size;
      totalTicks += s.duration;
    }

    const mdatPayload = new Uint8Array(totalAudioBytes);
    let writePos = 0;
    for (const s of selected) {
      mdatPayload.set(u8.subarray(s.offset, s.offset + s.size), writePos);
      writePos += s.size;
    }

    const ftyp = makeBox('ftyp', concatBytes([
      asciiBytes('M4A '), new Uint8Array(4), asciiBytes('M4A '), asciiBytes('mp42'), asciiBytes('isom'),
    ]));

    const mdhdTimescale = raw.mdhd.timescale || track.sampleRate || 48000;
    const mvhdTimescale = info._internal.mvhd.timescale || 1000;
    const audioTicksInMvhd = Math.round((totalTicks / mdhdTimescale) * mvhdTimescale);
    const trimmedDurationSec = totalTicks / mdhdTimescale;

    const mvhd = buildCleanMvhd(mvhdTimescale, audioTicksInMvhd);
    const tkhd = buildCleanTkhd(audioTicksInMvhd);
    const edts = buildCleanEdtsIfSafe(u8, raw.edtsBox, audioTicksInMvhd, trimmed);
    const mdhd = buildMdhd(raw.mdhd, totalTicks);
    const hdlr = u8.slice(raw.hdlrBox.start, raw.hdlrBox.end);
    const smhd = raw.smhdBox ? u8.slice(raw.smhdBox.start, raw.smhdBox.end) : makeFullBox('smhd', 0, 0, new Uint8Array(4));
    const dinf = raw.dinfBox ? u8.slice(raw.dinfBox.start, raw.dinfBox.end) : buildDinfDefault();
    const stsd = u8.slice(raw.stsdBox.start, raw.stsdBox.end);
    const stts = buildSttsFromSamples(selected);
    const stsz = buildStszFromSamples(selected);
    const { stscBox, chunkRelOffsets } = buildStscAndChunkOffsets(selected, 50);
    const udta = buildUdta({
      title: (options.title || '').trim(),
      artist: (options.artist || '').trim(),
      album: (options.album || '').trim(),
      coverBytes: options.coverBytes || null,
      coverMime: options.coverMime || 'image/jpeg',
    });

    function assembleMoov(baseOffset) {
      const stco = buildStco(chunkRelOffsets, baseOffset);
      const stbl = makeBox('stbl', stsd, stts, stscBox, stsz, stco);
      const minf = makeBox('minf', smhd, dinf, stbl);
      const mdia = makeBox('mdia', mdhd, hdlr, minf);
      const trak = edts ? makeBox('trak', tkhd, edts, mdia) : makeBox('trak', tkhd, mdia);
      return makeBox('moov', mvhd, trak, udta);
    }

    let moov = assembleMoov(0);
    const mdatHeaderSize = totalAudioBytes + 8 > 0xFFFFFFFF ? 16 : 8;
    let mdatPayloadOffset = ftyp.byteLength + moov.byteLength + mdatHeaderSize;
    moov = assembleMoov(mdatPayloadOffset);
    if (ftyp.byteLength + moov.byteLength + mdatHeaderSize !== mdatPayloadOffset) {
      mdatPayloadOffset = ftyp.byteLength + moov.byteLength + mdatHeaderSize;
      moov = assembleMoov(mdatPayloadOffset);
    }

    let mdatHeader;
    if (mdatHeaderSize === 16) {
      mdatHeader = new Uint8Array(16);
      writeU32(mdatHeader, 0, 1);
      mdatHeader.set(asciiBytes('mdat'), 4);
      writeU64(mdatHeader, 8, totalAudioBytes + 16);
    } else {
      mdatHeader = new Uint8Array(8);
      writeU32(mdatHeader, 0, totalAudioBytes + 8);
      mdatHeader.set(asciiBytes('mdat'), 4);
    }

    const out = concatBytes([ftyp, moov, mdatHeader, mdatPayload]);
    return {
      bytes: out,
      audioPayloadBytes: mdatPayload,
      mime: 'audio/mp4',
      extension: 'm4a',
      trimmed,
      fromFragmented: info.isFragmented,
      track: { ...info.audioTracks[trackIndex], durationSec: trimmedDurationSec, sampleCount: selected.length, totalBytes: totalAudioBytes },
      sourceFileBytes: u8.byteLength,
      outputFileBytes: out.byteLength,
      savedPercent: u8.byteLength > 0 ? Math.max(0, Math.round((1 - out.byteLength / u8.byteLength) * 1000) / 10) : 0,
    };
  }

  return { inspectMp4, extractAudioToM4a, friendlyCodecName, isM4aCompatible };
});
