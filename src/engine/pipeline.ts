/**
 * ============================================================================
 * pipeline.ts — OPFS File Ingestion & Video Demuxing Pipeline
 * ============================================================================
 *
 * Internal helper functions that handle the heavy lifting:
 *   1. ingestFile()     — Streams the user's video into OPFS
 *   2. extractMedia()   — Triggers audio/video extraction on the Worker
 *   3. cleanupTempFile() — Deletes the temp video after extraction
 *
 * These functions are NOT part of the public API. They are only used by
 * FastExtractor.ts internally.
 */

import { ExtractorError } from './errors';
import type { FastExtractorOptions } from './types';

function getErrorInfo(err: unknown): { name: string; message: string } {
  if (err instanceof Error) {
    return { name: err.name, message: err.message };
  }
  return { name: 'Error', message: String(err) };
}

// ─── File Ingestion ───

/**
 * Stream a File object into OPFS for stable, cross-origin access.
 * On Android, SAF file handles can expire if not read immediately,
 * so we pipe the file's ReadableStream directly into OPFS on ingest.
 */
export async function ingestFile(
  file: File,
  tempFileName: string,
  onProgress: (status: string, progress: number) => void,
  signal?: AbortSignal
): Promise<void> {
  if (!navigator.storage?.getDirectory) {
    throw new ExtractorError('ERR_OPFS_NOT_SUPPORTED', 'OPFS is not supported in this browser.');
  }

  const root = await navigator.storage.getDirectory();
  const feDir = await root.getDirectoryHandle('.fast_extractor', { create: true });
  const fileHandle = await feDir.getFileHandle(tempFileName, { create: true });
  const writable = await fileHandle.createWritable();

  // Use a native TransformStream as a zero-copy progress counter.
  // pipeTo() lets the browser handle backpressure and chunk scheduling
  // internally, which is significantly faster than a manual read/write loop.
  let offset = 0;
  let lastReportTime = Date.now();
  onProgress('Ingesting Media: 0%', 0);

  const progressTracker = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      offset += chunk.byteLength;
      const now = Date.now();
      if (now - lastReportTime > 250) {
        const pct = file.size > 0 ? Math.floor((offset / file.size) * 100) : 100;
        onProgress(`Ingesting Media: ${pct}%`, pct);
        lastReportTime = now;
      }
      controller.enqueue(chunk);
    },
  });

  try {
    // Android SAF: pipe the file immediately before permissions expire
    await file.stream().pipeThrough(progressTracker).pipeTo(writable, { signal });
  } catch (err: unknown) {
    // Release any open OPFS writable swap lock before removing the partial temp file.
    try {
      await writable.abort();
    } catch {
      // Writable may already be closed or aborted
    }
    try {
      await feDir.removeEntry(tempFileName);
    } catch {
      // Partial file may already be gone or locked
    }

    const { name, message } = getErrorInfo(err);
    if (name === 'AbortError') {
      throw err;
    }
    if (name === 'QuotaExceededError') {
      throw new ExtractorError('ERR_OPFS_PERMISSION', 'Insufficient browser storage quota for video file.');
    }
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      throw new ExtractorError('ERR_OPFS_PERMISSION', message || 'OPFS storage permission denied.');
    }
    throw new ExtractorError('ERR_FILE_INGEST', `FILE_ACCESS_EXPIRED: ${message}`);
  }
}

// ─── Media Extraction Trigger ───

/**
 * Trigger audio and/or video extraction on the Worker via ffmpeg-wasm-demuxer.
 *
 * The Worker owns the entire demuxing pipeline internally using OPFS
 * SyncAccessHandle for maximum throughput and same-thread backpressure.
 */
export async function extractMedia(
  worker: Worker,
  options: FastExtractorOptions,
  tempFileName: string,
  originalFileName: string,
): Promise<void> {
  try {
    const root = await navigator.storage.getDirectory();
    const feDir = await root.getDirectoryHandle('.fast_extractor');
    const fileHandle = await feDir.getFileHandle(tempFileName);

    worker.postMessage({
      type: 'EXTRACT_MEDIA',
      fileHandle,
      extractAudio: options.extractAudio !== false,
      extractSlides: options.extractSlides !== false,
      buildManifest: options.buildManifest ?? false,
      fileName: originalFileName,
      mode: options.mode ?? 'turbo',
    });
  } catch (err: unknown) {
    const { message } = getErrorInfo(err);
    throw new Error(`Video extraction failed: ${message}`);
  }
}

// ─── Temp File Cleanup ───

/**
 * Delete the temporary video file from OPFS after extraction completes.
 * Only called for the direct File path (non-pre-ingested).
 */
export async function cleanupTempFile(tempFileName: string): Promise<void> {
  if (!tempFileName) return;
  try {
    const root = await navigator.storage.getDirectory();
    const feDir = await root.getDirectoryHandle('.fast_extractor');
    try {
      await feDir.removeEntry(tempFileName);
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'NoModificationAllowedError') {
        // A freshly terminated worker may still be releasing SyncAccessHandle — retry once.
        await new Promise<void>(resolve => setTimeout(resolve, 150));
        await feDir.removeEntry(tempFileName);
      } else {
        throw err;
      }
    }
  } catch (err: unknown) {
    if (err instanceof DOMException && err.name === 'NotFoundError') return;
    console.warn(`[WorkspaceManager] Failed to cleanup ${tempFileName}:`, err);
  }
}
