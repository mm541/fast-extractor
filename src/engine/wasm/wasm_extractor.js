/* @ts-self-types="./wasm_extractor.d.ts" */

/**
 * Commit current grayscale frame (and cached edge map) as the new baseline.
 */
export function commit_baseline() {
    wasm.commit_baseline();
}

/**
 * Compare Baseline (raw_a) vs Current (raw_b) in [0.0, 1.0].
 * When `use_auto_mask` is true, excludes both `user_mask` and cells flagged as
 * dynamic motion; when false (dead-still Turbo frame), excludes only `user_mask`
 * so a stale mask from a prior transition never hides a finished slide.
 * @param {bigint} user_mask
 * @param {boolean} use_auto_mask
 * @returns {number}
 */
export function compare_baseline_current(user_mask, use_auto_mask) {
    const ret = wasm.compare_baseline_current(user_mask, use_auto_mask);
    return ret;
}

/**
 * Compute Previous→Current dilated-edge motion stats ONCE (side-effect-free on
 * `edge_a` and `cell_activity`). Caches `prev_diffs` for `update_motion_mask`
 * and stores the unmasked relative-edge ratio for `get_last_prev_rel_unmasked`.
 * Returns the masked relative unmatched edge ratio in [0.0, 1.0].
 * @param {bigint} user_mask
 * @returns {number}
 */
export function compare_prev_motion(user_mask) {
    const ret = wasm.compare_prev_motion(user_mask);
    return ret;
}

/**
 * Brightness-invariant zero-mean L1 motion score between Previous and Current in [0.0, 1.0].
 * Subsamples unmasked 8×8 cells to detect camera pans, zooms, fades, and transitions
 * without being fooled by global exposure shifts or masked regions.
 * @param {bigint} user_mask
 * @returns {number}
 */
export function compare_prev_zl1(user_mask) {
    const ret = wasm.compare_prev_zl1(user_mask);
    return ret;
}

/**
 * Convert RGBA staging buffer into grayscale in current buffer (raw_b).
 */
export function copy_rgba_to_gray() {
    wasm.copy_rgba_to_gray();
}

/**
 * Returns the 64-bit mask of cells currently auto-masked as dynamic motion (debug/telemetry).
 * @returns {bigint}
 */
export function get_dynamic_mask() {
    const ret = wasm.get_dynamic_mask();
    return BigInt.asUintN(64, ret);
}

/**
 * Returns the unmasked Previous→Current relative unmatched edge ratio cached
 * by the most recent `compare_prev_motion` call (used for Turbo hard-cut bypass).
 * @returns {number}
 */
export function get_last_prev_rel_unmasked() {
    const ret = wasm.get_last_prev_rel_unmasked();
    return ret;
}

/**
 * @returns {number}
 */
export function get_rgba_buffer_ptr() {
    const ret = wasm.get_rgba_buffer_ptr();
    return ret >>> 0;
}

export function init_arena() {
    wasm.init_arena();
}

/**
 * Rotate current frame (and cached edge map) into previous buffer (raw_b → raw_prev).
 */
export function shift_current_to_prev() {
    wasm.shift_current_to_prev();
}

/**
 * Update the per-cell auto-motion activity map from Previous→Current diffs.
 * Reuses cached `prev_diffs` when `compare_prev_motion` was already called this frame.
 * Call AFTER `compare_baseline_current` so newly arrived changes aren't masked on arrival.
 * @param {bigint} user_mask
 */
export function update_motion_mask(user_mask) {
    wasm.update_motion_mask(user_mask);
}

function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            const offset = table.grow(4);
            table.set(0, undefined);
            table.set(offset + 0, undefined);
            table.set(offset + 1, null);
            table.set(offset + 2, true);
            table.set(offset + 3, false);
        },
    };
    return {
        __proto__: null,
        "./wasm_extractor_bg.js": import0,
    };
}

let wasmModule, wasm;
function __wbg_finalize_init(instance, module) {
    wasm = instance.exports;
    wasmModule = module;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = module.ok && expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;


    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('wasm_extractor_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
