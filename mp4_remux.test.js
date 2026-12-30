'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspectMp4, extractAudioToM4a } = require('./mp4_remux.js');

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'soundshell-test-'));
}

function packetMd5Lines(filePath) {
  return run('ffmpeg', ['-v', 'error', '-i', filePath, '-map', '0:a:0', '-c:a', 'copy', '-f', 'framemd5', '-'])
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split(',')[5].trim());
}

test('standard interleaved MP4 extracts bit-identical AAC with UTF-8 tags & JPEG cover', () => {
  const dir = makeTempDir();
  try {
    const srcMp4 = path.join(dir, 'sample.mp4');
    const coverJpg = path.join(dir, 'cover.jpg');
    const outM4a = path.join(dir, 'out.m4a');

    run('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30:duration=2.5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2.5',
      '-ac', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', srcMp4,
    ]);
    run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=#d4a853:s=64x64', '-frames:v', '1', coverJpg]);

    const res = extractAudioToM4a(fs.readFileSync(srcMp4), {
      title: '夜航测试曲',
      artist: '测试作者',
      album: '音壳本地验证',
      coverBytes: fs.readFileSync(coverJpg),
      coverMime: 'image/jpeg',
    });
    fs.writeFileSync(outM4a, res.bytes);

    const probe = JSON.parse(run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', outM4a]));
    assert.equal(probe.format.tags.title, '夜航测试曲');
    assert.equal(probe.format.tags.artist, '测试作者');
    assert.equal(probe.format.tags.album, '音壳本地验证');
    assert.ok(probe.streams.find((s) => s.disposition && s.disposition.attached_pic === 1));
    assert.equal(run('ffmpeg', ['-v', 'error', '-i', outM4a, '-f', 'null', '-']).trim(), '');
    assert.deepEqual(packetMd5Lines(outM4a), packetMd5Lines(srcMp4));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('non-faststart MP4 (moov at end, 44.1kHz mono) extracts identically', () => {
  const dir = makeTempDir();
  try {
    const srcMp4 = path.join(dir, 'end.mp4');
    const outM4a = path.join(dir, 'end.m4a');
    run('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=160x120:r=24:d=1.5',
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=44100:duration=1.5',
      '-ac', '1', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', srcMp4,
    ]);
    const res = extractAudioToM4a(fs.readFileSync(srcMp4), { title: 'EndMoov' });
    fs.writeFileSync(outM4a, res.bytes);
    assert.equal(res.track.sampleRate, 44100);
    assert.equal(res.track.channels, 1);
    assert.deepEqual(packetMd5Lines(outM4a), packetMd5Lines(srcMp4));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fragmented MP4 (fMP4, video+audio) remuxes losslessly into standard playable .m4a', () => {
  const dir = makeTempDir();
  try {
    const fragMp4 = path.join(dir, 'frag.mp4');
    const outM4a = path.join(dir, 'frag_out.m4a');
    run('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=24:duration=2.5',
      '-f', 'lavfi', '-i', 'sine=frequency=523.25:sample_rate=48000:duration=2.5',
      '-ac', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '160k',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      fragMp4,
    ]);
    const info = inspectMp4(fs.readFileSync(fragMp4));
    assert.equal(info.isFragmented, true);
    assert.equal(info.audioTracks[0].compatibleForM4a, true);
    assert.ok(info.audioTracks[0].durationSec > 2.3);

    const res = extractAudioToM4a(fs.readFileSync(fragMp4), { title: '分段视频直抽' });
    fs.writeFileSync(outM4a, res.bytes);
    assert.equal(res.fromFragmented, true);
    assert.equal(inspectMp4(res.bytes).isFragmented, false);
    assert.equal(run('ffmpeg', ['-v', 'error', '-i', outM4a, '-f', 'null', '-']).trim(), '');
    assert.deepEqual(packetMd5Lines(outM4a), packetMd5Lines(fragMp4));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lossless trim keeps exact subset of packets without re-encoding', () => {
  const dir = makeTempDir();
  try {
    const srcMp4 = path.join(dir, 'long.mp4');
    const outM4a = path.join(dir, 'trim.m4a');
    run('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=160x120:r=24:d=3',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3',
      '-ac', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', srcMp4,
    ]);
    const res = extractAudioToM4a(fs.readFileSync(srcMp4), { title: '裁剪测试', startSec: 0.5, endSec: 2.0 });
    fs.writeFileSync(outM4a, res.bytes);
    assert.equal(res.trimmed, true);
    assert.ok(res.track.durationSec >= 1.4 && res.track.durationSec <= 1.65, `got ${res.track.durationSec}`);
    assert.equal(run('ffmpeg', ['-v', 'error', '-i', outM4a, '-f', 'null', '-']).trim(), '');
    const srcAll = packetMd5Lines(srcMp4);
    const outTrim = packetMd5Lines(outM4a);
    assert.ok(outTrim.length < srcAll.length);
    // Every trimmed packet MD5 must appear consecutively inside the source packet stream!
    const joinedSrc = srcAll.join('|');
    assert.ok(joinedSrc.includes(outTrim.join('|')), 'trimmed packets must be verbatim subset of source');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Opus-in-MP4 is marked incompatible for M4A so UI can fall back to WAV mode', () => {
  const dir = makeTempDir();
  try {
    const opusMp4 = path.join(dir, 'opus.mp4');
    run('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.0',
      '-c:a', 'libopus', '-strict', '-2', opusMp4,
    ]);
    const info = inspectMp4(fs.readFileSync(opusMp4));
    assert.equal(info.audioTracks[0].compatibleForM4a, false);
    assert.throws(() => extractAudioToM4a(fs.readFileSync(opusMp4)), /Opus/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bundled demo_chord.mp4 extracts cleanly with zero errors', () => {
  const demoPath = path.join(__dirname, 'demo_chord.mp4');
  const res = extractAudioToM4a(fs.readFileSync(demoPath), { title: '音壳示例和弦' });
  assert.ok(res.bytes.byteLength > 10000);
  assert.ok(res.track.durationSec > 3.8);
});
