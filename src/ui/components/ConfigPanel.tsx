import React from 'react';
import type { ExtractionConfig } from '../types';
import { countMaskBits } from '../utils';
import { Icon } from './Icons';
import { Select } from './Select';

const IMAGE_FORMAT_OPTIONS = [
    { value: 'jpeg', label: 'JPEG' },
    { value: 'webp', label: 'WebP' },
] as const;

const EXPORT_RESOLUTION_OPTIONS = [
    { value: 424, label: '424 px' },
    { value: 854, label: '854 px' },
    { value: 1280, label: '1280 px' },
    { value: 1920, label: '1920 px' },
    { value: 0, label: 'Original' },
] as const;

function rangeFill(val: number, min: number, max: number): React.CSSProperties {
    const pct = Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
    return { '--fill': `${pct}%` } as React.CSSProperties;
}

interface ConfigPanelProps {
    config: ExtractionConfig;
    setConfig: React.Dispatch<React.SetStateAction<ExtractionConfig>>;
    extractionMode: 'turbo' | 'sequential';
    setExtractionMode: (mode: 'turbo' | 'sequential') => void;
    extractAudio: boolean;
    setExtractAudio: (v: boolean) => void;
    extractSlides: boolean;
    setExtractSlides: (v: boolean) => void;
    buildManifest: boolean;
    setBuildManifest: (v: boolean) => void;
    ignoreMask: bigint;
    showMaskEditor: boolean;
    setShowMaskEditor: (v: boolean) => void;
    hasFile: boolean;
    isIngesting: boolean;
    isExtracting: boolean;
    isComplete: boolean;
    mobileOpen: boolean;
    setMobileOpen: (v: boolean) => void;
    startExtraction: () => void;
    stopExtraction: () => void;
    resetApp: () => void;
}

