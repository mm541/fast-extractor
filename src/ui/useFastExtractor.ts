/**
 * ============================================================================
 * useFastExtractor — React Hook for FastExtractor
 * ============================================================================
 *
 * Wraps the FastExtractor ReadableStream API into idiomatic React state.
 * Manages progress, slides, audio, errors, and cancellation automatically.
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import { FastExtractor } from '../engine';
import type {
  FastExtractorOptions,
  ProgressEvent,
  AudioManifest,
  IngestedFile,
} from '../engine';

// ─── Hook State Types ───

export interface SlideResult {
  /** Object URL for the slide image — use directly in <img src> */
  url: string;
  /** Human-readable timestamp (e.g. "01:23:45") */
  timestamp: string;
  /** Start time in milliseconds */
  startMs: number;
  /** Raw image ArrayBuffer (JPEG/WebP) — for programmatic use */
  buffer: ArrayBuffer;
}

export interface ExtractorProgress {
  /** 0-100 */
  percent: number;
  /** Human-readable status message */
  message: string;
}

export interface UseFastExtractorReturn {
  /** Start extraction from a File or pre-ingested handle. Cancels any in-progress extraction first. */
  extract: (file: File | IngestedFile) => void;
  /** Cancel the current extraction. Safe to call even if not extracting. */
  cancel: () => void;
  /** Whether extraction is currently in progress */
  isExtracting: boolean;
  /** Current progress (percent + message) */
  progress: ExtractorProgress;
  /** All slides captured so far (accumulates during extraction) */
  slides: SlideResult[];
  /** Finalized audio Blob, or null if audio hasn't completed yet */
  audioBlob: Blob | null;
  /** Audio manifest for S3 range queries (if buildManifest was true), or null */
  audioManifest: AudioManifest | null;
  /** The last error that occurred, or null */
  error: Error | null;
  /** Final performance metrics (available after extraction completes) */
  metrics: ProgressEvent['metrics'] | null;
}

/**
 * React hook that wraps FastExtractor into managed state.
 */
export function useFastExtractor(options?: FastExtractorOptions): UseFastExtractorReturn {
  const [isExtracting, setIsExtracting] = useState(false);
  const [progress, setProgress] = useState<ExtractorProgress>({ percent: 0, message: '' });
  const [slides, setSlides] = useState<SlideResult[]>([]);
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [audioManifest, setAudioManifest] = useState<AudioManifest | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [metrics, setMetrics] = useState<ProgressEvent['metrics'] | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const audioChunksRef = useRef<ArrayBuffer[]>([]);
  const slideUrlsRef = useRef<string[]>([]);
  const optionsRef = useRef<FastExtractorOptions | undefined>(options);

  useEffect(() => {
    optionsRef.current = options;
  }, [options]);

  const revokeSlideUrls = useCallback(() => {
    for (const url of slideUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    slideUrlsRef.current = [];
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      revokeSlideUrls();
    };
  }, [revokeSlideUrls]);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsExtracting(false);
  }, []);

  const extract = useCallback((file: File | IngestedFile) => {
    // Cancel any in-progress extraction and release previous Object URLs
    abortRef.current?.abort();
    revokeSlideUrls();

    const activeOptions = optionsRef.current;

    // Reset state
    setIsExtracting(true);
    setProgress({ percent: 0, message: 'Starting...' });
    setSlides([]);
    setAudioBlob(null);
    setAudioManifest(null);
    setError(null);
    setMetrics(null);
    audioChunksRef.current = [];

    const controller = new AbortController();
    abortRef.current = controller;

    const extractor = new FastExtractor(activeOptions);
    const stream = extractor.extract(file, controller.signal);
    const reader = stream.getReader();

    (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          switch (value.type) {
            case 'audio':
              audioChunksRef.current.push(value.chunk);
              break;

            case 'audio_done': {
              if (audioChunksRef.current.length > 0) {
                let mimeType = 'audio/aac';
                if (value.manifest) {
                  mimeType = value.manifest.mime;
                } else if (value.fileName) {
                  if (value.fileName.endsWith('.mp3')) mimeType = 'audio/mpeg';
                  else if (value.fileName.endsWith('.ogg')) mimeType = 'audio/ogg';
                }

                const blob = new Blob(audioChunksRef.current, { type: mimeType });
                setAudioBlob(blob);
              }
              if (value.manifest) {
                setAudioManifest(value.manifest);
              }
              audioChunksRef.current = [];
              break;
            }

            case 'slide': {
              const mimeType = activeOptions?.imageFormat === 'webp' ? 'image/webp' : 'image/jpeg';
              const slideBlob = new Blob([value.imageBuffer], { type: mimeType });
              const url = URL.createObjectURL(slideBlob);
              slideUrlsRef.current.push(url);
              setSlides(prev => [...prev, {
                url,
                timestamp: value.timestamp,
                startMs: value.startMs,
                buffer: value.imageBuffer,
              }]);
              break;
            }

            case 'progress':
              setProgress({ percent: value.percent, message: value.message });
              if (value.metrics) {
                setMetrics(value.metrics);
              }
          }
        }

        setIsExtracting(false);
      } catch (err) {
        if (controller.signal.aborted) {
          setIsExtracting(false);
          return;
        }
        setError(err instanceof Error ? err : new Error(String(err)));
        setIsExtracting(false);
      }
    })();
  }, [revokeSlideUrls]);

  return { extract, cancel, isExtracting, progress, slides, audioBlob, audioManifest, error, metrics };
}

export default useFastExtractor;
