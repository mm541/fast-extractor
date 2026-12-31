/**
 * ============================================================================
 * worker.ts — Media Demux & Extraction Worker
 * ============================================================================
 *
 * Receives an OPFS FileSystemFileHandle from FastExtractor and executes:
 *   Pass 1: Audio Extraction — FFmpeg WASM demuxer + TS AudioRemuxer (lossless)
 *   Pass 2: Video Slide Extraction — FFmpeg WASM demuxer + WebCodecs VideoDecoder
 *           + Rust/WASM stillness-gated dilated Sobel detector + OffscreenCanvas JPEG/WebP encode
 */

self.postMessage({ type: 'STATUS', status: 'Worker Thread Initializing...' });

self.onerror = (event: string | Event, source?: string, lineno?: number, colno?: number, error?: Error) => {
  const msg = typeof event === 'string' ? event : (error?.message || 'Unknown Worker Error');
  console.error('Worker Global Error:', msg, { source, lineno, colno, error });
  self.postMessage({ type: 'ERROR', code: 'ERR_WORKER_GENERIC', error: 'Worker Global Error: ' + msg });
};

self.onunhandledrejection = (event: PromiseRejectionEvent) => {
  const reason: unknown = event.reason;
  const msg = reason instanceof Error ? reason.message : String(reason ?? 'Unhandled Promise Rejection');
  console.error('Worker Unhandled Rejection:', reason);
  self.postMessage({ type: 'ERROR', code: 'ERR_WORKER_GENERIC', error: msg });
};

import init, {
  init_arena,
  get_rgba_buffer_ptr,
  shift_current_to_prev,
  copy_rgba_to_gray,
  commit_baseline,
  compare_baseline_current,
  compare_prev_motion,
  get_last_prev_rel_unmasked,
  update_motion_mask,
  compare_prev_zl1,
} from './wasm/wasm_extractor';
import defaultWasmUrl from './wasm/wasm_extractor_bg.wasm?url';
import { SlideExtractor } from './video/extractor';
import type { SlideExtractorOptions } from './video/extractor';
import { AudioRemuxer } from './audio/audio-remuxer';
import { ExtractorError } from './errors';
import type { ExtractionMetrics } from './types';

import type { FFmpegDemuxer as FFmpegDemuxerType, ModuleFactory } from '../../ffmpeg-wasm-demuxer/src/index';

type WasmInitOutput = Awaited<ReturnType<typeof init>>;

interface WorkerConfigPayload extends Partial<SlideExtractorOptions> {
  wasmUrl?: string;
}

interface SyncAccessHandleCapable extends FileSystemFileHandle {
  createSyncAccessHandle(): Promise<FileSystemSyncAccessHandle>;
}

// ─── WORKER STATE ───
let pendingSlideEncodes = 0;
let detectionConfig: Partial<SlideExtractorOptions> = {
  mode: 'turbo',
  sensitivity: 50,
};
let customWasmUrl: string | undefined;
let wasmModule: WasmInitOutput | null = null;
let wasmReady: Promise<WasmInitOutput> | null = null;

/** Lazy, error-safe WASM initialization with optional consumer wasmUrl override. */
function ensureWasm(): Promise<WasmInitOutput> {
  if (wasmReady) return wasmReady;
  const targetUrl = customWasmUrl ?? defaultWasmUrl;
  wasmReady = init({ module_or_path: targetUrl })
    .then(mod => {
      wasmModule = mod;
      return mod;
    })
    .catch((err: unknown) => {
      wasmReady = null;
      const message = err instanceof Error ? err.message : String(err);
      throw new ExtractorError('ERR_WASM_INIT', `Failed to initialize WASM detector: ${message}`);
    });
  return wasmReady;
}

