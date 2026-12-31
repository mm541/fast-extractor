import React, { useMemo, useState } from 'react';
import type { AudioManifest } from '../../engine/types';
import { formatBytes, formatMs } from '../utils';
import { Icon } from './Icons';

interface AudioManifestPanelProps {
    manifest: AudioManifest;
}

const PREVIEW_INDEX_LIMIT = 120;

const AudioManifestPanel: React.FC<AudioManifestPanelProps> = React.memo(({ manifest }) => {
    const [open, setOpen] = useState(false);
    const [copied, setCopied] = useState(false);

    // Only stringify when the panel is actually expanded, and truncate massive byte_index arrays in the DOM
    const previewJson = useMemo(() => {
        if (!open) return '';
        const count = manifest.byte_index?.length ?? 0;
        if (count <= PREVIEW_INDEX_LIMIT) {
            return JSON.stringify(manifest, null, 2);
        }
        const trimmed = {
            ...manifest,
            byte_index: [
                ...manifest.byte_index.slice(0, PREVIEW_INDEX_LIMIT),
                `... (${count - PREVIEW_INDEX_LIMIT} more entries — copy or download for full JSON)`,
            ],
        };
        return JSON.stringify(trimmed, null, 2);
    }, [manifest, open]);

    const handleCopy = async (e: React.MouseEvent) => {
        e.stopPropagation();
        try {
            await navigator.clipboard.writeText(JSON.stringify(manifest, null, 2));
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1800);
        } catch {
            // Clipboard unavailable
        }
    };

    const handleDownload = (e: React.MouseEvent) => {
        e.stopPropagation();
        const blob = new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'manifest.json';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    };

    const summaryParts = [
        manifest.codec?.toUpperCase(),
        manifest.sample_rate ? `${(manifest.sample_rate / 1000).toFixed(1).replace(/\.0$/, '')} kHz` : null,
        manifest.channels ? `${manifest.channels} ch` : null,
        manifest.duration_sec ? formatMs(manifest.duration_sec * 1000) : null,
        manifest.total_bytes ? formatBytes(manifest.total_bytes) : null,
        manifest.byte_index ? `${manifest.byte_index.length.toLocaleString()} pts` : null,
    ].filter(Boolean).join(' · ');

    return (
        <section className="fx-manifest" aria-label="Audio manifest">
            <div className="fx-manifest-head">
                <button
                    type="button"
                    className="fx-manifest-toggle"
                    onClick={() => setOpen(prev => !prev)}
                    aria-expanded={open}
                >
                    <Icon name="chevronRight" size={14} className={`fx-row-chev ${open ? 'open' : ''}`} />
                    <span className="fx-manifest-title">Audio manifest</span>
                    {summaryParts && <span className="fx-manifest-meta">{summaryParts}</span>}
                </button>
                <div className="fx-manifest-actions">
                    <button type="button" className="fx-btn sm" onClick={handleCopy}>
                        <Icon name={copied ? 'check' : 'copy'} size={13} />
                        {copied ? 'Copied' : 'Copy'}
                    </button>
                    <button type="button" className="fx-btn sm" onClick={handleDownload}>
                        <Icon name="download" size={13} />
                        JSON
                    </button>
                </div>
            </div>
            {open && <pre className="fx-manifest-pre">{previewJson}</pre>}
        </section>
    );
});

export default AudioManifestPanel;
