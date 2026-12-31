/* tslint:disable */
/* eslint-disable */

/**
 * Commit current grayscale frame (and cached edge map) as the new baseline.
 */
export function commit_baseline(): void;

/**
 * Compare Baseline (raw_a) vs Current (raw_b) in [0.0, 1.0].
 * When `use_auto_mask` is true, excludes both `user_mask` and cells flagged as
 * dynamic motion; when false (dead-still Turbo frame), excludes only `user_mask`
 * so a stale mask from a prior transition never hides a finished slide.
 */
export function compare_baseline_current(user_mask: bigint, use_auto_mask: boolean): number;

/**
 * Compute Previous→Current dilated-edge motion stats ONCE (side-effect-free on
 * `edge_a` and `cell_activity`). Caches `prev_diffs` for `update_motion_mask`
 * and stores the unmasked relative-edge ratio for `get_last_prev_rel_unmasked`.
 * Returns the masked relative unmatched edge ratio in [0.0, 1.0].
 */
export function compare_prev_motion(user_mask: bigint): number;

/**
 * Brightness-invariant zero-mean L1 motion score between Previous and Current in [0.0, 1.0].
 * Subsamples unmasked 8×8 cells to detect camera pans, zooms, fades, and transitions
 * without being fooled by global exposure shifts or masked regions.
 */
export function compare_prev_zl1(user_mask: bigint): number;

/**
 * Convert RGBA staging buffer into grayscale in current buffer (raw_b).
 */
export function copy_rgba_to_gray(): void;

/**
 * Returns the 64-bit mask of cells currently auto-masked as dynamic motion (debug/telemetry).
 */
export function get_dynamic_mask(): bigint;

/**
 * Returns the unmasked Previous→Current relative unmatched edge ratio cached
 * by the most recent `compare_prev_motion` call (used for Turbo hard-cut bypass).
 */
export function get_last_prev_rel_unmasked(): number;

export function get_rgba_buffer_ptr(): number;

export function init_arena(): void;

/**
 * Rotate current frame (and cached edge map) into previous buffer (raw_b → raw_prev).
 */
export function shift_current_to_prev(): void;

/**
 * Update the per-cell auto-motion activity map from Previous→Current diffs.
 * Reuses cached `prev_diffs` when `compare_prev_motion` was already called this frame.
 * Call AFTER `compare_baseline_current` so newly arrived changes aren't masked on arrival.
 */
export function update_motion_mask(user_mask: bigint): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly commit_baseline: () => void;
    readonly compare_baseline_current: (a: bigint, b: number) => number;
    readonly compare_prev_motion: (a: bigint) => number;
    readonly compare_prev_zl1: (a: bigint) => number;
    readonly copy_rgba_to_gray: () => void;
    readonly get_dynamic_mask: () => bigint;
    readonly get_last_prev_rel_unmasked: () => number;
    readonly get_rgba_buffer_ptr: () => number;
    readonly init_arena: () => void;
    readonly shift_current_to_prev: () => void;
    readonly update_motion_mask: (a: bigint) => void;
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
