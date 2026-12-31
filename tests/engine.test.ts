import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  AudioRemuxer,
  AV_CODEC_ID_AAC,
  AV_CODEC_ID_OPUS,
  AV_CODEC_ID_VORBIS,
} from '../src/engine/audio/audio-remuxer';
import {
  buildVideoDecoderConfig,
  AV_CODEC_ID_H264,
  AV_CODEC_ID_HEVC,
  AV_CODEC_ID_VP9,
  AV_CODEC_ID_AV1,
} from '../ffmpeg-wasm-demuxer/src/codec-config-builder';
import {
  FFmpegDemuxer,
  createBlobSource,
  type ModuleFactory,
} from '../ffmpeg-wasm-demuxer/src/index';
import { SlideDetector } from '../src/engine/video/SlideDetector';
import { DEFAULT_OPTIONS, type ExtractionMetrics } from '../src/engine/types';
import type { WasmBridge } from '../src/engine/video/WasmBridge';
import type { ImageRenderer } from '../src/engine/video/ImageRenderer';

interface ParsedOggPage {
  headerType: number;
  granulePos: bigint;
  pageSeq: number;
  crcValid: boolean;
  numSegments: number;
  lacing: Uint8Array;
  payload: Uint8Array;
}

const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = (i << 24) >>> 0;
    for (let j = 0; j < 8; j++) {
      r = (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0;
    }
    table[i] = r;
  }
  return table;
})();

function computeOggCrc(page: Uint8Array): number {
  const copy = page.slice();
  copy[22] = 0;
  copy[23] = 0;
  copy[24] = 0;
  copy[25] = 0;
  let crc = 0;
  for (let i = 0; i < copy.length; i++) {
    const idx = ((crc >>> 24) ^ copy[i]) & 0xff;
    crc = ((crc << 8) ^ OGG_CRC_TABLE[idx]) >>> 0;
  }
  return crc;
}

function parseOggPages(bytes: Uint8Array): ParsedOggPage[] {
  const pages: ParsedOggPage[] = [];
  let pos = 0;
  while (pos < bytes.length) {
    assert.equal(String.fromCharCode(...bytes.subarray(pos, pos + 4)), 'OggS');
    const view = new DataView(bytes.buffer, bytes.byteOffset + pos);
    const headerType = bytes[pos + 5];
    const granulePos = view.getBigUint64(6, true);
    const pageSeq = view.getUint32(18, true);
    const storedCrc = view.getUint32(22, true);
    const numSegments = bytes[pos + 26];
    const lacing = bytes.subarray(pos + 27, pos + 27 + numSegments);
    let payloadLen = 0;
    for (let i = 0; i < lacing.length; i++) payloadLen += lacing[i];
    const pageEnd = pos + 27 + numSegments + payloadLen;
    const rawPage = bytes.subarray(pos, pageEnd);
    const payload = bytes.subarray(pos + 27 + numSegments, pageEnd);
    pages.push({
      headerType,
      granulePos,
      pageSeq,
      crcValid: computeOggCrc(rawPage) === storedCrc,
      numSegments,
      lacing,
      payload,
    });
    pos = pageEnd;
  }
  return pages;
}

function makeOpusHead(): Uint8Array {
  const head = new Uint8Array(19);
  head.set(new TextEncoder().encode('OpusHead'), 0);
  head[8] = 1; // version
  head[9] = 2; // channels
  new DataView(head.buffer).setUint32(12, 48000, true);
  return head;
}

