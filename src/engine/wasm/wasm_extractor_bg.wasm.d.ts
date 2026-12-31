/* tslint:disable */
/* eslint-disable */
export const memory: WebAssembly.Memory;
export const commit_baseline: () => void;
export const compare_baseline_current: (a: bigint, b: number) => number;
export const compare_prev_motion: (a: bigint) => number;
export const compare_prev_zl1: (a: bigint) => number;
export const copy_rgba_to_gray: () => void;
export const get_dynamic_mask: () => bigint;
export const get_last_prev_rel_unmasked: () => number;
export const get_rgba_buffer_ptr: () => number;
export const init_arena: () => void;
export const shift_current_to_prev: () => void;
export const update_motion_mask: (a: bigint) => void;
export const __wbindgen_externrefs: WebAssembly.Table;
export const __wbindgen_start: () => void;
