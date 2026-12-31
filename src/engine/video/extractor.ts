/**
 * ============================================================================
 * extractor.ts — Slide Extraction Orchestrator
 * ============================================================================
 *
 * Connects WebCodecs VideoDecoder to the detection engine:
 *   video/WasmBridge.ts    — WASM memory interactions (384×216 grayscale, Sobel, auto mask, z-L1)
 *   video/SlideDetector.ts — Stillness-gated dilated Sobel Edge-XOR detector
 *   video/ImageRenderer.ts — Canvas capture, rotation, & WebP/JPEG encoding
 *
 * Key WebCodecs invariants:
 *   1. Keep decode queue low (`MAX_DECODE_QUEUE = 3`) to avoid mobile OOM.
 *   2. Drive backpressure from `ondequeue` (never `output`), so dropped frames
 *      cannot deadlock the pipeline.
 *   3. Always close VideoFrames in `finally{}` blocks.
 */

import { ExtractorError } from '../errors';
import { WasmBridge, CMP_W, CMP_H } from './WasmBridge';
import { ImageRenderer } from './ImageRenderer';
import { SlideDetector } from './SlideDetector';
import { DEFAULT_OPTIONS } from '../types';
import type {
  SlideExtractorOptions,
  ExtractionMetrics,
  WasmModule,
} from '../types';

export { DEFAULT_OPTIONS, CMP_W, CMP_H };
export type { SlideExtractorOptions, ExtractionMetrics, WasmModule };

function normalizeRotationCw(ffmpegCcwDeg: number): number {
  if (!Number.isFinite(ffmpegCcwDeg)) return 0;
  const snapped = Math.round(ffmpegCcwDeg / 90) * 90;
  return (((-snapped) % 360) + 360) % 360;
}

export class SlideExtractor {
  private options: SlideExtractorOptions;
  private bridge: WasmBridge;
  private renderer: ImageRenderer;
  private detector: SlideDetector;

  private decoder: VideoDecoder | null = null;
  private decoderConfig: VideoDecoderConfig | null = null;
  private videoDuration = 0;
  private chunkCount = 0;
  private lastKeyframeTs = -1;
  private lastReportTs = 0;
  private lastOutputTs = -Infinity;
  private consecutiveDecodeErrors = 0;
  private decodedFrameCount = 0;
  private fatalDecodeError: ExtractorError | null = null;
  private pendingBackpressureResolve: (() => void) | null = null;

  // VideoDecoder requires a keyframe after configure() or flush().
  private needsKeyframe = true;
  private nextCaptureTime = 0;
  private processedFrames = { value: 0 };

  private metrics: ExtractionMetrics = {
    startTime: 0, totalFrames: 0, totalSlides: 0, peakRamMb: 0, avgFrameProcessTimeMs: 0,
  };

  private videoWidth = 1920;
  private videoHeight = 1080;