describe('AudioRemuxer', () => {
  it('handles exact 65,025-byte OGG packet boundary per RFC 3533', () => {
    const remuxer = new AudioRemuxer(AV_CODEC_ID_OPUS, 48000, 2, makeOpusHead(), {
      buildManifest: true,
      duration: 10,
    });

    const payload = new Uint8Array(255 * 255);
    payload.fill(0xab);
    remuxer.feedPacket(payload, 0, 20_000);

    const pages = parseOggPages(remuxer.drain());
    assert.equal(pages.length, 4); // OpusHead, OpusTags, data page 1, terminator page 2
    assert.ok(pages.every(p => p.crcValid), 'all drained OGG pages must have valid CRC32');

    const p1 = pages[2];
    assert.equal(p1.numSegments, 255);
    assert.equal(p1.payload.length, 65025);
    assert.equal(p1.granulePos, 0xffffffffffffffffn);
    assert.equal(p1.headerType, 0x00);

    const p2 = pages[3];
    assert.equal(p2.headerType, 0x01); // continuation
    assert.equal(p2.numSegments, 1);
    assert.equal(p2.lacing[0], 0);
    assert.equal(p2.payload.length, 0);
    assert.equal(p2.granulePos, 960n); // 20ms at 48kHz

    const eosPages = parseOggPages(remuxer.finalize());
    assert.equal(eosPages.length, 1);
    assert.equal(eosPages[0].crcValid, true);
    assert.equal(eosPages[0].headerType, 0x04);
    assert.equal(eosPages[0].granulePos, 960n);
  });

  it('guards OGG granulePos and manifest byte_index against negative, NaN, and huge PTS', () => {
    const remuxer = new AudioRemuxer(AV_CODEC_ID_OPUS, 48000, 2, makeOpusHead(), {
      buildManifest: true,
      duration: 5,
    });

    remuxer.feedPacket(new Uint8Array([1, 2, 3]), -6500, 20_000); // ends at +13.5ms = 648 samples
    remuxer.feedPacket(new Uint8Array([4, 5, 6]), Number.NaN, 20_000); // advances +960 -> 1608
    remuxer.feedPacket(new Uint8Array([7, 8, 9]), 1e15, 20_000); // huge PTS: must not OOM byte_index

    const pages = parseOggPages(remuxer.drain());
    assert.ok(pages.every(p => p.crcValid));
    assert.equal(pages[2].granulePos, 648n);
    assert.equal(pages[3].granulePos, 1608n);
    assert.ok(pages[4].granulePos >= pages[3].granulePos);

    const manifest = remuxer.buildManifest();
    assert.ok(manifest !== null);
    assert.ok(manifest.byte_index.length <= 16, `unexpected byte_index growth: ${manifest.byte_index.length}`);
  });

  it('throws loudly on missing Opus or Vorbis extradata', () => {
    assert.throws(() => new AudioRemuxer(AV_CODEC_ID_OPUS, 48000, 2, null, { buildManifest: false, duration: 10 }));
    assert.throws(() => new AudioRemuxer(AV_CODEC_ID_OPUS, 48000, 2, new Uint8Array(8), { buildManifest: false, duration: 10 }));
    assert.throws(() => new AudioRemuxer(AV_CODEC_ID_VORBIS, 44100, 2, null, { buildManifest: false, duration: 10 }));
    assert.throws(() => new AudioRemuxer(AV_CODEC_ID_VORBIS, 44100, 2, new Uint8Array([0x01, 0x00]), { buildManifest: false, duration: 10 }));
  });

  it('frames AAC ADTS properly (8ch mapping, profile, passthrough, overflow guard)', () => {
    // 8ch + AAC Main (AOT=1 => 0x0A 0x10)
    const remuxer = new AudioRemuxer(AV_CODEC_ID_AAC, 48000, 8, new Uint8Array([0x0a, 0x10]), {
      buildManifest: false,
      duration: 5,
    });

    remuxer.feedPacket(new Uint8Array(10), 0);
    const out = remuxer.drain();
    assert.equal(out.length, 17);
    assert.equal(out[0], 0xff);
    assert.equal(out[1], 0xf1);
    const profile = (out[2] >>> 6) & 0x03;
    const channelCfg = ((out[2] & 0x01) << 2) | ((out[3] >>> 6) & 0x03);
    assert.equal(profile, 0); // AAC Main
    assert.equal(channelCfg, 7); // 7.1 (8 channels) -> ADTS channel config 7

    // Already-ADTS frame should pass through without prepending another 7-byte header
    const adtsLen = out.length;
    remuxer.feedPacket(out, 21_333);
    const passthrough = remuxer.drain();
    assert.equal(passthrough.length, adtsLen);
    assert.deepEqual(passthrough, out);

    // Oversized packet (> 8184 bytes payload => > 8191 frameLen) must throw
    assert.throws(() => remuxer.feedPacket(new Uint8Array(8185), 42_666));
  });
});

