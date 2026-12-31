/**
 * ============================================================================
 * core/ImageRenderer.ts — Slide Image Capture & Encoding
 * ============================================================================
 *
 * Handles all Canvas operations for exporting detected slides:
 *   - Scaling VideoFrames to the user's exportResolution
 *   - Converting ImageBitmaps to WebP/JPEG Blobs
 *   - Sequential encode chaining to prevent concurrent canvas access
 *
 * 💡 CONSIDERATION: ENCODE SERIALIZATION
 *   Slide emissions are chained via lastEmitPromise.then() to guarantee
 *   strictly one encode runs at a time. This prevents concurrent canvas
 *   access and OOM from parallel convertToBlob calls.
 *
 *   drainPending() awaits the full chain before the worker shuts down,
 *   ensuring the final slide is never dropped by worker.terminate().
 */

import type { SlideExtractorOptions, ExtractionMetrics } from '../types';

export class ImageRenderer {
  private options: SlideExtractorOptions;
  private metrics: ExtractionMetrics;

  private exportCanvas: OffscreenCanvas | null = null;
  private exportCtx: OffscreenCanvasRenderingContext2D | null = null;
  private blobCanvas: OffscreenCanvas | null = null;
  private blobCtx: OffscreenCanvasRenderingContext2D | null = null;

  private lastEmitPromise: Promise<void> = Promise.resolve();
  private pendingEncodesCount = 0;
  private destroyed = false;

  // Video dimensions & clockwise display rotation (0, 90, 180, 270)
  private videoWidth = 1920;
  private videoHeight = 1080;
  private rotationDeg = 0;

  constructor(options: SlideExtractorOptions, metrics: ExtractionMetrics) {
    this.options = options;
    this.metrics = metrics;
  }

  setVideoDimensions(w: number, h: number) {
    this.videoWidth = w;
    this.videoHeight = h;
  }

  setRotation(cwDeg: number) {
    this.rotationDeg = cwDeg === 90 || cwDeg === 180 || cwDeg === 270 ? cwDeg : 0;
  }

  /** Update the metrics reference (called on configure reset). */
  setMetrics(metrics: ExtractionMetrics) {
    this.metrics = metrics;
  }

  /** Reset the encode chain (called on configure reset). */
  resetEmitChain() {
    this.destroyed = false;
    this.lastEmitPromise = Promise.resolve();
    this.pendingEncodesCount = 0;
  }

  /** Get the number of slide images currently being encoded or queued for encoding. */
  public getPendingEncodes(): number {
    return this.pendingEncodesCount;
  }

  /** Capture a VideoFrame at export resolution, emit as blob via onSlide. */
  emitSlideFromFrame(frame: VideoFrame, timestamp: number) {
    this.emitBitmap(this.captureExportBitmap(frame), timestamp);
  }

  /** Wait for all in-flight blob encodes to finish. */
  async drainPending(): Promise<void> {
    await this.lastEmitPromise;
  }

  /** Get the export canvas dimensions for RAM estimation. */
  getExportCanvasDimensions(): { width: number; height: number } | null {
    if (!this.exportCanvas) return null;
    return { width: this.exportCanvas.width, height: this.exportCanvas.height };
  }

  /** Release canvas references to free GPU/CPU memory immediately. */
  destroy() {
    this.destroyed = true;
    this.exportCanvas = null;
    this.exportCtx = null;
    this.blobCanvas = null;
    this.blobCtx = null;
  }

  // ─── Internal ───

  private captureExportBitmap(frame: VideoFrame): ImageBitmap {
    const sourceW = frame.displayWidth || frame.codedWidth || this.videoWidth;
    const sourceH = frame.displayHeight || frame.codedHeight || this.videoHeight;
    const swapAxes = this.rotationDeg === 90 || this.rotationDeg === 270;
    const effSourceW = swapAxes ? sourceH : sourceW;
    const effSourceH = swapAxes ? sourceW : sourceH;

    // Never upscale smaller sources beyond their native width.
    const maxW = this.options.exportResolution;
    const targetW = maxW && maxW > 0 ? Math.min(maxW, effSourceW) : effSourceW;
    const targetH = Math.round(targetW * (effSourceH / effSourceW)) || effSourceH;

    if (!this.exportCanvas) {
      this.exportCanvas = new OffscreenCanvas(targetW, targetH);
      this.exportCtx = this.exportCanvas.getContext('2d')!;
    } else if (this.exportCanvas.width !== targetW || this.exportCanvas.height !== targetH) {
      this.exportCanvas.width = targetW;
      this.exportCanvas.height = targetH;
    }

    const ctx = this.exportCtx!;
    if (this.rotationDeg === 0) {
      ctx.drawImage(frame, 0, 0, targetW, targetH);
    } else {
      ctx.save();
      if (this.rotationDeg === 90) {
        ctx.translate(targetW, 0);
        ctx.rotate(Math.PI / 2);
        ctx.drawImage(frame, 0, 0, targetH, targetW);
      } else if (this.rotationDeg === 180) {
        ctx.translate(targetW, targetH);
        ctx.rotate(Math.PI);
        ctx.drawImage(frame, 0, 0, targetW, targetH);
      } else {
        ctx.translate(0, targetH);
        ctx.rotate(-Math.PI / 2);
        ctx.drawImage(frame, 0, 0, targetH, targetW);
      }
      ctx.restore();
    }
    return this.exportCanvas.transferToImageBitmap();
  }

  private emitBitmap(bitmap: ImageBitmap, timestamp: number) {
    if (this.destroyed) {
      bitmap.close();
      return;
    }
    // Chain encodes sequentially to prevent concurrent access to the shared
    // OffscreenCanvas, ensuring strict timestamp ordering and preventing
    // OOM spikes from massive concurrent convertToBlob calls.
    this.pendingEncodesCount++;
    this.lastEmitPromise = this.lastEmitPromise.then(async () => {
      if (this.destroyed) {
        bitmap.close();
        this.pendingEncodesCount--;
        return;
      }
      try {
        const blob = await this.renderBitmapToBlob(bitmap);
        await this.options.onSlide(blob, timestamp);
        this.metrics.totalSlides++;
      } catch (e) {
        console.warn('emitBitmap: image encode failed (skipping slide):', e);
      } finally {
        this.pendingEncodesCount--;
      }
    });
  }

  private async renderBitmapToBlob(bitmap: ImageBitmap): Promise<Blob> {
    try {
      const w = bitmap.width;
      const h = bitmap.height;
      if (!this.blobCanvas || this.blobCanvas.width !== w || this.blobCanvas.height !== h) {
        this.blobCanvas = new OffscreenCanvas(w, h);
        this.blobCtx = this.blobCanvas.getContext('2d')!;
      }
      this.blobCtx!.drawImage(bitmap, 0, 0);
    } finally {
      // Draw is synchronous — always close bitmap immediately even if resize/draw throws.
      bitmap.close();
    }
    const fmt = this.options.imageFormat === 'webp' ? 'image/webp' : 'image/jpeg';
    return this.blobCanvas.convertToBlob({
      type: fmt,
      quality: this.options.imageQuality ?? 0.8,
    });
  }
}
