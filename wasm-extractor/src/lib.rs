// ═══════════════════════════════════════════════════════════════════════════
// wasm_extractor — Stage 1 Dilated Sobel Edge-XOR + Auto Motion Mask Engine
// ═══════════════════════════════════════════════════════════════════════════
//
// Redesigned Stage 1 addressing the real failure modes seen in lectures:
//   1. 1px-dilated symmetric Sobel Edge-XOR (3×3 L1-norm):
//      • Immune to H.264/VP9 compression shimmer and global brightness shifts.
//      • Immune to 1px camera shake / subpixel re-encoding edge wobble.
//      • Preserves full signal for real new text, bullets, chalk, and code.
//      • Falls back to luma MAD only when both frames are blank/solid.
//   2. Automatic per-cell dynamic-region masking (64 floats = 256 bytes):
//      • Tracks frame-to-frame motion EMA for each 8×8 grid cell.
//      • Cells that keep moving (unmasked webcam, blinking cursor, animated
//        logo, ticker, pacing speaker) are automatically excluded from the
//        baseline comparison until they hold still for several frames.
//      • Full-screen scene cuts (>= 55% cells jumping at once) immediately
//        reset the activity map so fast slide decks are never masked out.
//   3. Hybrid stillness gate (`compare_prev_zl1` + `compare_prev_motion`):
//      • Zero-mean L1 motion catches camera pans, zooms, fades, and scrolls.
//      • Scale-invariant relative-edge ratio (unmatched / total edges) catches
//        thin-line animations on sparse black/white canvases where mean L1 is blind.
//      • Cached `edge_prev` avoids recomputing Sobel on every frame.
//
// ── MEMORY LAYOUT (384×216, 82,944 px) ───────────────────────────────────
//   raw_a         — 82,944 B  — Baseline (last emitted slide)
//   raw_b         — 82,944 B  — Current frame (T)
//   raw_prev      — 82,944 B  — Previous frame (T - 1)
//   edge_a        — 82,944 B  — Cached baseline edge map
//   edge_b        — 82,944 B  — Cached current edge map
//   edge_prev     — 82,944 B  — Cached previous edge map
//   rgba_buf      — 331,776 B — RGBA staging buffer
//   cell_activity — 256 B     — Per-cell motion EMA (8×8 grid)
//   prev_diffs    — 512 B     — Cached Prev→Curr cell diffs
//   Total: ~810KB static arena. Zero per-frame allocations.
//
// ── SAFETY: UnsafeCell ARENA ─────────────────────────────────────────────
//   WASM runs single-threaded inside the Web Worker with no re-entrancy.
// ═══════════════════════════════════════════════════════════════════════════

use std::cell::UnsafeCell;
use wasm_bindgen::prelude::*;

const ARENA_WIDTH: usize = 384;
const ARENA_HEIGHT: usize = 216;
const ARENA_SIZE: usize = ARENA_WIDTH * ARENA_HEIGHT;
const RGBA_SIZE: usize = ARENA_SIZE * 4;

const GRID_ROWS: usize = 8;
const GRID_COLS: usize = 8;
const NUM_CELLS: usize = GRID_ROWS * GRID_COLS;
const CELL_W: usize = ARENA_WIDTH / GRID_COLS; // 48
const CELL_H: usize = ARENA_HEIGHT / GRID_ROWS; // 27

// L1-norm Sobel edge threshold (|Gx| + |Gy|) >> 2.
const EDGE_THRESHOLD: i16 = 24;

// Blank / solid-color fallback (e.g. pure white slide → pure black divider).
const BLANK_EDGE_FLOOR: u32 = 8;
const BLANK_LUMA_DIFF_FLOOR: f64 = 20.0;

// Cell change floors (fraction of cell pixels with 1px-dilated unmatched edges).
const CELL_DIFF_FLOOR: f64 = 0.03;
const CELL_MOTION_FLOOR: f64 = 0.03;

// Automatic motion masking EMA parameters.
// • Growth: moving cell rises quickly (0 → 0.51 in 2 frames, → 0.97 in 10).
// • Decay:  brief 1-frame speaker pause stays masked (0.97 → 0.68 > 0.35),
//           then unmasks after 4 consecutive static frames (0.97 → 0.23 < 0.35)
//           so finished writing/code is captured once it settles.
// • Reset:  when >= 55% of unmasked cells jump simultaneously from Prev → Curr,
//           treat as a hard scene/slide cut and reset activity immediately.
const ACTIVITY_DECAY: f32 = 0.70;
const ACTIVITY_GAIN: f32 = 0.30;
const AUTO_MASK_THRESHOLD: f32 = 0.35;
const HARD_CUT_CELL_FRAC: f32 = 0.55;

struct FrameArena {
    raw_a: Vec<u8>,
    raw_b: Vec<u8>,
    raw_prev: Vec<u8>,
    edge_a: Vec<u8>,
    edge_b: Vec<u8>,
    edge_prev: Vec<u8>,
    rgba_buf: Vec<u8>,
    cell_activity: [f32; NUM_CELLS],
    prev_diffs: [f64; NUM_CELLS],
    prev_rel_unmasked: f32,
    has_prev: bool,
    has_prev_motion: bool,
    edge_a_valid: bool,
    edge_b_valid: bool,
    edge_prev_valid: bool,
}

