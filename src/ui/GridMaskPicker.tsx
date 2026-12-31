/**
 * GridMaskPicker — Interactive 8×8 grid overlay on a video preview.
 *
 * Lets the user visually select grid blocks to exclude from slide detection.
 * Useful for masking webcam overlays, chat widgets, timers, watermarks, etc.
 */
import React, { useRef, useEffect, useState, useCallback } from 'react';
import { countMaskBits, formatMs } from './utils';

interface GridMaskPickerProps {
  /** The video file to preview */
  file: File;
  /** Called whenever the mask changes. Bit (row*8+col) = 1 means "skip this block". */
  onMaskChange: (mask: bigint) => void;
  /** Current mask value (controlled component) */
  mask: bigint;
  /** Disable interaction during extraction */
  disabled?: boolean;
}

const GRID_ROWS = 8;
const GRID_COLS = 8;
const PREVIEW_WIDTH = 424;
const PREVIEW_HEIGHT = 240;
const CELLS = Array.from({ length: GRID_ROWS * GRID_COLS }, (_, i) => ({
  idx: i,
  bit: BigInt(i),
}));

const GridMaskPicker: React.FC<GridMaskPickerProps> = React.memo(({ file, onMaskChange, mask, disabled = false }) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const maskRef = useRef<bigint>(mask);
  const isDraggingRef = useRef(false);
  const dragValueRef = useRef(true);
  const seekingRef = useRef(false);
  const pendingSeekRef = useRef<number | null>(null);

  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [hasFrame, setHasFrame] = useState(false);
  const [previewError, setPreviewError] = useState(false);

  useEffect(() => {
    maskRef.current = mask;
  }, [mask]);

  // Attach blob URL directly to the <video> element and revoke cleanly on file change / unmount
  useEffect(() => {
    const video = videoRef.current;
    const url = URL.createObjectURL(file);
    seekingRef.current = false;
    pendingSeekRef.current = null;
    if (video) {
      video.src = url;
      video.load();
    }
    return () => {
      if (video) {
        video.removeAttribute('src');
        video.load();
      }
      URL.revokeObjectURL(url);
    };
  }, [file]);

  const drawFrame = useCallback(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || video.readyState < 2) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, PREVIEW_WIDTH, PREVIEW_HEIGHT);
    setHasFrame(true);
    setPreviewError(false);
  }, []);

  const onLoadedMetadata = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const dur = Number.isFinite(video.duration) ? video.duration : 0;
    setDuration(dur);
    setPreviewError(false);
    const initialTime = Math.min(1, dur);
    setCurrentTime(initialTime);
    seekingRef.current = true;
    video.currentTime = initialTime;
  }, []);

  const onSeeked = useCallback(() => {
    drawFrame();
    const video = videoRef.current;
    if (pendingSeekRef.current !== null && video) {
      const nextTime = pendingSeekRef.current;
      pendingSeekRef.current = null;
      video.currentTime = nextTime;
    } else {
      seekingRef.current = false;
    }
  }, [drawFrame]);

  const onLoadedData = useCallback(() => {
    drawFrame();
  }, [drawFrame]);

  const onVideoError = useCallback(() => {
    setPreviewError(true);
    setHasFrame(false);
  }, []);

  const scheduleSeek = useCallback((targetTime: number) => {
    const video = videoRef.current;
    if (!video) return;
    if (seekingRef.current) {
      pendingSeekRef.current = targetTime;
    } else {
      seekingRef.current = true;
      video.currentTime = targetTime;
    }
  }, []);

  const onTimeChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const next = parseFloat(e.target.value);
    setCurrentTime(next);
    scheduleSeek(next);
  }, [scheduleSeek]);

  const resolveCell = useCallback((clientX: number, clientY: number): { row: number; col: number } | null => {
    const grid = gridRef.current;
    if (!grid) return null;
    const rect = grid.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x >= rect.width || y >= rect.height) return null;
    const col = Math.floor((x / rect.width) * GRID_COLS);
    const row = Math.floor((y / rect.height) * GRID_ROWS);
    return { row: Math.min(row, GRID_ROWS - 1), col: Math.min(col, GRID_COLS - 1) };
  }, []);

  const applyCell = useCallback((row: number, col: number, value: boolean) => {
    const currentMask = maskRef.current;
    const bit = BigInt(row * GRID_COLS + col);
    const newMask = value
      ? currentMask | (1n << bit)
      : currentMask & ~(1n << bit);
    if (newMask !== currentMask) {
      maskRef.current = newMask;
      onMaskChange(newMask);
    }
  }, [onMaskChange]);

  const onGridPointerDown = useCallback((e: React.PointerEvent) => {
    if (disabled) return;
    e.preventDefault();
    const cell = resolveCell(e.clientX, e.clientY);
    if (!cell) return;

    const bit = BigInt(cell.row * GRID_COLS + cell.col);
    const isSet = ((maskRef.current >> bit) & 1n) === 1n;
    dragValueRef.current = !isSet;
    isDraggingRef.current = true;
    applyCell(cell.row, cell.col, !isSet);

    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  }, [resolveCell, applyCell, disabled]);

  const onGridPointerMove = useCallback((e: React.PointerEvent) => {
    if (!isDraggingRef.current || disabled) return;
    e.preventDefault();
    const cell = resolveCell(e.clientX, e.clientY);
    if (!cell) return;
    applyCell(cell.row, cell.col, dragValueRef.current);
  }, [resolveCell, applyCell, disabled]);

  const onGridPointerUp = useCallback(() => {
    isDraggingRef.current = false;
  }, []);

  useEffect(() => {
    const handler = () => { isDraggingRef.current = false; };
    window.addEventListener('pointerup', handler);
    window.addEventListener('pointercancel', handler);
    return () => {
      window.removeEventListener('pointerup', handler);
      window.removeEventListener('pointercancel', handler);
    };
  }, []);

  const maskedCount = countMaskBits(mask);
  const scrubFill = duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;

  return (
    <div className={`grid-mask-picker ${disabled ? 'grid-mask-disabled' : ''}`}>
      <div className="grid-mask-preview">
        <video
          ref={videoRef}
          onLoadedMetadata={onLoadedMetadata}
          onSeeked={onSeeked}
          onLoadedData={onLoadedData}
          onError={onVideoError}
          className="grid-mask-video"
          muted
          playsInline
          preload="metadata"
        />

        <canvas
          ref={canvasRef}
          width={PREVIEW_WIDTH}
          height={PREVIEW_HEIGHT}
          className="grid-mask-canvas"
        />

        {!hasFrame && (
          <div className="grid-mask-placeholder">
            {previewError
              ? 'Preview unavailable for this container — 8×8 mask still applies.'
              : 'Loading video preview...'}
          </div>
        )}

        <div
          ref={gridRef}
          className="grid-overlay"
          role="application"
          aria-label="8 by 8 region mask grid"
          onPointerDown={onGridPointerDown}
          onPointerMove={onGridPointerMove}
          onPointerUp={onGridPointerUp}
        >
          {CELLS.map(({ idx, bit }) => {
            const isMasked = ((mask >> bit) & 1n) === 1n;
            return (
              <div
                key={idx}
                className={`grid-cell ${isMasked ? 'grid-cell-masked' : ''}`}
              />
            );
          })}
        </div>
      </div>

      <div className="grid-mask-controls">
        <div className="grid-mask-scrubber">
          <span className="grid-mask-time">{formatMs(currentTime * 1000)}</span>
          <input
            type="range"
            min={0}
            max={duration || 1}
            step={0.1}
            value={currentTime}
            style={{ '--fill': `${scrubFill}%` } as React.CSSProperties}
            onChange={onTimeChange}
            className="fx-range"
            disabled={disabled || duration === 0}
            aria-label="Seek to timestamp for mask preview"
          />
          <span className="grid-mask-time">{formatMs(duration * 1000)}</span>
        </div>
        <div className="grid-mask-status">
          <span className="grid-mask-count">
            {maskedCount > 0 ? `${maskedCount} / 64 blocks masked` : 'Click or drag cells to exclude regions'}
          </span>
          {maskedCount > 0 && (
            <button
              type="button"
              className="grid-mask-clear"
              onClick={() => onMaskChange(0n)}
              disabled={disabled}
            >
              Clear all
            </button>
          )}
        </div>
      </div>
    </div>
  );
});

export default GridMaskPicker;
