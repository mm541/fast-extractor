/**
 * Shared UI types used across App components.
 */

export interface DeviceCapabilities {
    webCodecs: boolean;
    opfs: boolean;
    offscreenCanvas: boolean;
    deviceMemoryGb: number | null;
    hardwareConcurrency: number;
    webGpu: boolean;
    isMobile: boolean;
    canExtract: boolean;
}

export type SlideIndexEntry = {
    id: number;
    batchIndex: number;
    offset: number;
    length: number;
    time: string;
    startMs: number;
    url: string;
};

export interface ExtractionConfig {
    sampleFps: number;
    sensitivity: number;
    minSlideDuration: number;
    imageQuality: number;
    imageFormat: 'webp' | 'jpeg';
    exportResolution: number;
}

export type GalleryDensity = 'compact' | 'comfortable' | 'large';
