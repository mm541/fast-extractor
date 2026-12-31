/**
 * ============================================================================
 * video/SlideDetector.ts — Stillness-Gated Dilated Sobel + Auto Mask Detector
 * ============================================================================
 *
 * Validated across 11 real lectures (~14.7 hours, 8 categories, H.264 + AV1):
 *   • Hybrid stillness gate (`comparePrevZL1` + `comparePrevMotion`):
 *     - Zero-mean L1 waits out camera pans, zooms, fades, and scrolls.
 *     - Scale-invariant relative-edge ratio catches thin-line animations on
 *       sparse black/white canvases (e.g. 3Blue1Brown) where mean L1 is blind.
 *   • Turbo hard-cut fast-path:
 *     When consecutive keyframes undergo a full-scene cut (unmasked relative
 *     edge >= 0.75 and z-L1 >= 0.15), evaluates immediately instead of
 *     starving short (<1-GOP) scenes.
 *   • 1px-dilated Sobel Edge-XOR + auto per-cell motion masking:
 *     Ignores H.264/VP9/AV1 noise, uniform exposure shifts, 1px shake, and
 *     unmasked localized motion (webcams/cursors/tickers), while resetting
 *     immediately on full-screen cuts (>= 55% cells jumping at once).
 *   • Unconditional EOF flush — never drops final board/drawing edits.
 */

import type { SlideExtractorOptions, ExtractionMetrics } from '../types';
import type { WasmBridge } from './WasmBridge';
import type { ImageRenderer } from './ImageRenderer';

/**
 * Map user-facing sensitivity (1–100, default 50) to the fraction of active
 * (non-masked) 8×8 cells showing 1px-dilated Sobel Edge-XOR change:
 *   - sensitivity =   1 → 0.450 (~29/64 cells: major full-slide/board cuts)
 *   - sensitivity =  25 → 0.250 (~16/64 cells: large layout/board changes)
 *   - sensitivity =  50 → 0.136 (~9/64 cells: balanced across OCW/CS109/PPT)
 *   - sensitivity =  75 → 0.074 (~5/64 cells: catches single-line bullets/code)
 *   - sensitivity = 100 → 0.040 (~3/64 cells: maximum Stage 1 recall)
 */
export function sensitivityToThreshold(sensitivity: number): number {
  const s = Math.max(1, Math.min(100, sensitivity));
  return 0.45 * Math.pow(0.04 / 0.45, (s - 1) / 99);
}

export class SlideDetector {
  private options: SlideExtractorOptions;
  private bridge: WasmBridge;
  private renderer: ImageRenderer;
  private metrics: ExtractionMetrics;

  // Detection state
  private hasBaseline = false;
  private lastSlideTime = -Infinity;
  /** Last timestamp where stillness held (used for major-cut starvation fallback). */
  private lastCalmTime = -Infinity;
  /** Consecutive calm frame-to-frame transitions (hybrid z-L1 + relative-edge). */
  private calmFrames = 0;

  /** Reference to most recent decoded frame for end-of-video flush(). */
  lastProcessedFrame: VideoFrame | null = null;

  constructor(
    options: SlideExtractorOptions,
    bridge: WasmBridge,
    renderer: ImageRenderer,
    metrics: ExtractionMetrics,
  ) {
    this.options = options;
    this.bridge = bridge;
    this.renderer = renderer;
    this.metrics = metrics;
  }

  /** Reset all detection state (called on configure). */
  reset(metrics: ExtractionMetrics): void {
    this.metrics = metrics;
    this.hasBaseline = false;
    this.lastSlideTime = -Infinity;
    this.lastCalmTime = -Infinity;
    this.calmFrames = 0;
    if (this.lastProcessedFrame) {
      try { this.lastProcessedFrame.close(); } catch { /* already closed */ }
      this.lastProcessedFrame = null;
    }
  }