  constructor(wasm: WasmModule, options?: Partial<SlideExtractorOptions>) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.bridge = new WasmBridge(wasm);
    this.renderer = new ImageRenderer(this.options, this.metrics);
    this.detector = new SlideDetector(this.options, this.bridge, this.renderer, this.metrics);
    wasm.init_arena();
  }

  /**
   * Configure the internal VideoDecoder. Must be called before feedChunk().
   * @param rotation - FFmpeg display matrix rotation in degrees (CCW).
   */
  public async configure(config: VideoDecoderConfig, videoDuration: number = 0, rotation: number = 0) {
    if (this.decoder && this.decoder.state !== 'closed') {
      try { this.decoder.close(); } catch { /* already closed */ }
    }
    this.decoder = null;

    this.metrics = { startTime: performance.now(), totalFrames: 0, totalSlides: 0, peakRamMb: 0, avgFrameProcessTimeMs: 0 };
    this.processedFrames = { value: 0 };
    this.needsKeyframe = true;
    this.nextCaptureTime = 0;
    this.chunkCount = 0;
    this.lastKeyframeTs = -1;
    this.lastReportTs = 0;
    this.lastOutputTs = -Infinity;
    this.consecutiveDecodeErrors = 0;
    this.decodedFrameCount = 0;
    this.fatalDecodeError = null;

    const cwDeg = normalizeRotationCw(rotation);
    this.videoWidth = config.codedWidth || 1920;
    this.videoHeight = config.codedHeight || 1080;
    this.videoDuration = videoDuration;

    this.bridge.setRotation(cwDeg);
    this.renderer.setRotation(cwDeg);
    this.renderer.setMetrics(this.metrics);
    this.renderer.setVideoDimensions(this.videoWidth, this.videoHeight);
    this.renderer.resetEmitChain();
    this.detector.reset(this.metrics);

    // Build fallback candidate list ordered from preferred to baseline.
    const candidates: VideoDecoderConfig[] = [];
    if (this.options.mode === 'turbo') {
      candidates.push({ ...config, optimizeForLatency: true, hardwareAcceleration: 'prefer-software' });
    }
    candidates.push({ ...config, optimizeForLatency: true });
    candidates.push({ ...config });

    let selectedConfig: VideoDecoderConfig | null = null;
    if (typeof VideoDecoder.isConfigSupported === 'function') {
      let checkSucceeded = false;
      for (const candidate of candidates) {
        try {
          const result = await VideoDecoder.isConfigSupported(candidate);
          checkSucceeded = true;
          if (result.supported) {
            selectedConfig = candidate;
            break;
          }
        } catch {
          // Try next candidate config
        }
      }
      if (checkSucceeded && !selectedConfig) {
        throw new ExtractorError('ERR_VIDEO_DECODE', `Video codec "${config.codec}" is not supported by this browser.`);
      }
    }

    this.decoderConfig = selectedConfig ?? { ...config, optimizeForLatency: true };
    this.decoder = this.makeDecoder();
  }

  public getPendingEncodesCount(): number {
    return this.renderer.getPendingEncodes();
  }

  /**
   * Feed one encoded video chunk into the decoder pipeline.
   * Blocks when decode or encode queues reach capacity.
   */
  public async feedChunk(data: BufferSource, timestamp: number, type: 'key' | 'delta') {
    if (!this.decoder || !this.decoderConfig) {
      throw new Error('SlideExtractor.configure() must be called before feedChunk()');
    }
    if (this.fatalDecodeError) {
      throw this.fatalDecodeError;
    }

    this.chunkCount++;
    const tsSec = timestamp / 1e6;

    // Recover from backwards PTS jumps in concatenated recordings.
    if (tsSec + 2.0 < this.lastReportTs) {
      this.lastReportTs = tsSec;
      this.lastKeyframeTs = -1;
    }

    if (this.options.mode === 'turbo' && type === 'key') {
      if (tsSec === this.lastKeyframeTs) return;
      this.lastKeyframeTs = tsSec;
    }

    const MAX_PENDING_ENCODES = 2;
    const MAX_DECODE_QUEUE = 3;
    while (
      this.decoder.state !== 'closed' && (
        this.renderer.getPendingEncodes() >= MAX_PENDING_ENCODES ||
        this.decoder.decodeQueueSize >= MAX_DECODE_QUEUE
      )
    ) {
      await new Promise<void>(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (this.pendingBackpressureResolve === finish) {
            this.pendingBackpressureResolve = null;
          }
          resolve();
        };
        const timer = setTimeout(finish, 16);
        this.pendingBackpressureResolve = finish;
      });
    }

    if (this.fatalDecodeError) {
      throw this.fatalDecodeError;
    }

    if (this.needsKeyframe && type !== 'key') return;
    if (type === 'key') this.needsKeyframe = false;

    if (this.decoder.state === 'closed') {
      this.decoder = this.makeDecoder();
    }
    try {
      const chunk = new EncodedVideoChunk({ type, timestamp, data });
      this.decoder.decode(chunk);
    } catch (e: unknown) {
      console.warn(`${this.options.mode} decode error (skipping chunk):`, e);
      this.needsKeyframe = true;
    }

    if (tsSec >= this.lastReportTs + 1 && this.videoDuration > 0) {
      this.updateMetrics(this.decoder.decodeQueueSize);
      this.options.onProgress(
        Math.min((tsSec / this.videoDuration) * 100, 99.9),
        `${this.options.mode === 'turbo' ? 'Turbo' : 'Sequential'}: ${Math.floor(tsSec)}s / ${Math.floor(this.videoDuration)}s`,
        this.metrics
      );
      this.lastReportTs = tsSec;
    }
  }

  /**
   * Flush the decoder pipeline and emit the final pending candidate.
   */
  public async flush(): Promise<ExtractionMetrics> {
    if (this.decoder && this.decoder.state !== 'closed') {
      try {
        await this.decoder.flush();
      } catch (e: unknown) {
        console.warn(`${this.options.mode} decoder flush error (continuing to final slide):`, e);
      }
      try {
        this.decoder.close();
      } catch { /* already closed */ }
    }
    this.decoder = null;

    this.detector.flushFinalSlide();
    await this.renderer.drainPending();

    this.metrics.videoDurationSec = this.videoDuration;
    this.metrics.endTime = performance.now();
    this.metrics.jobElapsedMs = this.metrics.endTime - this.metrics.startTime;
    this.options.onProgress(100, 'Done', this.metrics);
    return this.metrics;
  }

  /**
   * Forcibly release all hardware and canvas resources.
   */
  public destroy() {
    if (this.decoder && this.decoder.state !== 'closed') {
      try { this.decoder.close(); } catch { /* already closed */ }
    }
    this.decoder = null;
    this.detector.destroy();
    this.renderer.destroy();
    if (this.pendingBackpressureResolve) {
      try { this.pendingBackpressureResolve(); } catch { /* ignore */ }
      this.pendingBackpressureResolve = null;
    }
  }

  private makeDecoder(): VideoDecoder {
    const d = new VideoDecoder({
      output: (frame) => {
        this.consecutiveDecodeErrors = 0;
        this.decodedFrameCount++;
        const ts = frame.timestamp / 1e6;

        if (this.options.mode === 'sequential') {
          if (this.lastOutputTs !== -Infinity && ts + 2.0 < this.lastOutputTs) {
            this.nextCaptureTime = ts;
          }
          if (ts > this.lastOutputTs || ts + 2.0 < this.lastOutputTs) {
            this.lastOutputTs = ts;
          }
          if (ts < this.nextCaptureTime) {
            frame.close();
            return;
          }
        }

        const t0 = performance.now();
        try {
          this.detector.processFrame(frame, ts, this.processedFrames);
          if (this.processedFrames.value > 0) {
            this.metrics.avgFrameProcessTimeMs =
              (this.metrics.avgFrameProcessTimeMs * (this.processedFrames.value - 1) + (performance.now() - t0))
              / this.processedFrames.value;
          }
        } catch (e: unknown) {
          console.warn(`${this.options.mode}: processFrame threw (skipping frame):`, e);
        }

        if (this.options.mode === 'sequential') {
          this.nextCaptureTime = ts + (1 / (this.options.sampleFps || 1));
        }
      },
      error: (e) => {
        this.consecutiveDecodeErrors++;
        console.warn(`${this.options.mode} decode pipeline error:`, e);
        this.needsKeyframe = true;

        if (this.consecutiveDecodeErrors >= 3 && this.decoderConfig?.hardwareAcceleration === 'prefer-software') {
          const fallback = { ...this.decoderConfig };
          delete fallback.hardwareAcceleration;
          this.decoderConfig = fallback;
          this.consecutiveDecodeErrors = 0;
          console.warn(`${this.options.mode}: dropping prefer-software hint after repeated decode errors`);
        } else if (this.consecutiveDecodeErrors >= 10 && this.decodedFrameCount === 0) {
          const msg = e instanceof Error ? e.message : String(e);
          this.fatalDecodeError = new ExtractorError(
            'ERR_VIDEO_DECODE',
            `VideoDecoder failed repeatedly without decoding any frames: ${msg}`
          );
        }

        if (this.pendingBackpressureResolve) {
          const r = this.pendingBackpressureResolve;
          this.pendingBackpressureResolve = null;
          r();
        }
      },
    });

    d.ondequeue = () => {
      if (this.pendingBackpressureResolve) {
        const r = this.pendingBackpressureResolve;
        this.pendingBackpressureResolve = null;
        r();
      }
    };

    d.configure(this.decoderConfig!);
    return d;
  }

  private updateMetrics(decoderQueueSize: number = 0) {
    const wasmRamMb = this.bridge.memory.buffer.byteLength / 1048576;
    const frameSizeMb = (this.videoWidth * this.videoHeight * 4) / 1048576;
    const decoderOverheadMb = 30 + (decoderQueueSize * frameSizeMb);

    const retainedFramesMb = this.detector.lastProcessedFrame ? frameSizeMb : 0;
    const compareCanvasMb = (CMP_W * CMP_H * 4) / 1048576;
    const exportDims = this.renderer.getExportCanvasDimensions();
    const exportCanvasMb = exportDims
      ? (exportDims.width * exportDims.height * 4) / 1048576
      : 0;

    const jsHeapMb = 15;
    const currentEstimatedMb = wasmRamMb + decoderOverheadMb + retainedFramesMb + compareCanvasMb + exportCanvasMb + jsHeapMb;

    this.metrics.peakRamMb = Math.max(this.metrics.peakRamMb, Math.round(currentEstimatedMb));
    this.metrics.jobElapsedMs = performance.now() - this.metrics.startTime;
  }
}
