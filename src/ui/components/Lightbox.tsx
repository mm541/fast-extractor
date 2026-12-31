import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { SlideIndexEntry } from '../types';
import { formatMs } from '../utils';
import { Icon } from './Icons';

interface LightboxProps {
    slides: SlideIndexEntry[];
    lightboxIndex: number;
    imageFormat: 'webp' | 'jpeg';
    onChangeIndex: (index: number) => void;
    onClose: () => void;
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 5;

const Lightbox: React.FC<LightboxProps> = ({
    slides,
    lightboxIndex,
    imageFormat,
    onChangeIndex,
    onClose,
}) => {
    const [zoom, setZoom] = useState(1);
    const [pan, setPan] = useState({ x: 0, y: 0 });
    const [isPanning, setIsPanning] = useState(false);

    const contentRef = useRef<HTMLDivElement | null>(null);
    const closeBtnRef = useRef<HTMLButtonElement | null>(null);
    const dragRef = useRef<{
        pointerId: number;
        startX: number;
        startY: number;
        originX: number;
        originY: number;
    } | null>(null);

    const slide = slides[lightboxIndex];

    const goTo = useCallback((nextIndex: number) => {
        const clamped = Math.max(0, Math.min(slides.length - 1, nextIndex));
        if (clamped !== lightboxIndex) {
            setZoom(1);
            setPan({ x: 0, y: 0 });
            onChangeIndex(clamped);
        }
    }, [lightboxIndex, onChangeIndex, slides.length]);

    const applyZoom = useCallback((updater: (prev: number) => number) => {
        setZoom(prev => {
            const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, updater(prev)));
            if (next <= 1.01) {
                setPan({ x: 0, y: 0 });
                return 1;
            }
            return next;
        });
    }, []);

    const resetZoom = useCallback(() => {
        setZoom(1);
        setPan({ x: 0, y: 0 });
    }, []);

    // Lock body scroll & focus close button on mount
    useEffect(() => {
        const prevOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        closeBtnRef.current?.focus();
        return () => {
            document.body.style.overflow = prevOverflow;
        };
    }, []);

    // Keyboard navigation and zoom shortcuts
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                onClose();
            } else if (e.key === 'ArrowRight') {
                goTo(lightboxIndex + 1);
            } else if (e.key === 'ArrowLeft') {
                goTo(lightboxIndex - 1);
            } else if (e.key === 'Home') {
                goTo(0);
            } else if (e.key === 'End') {
                goTo(slides.length - 1);
            } else if (e.key === '+' || e.key === '=') {
                e.preventDefault();
                applyZoom(prev => prev + 0.5);
            } else if (e.key === '-') {
                e.preventDefault();
                applyZoom(prev => prev - 0.5);
            } else if (e.key === '0') {
                e.preventDefault();
                resetZoom();
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [applyZoom, goTo, lightboxIndex, onClose, resetZoom, slides.length]);

    // Non-passive wheel zoom listener (prevents passive-listener console warnings)
    useEffect(() => {
        const el = contentRef.current;
        if (!el) return;
        const onWheel = (e: WheelEvent) => {
            e.preventDefault();
            const factor = Math.exp(-e.deltaY * 0.002);
            applyZoom(prev => prev * factor);
        };
        el.addEventListener('wheel', onWheel, { passive: false });
        return () => el.removeEventListener('wheel', onWheel);
    }, [applyZoom]);

    const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        dragRef.current = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            originX: pan.x,
            originY: pan.y,
        };
        if (zoom > 1) {
            setIsPanning(true);
            e.currentTarget.setPointerCapture(e.pointerId);
        }
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== e.pointerId || zoom <= 1) return;
        const dx = e.clientX - drag.startX;
        const dy = e.clientY - drag.startY;
        const rect = contentRef.current?.getBoundingClientRect();
        const maxX = rect ? (rect.width * (zoom - 1)) / (2 * zoom) : ((zoom - 1) / zoom) * 420;
        const maxY = rect ? (rect.height * (zoom - 1)) / (2 * zoom) : ((zoom - 1) / zoom) * 320;
        setPan({
            x: Math.max(-maxX, Math.min(maxX, drag.originX + dx / zoom)),
            y: Math.max(-maxY, Math.min(maxY, drag.originY + dy / zoom)),
        });
    };

    const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
        const drag = dragRef.current;
        dragRef.current = null;
        setIsPanning(false);
        if (!drag || zoom > 1) return;
        // Swipe navigation on touch / pen at 1x zoom
        if (e.pointerType !== 'mouse') {
            const dx = e.clientX - drag.startX;
            const dy = e.clientY - drag.startY;
            if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.3) {
                goTo(dx < 0 ? lightboxIndex + 1 : lightboxIndex - 1);
            }
        }
    };

    const handleDoubleClick = () => {
        if (zoom > 1) {
            resetZoom();
        } else {
            setZoom(2.2);
            setPan({ x: 0, y: 0 });
        }
    };

    if (!slide) return null;

    const timeLabel = formatMs(Math.floor(slide.startMs / 1000) * 1000);
    const ext = imageFormat === 'webp' ? 'webp' : 'jpg';
    const downloadName = `slide_${String(lightboxIndex + 1).padStart(3, '0')}_${timeLabel.replace(/:/g, '-')}.${ext}`;

    return (
        <div
            className="lightbox-overlay"
            role="dialog"
            aria-modal="true"
            aria-label={`Slide ${lightboxIndex + 1} of ${slides.length}`}
            onClick={onClose}
        >
            <button
                ref={closeBtnRef}
                type="button"
                className="lightbox-close"
                aria-label="Close preview"
                onClick={onClose}
            >
                <Icon name="close" size={18} />
            </button>

            {lightboxIndex > 0 && (
                <button
                    type="button"
                    className="lightbox-nav prev"
                    aria-label="Previous slide"
                    onClick={(e) => { e.stopPropagation(); goTo(lightboxIndex - 1); }}
                >
                    <Icon name="chevronLeft" size={20} />
                </button>
            )}

            {lightboxIndex < slides.length - 1 && (
                <button
                    type="button"
                    className="lightbox-nav next"
                    aria-label="Next slide"
                    onClick={(e) => { e.stopPropagation(); goTo(lightboxIndex + 1); }}
                >
                    <Icon name="chevronRight" size={20} />
                </button>
            )}

            <div
                ref={contentRef}
                className={`lightbox-content ${zoom > 1 ? (isPanning ? 'grabbing' : 'grab') : ''}`}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={handleDoubleClick}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
            >
                <img
                    src={slide.url}
                    className={`lightbox-img ${isPanning ? 'no-transition' : ''}`}
                    style={{ transform: `scale(${zoom}) translate3d(${pan.x}px, ${pan.y}px, 0)` }}
                    draggable={false}
                    alt={`Slide ${lightboxIndex + 1}`}
                />
            </div>

            <div className="lightbox-controls" onClick={(e) => e.stopPropagation()}>
                <span className="lightbox-meta">
                    {lightboxIndex + 1} / {slides.length}
                </span>
                <span className="lightbox-divider" />
                <span className="lightbox-meta">{timeLabel}</span>
                <span className="lightbox-divider" />
                <button
                    type="button"
                    className="lightbox-btn"
                    aria-label="Zoom out"
                    disabled={zoom <= MIN_ZOOM}
                    onClick={() => applyZoom(prev => prev - 0.5)}
                >
                    <Icon name="minus" size={15} />
                </button>
                <button
                    type="button"
                    className="lightbox-zoom-reset"
                    title="Reset zoom (0)"
                    onClick={resetZoom}
                >
                    {Math.round(zoom * 100)}%
                </button>
                <button
                    type="button"
                    className="lightbox-btn"
                    aria-label="Zoom in"
                    disabled={zoom >= MAX_ZOOM}
                    onClick={() => applyZoom(prev => prev + 0.5)}
                >
                    <Icon name="plus" size={15} />
                </button>
                <span className="lightbox-divider" />
                <a
                    href={slide.url}
                    download={downloadName}
                    className="lightbox-btn"
                    aria-label="Download this slide"
                    title="Download slide"
                >
                    <Icon name="download" size={15} />
                </a>
            </div>
        </div>
    );
};

export default Lightbox;