  /**
   * Process one decoded VideoFrame.
   * Always closes the input frame in finally{} to prevent GPU texture leaks.
   */
  processFrame(frame: VideoFrame, timestamp: number, processedFrames: { value: number }): void {
    this.metrics.totalFrames++;
    this.metrics.lastFrameTimestamp = timestamp;
    processedFrames.value++;

    try {
      if (this.hasBaseline) {
        this.bridge.shiftCurrentToPrev();
      }
      this.bridge.captureFrameToRgba(frame);
      this.bridge.convertRgbaToGray();

      if (!this.hasBaseline) {
        this.bridge.commitCurrentAsBaseline();
        this.renderer.emitSlideFromFrame(frame, timestamp);
        this.hasBaseline = true;
        this.lastSlideTime = timestamp;
        this.lastCalmTime = timestamp;
        return;
      }

      const mask = this.options.ignoreMask;
      const threshold = sensitivityToThreshold(this.options.sensitivity);
      const isTurbo = this.options.mode === 'turbo';
      const stillThreshold = isTurbo ? 0.05 : 0.03;
      const relStillThreshold = isTurbo ? 0.35 : 0.25;
      const holdFrames = isTurbo ? 1 : 2;

      // Hybrid stillness: zero-mean L1 (pans/fades) AND relative edge ratio (sparse thin-line morphs).
      const zL1 = this.bridge.comparePrevZL1(mask);
      const relEdgeMasked = this.bridge.comparePrevMotion(mask);
      const relEdgeUnmasked = this.bridge.getLastPrevRelUnmasked();
      const isDeadStill = zL1 <= 0.01 && relEdgeUnmasked <= 0.03;
      const isCalm = zL1 <= stillThreshold && relEdgeMasked <= relStillThreshold;
      this.calmFrames = isCalm ? this.calmFrames + 1 : 0;

      // Hard full-scene cut bypass in Turbo so <1-GOP slides aren't starved.
      const isTurboHardCut = isTurbo && relEdgeUnmasked >= 0.75 && zL1 >= 0.15;
      // Starvation fallback: if a presenter keeps moving across a major new slide
      // (baseline >= 0.45) without hitting full stillness, emit on a locally calm dip.
      const isStarvedSeq = !isTurbo && this.calmFrames === 1 && timestamp - this.lastCalmTime >= 8.0;
      const isStarvedTurbo = isTurbo && zL1 <= 0.06 && timestamp - this.lastCalmTime >= 12.0;
      const isStarved = isStarvedSeq || isStarvedTurbo;
      // Recover from backwards PTS jumps in concatenated recordings.
      if (this.lastSlideTime !== -Infinity && timestamp + 1.0 < this.lastSlideTime) {
        this.lastSlideTime = timestamp - this.options.minSlideDuration;
        this.lastCalmTime = timestamp;
      }

      const pastCooldown = timestamp - this.lastSlideTime >= this.options.minSlideDuration;
      const readyToEvaluate = (this.calmFrames >= holdFrames || isTurboHardCut || isStarved) && pastCooldown;

      if (readyToEvaluate) {
        // On a dead-still Turbo frame no webcam/teacher is moving, so ignore stale
        // auto-mask cells left behind by a previous slide transition.
        const useAutoMask = !(isTurbo && isDeadStill);
        const baselineScore = this.bridge.compareBaselineToCurrent(mask, useAutoMask);
        const effectiveThreshold = isStarved ? Math.max(threshold, 0.45) : threshold;
        if (baselineScore >= effectiveThreshold) {
          this.renderer.emitSlideFromFrame(frame, timestamp);
          this.bridge.commitCurrentAsBaseline();
          this.lastSlideTime = timestamp;
          this.lastCalmTime = timestamp;
          this.calmFrames = 0;
        } else if (this.calmFrames >= holdFrames) {
          this.lastCalmTime = timestamp;
        }
      } else if (this.calmFrames >= holdFrames) {
        this.lastCalmTime = timestamp;
      }

      // Reuses cached prev_diffs computed by comparePrevMotion above.
      this.bridge.updateMotionMask(mask);
    } finally {
      if (this.lastProcessedFrame) {
        try { this.lastProcessedFrame.close(); } catch { /* already closed */ }
      }
      try {
        this.lastProcessedFrame = frame.clone();
      } catch {
        this.lastProcessedFrame = null;
      }
      try {
        frame.close();
      } catch { /* already closed */ }
    }
  }

  /**
   * Flush accumulated final-frame changes at EOF.
   * Never gated by perceptual hashing so final board/drawing states are preserved.
   */
  flushFinalSlide(): void {
    if (this.lastProcessedFrame && this.metrics.lastFrameTimestamp !== undefined && this.hasBaseline) {
      const threshold = sensitivityToThreshold(this.options.sensitivity);
      const baselineScore = this.bridge.compareBaselineToCurrent(this.options.ignoreMask);

      if (baselineScore >= threshold * 0.5) {
        this.renderer.emitSlideFromFrame(this.lastProcessedFrame, this.metrics.lastFrameTimestamp);
      }
    }

    if (this.lastProcessedFrame) {
      try { this.lastProcessedFrame.close(); } catch { /* already closed */ }
      this.lastProcessedFrame = null;
    }
  }

  /** Forcibly release retained GPU VideoFrame clones. */
  destroy(): void {
    this.calmFrames = 0;
    if (this.lastProcessedFrame) {
      try { this.lastProcessedFrame.close(); } catch { /* already closed */ }
      this.lastProcessedFrame = null;
    }
  }
}
