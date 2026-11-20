import React, { useState } from 'react';
import GridMaskPicker from '../GridMaskPicker';
import type { ExtractionConfig, SlideIndexEntry } from '../types';

interface ConfigPanelProps {
    file: File | null;
    config: ExtractionConfig;
    setConfig: (config: ExtractionConfig) => void;
    extractionMode: 'turbo' | 'sequential';
    setExtractionMode: (mode: 'turbo' | 'sequential') => void;
    extractAudio: boolean;
    setExtractAudio: (v: boolean) => void;
    extractSlides: boolean;
    setExtractSlides: (v: boolean) => void;
    buildManifest: boolean;
    setBuildManifest: (v: boolean) => void;
    ignoreMask: bigint;
    setIgnoreMask: (v: bigint) => void;
    isExtracting: boolean;
    isIngesting: boolean;
    slides: SlideIndexEntry[];
    audioUrl: string | null;
    startExtraction: () => void;
    resetApp: () => void;
}

const ConfigPanel: React.FC<ConfigPanelProps> = ({
    file,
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
    setIgnoreMask,
    isExtracting,
    isIngesting,
    slides,
    audioUrl,
    startExtraction,
    resetApp,
}) => {
    const [showMaskEditor, setShowMaskEditor] = useState(false);

    if (!file || isIngesting) {
        if (!file && !isIngesting) {
            return (
                <p style={{ marginTop: '20px', color: 'var(--text-secondary)', textAlign: 'center', fontSize: '0.9rem' }}>
                    Settings will appear after you select a file.
                </p>
            );
        }
        return null;
    }

    return (
        <>
            <p className="hint">Tip: Use <b>"Turbo"</b> mode for 10x faster sampling of long videos.</p>
        
            <div className="mode-toggle">
                <button 
                    className={`mode-btn ${extractionMode === 'sequential' ? 'active' : ''}`}
                    onClick={() => setExtractionMode('sequential')}
                    disabled={isExtracting}
                >
                    🎯 Sequential
                </button>
                <button 
                    className={`mode-btn ${extractionMode === 'turbo' ? 'active' : ''}`}
                    onClick={() => setExtractionMode('turbo')}
                    disabled={isExtracting}
                >
                    🚀 Turbo
                </button>
            </div>

            <div className="extract-toggles">
                <label className={`extract-toggle-btn ${extractAudio ? 'active' : ''}`}>
                    <input
                        type="checkbox"
                        checked={extractAudio}
                        onChange={e => setExtractAudio(e.target.checked)}
                        disabled={isExtracting}
                    />
                    🎧 Extract Audio
                </label>
                <label className={`extract-toggle-btn ${buildManifest ? 'active' : ''}`}>
                    <input
                        type="checkbox"
                        checked={buildManifest}
                        onChange={e => setBuildManifest(e.target.checked)}
                        disabled={isExtracting || !extractAudio}
                    />
                    📄 Build Manifest
                </label>
                <label className={`extract-toggle-btn ${extractSlides ? 'active' : ''}`}>
                    <input
                        type="checkbox"
                        checked={extractSlides}
                        onChange={e => setExtractSlides(e.target.checked)}
                        disabled={isExtracting}
                    />
                    🖼️ Extract Slides
                </label>
            </div>

            {/* Mask Editor Toggle + Picker */}
            {file && (
                <div style={{ marginTop: '12px' }}>
                    <button
                        className={`mode-btn ${showMaskEditor ? 'active' : ''}`}
                        onClick={() => setShowMaskEditor(!showMaskEditor)}
                        disabled={isExtracting}
                        style={{ width: '100%', fontSize: '13px' }}
                    >
                        🎭 {showMaskEditor ? 'Hide' : 'Show'} Region Mask {ignoreMask > 0n ? '(Active)' : ''}
                    </button>
                    {showMaskEditor && (
                        <div style={{ marginTop: '10px', display: 'flex', justifyContent: 'center', boxSizing: 'border-box', width: '100%', padding: '0 8px' }}>
                            <GridMaskPicker
                                file={file}
                                mask={ignoreMask}
                                onMaskChange={setIgnoreMask}
                                disabled={isExtracting}
                            />
                        </div>
                    )}
                </div>
            )}

            <div className="settings-grid">
                {extractionMode === 'sequential' && (
                    <div className="setting-item">
                        <label>Accurate FPS: <strong>{config.sampleFps}</strong></label>
                        <input 
                            type="range" min="0.2" max="10" step="0.2" 
                            value={config.sampleFps} onChange={e => setConfig({...config, sampleFps: Number(e.target.value)})} 
                            disabled={isExtracting}
                            aria-label="Frames per second to sample in accurate mode"
                        />
                    </div>
                )}
                <div className="setting-item">
                    <label>Sensitivity: <strong>{config.sensitivity}</strong></label>
                    <input 
                        type="range" min="1" max="100" step="1" 
                        value={config.sensitivity} onChange={e => setConfig({...config, sensitivity: Number(e.target.value)})} 
                        disabled={isExtracting}
                        aria-label="Slide change sensitivity (higher catches smaller edits)"
                    />
                </div>
                <div className="setting-item">
                    <label>Min Slide Duration: <strong>{config.minSlideDuration}s</strong></label>
                    <input 
                        type="range" min="1" max="30" step="1" 
                        value={config.minSlideDuration} onChange={e => setConfig({...config, minSlideDuration: Number(e.target.value)})} 
                        disabled={isExtracting}
                        aria-label="Minimum duration between slides"
                    />
                </div>

                <div className="setting-item">
                    <label>Image Quality: <strong>{Math.round(config.imageQuality! * 100)}%</strong></label>
                    <input 
                        type="range" min="0.1" max="1.0" step="0.1" 
                        value={config.imageQuality} onChange={e => setConfig({...config, imageQuality: Number(e.target.value)})} 
                        disabled={isExtracting}
                        aria-label="Extracted slide WebP quality"
                    />
                </div>
                <div className="setting-item">
                    <label>Format: <strong>{config.imageFormat === 'jpeg' ? 'JPEG' : 'WebP'}</strong></label>
                    <select
                        value={config.imageFormat}
                        onChange={e => setConfig({...config, imageFormat: e.target.value as 'webp' | 'jpeg'})}
                        disabled={isExtracting}
                        aria-label="Output image format"
                    >
                        <option value="webp">WebP (smaller)</option>
                        <option value="jpeg">JPEG (faster)</option>
                    </select>
                </div>
                <div className="setting-item">
                    <label>Export Res: <strong>{config.exportResolution === 0 ? 'Original' : config.exportResolution + 'px'}</strong></label>
                    <select 
                        value={config.exportResolution} 
                        onChange={e => setConfig({...config, exportResolution: Number(e.target.value)})} 
                        disabled={isExtracting}
                        aria-label="Output image max width"
                    >
                        <option value={424}>Low (424px)</option>
                        <option value={854}>Medium (854px)</option>
                        <option value={1280}>HD (1280px)</option>
                        <option value={1920}>Full HD (1920px)</option>
                        <option value={0}>Original Size</option>
                    </select>
                </div>
                <div className="setting-item" style={{ gridColumn: '1 / -1' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '12px', cursor: 'pointer', background: 'rgba(255,255,255,0.03)', padding: '16px', borderRadius: '12px', border: '1px solid rgba(255,255,255,0.1)' }}>
                        <input 
                            type="checkbox" 
                            checked={config.useDeferredEmit} 
                            onChange={e => setConfig({...config, useDeferredEmit: e.target.checked})}
                            disabled={isExtracting}
                            style={{ width: '20px', height: '20px', accentColor: 'var(--accent)' }}
                        />
                        <div>
                            <strong style={{ color: 'var(--accent)', display: 'block', fontSize: '1rem', marginBottom: '4px' }}>Transition Filter (Deferred Emit)</strong>
                            <span style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>Waits for slides to stop moving before emitting to prevent blurry mid-transition frames (Sequential mode).</span>
                        </div>
                    </label>
                </div>
            </div>
            
            <div className="action-row" style={{ marginTop: '20px' }}>
                {(!isExtracting && (slides.length > 0 || audioUrl)) ? (
                    <button 
                        className="btn-extract"
                        onClick={resetApp}
                        style={{ backgroundColor: '#2b2b2b', color: '#fff', border: '1px solid #444' }}
                    >
                        🔄 Extract Another Video
                    </button>
                ) : (
                    <button 
                        className={`btn-extract ${isExtracting ? 'extracting' : ''}`}
                        onClick={startExtraction}
                        disabled={isExtracting}
                    >
                        {isExtracting ? 'Processing...' : '▶ Start Extraction'}
                    </button>
                )}
            </div>
        </>
    );
};

export default ConfigPanel;
