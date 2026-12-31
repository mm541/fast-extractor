/**
 * ============================================================================
 * FastExtractor.ts — Public Library API
 * ============================================================================
 *
 * Thin consumer-facing adapter that wraps the Worker-based extraction engine
 * in a typed ReadableStream (and optional callback helper).
 */

import MediaWorker from './worker?worker';

import { ExtractorError } from './errors';
import type { ExtractorErrorCode } from './errors';
import type {
  ExtractorEvent,
  ExtractorCallbacks,
  FastExtractorOptions,
  BrowserSupport,
  IngestedFile,
} from './types';
import { ingestFile, extractMedia, cleanupTempFile } from './pipeline';

interface NavigatorWithMemory extends Navigator {
  deviceMemory?: number;
}

interface OpfsDirectoryWithEntries extends FileSystemDirectoryHandle {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
}

/**
 * FastExtractor — the public API for client-side video/audio extraction.
 */
export class FastExtractor {
  private options: FastExtractorOptions;
  /** Guards against concurrent extractions with a shared worker */
  private _extracting = false;

  constructor(options?: FastExtractorOptions) {
    this.options = options ?? {};
  }

  /**
   * Check if the current browser supports the extraction engine.
   */
  static async checkBrowserSupport(): Promise<BrowserSupport> {
    const webCodecs = typeof VideoDecoder !== 'undefined';
    let opfs = false;

    try {
      if (navigator.storage && navigator.storage.getDirectory) {
        await navigator.storage.getDirectory();
        opfs = true;
      }
    } catch { /* OPFS not available */ }

    const offscreenCanvas = typeof OffscreenCanvas !== 'undefined';
    const deviceMemoryGb = (navigator as NavigatorWithMemory).deviceMemory ?? null;
    const hardwareConcurrency = navigator.hardwareConcurrency ?? 1;
    const webGpu = 'gpu' in navigator;
    const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
    const supported = webCodecs && opfs;
    let reason: string | undefined;

    if (!supported) {
      const missing: string[] = [];
      if (!webCodecs) missing.push('WebCodecs (VideoDecoder)');
      if (!opfs) missing.push('Origin Private File System (OPFS)');
      reason = `Browser missing required APIs: ${missing.join(', ')}. Use Chrome 102+ on desktop or Android.`;
    }

    return { webCodecs, opfs, offscreenCanvas, deviceMemoryGb, hardwareConcurrency, webGpu, isMobile, supported, reason };
  }

  /**
   * Statically ingest a video file into OPFS prior to extraction.
   * Prevents Android SAF "File Access Expired" errors by copying immediately.
   */
  static async ingest(
    file: File,
    options?: {
      onProgress?: (percent: number, message: string) => void;
      signal?: AbortSignal;
    }
  ): Promise<IngestedFile> {
    const tempFileName = `extract_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.mp4`;
    await ingestFile(file, tempFileName, (status, progress) => {
      options?.onProgress?.(progress, status);
    }, options?.signal);

    return {
      type: 'ingested_file',
      opfsFileName: tempFileName,
      originalName: file.name,
      size: file.size,
    };
  }

  /**
   * Manually clean up OPFS temp files left from previous extractions.
   */
  static async cleanupStorage(): Promise<void> {
    if (!navigator.storage?.getDirectory) return;
    try {
      const opfsRoot = await navigator.storage.getDirectory();
      let feDir: FileSystemDirectoryHandle;
      try {
        feDir = await opfsRoot.getDirectoryHandle('.fast_extractor');
      } catch {
        return; // folder doesn't exist — nothing to clean
      }
      const entries: string[] = [];
      for await (const [name] of (feDir as OpfsDirectoryWithEntries).entries()) {
        entries.push(name);
      }
      await Promise.all(entries.map(async (name) => {
        try {
          if (navigator.locks) {
            await navigator.locks.request(
              `fe_${name}`,
              { ifAvailable: true },
              async (lock) => {
                if (lock) await feDir.removeEntry(name);
              }
            );
          } else {
            await feDir.removeEntry(name);
          }
        } catch {
          // Entry may already be removed or locked by another tab
        }
      }));
    } catch (e) {
      console.warn('[FastExtractor] cleanupStorage failed:', e);
    }
  }

