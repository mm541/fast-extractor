/**
 * ============================================================================
 * video/SlideDetector.ts — Tiled DSSIM 2-State Slide Detector
 * ============================================================================
 *
 * Minimal, continuous slide detection state machine backed by Tiled DSSIM:
 *
 *   STABLE:
 *     Compare Baseline (last emitted slide) vs Current frame.
 *     If score >= threshold (and minSlideDuration elapsed):
 *       - Turbo mode (or useDeferredEmit=false): emit immediately.
 *       - Sequential mode with useDeferredEmit: enter SETTLING, recording trigger ts.
 *
 *   SETTLING:
 *     Compare Previous vs Current frame to detect when an animation/fade stops.
 *     Once frame-to-frame motion <= threshold * 0.25 (or max settle timeout hits):
 *       - Re-check Baseline vs Current >= threshold (handles consecutive dedup
 *         and cancels transient popups that disappear back to the same slide).
 *       - Emit the clean settled frame stamped with the original trigger timestamp.
 *       - Commit Current as the new Baseline and return to STABLE.
 *
 * Because DSSIM is continuous against the baseline, gradual additions (bullet
 * points, live coding, handwriting) accumulate naturally without needing a
 * separate cumulative-drift subsystem or perceptual-hash dedup pass.
 */

import type { SlideExtractorOptions, ExtractionMetrics } from '../types';
import type { WasmBridge } from './WasmBridge';
import type { ImageRenderer } from './ImageRenderer';

/**
 * Map user-facing sensitivity (1–100, default 50) to a Tiled DSSIM threshold.
 * Exponential scaling makes the slider feel linear:
 *   - sensitivity =   1 → 0.250 (strict: full-slide transitions only)
 *   - sensitivity =  25 → 0.114
 *   - sensitivity =  50 → 0.051 (balanced default)
 *   - sensitivity =  75 → 0.023 (catches incremental bullets / writing)
 *   - sensitivity = 100 → 0.010 (ultra-sensitive: single-line edits)
 */
export function sensitivityToThreshold(sensitivity: number): number {
  const s = Math.max(1, Math.min(100, sensitivity));
  return 0.25 * Math.pow(0.04, (s - 1) / 99);
}

export class SlideDetector {
  private options: SlideExtractorOptions;
  private bridge: WasmBridge;
  private renderer: ImageRenderer;
  private metrics: ExtractionMetrics;

  // Detection state
  private hasBaseline = false;
  private lastSlideTime = -Infinity;
  /** Non-null while in SETTLING state; holds timestamp when transition began. */
  private pendingTriggerTs: number | null = null;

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
    this.pendingTriggerTs = null;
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
      this.bridge.shiftCurrentToPrev();
      this.bridge.captureFrameToRgba(frame);
      this.bridge.convertRgbaToGray();

      if (!this.hasBaseline) {
        this.bridge.commitCurrentAsBaseline();
        this.renderer.emitSlideFromFrame(frame, timestamp);
        this.hasBaseline = true;
        this.lastSlideTime = timestamp;
        return;
      }

      const threshold = sensitivityToThreshold(this.options.sensitivity);
      const mask = this.options.ignoreMask;
      const baselineDiff = this.bridge.compareBaselineToCurrent(mask);

      // In turbo mode, keyframes are already static snapshots far apart —
      // deferring until the next keyframe drops short slides.
      const useDeferred = this.options.useDeferredEmit && this.options.mode !== 'turbo';

      // ── SETTLING STATE ──
      if (useDeferred && this.pendingTriggerTs !== null) {
        const motion = this.bridge.comparePrevToCurrent(mask);
        const settleLimit = threshold * 0.25;
        const age = timestamp - this.pendingTriggerTs;
        const maxSettleTime = Math.max(2, this.options.minSlideDuration);

        if (motion <= settleLimit || age >= maxSettleTime) {
          // Re-check against baseline: skips transient popups that reverted
          // to the previous slide (consecutive dedup with zero extra hash pass).
          if (baselineDiff >= threshold) {
            this.renderer.emitSlideFromFrame(frame, this.pendingTriggerTs);
            this.bridge.commitCurrentAsBaseline();
            this.lastSlideTime = timestamp;
          }
          this.pendingTriggerTs = null;
        }
        return;
      }

      // ── STABLE STATE ──
      if (timestamp - this.lastSlideTime < this.options.minSlideDuration) {
        return;
      }

      if (baselineDiff >= threshold) {
        if (useDeferred) {
          this.pendingTriggerTs = timestamp;
        } else {
          this.renderer.emitSlideFromFrame(frame, timestamp);
          this.bridge.commitCurrentAsBaseline();
          this.lastSlideTime = timestamp;
        }
      }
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
   * Flush any pending transition or accumulated final-frame edits at EOF.
   * Called by SlideExtractor.flush() after decoder drains.
   */
  flushFinalSlide(): void {
    if (this.lastProcessedFrame && this.metrics.lastFrameTimestamp !== undefined && this.hasBaseline) {
      const threshold = sensitivityToThreshold(this.options.sensitivity);
      const baselineDiff = this.bridge.compareBaselineToCurrent(this.options.ignoreMask);

      if (this.pendingTriggerTs !== null) {
        if (baselineDiff >= threshold) {
          this.renderer.emitSlideFromFrame(this.lastProcessedFrame, this.pendingTriggerTs);
        }
        this.pendingTriggerTs = null;
      } else if (baselineDiff >= threshold * 0.5) {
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
    this.pendingTriggerTs = null;
    if (this.lastProcessedFrame) {
      try { this.lastProcessedFrame.close(); } catch { /* already closed */ }
      this.lastProcessedFrame = null;
    }
  }
}