/** createSyncAccessHandle with timeout — prevents infinite deadlock from stale OPFS locks. */
function createSyncAccessHandleWithTimeout(
  fileHandle: FileSystemFileHandle,
  timeoutMs = 5000
): Promise<FileSystemSyncAccessHandle> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new ExtractorError(
          'ERR_OPFS_STALE_LOCK',
          `createSyncAccessHandle timed out after ${timeoutMs}ms — possible stale OPFS lock. Try closing other tabs or clearing site data.`
        )
      );
    }, timeoutMs);

    (fileHandle as SyncAccessHandleCapable).createSyncAccessHandle()
      .then((handle: FileSystemSyncAccessHandle) => {
        clearTimeout(timer);
        resolve(handle);
      })
      .catch((err: unknown) => {
        clearTimeout(timer);
        const msg = err instanceof Error ? err.message : String(err);
        reject(new ExtractorError('ERR_OPFS_STALE_LOCK', msg));
      });
  });
}

function resolveDemuxerFactory(mod: unknown): ModuleFactory | null {
  if (typeof mod === 'function') return mod as ModuleFactory;
  if (mod && typeof mod === 'object') {
    const rec = mod as { default?: unknown };
    if (typeof rec.default === 'function') return rec.default as ModuleFactory;
    if (rec.default && typeof rec.default === 'object') {
      const nested = rec.default as { default?: unknown };
      if (typeof nested.default === 'function') return nested.default as ModuleFactory;
    }
  }
  return null;
}