impl FrameArena {
    fn new() -> Self {
        Self {
            raw_a: vec![0u8; ARENA_SIZE],
            raw_b: vec![0u8; ARENA_SIZE],
            raw_prev: vec![0u8; ARENA_SIZE],
            edge_a: vec![0u8; ARENA_SIZE],
            edge_b: vec![0u8; ARENA_SIZE],
            edge_prev: vec![0u8; ARENA_SIZE],
            rgba_buf: vec![0u8; RGBA_SIZE],
            cell_activity: [0.0; NUM_CELLS],
            prev_diffs: [0.0; NUM_CELLS],
            prev_rel_unmasked: 0.0,
            has_prev: false,
            has_prev_motion: false,
            edge_a_valid: false,
            edge_b_valid: false,
            edge_prev_valid: false,
        }
    }
}

struct WasmCell<T>(UnsafeCell<T>);
unsafe impl<T> Sync for WasmCell<T> {}

static ARENA: WasmCell<Option<FrameArena>> = WasmCell(UnsafeCell::new(None));

#[inline(always)]
fn arena() -> &'static mut FrameArena {
    unsafe {
        let ptr = ARENA.0.get();
        if (*ptr).is_none() {
            *ptr = Some(FrameArena::new());
        }
        (*ptr).as_mut().unwrap_unchecked()
    }
}

/// Integer BT.601 RGBA → Grayscale conversion (bounds-check-free SIMD loop).
fn rgba_to_gray_into(rgba: &[u8], out: &mut [u8]) {
    let src = &rgba[..RGBA_SIZE];
    let dst = &mut out[..ARENA_SIZE];

    for (d, s) in dst.iter_mut().zip(src.chunks_exact(4)) {
        *d = ((77 * s[0] as u32 + 150 * s[1] as u32 + 29 * s[2] as u32) >> 8) as u8;
    }
}

/// Branchless 3×3 Sobel operator (L1-norm approximation) returning binary edge map (0/1).
fn compute_edge_map_into(pixels: &[u8], edge_threshold: i16, out: &mut [u8]) {
    let src = &pixels[..ARENA_SIZE];
    let dst = &mut out[..ARENA_SIZE];
    dst.fill(0);

    for y in 1..ARENA_HEIGHT - 1 {
        let row_prev = (y - 1) * ARENA_WIDTH;
        let row_curr = y * ARENA_WIDTH;
        let row_next = (y + 1) * ARENA_WIDTH;

        for x in 1..ARENA_WIDTH - 1 {
            let p00 = src[row_prev + x - 1] as i16;
            let p01 = src[row_prev + x] as i16;
            let p02 = src[row_prev + x + 1] as i16;
            let p10 = src[row_curr + x - 1] as i16;
            let p12 = src[row_curr + x + 1] as i16;
            let p20 = src[row_next + x - 1] as i16;
            let p21 = src[row_next + x] as i16;
            let p22 = src[row_next + x + 1] as i16;

            let gx = (p02 + (p12 << 1) + p22) - (p00 + (p10 << 1) + p20);
            let gy = (p20 + (p21 << 1) + p22) - (p00 + (p01 << 1) + p02);
            let mag = (gx.abs() + gy.abs()) >> 2;

            dst[row_curr + x] = (mag > edge_threshold) as u8;
        }
    }
}

/// True if `edges` has any edge pixel in the 3×3 neighborhood centered at `(x, y)`.
/// Caller guarantees `1 <= x < ARENA_WIDTH - 1` and `1 <= y < ARENA_HEIGHT - 1`.
#[inline(always)]
fn has_neighbor_edge(edges: &[u8], x: usize, y: usize) -> bool {
    let r0 = (y - 1) * ARENA_WIDTH + x - 1;
    let r1 = y * ARENA_WIDTH + x - 1;
    let r2 = (y + 1) * ARENA_WIDTH + x - 1;
    (edges[r0]
        | edges[r0 + 1]
        | edges[r0 + 2]
        | edges[r1]
        | edges[r1 + 1]
        | edges[r1 + 2]
        | edges[r2]
        | edges[r2 + 1]
        | edges[r2 + 2])
        != 0
}

#[inline(always)]
fn bit_is_set(mask: u64, r: isize, c: isize) -> bool {
    r >= 0
        && r < GRID_ROWS as isize
        && c >= 0
        && c < GRID_COLS as isize
        && ((mask >> (r as usize * 8 + c as usize)) & 1 == 1)
}

struct CellDiffStats {
    diffs: [f64; NUM_CELLS],
    ea_cell: [u32; NUM_CELLS],
    eb_cell: [u32; NUM_CELLS],
    unm_cell: [u32; NUM_CELLS],
    total_edge_a: u32,
    total_edge_b: u32,
}