describe('buildVideoDecoderConfig', () => {
  it('supports H.264 AVCC (with description) and Annex B (without description)', () => {
    const avcc = new Uint8Array([1, 0x64, 0x00, 0x28, 0xff, 0xe1]);
    const avccRes = buildVideoDecoderConfig({ codecId: AV_CODEC_ID_H264, width: 1920, height: 1080, extradata: avcc });
    assert.equal(avccRes.config.codec, 'avc1.640028');
    assert.equal(avccRes.config.codedWidth, 1920);
    assert.equal(avccRes.config.codedHeight, 1080);
    assert.equal(avccRes.config.description, avcc);

    const annexB = new Uint8Array([0, 0, 0, 1, 0x67, 0x4d, 0x40, 0x1f]);
    const annexBRes = buildVideoDecoderConfig({ codecId: AV_CODEC_ID_H264, width: 1280, height: 720, extradata: annexB });
    assert.equal(annexBRes.config.codec, 'avc1.4d401f');
    assert.equal(annexBRes.config.description, undefined);
  });

  it('builds RFC-compliant HEVC hvc1 string with bit-reversed compat flags and constraints', () => {
    const hevc = new Uint8Array(13);
    hevc[0] = 1;
    hevc[1] = 1; // space=0, tier=0 (L), profile_idc=1
    // compat_flags = 0x60000000 -> bit-reversed = 0x6
    hevc[2] = 0x60;
    hevc[6] = 0xb0; // constraint byte 0
    hevc[12] = 93; // level 3.1
    const res = buildVideoDecoderConfig({ codecId: AV_CODEC_ID_HEVC, width: 1280, height: 720, extradata: hevc });
    assert.equal(res.config.codec, 'hvc1.1.6.L93.B0');
    assert.equal(res.config.description, hevc);
  });

  it('builds VP9 config from resolution and Matroska CodecPrivate TLV, and handles AV1 + 0x0 dims', () => {
    const vp9Hd = buildVideoDecoderConfig({ codecId: AV_CODEC_ID_VP9, width: 1920, height: 1080, extradata: null });
    assert.equal(vp9Hd.config.codec, 'vp09.00.40.08');

    const vp9Uhd = buildVideoDecoderConfig({ codecId: AV_CODEC_ID_VP9, width: 3840, height: 2160, extradata: null });
    assert.equal(vp9Uhd.config.codec, 'vp09.00.51.08');

    const vp9Tlv = new Uint8Array([0x01, 0x01, 0x02, 0x02, 0x01, 0x32, 0x03, 0x01, 0x0a]);
    const vp9Res = buildVideoDecoderConfig({ codecId: AV_CODEC_ID_VP9, width: 0, height: 0, extradata: vp9Tlv });
    assert.equal(vp9Res.config.codec, 'vp09.02.50.10');
    assert.equal(vp9Res.config.codedWidth, undefined);
    assert.equal(vp9Res.config.codedHeight, undefined);

    const av1Extra = new Uint8Array([0x81, 0x08, 0x40, 0x00]); // profile=0, level=08, tier=M, high_bitdepth=1 (10-bit)
    const av1Res = buildVideoDecoderConfig({ codecId: AV_CODEC_ID_AV1, width: 1920, height: 1080, extradata: av1Extra });
    assert.equal(av1Res.config.codec, 'av01.0.08M.10');

    const av1Fallback = buildVideoDecoderConfig({ codecId: AV_CODEC_ID_AV1, width: 0, height: 0, extradata: null });
    assert.equal(av1Fallback.config.codec, 'av01.0.08M.08');
    assert.equal(av1Fallback.config.codedWidth, undefined);
  });

  it('ignores out-of-range VP9 TLV fields and falls back to resolution-based defaults', () => {
    const badTlv = new Uint8Array([0x01, 0x01, 0x99, 0x02, 0x01, 0x80, 0x03, 0x01, 0x05]);
    const res = buildVideoDecoderConfig({ codecId: AV_CODEC_ID_VP9, width: 1920, height: 1080, extradata: badTlv });
    assert.equal(res.config.codec, 'vp09.00.40.08');
  });
});