self.onmessage = async (e: MessageEvent) => {
  const { type, config } = e.data;

  try {
    if (type === 'CONFIG') {
      if (config) {
        const { wasmUrl, ...rest } = config as WorkerConfigPayload;
        if (typeof wasmUrl === 'string' && wasmUrl.length > 0 && wasmUrl !== customWasmUrl) {
          customWasmUrl = wasmUrl;
          wasmReady = null;
          wasmModule = null;
        }
        detectionConfig = { ...detectionConfig, ...rest };
      }
      return;
    }

    if (type === 'EXTRACT_MEDIA') {
      const { fileHandle, extractAudio, extractSlides, buildManifest, fileName, mode } = e.data as {
        fileHandle: FileSystemFileHandle;
        extractAudio: boolean;
        extractSlides: boolean;
        buildManifest: boolean;
        fileName?: string;
        mode?: 'turbo' | 'sequential';
      };

      pendingSlideEncodes = 0;

      const activeWasm = await ensureWasm();

      let syncHandle: FileSystemSyncAccessHandle | null = null;
      let demuxer: FFmpegDemuxerType | null = null;
      let slideExtractor: SlideExtractor | null = null;
      let drainResolve: (() => void) | null = null;

      const releaseResources = () => {
        if (slideExtractor) {
          try { slideExtractor.destroy(); } catch { /* ignore cleanup error */ }
          slideExtractor = null;
        }
        if (demuxer) {
          try { demuxer.destroy(); } catch { /* ignore cleanup error */ }
          demuxer = null;
        }
        if (syncHandle) {
          try { syncHandle.close(); } catch { /* ignore cleanup error */ }
          syncHandle = null;
        }
        if (drainResolve) {
          const r = drainResolve;
          drainResolve = null;
          try { r(); } catch { /* ignore cleanup error */ }
        }
      };

      const { FFmpegDemuxer, createSyncHandleSource } = await import('../../ffmpeg-wasm-demuxer/src/index');

      try {
        self.postMessage({ type: 'STATUS', status: 'Initializing Demuxer...' });

        syncHandle = await createSyncAccessHandleWithTimeout(fileHandle, 5000);
        const fileSize = syncHandle.getSize();

        const demuxerMod: unknown = await import('../../ffmpeg-wasm-demuxer/pkg/ffmpeg_demuxer.js');
        const createDemuxerModule = resolveDemuxerFactory(demuxerMod);
        if (!createDemuxerModule) {
          throw new Error('Failed to load FFmpeg demuxer factory module');
        }
        demuxer = await FFmpegDemuxer.create(createDemuxerModule);

        const ioSource = createSyncHandleSource(syncHandle, fileSize);
        demuxer.open(ioSource);

        const duration = demuxer.duration;
        const audioInfo = extractAudio ? demuxer.getAudioStreamInfo() : null;
        let videoInfo = null;
        if (extractSlides) {
          try {
            videoInfo = demuxer.getVideoDecoderConfig();
          } catch (cfgErr: unknown) {
            const msg = cfgErr instanceof Error ? cfgErr.message : String(cfgErr);
            throw new ExtractorError('ERR_VIDEO_DECODE', msg);
          }
        }
        const videoStreamInfo = extractSlides ? demuxer.getVideoStreamInfo() : null;
        const videoRotation = videoStreamInfo?.rotation ?? 0;

        // ── PASS 1: AUDIO (isolated so unsupported/corrupt audio never kills slides) ──
        let pass1ReadAny = false;
        if (extractAudio && audioInfo) {
          try {
            self.postMessage({ type: 'STATUS', status: 'Extracting Audio...' });
            const remuxer = new AudioRemuxer(
              audioInfo.codecId,
              audioInfo.sampleRate,
              audioInfo.channels,
              audioInfo.extradata,
              { buildManifest, duration }
            );

            let lastReport = -5;
            let pkt;
            while ((pkt = demuxer.readPacket()) !== null) {
              pass1ReadAny = true;
              try {
                if (pkt.streamIndex === demuxer.audioStreamIndex) {
                  remuxer.feedPacket(pkt.data, pkt.ptsUs, pkt.durationUs);
                  if (remuxer.bufferedBytes >= 1024 * 1024) {
                    const chunk = remuxer.drain();
                    const ab = chunk.buffer as ArrayBuffer;
                    postMessage({ type: 'AUDIO_CHUNK', buffer: ab }, [ab]);
                  }

                  const progressMs = pkt.ptsUs / 1000;
                  const totalMs = duration * 1000;
                  const progress = totalMs > 0
                    ? Math.max(0, Math.min(100, Math.floor((progressMs / totalMs) * 100)))
                    : 0;

                  if (progress >= lastReport + 5 || (progress === 100 && lastReport < 100)) {
                    postMessage({ type: 'STATUS', status: 'Extracting Audio...', progress });
                    lastReport = progress;
                  }
                }
              } finally {
                pkt.free();
              }
            }

            const remaining = remuxer.drain();
            if (remaining.length > 0) {
              const ab = remaining.buffer as ArrayBuffer;
              postMessage({ type: 'AUDIO_CHUNK', buffer: ab }, [ab]);
            }

            const eosChunk = remuxer.finalize();
            if (eosChunk.length > 0) {
              const ab = eosChunk.buffer as ArrayBuffer;
              postMessage({ type: 'AUDIO_CHUNK', buffer: ab }, [ab]);
            }

            const ext = remuxer.extension;
            const manifest = buildManifest ? remuxer.buildManifest() : null;
            const baseName = (fileName || 'audio').replace(/\.[^/.]+$/, '');

            postMessage({
              type: 'AUDIO_DONE',
              fileName: `${baseName}.${ext}`,
              manifest,
            });
          } catch (audioErr: unknown) {
            const msg = audioErr instanceof Error ? audioErr.message : String(audioErr);
            if (!extractSlides) {
              throw new ExtractorError('ERR_AUDIO_EXTRACTION', msg);
            }
            console.warn('[Worker] Audio extraction skipped:', msg);
            postMessage({ type: 'STATUS', status: `Audio skipped: ${msg}` });
            postMessage({ type: 'AUDIO_DONE', fileName: null, manifest: null });
          }
        } else if (extractAudio) {
          console.warn('[Worker] No audio stream found.');
          postMessage({ type: 'STATUS', status: 'No audio stream found. Extracting slides only...' });
          postMessage({ type: 'AUDIO_DONE', fileName: null, manifest: null });
        }

        // ── REWIND FOR PASS 2 ──
        if (extractAudio && extractSlides && videoInfo && pass1ReadAny) {
          try {
            demuxer.seekToTime(0);
          } catch {
            demuxer.seek(-1, 0n);
          }
        }

        // ── PASS 2: SLIDES ──
        if (extractSlides && videoInfo) {
          const effectiveMode: 'turbo' | 'sequential' = detectionConfig.mode ?? mode ?? 'turbo';
          const finalOptions: Partial<SlideExtractorOptions> = {
            ...detectionConfig,
            mode: effectiveMode,
            onProgress: (percent: number, message: string, metrics?: ExtractionMetrics) => {
              self.postMessage({ type: 'STATUS', status: message, progress: Math.round(percent), metrics });
            },
            onSlide: async (blob: Blob, timestamp: number) => {
              pendingSlideEncodes++;
              try {
                const ab = await blob.arrayBuffer();
                const boundaryMs = Math.round(timestamp * 1000);

                self.postMessage(
                  {
                    type: 'SLIDE',
                    buffer: ab,
                    timestamp: formatTime(timestamp),
                    startMs: boundaryMs,
                  },
                  [ab]
                );
              } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                console.warn('[Worker] onSlide buffer read failed:', msg);
              } finally {
                pendingSlideEncodes--;
                if (pendingSlideEncodes === 0 && drainResolve) {
                  const r = drainResolve;
                  drainResolve = null;
                  r();
                }
              }
            },
          };

          slideExtractor = new SlideExtractor(
            {
              init_arena,
              get_rgba_buffer_ptr,
              shift_current_to_prev,
              copy_rgba_to_gray,
              commit_baseline,
              compare_baseline_current,
              compare_prev_motion,
              get_last_prev_rel_unmasked,
              update_motion_mask,
              compare_prev_zl1,
              memory: (wasmModule ?? activeWasm).memory,
            },
            finalOptions
          );

          await slideExtractor.configure(videoInfo.config, duration, videoRotation);
          self.postMessage({ type: 'STATUS', status: 'Extracting Slides...' });

          let pkt;
          while ((pkt = demuxer.readPacket()) !== null) {
            try {
              if (pkt.streamIndex === demuxer.videoStreamIndex) {
                if (effectiveMode === 'turbo' && !pkt.isKeyframe) {
                  continue;
                }

                await slideExtractor.feedChunk(
                  pkt.data as BufferSource,
                  pkt.ptsUs,
                  pkt.isKeyframe ? 'key' : 'delta'
                );
              }
            } finally {
              pkt.free();
            }
          }

          const metrics = await slideExtractor.flush();

          if (pendingSlideEncodes > 0) {
            await Promise.race([
              new Promise<void>(r => { drainResolve = r; }),
              new Promise<void>(r => setTimeout(r, 10000)),
            ]);
          }

          // Release SyncAccessHandle, demuxer, and decoder BEFORE signaling ALL_DONE
          // so the main thread cannot race terminate()/removeEntry() against open handles.
          releaseResources();
          postMessage({ type: 'ALL_DONE', metrics });
        } else if (extractSlides) {
          throw new ExtractorError('ERR_VIDEO_DECODE', 'No supported video stream found in file.');
        } else {
          releaseResources();
          postMessage({ type: 'ALL_DONE', metrics: {} });
        }
      } catch (err: unknown) {
        releaseResources();
        const code = err instanceof ExtractorError ? err.code : 'ERR_WORKER_GENERIC';
        const message = err instanceof Error ? err.message : String(err);
        self.postMessage({ type: 'ERROR', code, error: message });
      } finally {
        releaseResources();
      }
      return;
    }
  } catch (err: unknown) {
    const code = err instanceof ExtractorError ? err.code : 'ERR_WORKER_GENERIC';
    const message = err instanceof Error ? err.message : String(err);
    self.postMessage({ type: 'ERROR', code, error: message });
  }
};

function formatTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const h = Math.floor(safe / 3600);
  const min = Math.floor((safe % 3600) / 60);
  const sec = safe % 60;
  return `${h.toString().padStart(2, '0')}:${min.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`;
}