/// Compute 1px-dilated symmetric edge mismatch stats for every 8×8 cell.
/// Any cell excluded by `trim_mask` has a 2px border trimmed on sides touching
/// a masked neighbor (including diagonals) so Sobel + 3×3 dilation never bleed.
fn compute_cell_diffs(
    edge_a: &[u8],
    edge_b: &[u8],
    trim_mask: u64,
) -> CellDiffStats {
    let ea = &edge_a[..ARENA_SIZE];
    let eb = &edge_b[..ARENA_SIZE];
    let mut diffs = [0.0_f64; NUM_CELLS];
    let mut ea_cell = [0u32; NUM_CELLS];
    let mut eb_cell = [0u32; NUM_CELLS];
    let mut unm_cell = [0u32; NUM_CELLS];
    let mut total_edge_a: u32 = 0;
    let mut total_edge_b: u32 = 0;

    for r in 0..GRID_ROWS {
        for c in 0..GRID_COLS {
            let idx = r * GRID_COLS + c;
            if (trim_mask >> idx) & 1 == 1 {
                continue;
            }

            let ri = r as isize;
            let ci = c as isize;
            // Margin 2px next to masked cells prevents both 3×3 Sobel (1px) and 3×3 dilation (1px) bleed.
            let ml = bit_is_set(trim_mask, ri - 1, ci - 1)
                || bit_is_set(trim_mask, ri, ci - 1)
                || bit_is_set(trim_mask, ri + 1, ci - 1);
            let mr = bit_is_set(trim_mask, ri - 1, ci + 1)
                || bit_is_set(trim_mask, ri, ci + 1)
                || bit_is_set(trim_mask, ri + 1, ci + 1);
            let mu = bit_is_set(trim_mask, ri - 1, ci - 1)
                || bit_is_set(trim_mask, ri - 1, ci)
                || bit_is_set(trim_mask, ri - 1, ci + 1);
            let md = bit_is_set(trim_mask, ri + 1, ci - 1)
                || bit_is_set(trim_mask, ri + 1, ci)
                || bit_is_set(trim_mask, ri + 1, ci + 1);

            let x0 = (c * CELL_W + if ml { 2 } else { 0 }).max(1);
            let x1 = ((c + 1) * CELL_W - if mr { 2 } else { 0 }).min(ARENA_WIDTH - 1);
            let y0 = (r * CELL_H + if mu { 2 } else { 0 }).max(1);
            let y1 = ((r + 1) * CELL_H - if md { 2 } else { 0 }).min(ARENA_HEIGHT - 1);
            if x1 <= x0 || y1 <= y0 {
                continue;
            }

            let mut unmatched: u32 = 0;
            let mut ca: u32 = 0;
            let mut cb: u32 = 0;
            for y in y0..y1 {
                let row = y * ARENA_WIDTH;
                for x in x0..x1 {
                    let a = ea[row + x];
                    let b = eb[row + x];
                    ca += a as u32;
                    cb += b as u32;

                    if a != b {
                        // A pixel counts as genuinely changed only if it has no matching
                        // edge within 1px in the other frame (kills 1px shake / wobble).
                        if (a != 0 && !has_neighbor_edge(eb, x, y))
                            || (b != 0 && !has_neighbor_edge(ea, x, y))
                        {
                            unmatched += 1;
                        }
                    }
                }
            }

            ea_cell[idx] = ca;
            eb_cell[idx] = cb;
            unm_cell[idx] = unmatched;
            total_edge_a += ca;
            total_edge_b += cb;

            let cell_px = ((x1 - x0) * (y1 - y0)) as f64;
            diffs[idx] = unmatched as f64 / cell_px;
        }
    }

    CellDiffStats { diffs, ea_cell, eb_cell, unm_cell, total_edge_a, total_edge_b }
}

/// Scale-invariant relative unmatched edge ratio (unmatched / (edges_a + edges_b)) in [0.0, 1.0].
/// Unlike global pixel mean L1, stays sensitive to thin-line animations on sparse black/white canvases.
fn rel_edge_from_stats(st: &CellDiffStats, raw_a: &[u8], raw_b: &[u8], mask: u64) -> f32 {
    let mut ca: u32 = 0;
    let mut cb: u32 = 0;
    let mut unm: u32 = 0;
    for idx in 0..NUM_CELLS {
        if (mask >> idx) & 1 == 1 {
            continue;
        }
        ca += st.ea_cell[idx];
        cb += st.eb_cell[idx];
        unm += st.unm_cell[idx];
    }
    if ca < BLANK_EDGE_FLOOR && cb < BLANK_EDGE_FLOOR {
        return blank_luma_diff(raw_a, raw_b, mask);
    }
    let tot = ca + cb;
    if tot == 0 { 0.0 } else { unm as f32 / tot as f32 }
}

/// Blank / solid-color luma MAD fallback across unmasked cells (in [0.0, 1.0]).
fn blank_luma_diff(raw_a: &[u8], raw_b: &[u8], mask: u64) -> f32 {
    let ra = &raw_a[..ARENA_SIZE];
    let rb = &raw_b[..ARENA_SIZE];
    let mut sum: u64 = 0;
    let mut cnt: u64 = 0;

    for r in 0..GRID_ROWS {
        let y0 = r * CELL_H;
        let y1 = y0 + CELL_H;
        for c in 0..GRID_COLS {
            if (mask >> (r * 8 + c)) & 1 == 1 {
                continue;
            }
            let x0 = c * CELL_W;
            let x1 = x0 + CELL_W;
            cnt += (CELL_W * CELL_H) as u64;
            for y in y0..y1 {
                let start = y * ARENA_WIDTH + x0;
                let end = y * ARENA_WIDTH + x1;
                for (&pa, &pb) in ra[start..end].iter().zip(&rb[start..end]) {
                    sum += pa.abs_diff(pb) as u64;
                }
            }
        }
    }

    if cnt == 0 {
        return 0.0;
    }
    let mad = sum as f64 / cnt as f64;
    if mad >= BLANK_LUMA_DIFF_FLOOR {
        (mad / 255.0) as f32
    } else {
        0.0
    }
}

