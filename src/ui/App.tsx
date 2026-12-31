/**
 * App.tsx — Reference Demo UI for FastExtractor Library
 */
import React, { useState, useRef, useEffect, useCallback } from 'react';
import { FastExtractor } from '../engine';
import type { AudioManifest, ExtractionMetrics, IngestedFile } from '../engine';
import { downloadZip } from 'client-zip';
import CapabilityBanner from './components/CapabilityBanner';
import MetricsDashboard from './components/MetricsDashboard';
import SlideGallery from './components/SlideGallery';
import Lightbox from './components/Lightbox';
import ConfigPanel from './components/ConfigPanel';
import AudioManifestPanel from './components/AudioManifestPanel';
import GridMaskPicker from './GridMaskPicker';
import { Icon } from './components/Icons';
import {
    formatMs,
    formatBytes,
    isLikelyVideoFile,
    cleanupAppStorage,
} from './utils';
import type {
    DeviceCapabilities,
    ExtractionConfig,
    GalleryDensity,
    SlideIndexEntry,
} from './types';

interface SaveFilePickerWindow extends Window {
    showSaveFilePicker?: (options?: {
        suggestedName?: string;
        types?: { description: string; accept: Record<string, string[]> }[];
    }) => Promise<FileSystemFileHandle>;
}

function getErrorInfo(err: unknown): { name: string; message: string; code?: string } {
    if (err instanceof Error) {
        const code = 'code' in err && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : undefined;
        return { name: err.name, message: err.message, code };
    }
    return { name: 'Error', message: String(err) };
}

function getInitialTheme(): 'dark' | 'light' {
    if (typeof document !== 'undefined') {
        const attr = document.documentElement.dataset.theme;
        if (attr === 'light' || attr === 'dark') return attr;
    }
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) {
        return 'light';
    }
    return 'dark';
}

const SLIDE_BATCH_MS = 80;
const PROGRESS_THROTTLE_MS = 90;

