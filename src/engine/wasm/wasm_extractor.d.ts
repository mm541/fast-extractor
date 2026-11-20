/* tslint:disable */
/* eslint-disable */

/**
 * Commit current grayscale frame as the new baseline (raw_b → raw_a).
 */
export function commit_baseline(): void;

/**
 * Structural dissimilarity between Baseline (raw_a) and Current (raw_b) in [0.0, 1.0].
 */
export function compare_baseline_current(mask: bigint): number;

/**
 * Structural dissimilarity between Previous (raw_prev) and Current (raw_b) in [0.0, 1.0].
 */
export function compare_prev_current(mask: bigint): number;

/**
 * Convert RGBA staging buffer into grayscale in current buffer (raw_b).
 */
export function copy_rgba_to_gray(): void;

export function get_rgba_buffer_ptr(): number;

export function init_arena(): void;

/**
 * Rotate current grayscale frame into previous buffer (raw_b → raw_prev).
 */
export function shift_current_to_prev(): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly commit_baseline: () => void;
    readonly compare_baseline_current: (a: bigint) => number;
    readonly compare_prev_current: (a: bigint) => number;
    readonly copy_rgba_to_gray: () => void;
    readonly get_rgba_buffer_ptr: () => number;
    readonly init_arena: () => void;
    readonly shift_current_to_prev: () => void;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