/// Combined static-region change score in [0.0, 1.0]:
/// fraction of active (non-masked) cells exceeding `CELL_DIFF_FLOOR`.
/// Unlike `top2`, requires real spatial coverage — 1 bullet line (~4-6 cells)
/// scores 0.06–0.09, half slide scores ~0.50, full slide scores ~0.75–1.00,
/// while a blinking cursor or single clock scores 0.00–0.015.
fn score_from_cells(cell_diffs: &[f64; NUM_CELLS], effective_mask: u64) -> f32 {
    let mut changed: u32 = 0;
    let mut active: u32 = 0;
    for (idx, &d) in cell_diffs.iter().enumerate() {
        if (effective_mask >> idx) & 1 == 1 {
            continue;
        }
        active += 1;
        if d >= CELL_DIFF_FLOOR {
            changed += 1;
        }
    }
    if active == 0 {
        return 0.0;
    }
    changed as f32 / active as f32
}

/// Build the 64-bit dynamic-cell mask from `cell_activity`.
fn dynamic_mask_from_activity(activity: &[f32; NUM_CELLS]) -> u64 {
    let mut dm = 0u64;
    for (idx, &val) in activity.iter().enumerate() {
        if val >= AUTO_MASK_THRESHOLD {
            dm |= 1u64 << idx;
        }
    }
    dm
}

/// Update per-cell motion EMA from Prev → Curr diffs (only when not a hard cut).
fn update_activity(
    activity: &mut [f32; NUM_CELLS],
    prev_diffs: &[f64; NUM_CELLS],
    user_mask: u64,
) -> bool {
    let mut moving_cells: u32 = 0;
    let mut unmasked_cells: u32 = 0;
    for (idx, &d) in prev_diffs.iter().enumerate() {
        if (user_mask >> idx) & 1 == 1 {
            continue;
        }
        unmasked_cells += 1;
        if d >= CELL_MOTION_FLOOR {
            moving_cells += 1;
        }
    }

    // Hard full-screen scene/slide cut — clear dynamic mask so the new scene starts clean.
    if unmasked_cells > 0 && (moving_cells as f32 / unmasked_cells as f32) >= HARD_CUT_CELL_FRAC {
        activity.fill(0.0);
        return true;
    }

    for (idx, &d) in prev_diffs.iter().enumerate() {
        if (user_mask >> idx) & 1 == 1 {
            continue;
        }
        let sample = if d >= CELL_MOTION_FLOOR { 1.0 } else { 0.0 };
        activity[idx] = activity[idx] * ACTIVITY_DECAY + sample * ACTIVITY_GAIN;
    }
    false
}

// ═══════════════════════════════════════════════════════════════════════════
// WASM EXPORTS
// ═══════════════════════════════════════════════════════════════════════════

#[wasm_bindgen]
pub fn init_arena() {
    let a = arena();
    a.cell_activity.fill(0.0);
    a.prev_diffs.fill(0.0);
    a.prev_rel_unmasked = 0.0;
    a.has_prev = false;
    a.has_prev_motion = false;
    a.edge_a_valid = false;
    a.edge_b_valid = false;
    a.edge_prev_valid = false;
}

#[wasm_bindgen]
pub fn get_rgba_buffer_ptr() -> *mut u8 {
    arena().rgba_buf.as_mut_ptr()
}

/// Rotate current frame (and cached edge map) into previous buffer (raw_b → raw_prev).
#[wasm_bindgen]
pub fn shift_current_to_prev() {
    let a = arena();
    a.raw_prev.copy_from_slice(&a.raw_b);
    if a.edge_b_valid {
        a.edge_prev.copy_from_slice(&a.edge_b);
        a.edge_prev_valid = true;
    } else {
        a.edge_prev_valid = false;
    }
    a.has_prev = true;
    a.has_prev_motion = false;
}

/// Convert RGBA staging buffer into grayscale in current buffer (raw_b).
#[wasm_bindgen]
pub fn copy_rgba_to_gray() {
    let a = arena();
    rgba_to_gray_into(&a.rgba_buf, &mut a.raw_b);
    a.edge_b_valid = false;
    a.has_prev_motion = false;
}

/// Commit current grayscale frame (and cached edge map) as the new baseline.
#[wasm_bindgen]
pub fn commit_baseline() {
    let a = arena();
    a.raw_a.copy_from_slice(&a.raw_b);
    if a.edge_b_valid {
        a.edge_a.copy_from_slice(&a.edge_b);
        a.edge_a_valid = true;
    } else {
        a.edge_a_valid = false;
    }
}

/// Compare Baseline (raw_a) vs Current (raw_b) in [0.0, 1.0].
/// When `use_auto_mask` is true, excludes both `user_mask` and cells flagged as
/// dynamic motion; when false (dead-still Turbo frame), excludes only `user_mask`
/// so a stale mask from a prior transition never hides a finished slide.
#[wasm_bindgen]
pub fn compare_baseline_current(user_mask: u64, use_auto_mask: bool) -> f32 {
    let a = arena();
    if !a.edge_a_valid {
        compute_edge_map_into(&a.raw_a, EDGE_THRESHOLD, &mut a.edge_a);
        a.edge_a_valid = true;
    }
    if !a.edge_b_valid {
        compute_edge_map_into(&a.raw_b, EDGE_THRESHOLD, &mut a.edge_b);
        a.edge_b_valid = true;
    }

    let effective_mask = if use_auto_mask {
        user_mask | dynamic_mask_from_activity(&a.cell_activity)
    } else {
        user_mask
    };
    let st = compute_cell_diffs(&a.edge_a, &a.edge_b, effective_mask);

    if st.total_edge_a < BLANK_EDGE_FLOOR && st.total_edge_b < BLANK_EDGE_FLOOR {
        return blank_luma_diff(&a.raw_a, &a.raw_b, effective_mask);
    }

    score_from_cells(&st.diffs, effective_mask)
}