const ConfigPanel: React.FC<ConfigPanelProps> = React.memo(({
    config,
    setConfig,
    extractionMode,
    setExtractionMode,
    extractAudio,
    setExtractAudio,
    extractSlides,
    setExtractSlides,
    buildManifest,
    setBuildManifest,
    ignoreMask,
    showMaskEditor,
    setShowMaskEditor,
    hasFile,
    isIngesting,
    isExtracting,
    isComplete,
    mobileOpen,
    setMobileOpen,
    startExtraction,
    stopExtraction,
    resetApp,
}) => {
    const isBusy = isExtracting || isIngesting;
    const slidesDisabled = isBusy || !extractSlides;
    const noOutputSelected = !extractAudio && !extractSlides;
    const canStart = hasFile && !isBusy && !noOutputSelected;
    const maskedCount = countMaskBits(ignoreMask);

    const summaryText = `${extractionMode === 'turbo' ? 'Turbo' : `Seq ${config.sampleFps}fps`} · Sens ${config.sensitivity}${maskedCount > 0 ? ` · Mask ${maskedCount}` : ''}`;

    return (
        <div className="fx-config-shell">
            {/* Mobile collapsible settings trigger (hidden on desktop) */}
            <button
                type="button"
                className="fx-mobile-settings-toggle"
                onClick={() => setMobileOpen(!mobileOpen)}
                aria-expanded={mobileOpen}
            >
                <span className="fx-mobile-settings-left">
                    <Icon name="sliders" size={14} />
                    <span>Settings</span>
                    <span className="fx-mobile-settings-summary">{summaryText}</span>
                </span>
                <span className={`fx-select-chevron ${mobileOpen ? 'rotated' : ''}`}>
                    <Icon name="chevronDown" size={14} />
                </span>
            </button>

            <div className={`fx-config-body ${mobileOpen ? 'open' : ''}`}>
                <div
                    className="fx-seg"
                    role="tablist"
                    aria-label="Extraction mode"
                    style={{ '--seg-index': extractionMode === 'turbo' ? 0 : 1 } as React.CSSProperties}
                >
                    <div className="fx-seg-indicator" />
                    <button
                        type="button"
                        role="tab"
                        aria-selected={extractionMode === 'turbo'}
                        className={`fx-seg-btn ${extractionMode === 'turbo' ? 'active' : ''}`}
                        onClick={() => setExtractionMode('turbo')}
                        disabled={isBusy}
                    >
                        Turbo
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={extractionMode === 'sequential'}
                        className={`fx-seg-btn ${extractionMode === 'sequential' ? 'active' : ''}`}
                        onClick={() => setExtractionMode('sequential')}
                        disabled={isBusy}
                    >
                        Sequential
                    </button>
                </div>

                <div className="fx-group">
                    <div className="fx-group-title">Outputs</div>
                    <div className="fx-group-card">
                        <label className={`fx-switch ${extractAudio ? 'on' : ''} ${isBusy ? 'disabled' : ''}`}>
                            <input
                                type="checkbox"
                                checked={extractAudio}
                                onChange={e => setExtractAudio(e.target.checked)}
                                disabled={isBusy}
                            />
                            <span className="fx-row-label">
                                <span className="fx-row-label-icon"><Icon name="audio" size={14} /></span>
                                Audio track
                            </span>
                            <span className="fx-switch-track"><span className="fx-switch-thumb" /></span>
                        </label>
                        <label className={`fx-switch ${buildManifest && extractAudio ? 'on' : ''} ${isBusy || !extractAudio ? 'disabled' : ''}`}>
                            <input
                                type="checkbox"
                                checked={buildManifest}
                                onChange={e => setBuildManifest(e.target.checked)}
                                disabled={isBusy || !extractAudio}
                            />
                            <span className="fx-row-label">
                                <span className="fx-row-label-icon"><Icon name="manifest" size={14} /></span>
                                Audio manifest
                            </span>
                            <span className="fx-switch-track"><span className="fx-switch-thumb" /></span>
                        </label>
                        <label className={`fx-switch ${extractSlides ? 'on' : ''} ${isBusy ? 'disabled' : ''}`}>
                            <input
                                type="checkbox"
                                checked={extractSlides}
                                onChange={e => setExtractSlides(e.target.checked)}
                                disabled={isBusy}
                            />
                            <span className="fx-row-label">
                                <span className="fx-row-label-icon"><Icon name="slides" size={14} /></span>
                                Slides
                            </span>
                            <span className="fx-switch-track"><span className="fx-switch-thumb" /></span>
                        </label>
                    </div>
                </div>

                <div className={`fx-group ${!extractSlides ? 'fx-group-muted' : ''}`}>
                    <div className="fx-group-title">Detection</div>
                    <div className="fx-group-card">
                        {extractionMode === 'sequential' && (
                            <div className="fx-row-stack">
                                <div className="fx-row-head">
                                    <span className="fx-row-label">Sample Rate</span>
                                    <span className="fx-row-meta">{config.sampleFps} fps</span>
                                </div>
                                <input
                                    className="fx-range"
                                    type="range" min="0.2" max="10" step="0.2"
                                    value={config.sampleFps}
                                    style={rangeFill(config.sampleFps, 0.2, 10)}
                                    onChange={e => setConfig(prev => ({ ...prev, sampleFps: Number(e.target.value) }))}
                                    disabled={slidesDisabled}
                                    aria-label="Sample rate in frames per second"
                                />
                            </div>
                        )}
                        <div className="fx-row-stack">
                            <div className="fx-row-head">
                                <span className="fx-row-label">Sensitivity</span>
                                <span className="fx-row-meta">{config.sensitivity}</span>
                            </div>
                            <input
                                className="fx-range"
                                type="range" min="1" max="100" step="1"
                                value={config.sensitivity}
                                style={rangeFill(config.sensitivity, 1, 100)}
                                onChange={e => setConfig(prev => ({ ...prev, sensitivity: Number(e.target.value) }))}
                                disabled={slidesDisabled}
                                aria-label="Slide change sensitivity"
                            />
                        </div>
                        <div className="fx-row-stack">
                            <div className="fx-row-head">
                                <span className="fx-row-label">Min Slide Duration</span>
                                <span className="fx-row-meta">{config.minSlideDuration}s</span>
                            </div>
                            <input
                                className="fx-range"
                                type="range" min="1" max="30" step="1"
                                value={config.minSlideDuration}
                                style={rangeFill(config.minSlideDuration, 1, 30)}
                                onChange={e => setConfig(prev => ({ ...prev, minSlideDuration: Number(e.target.value) }))}
                                disabled={slidesDisabled}
                                aria-label="Minimum duration between slides"
                            />
                        </div>
                        <button
                            type="button"
                            className={`fx-action-row ${showMaskEditor ? 'active' : ''}`}
                            onClick={() => setShowMaskEditor(!showMaskEditor)}
                            disabled={!hasFile || slidesDisabled}
                            aria-expanded={showMaskEditor}
                        >
                            <span className="fx-row-label">
                                <span className="fx-row-label-icon"><Icon name="mask" size={14} /></span>
                                Region mask
                            </span>
                            <span className="fx-row-trailing">
                                {maskedCount > 0 ? (
                                    <span className="fx-pill-badge">{maskedCount}/64</span>
                                ) : (
                                    <span className="fx-row-meta">{showMaskEditor ? 'Hide' : 'Edit'}</span>
                                )}
                                <Icon name="chevronRight" size={13} className={`fx-row-chev ${showMaskEditor ? 'open' : ''}`} />
                            </span>
                        </button>
                    </div>
                </div>

                <div className={`fx-group ${!extractSlides ? 'fx-group-muted' : ''}`}>
                    <div className="fx-group-title">Image Output</div>
                    <div className="fx-group-card">
                        <div className="fx-row">
                            <span className="fx-row-label">Format</span>
                            <Select
                                value={config.imageFormat}
                                options={IMAGE_FORMAT_OPTIONS}
                                onChange={(val) => setConfig(prev => ({ ...prev, imageFormat: val }))}
                                disabled={slidesDisabled}
                                ariaLabel="Output image format"
                            />
                        </div>
                        <div className="fx-row">
                            <span className="fx-row-label">Max Width</span>
                            <Select
                                value={config.exportResolution}
                                options={EXPORT_RESOLUTION_OPTIONS}
                                onChange={(val) => setConfig(prev => ({ ...prev, exportResolution: val }))}
                                disabled={slidesDisabled}
                                ariaLabel="Output image max width"
                            />
                        </div>
                        <div className="fx-row-stack">
                            <div className="fx-row-head">
                                <span className="fx-row-label">Quality</span>
                                <span className="fx-row-meta">{Math.round(config.imageQuality * 100)}%</span>
                            </div>
                            <input
                                className="fx-range"
                                type="range" min="0.1" max="1.0" step="0.1"
                                value={config.imageQuality}
                                style={rangeFill(config.imageQuality, 0.1, 1.0)}
                                onChange={e => setConfig(prev => ({ ...prev, imageQuality: Number(e.target.value) }))}
                                disabled={slidesDisabled}
                                aria-label="Encoded slide image quality"
                            />
                        </div>
                    </div>
                </div>
            </div>

            {/* Primary Action Footer — always visible on both desktop and mobile */}
            <div className="fx-sidebar-actions">
                {isExtracting ? (
                    <button type="button" className="fx-btn danger full" onClick={stopExtraction}>
                        <Icon name="stop" size={12} />
                        Stop Extraction
                    </button>
                ) : isComplete ? (
                    <div className="fx-action-pair">
                        <button
                            type="button"
                            className="fx-btn primary"
                            onClick={startExtraction}
                            disabled={!canStart}
                        >
                            <Icon name="play" size={13} />
                            Re-run
                        </button>
                        <button type="button" className="fx-btn" onClick={resetApp}>
                            <Icon name="refresh" size={14} />
                            New Video
                        </button>
                    </div>
                ) : (
                    <button
                        type="button"
                        className="fx-btn primary"
                        onClick={startExtraction}
                        disabled={!canStart}
                    >
                        <Icon name="play" size={13} />
                        {isIngesting ? 'Preparing video...' : 'Start Extraction'}
                    </button>
                )}
                {hasFile && noOutputSelected && !isBusy && (
                    <p className="fx-helper-hint">Enable Audio track or Slides to extract.</p>
                )}
            </div>
        </div>
    );
});

export default ConfigPanel;