  /**
   * Extract audio and slides from a video file.
   * Returns a ReadableStream that emits ExtractorEvent objects.
   */
  extract(input: File | IngestedFile, signal?: AbortSignal): ReadableStream<ExtractorEvent> {
    if (this._extracting && this.options.worker) {
      throw new ExtractorError(
        'ERR_WORKER_GENERIC',
        'Cannot run concurrent extractions with a shared worker. Wait for the current extraction to complete, or create a separate FastExtractor instance.'
      );
    }
    this._extracting = true;

    const ownsWorker = !this.options.worker;
    const isPreIngested = 'type' in input && input.type === 'ingested_file';
    let worker: Worker | null = null;
    let tempFileName = '';
    let settled = false;
    let cleanedTemp = false;
    let onAbort: (() => void) | null = null;
    let releaseLock = () => {};
    const lockHeld = new Promise<void>(resolve => {
      releaseLock = resolve;
    });

    const cleanupResources = (terminateOwnedWorker: boolean) => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
        onAbort = null;
      }
      if (worker) {
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
        if (ownsWorker && terminateOwnedWorker) {
          worker.terminate();
        }
        worker = null;
      }
      this._extracting = false;
      releaseLock();
      if (!isPreIngested && tempFileName && !cleanedTemp) {
        cleanedTemp = true;
        cleanupTempFile(tempFileName).catch(() => {});
      }
    };

    const stream = new ReadableStream<ExtractorEvent>({
      start: async (controller) => {
        if (signal?.aborted) {
          settled = true;
          cleanupResources(false);
          controller.close();
          return;
        }

        try {
          worker = this.options.worker ?? new MediaWorker();

          if (signal) {
            onAbort = () => {
              if (settled) return;
              settled = true;
              cleanupResources(true);
              try { controller.close(); } catch { /* stream already closed/errored */ }
            };
            signal.addEventListener('abort', onAbort, { once: true });
          }

          // Configure — forward detection, image output, and optional wasmUrl to worker
          const detectionConfig: Record<string, unknown> = {
            mode: this.options.mode ?? 'turbo',
          };
          const forwardedKeys = [
            'sampleFps',
            'sensitivity',
            'minSlideDuration',
            'ignoreMask',
            'imageQuality',
            'imageFormat',
            'exportResolution',
            'wasmUrl',
          ] as const;
          for (const key of forwardedKeys) {
            if (this.options[key] !== undefined) {
              detectionConfig[key] = this.options[key];
            }
          }

          worker.postMessage({
            type: 'CONFIG',
            config: detectionConfig,
          });

          const debugMode = this.options.debug ?? false;
          worker.onmessage = (e: MessageEvent) => {
            if (settled) return;
            const { type } = e.data;

            if (debugMode) {
              console.log(`[FastExtractor:DEBUG] Worker → Main | type=${type}`, e.data);
            }

            try {
              switch (type) {
                case 'AUDIO_CHUNK':
                  controller.enqueue({
                    type: 'audio',
                    chunk: e.data.buffer,
                  });
                  break;

                case 'AUDIO_DONE':
                  controller.enqueue({
                    type: 'audio_done',
                    fileName: e.data.fileName,
                    manifest: e.data.manifest ?? null,
                  });
                  break;

                case 'SLIDE':
                  controller.enqueue({
                    type: 'slide',
                    imageBuffer: e.data.buffer,
                    timestamp: e.data.timestamp,
                    startMs: e.data.startMs ?? 0,
                  });
                  break;

                case 'STATUS':
                  controller.enqueue({
                    type: 'progress',
                    percent: e.data.progress ?? -1,
                    message: e.data.status,
                    metrics: e.data.metrics,
                  });
                  break;

                case 'ALL_DONE':
                  settled = true;
                  if (e.data.metrics) {
                    controller.enqueue({
                      type: 'progress',
                      percent: 100,
                      message: 'Extraction Complete',
                      metrics: e.data.metrics,
                    });
                  }
                  cleanupResources(true);
                  controller.close();
                  break;

                case 'ERROR': {
                  settled = true;
                  const errorMsg: string = e.data.error;
                  const errorCode: ExtractorErrorCode = e.data.code ?? 'ERR_WORKER_GENERIC';
                  const customError = new ExtractorError(errorCode, errorMsg);
                  cleanupResources(true);
                  controller.error(customError);
                  break;
                }
              }
            } catch {
              // Stream already closed/errored — ignore late messages
            }
          };

          worker.onerror = (event) => {
            if (settled) return;
            settled = true;
            cleanupResources(true);
            try {
              controller.error(new Error(`Worker Script Error: ${event.message || 'Failed to load worker (possible network drop)'}`));
            } catch { /* stream already closed */ }
          };

          worker.onmessageerror = () => {
            if (settled) return;
            settled = true;
            cleanupResources(true);
            try {
              controller.error(new ExtractorError('ERR_WORKER_GENERIC', 'Worker message deserialization failed'));
            } catch { /* stream already closed */ }
          };

          // Ingest file to OPFS (or reuse pre-ingested handle)
          if (isPreIngested) {
            tempFileName = (input as IngestedFile).opfsFileName;
          } else {
            tempFileName = `extract_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.mp4`;
            await ingestFile(input as File, tempFileName, (status, percent) => {
              if (!settled) {
                controller.enqueue({
                  type: 'progress',
                  percent,
                  message: status,
                });
              }
            }, signal);
          }

          if (settled || !worker) {
            return;
          }

          const activeWorker = worker;
          const runPipeline = async () => {
            if (settled) return;
            const originalFileName = isPreIngested ? (input as IngestedFile).originalName : (input as File).name;
            await extractMedia(activeWorker, this.options, tempFileName, originalFileName);
            // Keep the Web Lock held until the worker finishes (ALL_DONE / ERROR / abort / cancel)
            // so cleanupStorage() cannot delete the temp file out from under SyncAccessHandle.
            await lockHeld;
          };

          const pipelinePromise = navigator.locks
            ? navigator.locks.request(`fe_${tempFileName}`, runPipeline)
            : runPipeline();

          pipelinePromise.catch((err: unknown) => {
            if (settled) return;
            settled = true;
            const msg = err instanceof Error ? err.message : String(err ?? 'Unknown pipeline error');
            cleanupResources(true);

            const isRecoverable = msg.includes('File ingest failed') || msg.includes('could not be read') || msg.includes('FILE_ACCESS_EXPIRED');
            try {
              if (err instanceof ExtractorError) {
                controller.error(err);
              } else if (isRecoverable) {
                controller.error(new ExtractorError('ERR_FILE_INGEST', 'File could not be read'));
              } else {
                controller.error(err instanceof Error ? err : new Error(msg));
              }
            } catch { /* stream already closed/errored */ }
          });
        } catch (err: unknown) {
          if (settled) return;
          settled = true;
          cleanupResources(true);
          try {
            controller.error(err);
          } catch { /* stream already closed/errored */ }
        }
      },

      cancel: () => {
        if (settled) return;
        settled = true;
        cleanupResources(true);
      },
    });

    return stream;
  }

  /**
   * Callback-style extraction — a simpler alternative to ReadableStream.
   */
  async extractWithCallbacks(input: File | IngestedFile, callbacks: ExtractorCallbacks, signal?: AbortSignal): Promise<void> {
    const stream = this.extract(input, signal);
    const reader = stream.getReader();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        switch (value.type) {
          case 'audio':
            callbacks.onAudio?.(value.chunk);
            break;
          case 'audio_done':
            callbacks.onAudioDone?.(value.fileName, value.manifest);
            break;
          case 'slide':
            callbacks.onSlide?.({
              imageBuffer: value.imageBuffer,
              timestamp: value.timestamp,
              startMs: value.startMs,
            });
            break;
          case 'progress':
            callbacks.onProgress?.(value.percent, value.message, value.metrics);
            break;
        }
      }
      callbacks.onDone?.();
    } catch (err: unknown) {
      if (err instanceof ExtractorError) {
        callbacks.onError?.(err);
      } else {
        callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
      throw err;
    }
  }
}

export default FastExtractor;