/// Compute Previous→Current dilated-edge motion stats ONCE (side-effect-free on
/// `edge_a` and `cell_activity`). Caches `prev_diffs` for `update_motion_mask`
/// and stores the unmasked relative-edge ratio for `get_last_prev_rel_unmasked`.
/// Returns the masked relative unmatched edge ratio in [0.0, 1.0].
#[wasm_bindgen]
pub fn compare_prev_motion(user_mask: u64) -> f32 {
    let a = arena();
    if !a.has_prev {
        a.prev_rel_unmasked = 0.0;
        a.has_prev_motion = false;
        return 0.0;
    }
    if !a.edge_prev_valid {
        compute_edge_map_into(&a.raw_prev, EDGE_THRESHOLD, &mut a.edge_prev);
        a.edge_prev_valid = true;
    }
    if !a.edge_b_valid {
        compute_edge_map_into(&a.raw_b, EDGE_THRESHOLD, &mut a.edge_b);
        a.edge_b_valid = true;
    }

    let st = compute_cell_diffs(&a.edge_prev, &a.edge_b, user_mask);
    a.prev_diffs = st.diffs;
    a.has_prev_motion = true;
    a.prev_rel_unmasked = rel_edge_from_stats(&st, &a.raw_prev, &a.raw_b, user_mask);

    let effective_mask = user_mask | dynamic_mask_from_activity(&a.cell_activity);
    rel_edge_from_stats(&st, &a.raw_prev, &a.raw_b, effective_mask)
}

/// Returns the unmasked Previous→Current relative unmatched edge ratio cached
/// by the most recent `compare_prev_motion` call (used for Turbo hard-cut bypass).
#[wasm_bindgen]
pub fn get_last_prev_rel_unmasked() -> f32 {
    arena().prev_rel_unmasked
}

/// Update the per-cell auto-motion activity map from Previous→Current diffs.
/// Reuses cached `prev_diffs` when `compare_prev_motion` was already called this frame.
/// Call AFTER `compare_baseline_current` so newly arrived changes aren't masked on arrival.
#[wasm_bindgen]
pub fn update_motion_mask(user_mask: u64) {
    let a = arena();
    if !a.has_prev {
        return;
    }
    if !a.has_prev_motion {
        if !a.edge_prev_valid {
            compute_edge_map_into(&a.raw_prev, EDGE_THRESHOLD, &mut a.edge_prev);
            a.edge_prev_valid = true;
        }
        if !a.edge_b_valid {
            compute_edge_map_into(&a.raw_b, EDGE_THRESHOLD, &mut a.edge_b);
            a.edge_b_valid = true;
        }
        let st = compute_cell_diffs(&a.edge_prev, &a.edge_b, user_mask);
        a.prev_diffs = st.diffs;
        a.has_prev_motion = true;
        a.prev_rel_unmasked = rel_edge_from_stats(&st, &a.raw_prev, &a.raw_b, user_mask);
    }

    update_activity(&mut a.cell_activity, &a.prev_diffs, user_mask);
}

/// Brightness-invariant zero-mean L1 motion score between Previous and Current in [0.0, 1.0].
/// Subsamples unmasked 8×8 cells to detect camera pans, zooms, fades, and transitions
/// without being fooled by global exposure shifts or masked regions.
#[wasm_bindgen]
pub fn compare_prev_zl1(user_mask: u64) -> f32 {
    let a = arena();
    if !a.has_prev {
        return 0.0;
    }

    let rp = &a.raw_prev[..ARENA_SIZE];
    let rb = &a.raw_b[..ARENA_SIZE];
    let mut sum_p: i64 = 0;
    let mut sum_b: i64 = 0;
    let mut cnt: i64 = 0;

    for r in 0..GRID_ROWS {
        let y0 = r * CELL_H;
        let y1 = y0 + CELL_H;
        for c in 0..GRID_COLS {
            if (user_mask >> (r * 8 + c)) & 1 == 1 {
                continue;
            }
            let x0 = c * CELL_W;
            let x1 = x0 + CELL_W;
            for y in (y0..y1).step_by(2) {
                let row = y * ARENA_WIDTH;
                for x in (x0..x1).step_by(4) {
                    sum_p += rp[row + x] as i64;
                    sum_b += rb[row + x] as i64;
                    cnt += 1;
                }
            }
        }
    }

    if cnt == 0 {
        return 0.0;
    }
    let mp = sum_p / cnt;
    let mb = sum_b / cnt;
    let mut diff_sum: i64 = 0;

    for r in 0..GRID_ROWS {
        let y0 = r * CELL_H;
        let y1 = y0 + CELL_H;
        for c in 0..GRID_COLS {
            if (user_mask >> (r * 8 + c)) & 1 == 1 {
                continue;
            }
            let x0 = c * CELL_W;
            let x1 = x0 + CELL_W;
            for y in (y0..y1).step_by(2) {
                let row = y * ARENA_WIDTH;
                for x in (x0..x1).step_by(4) {
                    diff_sum += ((rp[row + x] as i64 - mp) - (rb[row + x] as i64 - mb)).abs();
                }
            }
        }
    }

    diff_sum as f32 / (cnt as f32 * 255.0)
}

