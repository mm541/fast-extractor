/**
 * ============================================================================
 * video/WasmBridge.ts — WASM Memory Bridge
 * ============================================================================
 *
 * Manages all direct interaction with the WASM linear memory arena:
 *   - Reused OffscreenCanvas at comparison resolution (384×216)
 *   - VideoFrame → RGBA pixel extraction into the WASM staging buffer
 *   - Grayscale conversion, baseline commit, and Sobel Edge-XOR scoring
 *
 * ⚠️ CRITICAL: CANVAS REUSE
 *   compareCanvas is created once and reused for ALL frames.
 *   DO NOT create a new OffscreenCanvas per frame — that causes GC pressure
 *   and GPU memory fragmentation leading to OOM on mobile.
 *
 * ⚠️ ALLOCATION NOTE
 *   getImageData() allocates ~324KB per frame at 384×216 (5× smaller than
 *   480p). The WASM target view is cached and only recreated on memory growth.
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

  /** Clockwise display rotation (0, 90, 180, 270) applied before downscaling. */
  private rotationDeg = 0;

  constructor(wasm: WasmModule) {
    this.wasm = wasm;
  }

  /** Set clockwise rotation so 8×8 mask coordinates match rotated display frames. */
  setRotation(cwDeg: number): void {
    this.rotationDeg = cwDeg === 90 || cwDeg === 180 || cwDeg === 270 ? cwDeg : 0;
  }

  /**
   * Downscale and copy VideoFrame RGBA pixels into the WASM staging buffer.
   * Call convertRgbaToGray() immediately after.
   */
  captureFrameToRgba(frame: VideoFrame): void {
    if (!this.compareCanvas) {
      this.compareCanvas = new OffscreenCanvas(CMP_W, CMP_H);
      this.compareCtx = this.compareCanvas.getContext('2d', { willReadFrequently: true })!;
      // Bilinear smoothing preserves thin text, chalk, and code strokes on downscale
      this.compareCtx.imageSmoothingEnabled = true;
      this.compareCtx.imageSmoothingQuality = 'low';
    }

    const ctx = this.compareCtx!;
    if (this.rotationDeg === 0) {
      ctx.drawImage(frame, 0, 0, CMP_W, CMP_H);
    } else {
      ctx.save();
      if (this.rotationDeg === 90) {
        ctx.translate(CMP_W, 0);
        ctx.rotate(Math.PI / 2);
        ctx.drawImage(frame, 0, 0, CMP_H, CMP_W);
      } else if (this.rotationDeg === 180) {
        ctx.translate(CMP_W, CMP_H);
        ctx.rotate(Math.PI);
        ctx.drawImage(frame, 0, 0, CMP_W, CMP_H);
      } else {
        ctx.translate(0, CMP_H);
        ctx.rotate(-Math.PI / 2);
        ctx.drawImage(frame, 0, 0, CMP_H, CMP_W);
      }
      ctx.restore();
    }
    const { data } = ctx.getImageData(0, 0, CMP_W, CMP_H);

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

  /** Commit current grayscale frame (and cached edge map) as the new baseline. */
  commitCurrentAsBaseline(): void {
    this.wasm.commit_baseline();
  }

  /** Rotate current grayscale frame into previous buffer (raw_b → raw_prev). */
  shiftCurrentToPrev(): void {
    this.wasm.shift_current_to_prev();
  }

  /** Sobel Edge-XOR change score in [0.0, 1.0]: Baseline (A) vs Current (B). */
  compareBaselineToCurrent(mask: bigint, useAutoMask: boolean = true): number {
    return this.wasm.compare_baseline_current(mask, useAutoMask);
  }

  /**
   * Compute Prev→Curr dilated-edge motion stats once (side-effect-free on
   * baseline & activity map). Returns masked relative unmatched edge ratio [0, 1].
   */
  comparePrevMotion(mask: bigint): number {
    return this.wasm.compare_prev_motion(mask);
  }

  /** Unmasked Prev→Curr relative unmatched edge ratio from the last comparePrevMotion() call. */
  getLastPrevRelUnmasked(): number {
    return this.wasm.get_last_prev_rel_unmasked();
  }

  /** Update per-cell auto motion mask from Previous (Prev) vs Current (B). */
  updateMotionMask(mask: bigint): void {
    this.wasm.update_motion_mask(mask);
  }

  /** Brightness-invariant zero-mean L1 motion score in [0.0, 1.0]: Prev vs Current. */
  comparePrevZL1(mask: bigint): number {
    return this.wasm.compare_prev_zl1(mask);
  }

  /** Raw WASM linear memory (used for RAM estimation metrics). */
  get memory(): WebAssembly.Memory {
    return this.wasm.memory;
  }
}
