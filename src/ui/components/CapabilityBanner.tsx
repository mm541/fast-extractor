import React from 'react';
import type { DeviceCapabilities } from '../types';

interface CapabilityBannerProps {
    capabilities: DeviceCapabilities;
}

const CapabilityBanner: React.FC<CapabilityBannerProps> = React.memo(({ capabilities }) => {
    return (
        <div className="fx-cap-inline" aria-label="Browser capabilities">
            <span
                className="fx-cap-item"
                title={capabilities.webCodecs ? 'WebCodecs VideoDecoder available' : 'WebCodecs unavailable'}
            >
                <span className={`fx-cap-dot ${capabilities.webCodecs ? 'ok' : 'err'}`} />
                WebCodecs
            </span>
            <span
                className="fx-cap-item"
                title={capabilities.opfs ? 'Origin Private File System available' : 'OPFS unavailable'}
            >
                <span className={`fx-cap-dot ${capabilities.opfs ? 'ok' : 'err'}`} />
                OPFS
            </span>
            <span
                className="fx-cap-item"
                title={capabilities.offscreenCanvas ? 'Worker OffscreenCanvas available' : 'OffscreenCanvas unavailable'}
            >
                <span className={`fx-cap-dot ${capabilities.offscreenCanvas ? 'ok' : 'warn'}`} />
                OffscreenCanvas
            </span>
            {capabilities.deviceMemoryGb && (
                <span className="fx-cap-item" title="Reported device memory">
                    {capabilities.deviceMemoryGb} GB
                </span>
            )}
        </div>
    );
});

export default CapabilityBanner;