/// Returns the 64-bit mask of cells currently auto-masked as dynamic motion (debug/telemetry).
#[wasm_bindgen]
pub fn get_dynamic_mask() -> u64 {
    dynamic_mask_from_activity(&arena().cell_activity)
}

// ═══════════════════════════════════════════════════════════════════════════
// UNIT TESTS (run natively via `RUSTFLAGS="" cargo test --target x86_64-unknown-linux-gnu`)
// ═══════════════════════════════════════════════════════════════════════════

#[cfg(test)]
mod tests {
    use super::*;

    fn make_img(f: impl Fn(usize, usize) -> u8) -> Vec<u8> {
        let mut buf = vec![0u8; ARENA_SIZE];
        for y in 0..ARENA_HEIGHT {
            for x in 0..ARENA_WIDTH {
                buf[y * ARENA_WIDTH + x] = f(x, y);
            }
        }
        buf
    }

    fn score_pair(a: &[u8], b: &[u8], mask: u64) -> f32 {
        let mut ea = vec![0u8; ARENA_SIZE];
        let mut eb = vec![0u8; ARENA_SIZE];
        compute_edge_map_into(a, EDGE_THRESHOLD, &mut ea);
        compute_edge_map_into(b, EDGE_THRESHOLD, &mut eb);
        let st = compute_cell_diffs(&ea, &eb, mask);
        if st.total_edge_a < BLANK_EDGE_FLOOR && st.total_edge_b < BLANK_EDGE_FLOOR {
            return blank_luma_diff(a, b, mask);
        }
        score_from_cells(&st.diffs, mask)
    }

    fn ppt_slide_1(x: usize, y: usize) -> u8 {
        if (18..=28).contains(&y) && (28..280).contains(&x) {
            30
        } else if (y % 26) >= 8 && (y % 26) <= 13 && (28..280).contains(&x) && (x % 6) < 3 {
            40
        } else {
            242
        }
    }

    fn ppt_slide_2(x: usize, y: usize) -> u8 {
        if (36..=52).contains(&y) && (90..330).contains(&x) {
            25
        } else if (80..=185).contains(&y) && (200..340).contains(&x) && (y % 14) < 5 {
            55
        } else {
            245
        }
    }

    #[test]
    fn static_pair_scores_and_jitter_invariance() {
        let s1 = make_img(ppt_slide_1);
        let s2 = make_img(ppt_slide_2);
        let s1_noise = make_img(|x, y| {
            let n = ((x * 73 + y * 37) % 13) as i32 - 6;
            (ppt_slide_1(x, y) as i32 + n).clamp(0, 255) as u8
        });
        let s1_shift1px = make_img(|x, y| ppt_slide_1(x.saturating_sub(1), y));
        let s1_bright = make_img(|x, y| ppt_slide_1(x, y).saturating_sub(25));
        let blank_w = vec![250u8; ARENA_SIZE];
        let blank_w_noise = make_img(|x, y| 248 + ((x * 13 + y * 7) % 5) as u8);
        let blank_b = vec![15u8; ARENA_SIZE];
        let one_bullet = make_img(|x, y| {
            if (178..=184).contains(&y) && (30..280).contains(&x) && (x % 5) < 3 {
                25
            } else {
                ppt_slide_1(x, y)
            }
        });
        let wc_only = make_img(|x, y| {
            if x >= 288 && y >= 162 {
                if ((x + y) % 10) < 5 { 30 } else { 210 }
            } else {
                ppt_slide_1(x, y)
            }
        });

        let mut mask = 0u64;
        for r in 6..8 {
            for c in 6..8 {
                mask |= 1u64 << (r * 8 + c);
            }
        }

        let sc_ident = score_pair(&s1, &s1, 0);
        let sc_noise = score_pair(&s1, &s1_noise, 0);
        let sc_shift = score_pair(&s1, &s1_shift1px, 0);
        let sc_bright = score_pair(&s1, &s1_bright, 0);
        let sc_blank_noise = score_pair(&blank_w, &blank_w_noise, 0);
        let sc_blank_cut = score_pair(&blank_w, &blank_b, 0);
        let sc_bullet = score_pair(&s1, &one_bullet, 0);
        let sc_full = score_pair(&s1, &s2, 0);
        let sc_wc_unmasked = score_pair(&s1, &wc_only, 0);
        let sc_wc_masked = score_pair(&s1, &wc_only, mask);

        eprintln!("identical:        {sc_ident:.4}");
        eprintln!("same + +-6 noise: {sc_noise:.4}");
        eprintln!("same shifted 1px: {sc_shift:.4}");
        eprintln!("brightness -25:   {sc_bright:.4}");
        eprintln!("blank + noise:    {sc_blank_noise:.4}");
        eprintln!("blank w -> b cut: {sc_blank_cut:.4}");
        eprintln!("1 new bullet:     {sc_bullet:.4}");
        eprintln!("full white slide: {sc_full:.4}");
        eprintln!("webcam unmasked:  {sc_wc_unmasked:.4}");
        eprintln!("webcam masked:    {sc_wc_masked:.4}");

        assert_eq!(sc_ident, 0.0);
        assert_eq!(sc_noise, 0.0);
        assert_eq!(sc_shift, 0.0);
        assert_eq!(sc_bright, 0.0);
        assert_eq!(sc_blank_noise, 0.0);
        assert!(sc_blank_cut > 0.5);
        assert!(sc_bullet >= 0.06, "bullet score too low: {sc_bullet}");
        assert!(sc_full >= 0.35, "full slide too low: {sc_full}");
        assert!(sc_wc_unmasked > 0.0);
        assert_eq!(sc_wc_masked, 0.0);
    }

