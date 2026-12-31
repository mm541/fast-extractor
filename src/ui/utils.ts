/**
 * Utility functions shared across App UI components.
 */

/** Convert milliseconds to HH:MM:SS */
export function formatMs(ms: number): string {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** Format byte sizes cleanly for UI metadata */
export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let value = bytes;
    let idx = 0;
    while (value >= 1024 && idx < units.length - 1) {
        value /= 1024;
        idx++;
    }
    return `${value >= 100 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

/** Count set bits in a 64-bit mask */
export function countMaskBits(mask: bigint): number {
    let count = 0;
    let m = mask;
    while (m > 0n) {
        count += Number(m & 1n);
        m >>= 1n;
    }
    return count;
}

/** Check if a dropped/selected File is likely a video (handles containers like .mkv with empty MIME) */
const VIDEO_EXT_RE = /\.(mp4|m4v|mkv|webm|mov|avi|ts|mts|m2ts|flv|wmv|ogv|3gp)$/i;
export function isLikelyVideoFile(file: File): boolean {
    return file.type.startsWith('video/') || VIDEO_EXT_RE.test(file.name);
}

interface OpfsDirectoryWithEntries extends FileSystemDirectoryHandle {
    entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
}

/** Clean up OPFS .app_artifacts directory */
export async function cleanupAppStorage(): Promise<void> {
    if (!navigator.storage?.getDirectory) return;
    try {
        const opfsRoot = await navigator.storage.getDirectory();
        let artifactsDir: FileSystemDirectoryHandle;
        try {
            artifactsDir = await opfsRoot.getDirectoryHandle('.app_artifacts');
        } catch {
            return; // folder doesn't exist — nothing to clean
        }
        const entries: string[] = [];
        for await (const [name] of (artifactsDir as OpfsDirectoryWithEntries).entries()) {
            entries.push(name);
        }
        await Promise.all(entries.map(async (name) => {
            try {
                if (navigator.locks) {
                    await navigator.locks.request(
                        `app_${name}`,
                        { ifAvailable: true },
                        async (lock) => {
                            if (lock) await artifactsDir.removeEntry(name, { recursive: true });
                        }
                    );
                } else {
                    await artifactsDir.removeEntry(name, { recursive: true });
                }
            } catch {
                // Ignore locked or already-removed entries
            }
        }));
    } catch (e) {
        console.warn('[App] cleanupAppStorage failed:', e);
    }
}