const App: React.FC = () => {
    const [theme, setTheme] = useState<'dark' | 'light'>(getInitialTheme);
    const [file, setFile] = useState<File | null>(null);
    const [status, setStatus] = useState<string>('Ready to extract');
    const [isExtracting, setIsExtracting] = useState(false);
    const [isIngesting, setIsIngesting] = useState(false);
    const [isDraggingFile, setIsDraggingFile] = useState(false);
    const [ingestedFile, setIngestedFile] = useState<IngestedFile | null>(null);
    const ingestAbortRef = useRef<AbortController | null>(null);

    const [slides, setSlides] = useState<SlideIndexEntry[]>([]);
    const [audioUrl, setAudioUrl] = useState<string | null>(null);
    const [fileName, setFileName] = useState<string>('');
    const [isZipping, setIsZipping] = useState(false);
    const [progress, setProgress] = useState<number>(0);

    const [extractionMode, setExtractionMode] = useState<'turbo' | 'sequential'>('turbo');
    const [config, setConfig] = useState<ExtractionConfig>({
        sampleFps: 1,
        sensitivity: 50,
        minSlideDuration: 3,
        imageQuality: 0.8,
        imageFormat: 'jpeg',
        exportResolution: 0,
    });

    const [ignoreMask, setIgnoreMask] = useState<bigint>(0n);
    const [showMaskEditor, setShowMaskEditor] = useState(false);
    const [extractAudio, setExtractAudio] = useState(true);
    const [extractSlides, setExtractSlides] = useState(true);
    const [buildManifest, setBuildManifest] = useState(true);
    const [audioManifest, setAudioManifest] = useState<AudioManifest | null>(null);

    const [metrics, setMetrics] = useState<ExtractionMetrics | null>(null);
    const [capabilities, setCapabilities] = useState<DeviceCapabilities | null>(null);
    const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
    const [galleryDensity, setGalleryDensity] = useState<GalleryDensity>('comfortable');
    const [mobileSettingsOpen, setMobileSettingsOpen] = useState(false);
    const [extractedImageFormat, setExtractedImageFormat] = useState<'webp' | 'jpeg'>('jpeg');

    const abortRef = useRef<AbortController | null>(null);
    const fileRef = useRef<File | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const retryPending = useRef(false);
    const urlsToCleanup = useRef<string[]>([]);
    const sessionIdRef = useRef<string>('');
    const slideIdRef = useRef<number>(0);
    const pendingSlidesRef = useRef<SlideIndexEntry[]>([]);
    const slideFlushTimerRef = useRef<number | null>(null);
    const dragDepthRef = useRef<number>(0);

    const toggleTheme = useCallback(() => {
        setTheme(prev => {
            const next = prev === 'dark' ? 'light' : 'dark';
            document.documentElement.dataset.theme = next;
            try {
                localStorage.setItem('fx-theme', next);
            } catch {
                // Storage blocked
            }
            return next;
        });
    }, []);

    const clearSlideBatchTimer = useCallback(() => {
        if (slideFlushTimerRef.current !== null) {
            window.clearTimeout(slideFlushTimerRef.current);
            slideFlushTimerRef.current = null;
        }
    }, []);

    const flushPendingSlides = useCallback(() => {
        clearSlideBatchTimer();
        if (pendingSlidesRef.current.length === 0) return;
        const batch = pendingSlidesRef.current;
        pendingSlidesRef.current = [];
        setSlides(prev => (prev.length === 0 ? batch : [...prev, ...batch]));
    }, [clearSlideBatchTimer]);

    const enqueueSlide = useCallback((entry: SlideIndexEntry) => {
        pendingSlidesRef.current.push(entry);
        if (slideFlushTimerRef.current === null) {
            slideFlushTimerRef.current = window.setTimeout(() => {
                slideFlushTimerRef.current = null;
                if (pendingSlidesRef.current.length === 0) return;
                const batch = pendingSlidesRef.current;
                pendingSlidesRef.current = [];
                setSlides(prev => (prev.length === 0 ? batch : [...prev, ...batch]));
            }, SLIDE_BATCH_MS);
        }
    }, []);

    useEffect(() => {
        FastExtractor.cleanupStorage().catch(console.warn);
        cleanupAppStorage().catch(console.warn);

        FastExtractor.checkBrowserSupport().then(support => {
            const caps: DeviceCapabilities = {
                webCodecs: support.webCodecs,
                opfs: support.opfs,
                offscreenCanvas: support.offscreenCanvas,
                deviceMemoryGb: support.deviceMemoryGb,
                hardwareConcurrency: support.hardwareConcurrency,
                webGpu: support.webGpu,
                isMobile: support.isMobile,
                canExtract: support.supported,
            };
            setCapabilities(caps);
            if (caps.deviceMemoryGb && caps.deviceMemoryGb <= 4) {
                setExtractionMode('turbo');
            }
            if (caps.isMobile) {
                setExtractionMode('turbo');
                setConfig(prev => (prev.exportResolution === 0 ? { ...prev, exportResolution: 1280 } : prev));
            }
        });
        return () => {
            clearSlideBatchTimer();
            urlsToCleanup.current.forEach(url => URL.revokeObjectURL(url));
        };
    }, [clearSlideBatchTimer]);

    const cleanupPreviousSession = useCallback(() => {
        clearSlideBatchTimer();
        pendingSlidesRef.current = [];
        urlsToCleanup.current.forEach(url => URL.revokeObjectURL(url));
        urlsToCleanup.current = [];
    }, [clearSlideBatchTimer]);

    const stopExtraction = useCallback(() => {
        if (abortRef.current) {
            abortRef.current.abort();
        }
    }, []);

    const haltIngestion = useCallback(() => {
        if (ingestAbortRef.current) {
            ingestAbortRef.current.abort();
            ingestAbortRef.current = null;
        }
    }, []);

    const resetApp = useCallback(() => {
        if (abortRef.current) {
            abortRef.current.abort();
            abortRef.current = null;
        }
        if (ingestAbortRef.current) {
            ingestAbortRef.current.abort();
            ingestAbortRef.current = null;
        }
        setFile(null);
        fileRef.current = null;
        cleanupPreviousSession();
        setAudioUrl(null);
        setSlides([]);
        setIngestedFile(null);
        setIgnoreMask(0n);
        setShowMaskEditor(false);
        setStatus('Ready to extract');
        setProgress(0);
        setMetrics(null);
        setAudioManifest(null);
        setLightboxIndex(null);
        if (fileInputRef.current) {
            fileInputRef.current.value = '';
        }

        FastExtractor.cleanupStorage().catch(console.warn);
        cleanupAppStorage().catch(console.warn);

        window.scrollTo({ top: 0, behavior: 'smooth' });
    }, [cleanupPreviousSession]);

    const startExtractionRef = useRef<() => Promise<void>>(async () => {});

    const selectFile = useCallback(async (f: File) => {
        if (!isLikelyVideoFile(f)) {
            setStatus(`Error: "${f.name}" does not look like a supported video file.`);
            return;
        }

        if (abortRef.current) {
            abortRef.current.abort();
            abortRef.current = null;
        }
        if (ingestAbortRef.current) {
            ingestAbortRef.current.abort();
        }

        setFile(f);
        fileRef.current = f;
        cleanupPreviousSession();
        setAudioUrl(null);
        setSlides([]);
        setMetrics(null);
        setAudioManifest(null);
        setIngestedFile(null);
        setIgnoreMask(0n);
        setShowMaskEditor(false);
        setLightboxIndex(null);

        setStatus('Caching file to local sandbox...');
        setIsIngesting(true);
        setProgress(0);

        // Clean up any previously ingested OPFS video before copying a new one.
        await FastExtractor.cleanupStorage().catch(() => {});

        const controller = new AbortController();
        ingestAbortRef.current = controller;

        try {
            const ingested = await FastExtractor.ingest(f, {
                onProgress: (pct, msg) => {
                    setProgress(pct);
                    setStatus(msg);
                },
                signal: controller.signal,
            });
            setIngestedFile(ingested);
            setStatus('Ready to extract');

            if (retryPending.current) {
                retryPending.current = false;
                window.setTimeout(() => {
                    void startExtractionRef.current();
                }, 100);
            }
        } catch (err: unknown) {
            const { name, message } = getErrorInfo(err);
            if (name === 'AbortError') {
                setStatus('Ingestion stopped.');
            } else if (
                message.includes('FILE_ACCESS_EXPIRED') ||
                message.includes('could not be read') ||
                name === 'NotReadableError' ||
                name === 'NetworkError'
            ) {
                setStatus('File access expired. Please re-select the same file.');
                retryPending.current = true;
                if (fileInputRef.current) {
                    fileInputRef.current.value = '';
                    fileInputRef.current.click();
                }
            } else {
                setStatus(`Error: Ingestion failed — ${message}`);
            }

            if (!retryPending.current) {
                setFile(null);
                fileRef.current = null;
            }
        } finally {
            setIsIngesting(false);
            setProgress(0);
        }
    }, [cleanupPreviousSession]);

    const handleFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
        const picked = e.target.files?.[0];
        if (picked) {
            void selectFile(picked);
        }
    }, [selectFile]);

    // Window-level drag-and-drop so dropping a video anywhere opens it instead of navigating away
    useEffect(() => {
        const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');

        const onDragEnter = (e: DragEvent) => {
            if (!hasFiles(e)) return;
            e.preventDefault();
            dragDepthRef.current += 1;
            if (!isExtracting && !isIngesting) {
                setIsDraggingFile(true);
            }
        };

        const onDragOver = (e: DragEvent) => {
            if (!hasFiles(e)) return;
            e.preventDefault();
            if (e.dataTransfer) {
                e.dataTransfer.dropEffect = isExtracting || isIngesting ? 'none' : 'copy';
            }
        };

        const onDragLeave = (e: DragEvent) => {
            if (!hasFiles(e)) return;
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
            if (dragDepthRef.current === 0) {
                setIsDraggingFile(false);
            }
        };

        const onDrop = (e: DragEvent) => {
            if (!hasFiles(e)) return;
            e.preventDefault();
            dragDepthRef.current = 0;
            setIsDraggingFile(false);
            if (isExtracting || isIngesting) return;
            const dropped = e.dataTransfer?.files?.[0];
            if (dropped) {
                void selectFile(dropped);
            }
        };

        window.addEventListener('dragenter', onDragEnter);
        window.addEventListener('dragover', onDragOver);
        window.addEventListener('dragleave', onDragLeave);
        window.addEventListener('drop', onDrop);
        return () => {
            window.removeEventListener('dragenter', onDragEnter);
            window.removeEventListener('dragover', onDragOver);
            window.removeEventListener('dragleave', onDragLeave);
            window.removeEventListener('drop', onDrop);
        };
    }, [isExtracting, isIngesting, selectFile]);

    const downloadAsZip = useCallback(async () => {
        if (slides.length === 0 && !audioUrl) return;
        try {
            setIsZipping(true);

            async function* yieldFiles() {
                const root = await navigator.storage.getDirectory();
                const artifactsDir = await root.getDirectoryHandle('.app_artifacts');
                const sessionDir = await artifactsDir.getDirectoryHandle(`session_${sessionIdRef.current}`);

                if (audioUrl && fileName) {
                    try {
                        const audioH = await sessionDir.getFileHandle('audio.bin');
                        yield { name: fileName, input: await audioH.getFile() };
                    } catch {
                        console.warn('Audio file not found in OPFS, skipping.');
                    }
                }

                if (audioManifest) {
                    const manifestBlob = new Blob([JSON.stringify(audioManifest, null, 2)], { type: 'application/json' });
                    yield { name: 'manifest.json', input: manifestBlob };
                }

                if (slides.length > 0) {
                    try {
                        const mimeType = extractedImageFormat === 'webp' ? 'image/webp' : 'image/jpeg';
                        const ext = extractedImageFormat === 'webp' ? 'webp' : 'jpg';
                        const batchFileCache = new Map<number, File>();

                        for (let i = 0; i < slides.length; i++) {
                            const slide = slides[i];
                            let batchFile = batchFileCache.get(slide.batchIndex);
                            if (!batchFile) {
                                const batchH = await sessionDir.getFileHandle(`slides_b${slide.batchIndex}.dat`);
                                batchFile = await batchH.getFile();
                                batchFileCache.set(slide.batchIndex, batchFile);
                            }
                            const startSec = Math.floor(slide.startMs / 1000);
                            const startStr = formatMs(startSec * 1000).replace(/:/g, '-');

                            const blob = batchFile.slice(slide.offset, slide.offset + slide.length, mimeType);
                            yield { name: `slides/slide_${String(i + 1).padStart(3, '0')}_${startStr}.${ext}`, input: blob };
                        }
                    } catch {
                        console.warn('Slides file not found in OPFS, skipping.');
                    }
                }
            }

            const zipStream = downloadZip(yieldFiles());
            const baseName = file?.name ?? ingestedFile?.originalName ?? 'extraction';
            const downloadName = `${baseName.replace(/\.[^/.]+$/, '')}_extracted.zip`;

            const pickerWindow = window as SaveFilePickerWindow;
            if (pickerWindow.showSaveFilePicker) {
                const handle = await pickerWindow.showSaveFilePicker({
                    suggestedName: downloadName,
                    types: [{
                        description: 'ZIP Archive',
                        accept: { 'application/zip': ['.zip'] },
                    }],
                });
                const writable = await handle.createWritable();
                await zipStream.body?.pipeTo(writable);
            } else {
                const response = new Response(zipStream.body);
                const blob = await response.blob();
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = downloadName;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                window.setTimeout(() => URL.revokeObjectURL(url), 5000);
            }
        } catch (err: unknown) {
            const { name } = getErrorInfo(err);
            if (name !== 'AbortError') {
                console.error('Failed to create ZIP:', err);
                setStatus('Error: Failed to create ZIP package.');
            }
        } finally {
            setIsZipping(false);
        }
    }, [audioManifest, audioUrl, extractedImageFormat, file?.name, fileName, ingestedFile?.originalName, slides]);

    const startExtraction = useCallback(async () => {
        if (!fileRef.current || (!extractAudio && !extractSlides)) return;

        if (abortRef.current) {
            abortRef.current.abort();
            abortRef.current = null;
        }

        cleanupPreviousSession();

        const prevSessionId = sessionIdRef.current;
        const sessionId = `${Date.now()}`;
        sessionIdRef.current = sessionId;

        const runFormat = config.imageFormat;
        const mimeType = runFormat === 'webp' ? 'image/webp' : 'image/jpeg';
        setExtractedImageFormat(runFormat);
        setIsExtracting(true);
        setMobileSettingsOpen(false);
        setShowMaskEditor(false);
        setStatus('Initializing extraction engine...');
        setSlides([]);
        setAudioManifest(null);
        setProgress(0);
        setMetrics(null);
        setLightboxIndex(null);

        const controller = new AbortController();
        abortRef.current = controller;

        const extractor = new FastExtractor({
            mode: extractionMode,
            ignoreMask,
            extractAudio,
            extractSlides,
            buildManifest,
            ...config,
        });

        setAudioUrl(null);

        let audioWritable: FileSystemWritableFileStream | null = null;
        let batchWritable: FileSystemWritableFileStream | null = null;
        let batchHandle: FileSystemFileHandle | null = null;

        const doExtract = async () => {
            try {
                const root = await navigator.storage.getDirectory();
                const artifactsDir = await root.getDirectoryHandle('.app_artifacts', { create: true });

                if (prevSessionId) {
                    try {
                        await artifactsDir.removeEntry(`session_${prevSessionId}`, { recursive: true });
                    } catch {
                        // Previous session folder may already be removed
                    }
                }

                const sessionDir = await artifactsDir.getDirectoryHandle(`session_${sessionId}`, { create: true });

                if (extractAudio) {
                    const audioHandle = await sessionDir.getFileHandle('audio.bin', { create: true });
                    audioWritable = await audioHandle.createWritable({ keepExistingData: false });
                }

                const BATCH_LIMIT = 25 * 1024 * 1024; // 25MB per immutable batch file
                let batchIndex = 0;
                let currentBatchOffset = 0;
                let ramBatchSize = 0;
                let slideIndexBuffer: SlideIndexEntry[] = [];
                let lastProgressUpdate = 0;
                let lastStatusMsg = '';
                let latestMetrics: ExtractionMetrics | null = null;

                // Seal the current batch file so its OPFS File snapshot never mutates
                // when later batches are written (prevents ERR_UPLOAD_FILE_CHANGED on lazy imgs).
                const sealCurrentBatch = async () => {
                    flushPendingSlides();
                    if (!batchWritable || !batchHandle) return;
                    const closingWritable = batchWritable;
                    const closingHandle = batchHandle;
                    batchWritable = null;
                    batchHandle = null;
                    await closingWritable.close();

                    if (slideIndexBuffer.length > 0) {
                        const batchFile = await closingHandle.getFile();
                        const staleUrls: string[] = [];
                        const newUrls: string[] = [];
                        const urlMap = new Map<number, string>();
                        for (const s of slideIndexBuffer) {
                            const newBlob = batchFile.slice(s.offset, s.offset + s.length, mimeType);
                            const newUrl = URL.createObjectURL(newBlob);
                            urlMap.set(s.id, newUrl);
                            staleUrls.push(s.url);
                            newUrls.push(newUrl);
                        }
                        const staleSet = new Set(staleUrls);
                        urlsToCleanup.current = urlsToCleanup.current.filter(u => !staleSet.has(u));
                        urlsToCleanup.current.push(...newUrls);

                        setSlides(prev => prev.map(item => {
                            const nextUrl = urlMap.get(item.id);
                            return nextUrl ? { ...item, url: nextUrl } : item;
                        }));

                        window.setTimeout(() => staleUrls.forEach(u => URL.revokeObjectURL(u)), 1500);
                    }

                    slideIndexBuffer = [];
                    ramBatchSize = 0;
                    currentBatchOffset = 0;
                    batchIndex += 1;
                };

                const inputTarget = ingestedFile || fileRef.current!;
                const stream = extractor.extract(inputTarget, controller.signal);
                const reader = stream.getReader();

                while (true) {
                    const { done, value: event } = await reader.read();
                    if (done) break;

                    switch (event.type) {
                        case 'audio':
                            if (audioWritable) {
                                await audioWritable.write(event.chunk);
                            }
                            break;

                        case 'audio_done': {
                            if (audioWritable) {
                                await audioWritable.close();
                                audioWritable = null;
                            }
                            if (event.manifest) {
                                setAudioManifest(event.manifest);
                            }
                            if (event.fileName) {
                                const audioH = await sessionDir.getFileHandle('audio.bin');
                                const audioFile = await audioH.getFile();
                                const url = URL.createObjectURL(audioFile);
                                urlsToCleanup.current.push(url);
                                setAudioUrl(url);
                                setFileName(event.fileName);
                                setStatus(extractSlides ? 'Audio ready — extracting slides...' : 'Audio extraction complete');
                            } else {
                                try {
                                    await sessionDir.removeEntry('audio.bin');
                                } catch {
                                    // Already removed
                                }
                                setStatus(extractSlides ? 'Audio unavailable — extracting slides...' : 'No audio track found');
                            }
                            break;
                        }

                        case 'slide': {
                            if (extractSlides) {
                                if (!batchWritable) {
                                    batchHandle = await sessionDir.getFileHandle(`slides_b${batchIndex}.dat`, { create: true });
                                    batchWritable = await batchHandle.createWritable({ keepExistingData: false });
                                }
                                await batchWritable.write(event.imageBuffer);
                                const length = event.imageBuffer.byteLength;
                                const offset = currentBatchOffset;
                                currentBatchOffset += length;
                                ramBatchSize += length;

                                const slideBlob = new Blob([event.imageBuffer], { type: mimeType });
                                const tempUrl = URL.createObjectURL(slideBlob);
                                urlsToCleanup.current.push(tempUrl);

                                slideIdRef.current += 1;
                                const newSlide: SlideIndexEntry = {
                                    id: slideIdRef.current,
                                    batchIndex,
                                    offset,
                                    length,
                                    url: tempUrl,
                                    time: event.timestamp,
                                    startMs: event.startMs,
                                };

                                slideIndexBuffer.push(newSlide);
                                enqueueSlide(newSlide);

                                if (ramBatchSize >= BATCH_LIMIT) {
                                    await sealCurrentBatch();
                                }
                            }
                            break;
                        }

                        case 'progress': {
                            if (event.metrics) {
                                latestMetrics = event.metrics;
                            }
                            const now = performance.now();
                            const messageChanged = event.message !== lastStatusMsg;
                            const isTerminal = event.percent >= 100;
                            if (isTerminal || messageChanged || now - lastProgressUpdate >= PROGRESS_THROTTLE_MS) {
                                lastProgressUpdate = now;
                                lastStatusMsg = event.message;
                                setStatus(event.message);
                                if (event.percent >= 0) setProgress(event.percent);
                                if (latestMetrics) setMetrics(latestMetrics);
                            }
                            break;
                        }
                    }
                }

                // Flush any batched slides and seal the final batch file
                flushPendingSlides();
                if (latestMetrics) {
                    setMetrics(latestMetrics);
                }

                if (audioWritable) {
                    try { await audioWritable.close(); } catch { /* ignore */ }
                    audioWritable = null;
                }

                await sealCurrentBatch();

                if (controller.signal.aborted) {
                    setStatus('Extraction stopped');
                }
                setIsExtracting(false);
            } catch (err: unknown) {
                flushPendingSlides();
                if (batchWritable) {
                    try { await batchWritable.close(); } catch { /* ignore */ }
                    batchWritable = null;
                }
                if (audioWritable) {
                    try { await audioWritable.close(); } catch { /* ignore */ }
                    audioWritable = null;
                }

                const { name, message, code } = getErrorInfo(err);
                if (name === 'ExtractorError' && (code === 'ERR_FILE_INGEST' || message.includes('could not be read'))) {
                    setStatus('File access expired. Please re-select the same file.');
                    setIsExtracting(false);
                    setFile(null);
                    fileRef.current = null;
                    retryPending.current = true;
                    if (fileInputRef.current) {
                        fileInputRef.current.value = '';
                        fileInputRef.current.click();
                    }
                } else {
                    setStatus(`Error: ${message}`);
                    setIsExtracting(false);
                }
            } finally {
                abortRef.current = null;
            }
        };

        if (navigator.locks) {
            await navigator.locks.request(`app_session_${sessionId}`, doExtract);
        } else {
            await doExtract();
        }
    }, [
        buildManifest,
        cleanupPreviousSession,
        config,
        enqueueSlide,
        extractAudio,
        extractSlides,
        flushPendingSlides,
        ignoreMask,
        ingestedFile,
        extractionMode,
    ]);

    useEffect(() => {
        startExtractionRef.current = startExtraction;
    }, [startExtraction]);

    const handleSlideClick = useCallback((index: number) => {
        setLightboxIndex(index);
    }, []);

    const handleCloseLightbox = useCallback(() => {
        setLightboxIndex(null);
    }, []);

    const handleToggleMaskEditor = useCallback((next: boolean) => {
        setShowMaskEditor(next);
        if (next && window.innerWidth <= 960) {
            setMobileSettingsOpen(false);
        }
    }, []);

    const hasError = status.toLowerCase().startsWith('error') || status.toLowerCase().includes('expired');
    const isComplete = !isExtracting && !isIngesting && (slides.length > 0 || audioUrl !== null);
    const chipClass = hasError ? 'err' : (isExtracting || isIngesting) ? 'active' : isComplete ? 'ok' : '';
    const chipLabel = hasError ? 'Error' : isIngesting ? 'Preparing' : isExtracting ? 'Extracting' : isComplete ? 'Complete' : 'Ready';
    const fileSizeLabel = file ? formatBytes(file.size) : 'MP4, MKV, WebM, MOV';
    const isBusy = isExtracting || isIngesting;

    return (
        <div className="fx-app">
            {isDraggingFile && (
                <div className="fx-drop-overlay" aria-hidden="true">
                    <div className="fx-drop-overlay-card">
                        <span className="fx-empty-drop-icon">
                            <Icon name="upload" size={22} />
                        </span>
                        <span className="fx-drop-overlay-title">Drop video to open</span>
                        <span className="fx-drop-overlay-sub">Processed locally in your browser</span>
                    </div>
                </div>
            )}

            <header className="fx-topbar">
                <div className="fx-topbar-inner">
                    <div className="fx-brand">
                        <div className="fx-brand-badge">
                            <Icon name="film" size={15} />
                        </div>
                        <h1 className="fx-brand-name">FastExtractor</h1>
                        {capabilities && <CapabilityBanner capabilities={capabilities} />}
                    </div>
                    <div className="fx-topbar-right">
                        <div className="fx-topbar-exports">
                            {audioUrl && (
                                <a href={audioUrl} download={fileName} className="fx-btn">
                                    <Icon name="download" size={14} />
                                    Audio
                                </a>
                            )}
                            {isComplete && (
                                <button type="button" onClick={downloadAsZip} disabled={isZipping} className="fx-btn">
                                    <Icon name="archive" size={14} />
                                    {isZipping ? 'Packaging...' : 'Export ZIP'}
                                </button>
                            )}
                        </div>
                        <span className={`fx-status-chip ${chipClass}`} aria-live="polite">
                            <span className={`fx-orb ${chipClass}`} />
                            <span className="fx-status-chip-text">{chipLabel}</span>
                        </span>
                        <button
                            type="button"
                            className="fx-icon-btn"
                            onClick={toggleTheme}
                            aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
                            title={theme === 'dark' ? 'Light theme' : 'Dark theme'}
                        >
                            <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
                        </button>
                    </div>
                </div>
            </header>

            <div className="fx-workspace">
                <aside className="fx-sidebar">
                    {/* Keep file input mounted at all times for Android SAF retry */}
                    <label className={`fx-file-card ${isBusy ? 'disabled' : ''}`} title={file ? file.name : 'Choose a video file'}>
                        <span className="fx-file-icon">
                            <Icon name={file ? 'film' : 'upload'} size={16} />
                        </span>
                        <span className="fx-file-text">
                            <span className="fx-file-name">{file ? file.name : 'Choose video'}</span>
                            <span className="fx-file-meta">
                                {file
                                    ? `${fileSizeLabel}${ingestedFile ? ' · Cached' : ''}`
                                    : fileSizeLabel}
                            </span>
                        </span>
                        {file && !isBusy && (
                            <span className="fx-file-change">Change</span>
                        )}
                        <input
                            ref={fileInputRef}
                            type="file"
                            accept="video/*,.mkv,.ts,.m4v"
                            onChange={handleFileChange}
                            disabled={isBusy}
                        />
                    </label>

                    <ConfigPanel
                        config={config}
                        setConfig={setConfig}
                        extractionMode={extractionMode}
                        setExtractionMode={setExtractionMode}
                        extractAudio={extractAudio}
                        setExtractAudio={setExtractAudio}
                        extractSlides={extractSlides}
                        setExtractSlides={setExtractSlides}
                        buildManifest={buildManifest}
                        setBuildManifest={setBuildManifest}
                        ignoreMask={ignoreMask}
                        showMaskEditor={showMaskEditor}
                        setShowMaskEditor={handleToggleMaskEditor}
                        hasFile={file !== null}
                        isIngesting={isIngesting}
                        isExtracting={isExtracting}
                        isComplete={isComplete}
                        mobileOpen={mobileSettingsOpen}
                        setMobileOpen={setMobileSettingsOpen}
                        startExtraction={startExtraction}
                        stopExtraction={stopExtraction}
                        resetApp={resetApp}
                    />
                </aside>

                <main className="fx-main">
                    {capabilities && !capabilities.canExtract && (
                        <p className="fx-cap-note err" role="alert">
                            <Icon name="alert" size={15} />
                            <span>Browser is missing WebCodecs or OPFS. Use Chrome 102+ on desktop or Android.</span>
                        </p>
                    )}
                    {capabilities && capabilities.canExtract && capabilities.isMobile && (
                        <p className="fx-cap-note warn">
                            <Icon name="alert" size={15} />
                            <span>Mobile detected. Defaulting to Turbo mode with reduced export resolution.</span>
                        </p>
                    )}
                    {capabilities && capabilities.canExtract && !capabilities.isMobile && capabilities.deviceMemoryGb && capabilities.deviceMemoryGb <= 4 && (
                        <p className="fx-cap-note warn">
                            <Icon name="alert" size={15} />
                            <span>Low memory ({capabilities.deviceMemoryGb} GB). Defaulting to Turbo mode.</span>
                        </p>
                    )}

                    {!file ? (
                        <>
                            {hasError && (
                                <p className="fx-cap-note err" role="alert">
                                    <Icon name="alert" size={15} />
                                    <span>{status}</span>
                                </p>
                            )}
                            <button
                                type="button"
                                className={`fx-empty-drop ${isDraggingFile ? 'dragging' : ''}`}
                                onClick={() => fileInputRef.current?.click()}
                            >
                                <span className="fx-empty-drop-icon">
                                    <Icon name="upload" size={20} />
                                </span>
                                <h2 className="fx-empty-drop-title">Drop a video or click to browse</h2>
                                <p className="fx-empty-drop-sub">
                                    Extracts audio and unique slides locally in your browser via WebCodecs, OPFS, and WebAssembly.
                                </p>
                                <div className="fx-format-chips" aria-hidden="true">
                                    <span>MP4</span>
                                    <span>MKV</span>
                                    <span>WebM</span>
                                    <span>MOV</span>
                                </div>
                            </button>
                        </>
                    ) : (
                        <>
                            <div className="fx-status-strip" role="status" aria-live="polite">
                                <div className="fx-status-strip-left">
                                    <span className={`fx-orb ${chipClass}`} />
                                    <span className="fx-status-msg" title={status}>{status}</span>
                                </div>
                                <div className="fx-status-right">
                                    {isBusy && (
                                        <span className="fx-pct">{Math.round(progress)}%</span>
                                    )}
                                    {isIngesting && (
                                        <button type="button" className="fx-btn danger sm" onClick={haltIngestion}>
                                            <Icon name="stop" size={11} />
                                            Stop
                                        </button>
                                    )}
                                    {isExtracting && (
                                        <button type="button" className="fx-btn danger sm" onClick={stopExtraction}>
                                            <Icon name="stop" size={11} />
                                            Stop
                                        </button>
                                    )}
                                </div>
                                {isBusy && (
                                    <div className="fx-progress-track">
                                        <div
                                            className="fx-progress-fill"
                                            style={{ '--width': `${Math.max(0, Math.min(100, progress))}%` } as React.CSSProperties}
                                        />
                                    </div>
                                )}
                            </div>

                            {(audioUrl || isComplete) && (
                                <div className="fx-mobile-exports">
                                    {audioUrl && (
                                        <a href={audioUrl} download={fileName} className="fx-btn">
                                            <Icon name="download" size={14} />
                                            Download Audio
                                        </a>
                                    )}
                                    {isComplete && (
                                        <button type="button" onClick={downloadAsZip} disabled={isZipping} className="fx-btn">
                                            <Icon name="archive" size={14} />
                                            {isZipping ? 'Packaging...' : 'Export ZIP'}
                                        </button>
                                    )}
                                </div>
                            )}

                            {metrics && metrics.startTime > 0 && (
                                <MetricsDashboard metrics={metrics} extractionMode={extractionMode} />
                            )}

                            {audioUrl && (
                                <section className="fx-audio-bar" aria-label="Extracted audio preview">
                                    <div className="fx-audio-meta">
                                        <span className="fx-audio-icon">
                                            <Icon name="audio" size={14} />
                                        </span>
                                        <span className="fx-audio-name" title={fileName}>{fileName}</span>
                                    </div>
                                    <audio controls preload="metadata" src={audioUrl} className="fx-audio-player" />
                                </section>
                            )}

                            {showMaskEditor && (
                                <section className="fx-mask-panel">
                                    <div className="fx-mask-head">
                                        <div>
                                            <div className="fx-mask-title">Region Mask</div>
                                            <div className="fx-mask-sub">Exclude webcams, timers, or static overlays from change detection.</div>
                                        </div>
                                        <button
                                            type="button"
                                            className="fx-btn sm"
                                            onClick={() => setShowMaskEditor(false)}
                                        >
                                            Done
                                        </button>
                                    </div>
                                    <GridMaskPicker
                                        key={`${file.name}-${file.size}-${file.lastModified}`}
                                        file={file}
                                        mask={ignoreMask}
                                        onMaskChange={setIgnoreMask}
                                        disabled={isBusy}
                                    />
                                </section>
                            )}

                            {slides.length > 0 ? (
                                <SlideGallery
                                    slides={slides}
                                    density={galleryDensity}
                                    onDensityChange={setGalleryDensity}
                                    onSlideClick={handleSlideClick}
                                />
                            ) : (
                                <div className="fx-gallery-empty">
                                    {isExtracting
                                        ? 'Detected slides will appear here as frames are processed.'
                                        : isIngesting
                                            ? 'Copying video into local OPFS storage...'
                                            : !extractSlides && isComplete
                                                ? 'Slide extraction was turned off for this run.'
                                                : 'Adjust settings in the sidebar and click Start Extraction.'}
                                </div>
                            )}

                            {audioManifest && (
                                <AudioManifestPanel manifest={audioManifest} />
                            )}
                        </>
                    )}
                </main>
            </div>

            {lightboxIndex !== null && (
                <Lightbox
                    slides={slides}
                    lightboxIndex={lightboxIndex}
                    imageFormat={extractedImageFormat}
                    onChangeIndex={setLightboxIndex}
                    onClose={handleCloseLightbox}
                />
            )}
        </div>
    );
};

export default App;
