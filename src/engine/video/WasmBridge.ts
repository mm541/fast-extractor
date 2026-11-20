/**
 * ============================================================================
 * video/WasmBridge.ts — WASM Memory Bridge
 * ============================================================================
 *
 * Manages all direct interaction with the WASM linear memory arena:
 *   - Reused OffscreenCanvas at comparison resolution (384×216)
 *   - VideoFrame → RGBA pixel extraction into the WASM staging buffer
 *   - RGBA → Grayscale conversion, baseline commit, and Tiled DSSIM scoring
 *
 * ⚠️ CRITICAL: CANVAS REUSE
 *   compareCanvas is created once and reused for ALL frames.
 *   DO NOT create a new OffscreenCanvas per frame — that causes GC pressure
 *   and GPU memory fragmentation leading to OOM on mobile.
 *
 * ⚠️ ALLOCATION NOTE
 *   getImageData() allocates a ~331KB ImageData per frame (5× smaller than 480p).
 *   The WASM target view is cached and only recreated if WASM memory grows.
 */

import type { WasmModule } from '../types';

/** Comparison resolution — must match ARENA_WIDTH / ARENA_HEIGHT in lib.rs */
export const CMP_W = 384;
export const CMP_H = 216;
const RGBA_BYTE_LENGTH = CMP_W * CMP_H * 4;

export class WasmBridge {
  private wasm: WasmModule;
  private compareCanvas: OffscreenCanvas | null = null;
  private compareCtx: OffscreenCanvasRenderingContext2D | null = null;

  /** Reusable target view into WASM rgba_buf. Recreated only on memory growth. */
  private wasmRgbaView: Uint8Array | null = null;
  /** Tracks ArrayBuffer identity to detect WASM memory growth/detach. */
  private lastWasmBuffer: ArrayBuffer | null = null;

  constructor(wasm: WasmModule) {
    this.wasm = wasm;
  }

  /**
   * Downscale and copy VideoFrame RGBA pixels into the WASM staging buffer.
   * Call convertRgbaToGray() immediately after.
   */
  captureFrameToRgba(frame: VideoFrame): void {
    if (!this.compareCanvas) {
      this.compareCanvas = new OffscreenCanvas(CMP_W, CMP_H);
      this.compareCtx = this.compareCanvas.getContext('2d', { willReadFrequently: true })!;
      // Bilinear smoothing preserves thin text/handwriting strokes during 5× downscale
      this.compareCtx.imageSmoothingEnabled = true;
      this.compareCtx.imageSmoothingQuality = 'low';
    }

    this.compareCtx!.drawImage(frame, 0, 0, CMP_W, CMP_H);
    const { data } = this.compareCtx!.getImageData(0, 0, CMP_W, CMP_H);

    const currentBuffer = this.wasm.memory.buffer;
    if (currentBuffer !== this.lastWasmBuffer) {
      const ptr = this.wasm.get_rgba_buffer_ptr();
      this.wasmRgbaView = new Uint8Array(currentBuffer, ptr, RGBA_BYTE_LENGTH);
      this.lastWasmBuffer = currentBuffer;
    }

    this.wasmRgbaView!.set(data);
  }

  /** Convert RGBA staging buffer into grayscale in current buffer (raw_b). */
  convertRgbaToGray(): void {
    this.wasm.copy_rgba_to_gray();
  }

  /** Commit current grayscale frame as the new baseline (raw_b → raw_a). */
  commitCurrentAsBaseline(): void {
    this.wasm.commit_baseline();
  }

  /** Rotate current grayscale frame into previous buffer (raw_b → raw_prev). */
  shiftCurrentToPrev(): void {
    this.wasm.shift_current_to_prev();
  }

  /** Tiled DSSIM score in [0.0, 1.0]: Baseline (A) vs Current (B). */
  compareBaselineToCurrent(mask: bigint): number {
    return this.wasm.compare_baseline_current(mask);
  }

  /** Tiled DSSIM score in [0.0, 1.0]: Previous (Prev) vs Current (B). */
  comparePrevToCurrent(mask: bigint): number {
    return this.wasm.compare_prev_current(mask);
  }

  /** Raw WASM linear memory (used for RAM estimation metrics). */
  get memory(): WebAssembly.Memory {
    return this.wasm.memory;
  }
}
