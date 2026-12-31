import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icons';

export interface SelectOption<T extends string | number> {
    value: T;
    label: string;
}

interface SelectProps<T extends string | number> {
    value: T;
    options: readonly SelectOption<T>[];
    onChange: (value: T) => void;
    disabled?: boolean;
    ariaLabel: string;
}

interface MenuPosition {
    top?: number;
    bottom?: number;
    left: number;
    minWidth: number;
    maxHeight: number;
    flipUp: boolean;
}

export function Select<T extends string | number>({
    value,
    options,
    onChange,
    disabled = false,
    ariaLabel,
}: SelectProps<T>) {
    const [isOpen, setIsOpen] = useState(false);
    const [activeIndex, setActiveIndex] = useState(0);
    const [menuPos, setMenuPos] = useState<MenuPosition | null>(null);
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const menuRef = useRef<HTMLUListElement | null>(null);
    const listboxId = useId();

    const open = isOpen && !disabled;
    const selectedIndex = Math.max(0, options.findIndex(opt => opt.value === value));
    const selectedOption = options[selectedIndex];

    const computeMenuPosition = (): MenuPosition | null => {
        const trigger = triggerRef.current;
        if (!trigger) return null;
        const rect = trigger.getBoundingClientRect();
        const estHeight = options.length * 34 + 12;
        const spaceBelow = window.innerHeight - rect.bottom - 12;
        const spaceAbove = rect.top - 12;
        const flipUp = spaceBelow < estHeight && spaceAbove > spaceBelow;
        const minWidth = Math.max(rect.width, 136);
        const left = Math.min(
            window.innerWidth - minWidth - 8,
            Math.max(8, rect.right - minWidth),
        );
        return {
            top: flipUp ? undefined : rect.bottom + 6,
            bottom: flipUp ? window.innerHeight - rect.top + 6 : undefined,
            left,
            minWidth,
            maxHeight: Math.max(120, Math.min(280, flipUp ? spaceAbove : spaceBelow)),
            flipUp,
        };
    };

    const openMenu = () => {
        if (disabled) return;
        setActiveIndex(selectedIndex);
        setMenuPos(computeMenuPosition());
        setIsOpen(true);
    };

    const closeMenu = (restoreFocus = false) => {
        setIsOpen(false);
        setMenuPos(null);
        if (restoreFocus) {
            triggerRef.current?.focus();
        }
    };

    const selectOption = (opt: SelectOption<T>) => {
        onChange(opt.value);
        closeMenu(true);
    };

    useEffect(() => {
        if (!open) return;
        const updatePosition = () => {
            const trigger = triggerRef.current;
            if (!trigger) return;
            const rect = trigger.getBoundingClientRect();
            const estHeight = options.length * 34 + 12;
            const spaceBelow = window.innerHeight - rect.bottom - 12;
            const spaceAbove = rect.top - 12;
            const flipUp = spaceBelow < estHeight && spaceAbove > spaceBelow;
            const minWidth = Math.max(rect.width, 136);
            const left = Math.min(
                window.innerWidth - minWidth - 8,
                Math.max(8, rect.right - minWidth),
            );
            setMenuPos({
                top: flipUp ? undefined : rect.bottom + 6,
                bottom: flipUp ? window.innerHeight - rect.top + 6 : undefined,
                left,
                minWidth,
                maxHeight: Math.max(120, Math.min(280, flipUp ? spaceAbove : spaceBelow)),
                flipUp,
            });
        };
        const handleScroll = (e: Event) => {
            if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
                return;
            }
            setIsOpen(false);
            setMenuPos(null);
        };
        const handleOutside = (e: PointerEvent) => {
            const target = e.target as Node;
            if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
                return;
            }
            setIsOpen(false);
            setMenuPos(null);
        };
        window.addEventListener('resize', updatePosition);
        window.addEventListener('scroll', handleScroll, true);
        document.addEventListener('pointerdown', handleOutside);
        return () => {
            window.removeEventListener('resize', updatePosition);
            window.removeEventListener('scroll', handleScroll, true);
            document.removeEventListener('pointerdown', handleOutside);
        };
    }, [open, options.length]);

    const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
        if (disabled) return;
        if (!open) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openMenu();
            }
            return;
        }
        switch (e.key) {
            case 'Escape':
                e.preventDefault();
                closeMenu(true);
                break;
            case 'ArrowDown':
                e.preventDefault();
                setActiveIndex(prev => (prev + 1) % options.length);
                break;
            case 'ArrowUp':
                e.preventDefault();
                setActiveIndex(prev => (prev - 1 + options.length) % options.length);
                break;
            case 'Home':
                e.preventDefault();
                setActiveIndex(0);
                break;
            case 'End':
                e.preventDefault();
                setActiveIndex(options.length - 1);
                break;
            case 'Enter':
            case ' ':
                e.preventDefault();
                selectOption(options[activeIndex]);
                break;
            case 'Tab':
                closeMenu();
                break;
        }
    };

    return (
        <>
            <button
                ref={triggerRef}
                type="button"
                className={`fx-select-trigger ${open ? 'open' : ''}`}
                disabled={disabled}
                aria-label={ariaLabel}
                aria-haspopup="listbox"
                aria-expanded={open}
                aria-controls={open ? listboxId : undefined}
                aria-activedescendant={open ? `${listboxId}-opt-${activeIndex}` : undefined}
                onClick={() => (open ? closeMenu() : openMenu())}
                onKeyDown={handleKeyDown}
            >
                <span className="fx-select-value">{selectedOption?.label ?? ''}</span>
                <span className="fx-select-chevron" aria-hidden="true">
                    <Icon name="chevronDown" size={13} />
                </span>
            </button>
            {open && menuPos && createPortal(
                <ul
                    ref={menuRef}
                    id={listboxId}
                    role="listbox"
                    aria-label={ariaLabel}
                    className={`fx-select-menu ${menuPos.flipUp ? 'flip-up' : ''}`}
                    style={{
                        top: menuPos.top,
                        bottom: menuPos.bottom,
                        left: menuPos.left,
                        minWidth: menuPos.minWidth,
                        maxHeight: menuPos.maxHeight,
                    }}
                >
                    {options.map((opt, idx) => {
                        const isSelected = opt.value === value;
                        const isActive = idx === activeIndex;
                        return (
                            <li
                                key={String(opt.value)}
                                id={`${listboxId}-opt-${idx}`}
                                role="option"
                                aria-selected={isSelected}
                                className={`fx-select-option ${isSelected ? 'selected' : ''} ${isActive ? 'active' : ''}`}
                                onMouseEnter={() => setActiveIndex(idx)}
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => selectOption(opt)}
                            >
                                <span>{opt.label}</span>
                                {isSelected && (
                                    <span className="fx-select-check" aria-hidden="true">
                                        <Icon name="check" size={13} />
                                    </span>
                                )}
                            </li>
                        );
                    })}
                </ul>,
                document.body,
            )}
        </>
    );
}

export default Select;