    static ARENA_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn auto_motion_mask_silences_unmasked_webcam_and_resets_on_slide_cut() {
        let _guard = ARENA_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init_arena();
        let threshold = 0.08_f32; // default sensitivity=50
        let mut emitted = Vec::new();
        let mut has_base = false;

        let mut feed = |frame: &[u8]| -> f32 {
            if has_base {
                shift_current_to_prev();
            }
            arena().raw_b.copy_from_slice(frame);
            arena().edge_b_valid = false;
            if !has_base {
                commit_baseline();
                has_base = true;
                return 1.0;
            }
            let bs = compare_baseline_current(0, true);
            update_motion_mask(0);
            bs
        };

        let slide_with_wc = |base: &dyn Fn(usize, usize) -> u8, phase: usize| {
            // Simulate a real moving head/shoulders silhouette inside the bottom-right 2×2 cells
            let cx = 310 + ((phase * 17) % 52) as isize;
            let cy = 178 + ((phase * 11) % 24) as isize;
            make_img(|x, y| {
                if x >= 288 && y >= 162 {
                    let dx = x as isize - cx;
                    let dy = y as isize - cy;
                    if dx * dx + dy * dy < 140 { 220 } else { 30 }
                } else {
                    base(x, y)
                }
            })
        };

        // 100 frames on Slide 1 with constantly moving UNMASKED webcam
        for i in 0..100 {
            let f = slide_with_wc(&ppt_slide_1, i);
            let bs = feed(&f);
            if i == 0 || bs >= threshold {
                emitted.push(i);
                commit_baseline();
            }
        }
        let s1_emits = emitted.len();
        let dyn_mask = get_dynamic_mask();
        eprintln!("100 frames S1 + moving unmasked webcam emitted: {s1_emits} ({emitted:?}), dyn_mask=0x{dyn_mask:016x}");
        assert!(s1_emits <= 3, "webcam spammed too many frames: {s1_emits}");
        assert!(dyn_mask != 0, "webcam cells should be auto-masked");

        // Now switch to Slide 2 (with the same moving webcam) — must fire immediately!
        let f_s2 = slide_with_wc(&ppt_slide_2, 100);
        let bs2 = feed(&f_s2);
        eprintln!("Slide 2 cut score (with webcam auto-masked): {bs2:.4}");
        assert!(bs2 >= 0.35, "missed Slide 2 cut: {bs2}");
        commit_baseline();

        // 50 more frames on Slide 2 with moving webcam — must stay quiet!
        let mut s2_extra = 0;
        for i in 101..151 {
            let f = slide_with_wc(&ppt_slide_2, i);
            let bs = feed(&f);
            if bs >= threshold {
                s2_extra += 1;
                commit_baseline();
            }
        }
        eprintln!("50 frames S2 + moving unmasked webcam extra emits: {s2_extra}");
        assert!(s2_extra <= 2, "webcam spammed on S2: {s2_extra}");

        // 5 consecutive full-slide cuts (fast deck) — hard cut resets activity every time, none dropped!
        let mut deck_hits = 0;
        for i in 0..5 {
            let f = if i % 2 == 0 {
                make_img(ppt_slide_1)
            } else {
                make_img(ppt_slide_2)
            };
            let bs = feed(&f);
            if bs >= threshold {
                deck_hits += 1;
                commit_baseline();
            }
        }
        eprintln!("5 fast consecutive slide cuts detected: {deck_hits}/5");
        assert_eq!(deck_hits, 5, "hard-cut reset failed on fast deck");

        // Motion stops for 5 static frames in a formerly dynamic region containing a new bullet — must unmask & emit!
        let static_base = make_img(ppt_slide_1);
        feed(&static_base);
        commit_baseline();
        for i in 0..6 {
            let f = slide_with_wc(&ppt_slide_1, 200 + i);
            feed(&f);
        }
        assert!(get_dynamic_mask() != 0);
        // Freeze a new high-contrast graphic in the formerly moving bottom-right region
        let frozen_board = make_img(|x, y| {
            if x >= 292 && y >= 166 && (x % 12) < 6 && (y % 12) < 6 {
                25
            } else {
                ppt_slide_1(x, y)
            }
        });
        // While auto-mask is still hot, use_auto_mask=true suppresses the change,
        // whereas use_auto_mask=false (dead-still Turbo bypass) exposes it immediately.
        shift_current_to_prev();
        arena().raw_b.copy_from_slice(&frozen_board);
        arena().edge_b_valid = false;
        let masked_sc = compare_baseline_current(0, true);
        let unmasked_sc = compare_baseline_current(0, false);
        assert_eq!(masked_sc, 0.0);
        assert!(unmasked_sc >= 0.06, "use_auto_mask=false should reveal frozen graphic, got {unmasked_sc}");
        let mut unmasked_hit = false;
        let mut cooled_score = 0.0_f32;
        for _ in 0..8 {
            let bs = feed(&frozen_board);
            cooled_score = cooled_score.max(bs);
            if bs >= 0.06 {
                unmasked_hit = true;
                break;
            }
        }
        eprintln!("Dynamic region cooled down & captured 4-cell finished content: {unmasked_hit} (score={cooled_score:.4})");
        assert!(unmasked_hit, "formerly dynamic region failed to unmask after settling (max score={cooled_score:.4})");
    }

