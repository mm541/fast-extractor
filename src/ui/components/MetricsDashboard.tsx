import React from 'react';
import type { ExtractionMetrics } from '../../engine/types';

interface MetricsDashboardProps {
    metrics: ExtractionMetrics;
    extractionMode: 'turbo' | 'sequential';
}

function formatElapsed(seconds: number): string {
    if (seconds < 60) return `${seconds.toFixed(1)}s`;
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    if (mins < 60) return `${mins}m ${String(secs).padStart(2, '0')}s`;
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs}h ${String(remMins).padStart(2, '0')}m`;
}

const MetricsDashboard: React.FC<MetricsDashboardProps> = React.memo(({ metrics, extractionMode }) => {
    const elapsed = (metrics.jobElapsedMs ?? 0) / 1000;
    const decodeSpeed = metrics.totalFrames > 0 && elapsed > 0
        ? (metrics.totalFrames / elapsed).toFixed(1)
        : '0.0';

    return (
        <section className="fx-group" aria-label="Extraction metrics">
            <div className="fx-group-title">Metrics</div>
            <div className="fx-metrics">
                <div className="fx-metric-card">
                    <span className="fx-metric-label">Elapsed</span>
                    <span className="fx-metric-value">{formatElapsed(elapsed)}</span>
                </div>
                <div className="fx-metric-card">
                    <span className="fx-metric-label">Speed</span>
                    <span className="fx-metric-value">
                        {decodeSpeed} {extractionMode === 'turbo' ? 'kf/s' : 'fps'}
                    </span>
                </div>
                <div className="fx-metric-card">
                    <span className="fx-metric-label">Est. RAM</span>
                    <span className="fx-metric-value">
                        {metrics.peakRamMb > 0 ? `${Math.round(metrics.peakRamMb)} MB` : '—'}
                    </span>
                </div>
                <div className="fx-metric-card">
                    <span className="fx-metric-label">Frame Avg</span>
                    <span className="fx-metric-value">
                        {metrics.avgFrameProcessTimeMs > 0 ? `${metrics.avgFrameProcessTimeMs.toFixed(1)} ms` : '—'}
                    </span>
                </div>
                <div className="fx-metric-card">
                    <span className="fx-metric-label">Slides</span>
                    <span className="fx-metric-value">{metrics.totalSlides ?? 0}</span>
                </div>
            </div>
        </section>
    );
});

export default MetricsDashboard;
