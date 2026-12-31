import React from 'react';
import type { GalleryDensity, SlideIndexEntry } from '../types';
import { formatMs } from '../utils';

interface SlideCardProps {
    slide: SlideIndexEntry;
    index: number;
    onSelect: (index: number) => void;
}

const SlideCard: React.FC<SlideCardProps> = React.memo(({ slide, index, onSelect }) => {
    const timeLabel = formatMs(Math.floor(slide.startMs / 1000) * 1000);
    return (
        <button
            type="button"
            className="fx-slide-card"
            onClick={() => onSelect(index)}
            aria-label={`Open slide ${index + 1} at ${timeLabel}`}
        >
            <img
                src={slide.url}
                alt={`Slide ${index + 1}`}
                loading="lazy"
                decoding="async"
            />
            <span className="fx-slide-index">#{index + 1}</span>
            <span className="fx-slide-time">{timeLabel}</span>
        </button>
    );
});

interface SlideGalleryProps {
    slides: SlideIndexEntry[];
    density: GalleryDensity;
    onDensityChange: (density: GalleryDensity) => void;
    onSlideClick: (index: number) => void;
}

const DENSITIES: { value: GalleryDensity; label: string; title: string }[] = [
    { value: 'compact', label: 'S', title: 'Compact thumbnails' },
    { value: 'comfortable', label: 'M', title: 'Medium thumbnails' },
    { value: 'large', label: 'L', title: 'Large thumbnails' },
];

const SlideGallery: React.FC<SlideGalleryProps> = React.memo(({
    slides,
    density,
    onDensityChange,
    onSlideClick,
}) => {
    return (
        <section className="fx-gallery-section" aria-label="Extracted slides">
            <div className="fx-gallery-head">
                <div className="fx-group-title">Slides ({slides.length})</div>
                <div className="fx-density-group" role="group" aria-label="Thumbnail size">
                    {DENSITIES.map(d => (
                        <button
                            key={d.value}
                            type="button"
                            title={d.title}
                            aria-pressed={density === d.value}
                            className={`fx-density-btn ${density === d.value ? 'active' : ''}`}
                            onClick={() => onDensityChange(d.value)}
                        >
                            {d.label}
                        </button>
                    ))}
                </div>
            </div>
            <div className={`fx-gallery-grid density-${density}`}>
                {slides.map((slide, i) => (
                    <SlideCard
                        key={slide.id}
                        slide={slide}
                        index={i}
                        onSelect={onSlideClick}
                    />
                ))}
            </div>
        </section>
    );
});

export default SlideGallery;