describe('SlideDetector PTS discontinuity recovery', () => {
  it('recovers cooldown and emits after a backwards PTS reset in concatenated recordings', () => {
    let baselineScore = 0.0;
    const emitted: number[] = [];

    const mockBridge = {
      shiftCurrentToPrev() {},
      captureFrameToRgba() {},
      convertRgbaToGray() {},
      commitCurrentAsBaseline() {},
      compareBaselineToCurrent() { return baselineScore; },
      comparePrevMotion() { return 0.0; },
      getLastPrevRelUnmasked() { return 0.0; },
      updateMotionMask() {},
      comparePrevZL1() { return 0.0; },
    } as unknown as WasmBridge;

    const mockRenderer = {
      emitSlideFromFrame(_frame: VideoFrame, timestamp: number) {
        emitted.push(timestamp);
      },
    } as unknown as ImageRenderer;

    const metrics: ExtractionMetrics = {
      startTime: 0, totalFrames: 0, totalSlides: 0, peakRamMb: 0, avgFrameProcessTimeMs: 0,
    };

    const detector = new SlideDetector(
      { ...DEFAULT_OPTIONS, mode: 'turbo', sensitivity: 50, minSlideDuration: 3 },
      mockBridge,
      mockRenderer,
      metrics
    );

    const makeFrame = (): VideoFrame => {
      const f = {
        close() {},
        clone() { return f; },
      };
      return f as unknown as VideoFrame;
    };

    const processed = { value: 0 };
    // Slide 1 emitted at t = 0s
    detector.processFrame(makeFrame(), 0, processed);
    assert.deepEqual(emitted, [0]);

    // Advance far into lecture 1 and emit Slide 2 at t = 1800s
    baselineScore = 0.8;
    detector.processFrame(makeFrame(), 1800, processed);
    assert.deepEqual(emitted, [0, 1800]);

    // Concatenated lecture 2 resets PTS backwards to t = 5s with a strong baseline change
    baselineScore = 0.8;
    detector.processFrame(makeFrame(), 5, processed);
    assert.deepEqual(emitted, [0, 1800, 5]);

    detector.destroy();
  });
});

describe('FFmpegDemuxer integration', () => {
  it('opens test.mp4, reads Pass 1 to clean EOF, seeks to 0, matches Pass 2, and destroys', async () => {
    const modPath = pathToFileURL(path.resolve('ffmpeg-wasm-demuxer/pkg/ffmpeg_demuxer.js')).href;
    const mod = (await import(modPath)) as { default: ModuleFactory };
    const buf = fs.readFileSync(path.resolve('ffmpeg-wasm-demuxer/test.mp4'));
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

    const origWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };

    const demuxer = await FFmpegDemuxer.create(mod.default);
    try {
      demuxer.open(createBlobSource(ab));
      assert.ok(demuxer.duration > 0);
      assert.ok(demuxer.videoStreamIndex >= 0);
      const videoCfg = demuxer.getVideoDecoderConfig();
      assert.ok(videoCfg !== null);

      const countPackets = () => {
        let video = 0;
        let audio = 0;
        let pkt;
        while ((pkt = demuxer.readPacket()) !== null) {
          try {
            assert.ok(Number.isFinite(pkt.ptsUs));
            assert.ok(Number.isFinite(pkt.durationUs));
            if (pkt.streamIndex === demuxer.videoStreamIndex) video++;
            else if (pkt.streamIndex === demuxer.audioStreamIndex) audio++;
          } finally {
            pkt.free();
          }
        }
        return { video, audio };
      };

      const pass1 = countPackets();
      assert.ok(pass1.video > 0, 'Pass 1 should read video packets');

      demuxer.seekToTime(0);
      const pass2 = countPackets();
      assert.deepEqual(pass2, pass1, 'Pass 2 packet counts after seekToTime(0) must match Pass 1');
      assert.equal(warnings.length, 0, `expected clean EOF with zero warnings, got: ${JSON.stringify(warnings)}`);
    } finally {
      console.warn = origWarn;
      demuxer.destroy();
    }
  });
});