    #[test]
    fn all_blocks_masked_returns_zero_without_nan() {
        let a = vec![0u8; ARENA_SIZE];
        let b = vec![255u8; ARENA_SIZE];
        let s = score_pair(&a, &b, u64::MAX);
        assert_eq!(s, 0.0);
        assert!(!s.is_nan());
    }

    #[test]
    fn compare_prev_zl1_invariance_pan_and_masking() {
        let _guard = ARENA_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init_arena();
        let s1 = make_img(ppt_slide_1);
        arena().raw_b.copy_from_slice(&s1);
        arena().has_prev = false;
        assert_eq!(compare_prev_zl1(0), 0.0, "no previous frame must return 0.0");

        // Identical frame
        shift_current_to_prev();
        arena().raw_b.copy_from_slice(&s1);
        assert_eq!(compare_prev_zl1(0), 0.0);

        // Uniform exposure shift (-25, no clamping on ppt_slide_1 values 30/40/242)
        let s1_bright = make_img(|x, y| ppt_slide_1(x, y) - 25);
        arena().raw_b.copy_from_slice(&s1_bright);
        assert_eq!(compare_prev_zl1(0), 0.0, "uniform brightness shift must score 0.0");

        // Camera pan (15px horizontal + 11px vertical shift, avoiding horizontal stripe period 6)
        // must exceed turbo stillness threshold
        let s1_pan = make_img(|x, y| ppt_slide_1((x + 15) % ARENA_WIDTH, (y + 11) % ARENA_HEIGHT));
        arena().raw_b.copy_from_slice(&s1_pan);
        let pan_score = compare_prev_zl1(0);
        eprintln!("zl1 pan (15,11)px: {pan_score:.4}");
        assert!(pan_score > 0.05, "pan should exceed stillness threshold, got {pan_score}");

        // Masked bottom-right 2×2 webcam motion must be ignored when masked
        let mut mask = 0u64;
        for r in 6..8 {
            for c in 6..8 {
                mask |= 1u64 << (r * 8 + c);
            }
        }
        let s1_wc = make_img(|x, y| {
            if x >= 288 && y >= 162 {
                if ((x + y) % 10) < 5 { 20 } else { 230 }
            } else {
                ppt_slide_1(x, y)
            }
        });
        arena().raw_b.copy_from_slice(&s1_wc);
        let wc_unmasked = compare_prev_zl1(0);
        let wc_masked = compare_prev_zl1(mask);
        eprintln!("zl1 webcam unmasked={wc_unmasked:.4}, masked={wc_masked:.4}");
        assert!(wc_unmasked > 0.0);
        assert_eq!(wc_masked, 0.0);

        // Fully masked must return 0.0 without NaN
        let all_masked = compare_prev_zl1(u64::MAX);
        assert_eq!(all_masked, 0.0);
        assert!(!all_masked.is_nan());
    }

    #[test]
    fn compare_prev_motion_detects_sparse_black_animation_and_respects_mask() {
        let _guard = ARENA_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init_arena();
        // Thin white circle/line on 95% solid black canvas (like 3Blue1Brown Manim)
        let line_a = make_img(|x, y| if (180..=200).contains(&x) && (80..=82).contains(&y) { 240 } else { 0 });
        let line_b = make_img(|x, y| if (180..=200).contains(&x) && (120..=122).contains(&y) { 240 } else { 0 });

        arena().raw_b.copy_from_slice(&line_a);
        arena().edge_b_valid = false;
        assert_eq!(compare_prev_motion(0), 0.0);

        shift_current_to_prev();
        arena().raw_b.copy_from_slice(&line_b);
        arena().edge_b_valid = false;

        let z = compare_prev_zl1(0);
        let rel = compare_prev_motion(0);
        let rel_unm = get_last_prev_rel_unmasked();
        eprintln!("sparse black thin-line shift: z_l1={z:.4}, rel_edge={rel:.4}, unmasked={rel_unm:.4}");
        assert!(z < 0.02, "z_l1 should be blind to tiny thin-line move, got {z}");
        assert!(rel > 0.80, "rel_edge must catch thin-line animation on black canvas, got {rel}");
        assert_eq!(rel, rel_unm);

        // Moving webcam in bottom-right masked off must yield rel_edge == 0.0
        let s1 = make_img(ppt_slide_1);
        let s1_wc = make_img(|x, y| {
            if x >= 288 && y >= 162 {
                if ((x + y) % 10) < 5 { 20 } else { 230 }
            } else {
                ppt_slide_1(x, y)
            }
        });
        let mut mask = 0u64;
        for r in 6..8 {
            for c in 6..8 {
                mask |= 1u64 << (r * 8 + c);
            }
        }
        arena().raw_b.copy_from_slice(&s1);
        arena().edge_b_valid = false;
        shift_current_to_prev();
        arena().raw_b.copy_from_slice(&s1_wc);
        arena().edge_b_valid = false;
        assert!(compare_prev_motion(0) > 0.0);
        assert_eq!(compare_prev_motion(mask), 0.0);
        assert_eq!(compare_prev_motion(u64::MAX), 0.0);
    }
}
