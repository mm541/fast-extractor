// ═══════════════════════════════════════════════════════════════════════════
// wasm_extractor — Browser-native Slide Detection Engine (Tiled DSSIM)
// ═══════════════════════════════════════════════════════════════════════════
//
// Core capability:
//   SLIDE DETECTION — Single-pass Tiled Structural Dissimilarity (DSSIM)
//   running on a static ~567KB memory arena at 384×216 (16:9).
//
// ── MEMORY LAYOUT ────────────────────────────────────────────────────────
//
//   init_arena() allocates four fixed buffers in WASM linear memory:
//     Buffer A    (raw_a)    — 384×216 × 1 grayscale — Baseline (last emitted slide)
//     Buffer B    (raw_b)    — 384×216 × 1 grayscale — Current frame being evaluated
//     Buffer Prev (raw_prev) — 384×216 × 1 grayscale — Previous frame (settle detection)
//     RGBA Buffer (rgba_buf) — 384×216 × 4 RGBA      — Staging area for pixel ingestion
//
//   Total: 3 × 82,944 + 331,776 = 580,608 bytes (~567KB).
//   Allocated once, never freed, never resized. Zero per-frame allocations.
//
// ── TILED DSSIM & 8×8 MASK ALIGNMENT ─────────────────────────────────────
//
//   384×216 splits evenly into a 24×24 grid of 16×9 pixel tiles (576 tiles):
//     • Tile width 16 aligns with 128-bit WASM SIMD (v128) for inner loops.
//     • Each 8×8 ignoreMask cell maps cleanly to 3×3 SSIM tiles
//       (mask_row = ty / 3, mask_col = tx / 3).
//     • Video-tuned SSIM constants (K1=0.05, K2=0.08) + per-tile noise floor
//       suppress H.264/VP9 dark banding and uniform brightness flicker while
//       keeping text, diagram, and handwriting additions crisp and continuous.
//
// ── SAFETY: UnsafeCell ARENA ─────────────────────────────────────────────
//
//   Safety invariants:
//     1. WASM is SINGLE-THREADED — no data races possible
//     2. NO RE-ENTRANCY — JS never calls Rust concurrently
//     3. arena() is called at most once per exported function scope
// ═══════════════════════════════════════════════════════════════════════════

use std::cell::UnsafeCell;
use wasm_bindgen::prelude::*;

const ARENA_WIDTH: usize = 384;
const ARENA_HEIGHT: usize = 216;
const ARENA_SIZE: usize = ARENA_WIDTH * ARENA_HEIGHT;
const RGBA_SIZE: usize = ARENA_SIZE * 4;

const TILE_W: usize = 16;
const TILE_H: usize = 9;
const TILE_PIXELS: f64 = (TILE_W * TILE_H) as f64; // 144.0
const TILES_X: usize = ARENA_WIDTH / TILE_W; // 24 (3 per 8×8 mask col)
const TILES_Y: usize = ARENA_HEIGHT / TILE_H; // 24 (3 per 8×8 mask row)

// Video-tuned SSIM constants (L = 255, K1 = 0.05, K2 = 0.08).
// Higher than textbook (0.01, 0.03) to ignore H.264/VP9 dark-background banding
// and flat-surface quantization shimmer without dulling real text/slide changes.
const SSIM_C1: f64 = 162.5625; // (0.05 * 255)^2
const SSIM_C2: f64 = 416.16; // (0.08 * 255)^2
const TILE_NOISE_FLOOR: f64 = 0.08;

struct FrameArena {
    raw_a: Vec<u8>,    // Baseline slide (last emitted)
    raw_b: Vec<u8>,    // Current frame (T)
    raw_prev: Vec<u8>, // Previous frame (T - 1)
    rgba_buf: Vec<u8>, // RGBA staging buffer
}

impl FrameArena {
    fn new() -> Self {
        Self {
            raw_a: vec![0u8; ARENA_SIZE],
            raw_b: vec![0u8; ARENA_SIZE],
            raw_prev: vec![0u8; ARENA_SIZE],
            rgba_buf: vec![0u8; RGBA_SIZE],
        }
    }
}

// Zero-cost interior mutability for single-threaded WASM.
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

/// Integer BT.601 RGBA → Grayscale conversion.
/// Uses zipped `chunks_exact(4)` so LLVM proves bounds and auto-vectorizes.
fn rgba_to_gray_into(rgba: &[u8], out: &mut [u8]) {
    let src = &rgba[..ARENA_SIZE * 4];
    let dst = &mut out[..ARENA_SIZE];

    for (d, s) in dst.iter_mut().zip(src.chunks_exact(4)) {
        *d = ((77 * s[0] as u32 + 150 * s[1] as u32 + 29 * s[2] as u32) >> 8) as u8;
    }
}

/// Compute noise-floored Tiled DSSIM in [0.0, 1.0] across unmasked 16×9 tiles.
/// `mask`: 64-bit bitmask for the 8×8 grid; bit `(row * 8 + col) == 1` skips that cell.
fn compare_tiled_dssim(buf_a: &[u8], buf_b: &[u8], mask: u64) -> f32 {
    let a = &buf_a[..ARENA_SIZE];
    let b = &buf_b[..ARENA_SIZE];

    let mut total_diff = 0.0_f64;
    let mut unmasked_tiles = 0u32;

    for ty in 0..TILES_Y {
        let mask_row = ty / 3;
        let y0 = ty * TILE_H;
        for tx in 0..TILES_X {
            let mask_col = tx / 3;
            if (mask >> (mask_row * 8 + mask_col)) & 1 == 1 {
                continue;
            }
            unmasked_tiles += 1;

            let x0 = tx * TILE_W;
            let mut sx = 0u32;
            let mut sy = 0u32;
            let mut sxx = 0u32;
            let mut syy = 0u32;
            let mut sxy = 0u32;

            for dy in 0..TILE_H {
                let row_start = (y0 + dy) * ARENA_WIDTH + x0;
                let row_a = &a[row_start..row_start + TILE_W];
                let row_b = &b[row_start..row_start + TILE_W];
                for (&px, &py) in row_a.iter().zip(row_b.iter()) {
                    let x = px as u32;
                    let y = py as u32;
                    sx += x;
                    sy += y;
                    sxx += x * x;
                    syy += y * y;
                    sxy += x * y;
                }
            }

            let mx = sx as f64 / TILE_PIXELS;
            let my = sy as f64 / TILE_PIXELS;
            let vx = (sxx as f64 / TILE_PIXELS - mx * mx).max(0.0);
            let vy = (syy as f64 / TILE_PIXELS - my * my).max(0.0);
            let cov = sxy as f64 / TILE_PIXELS - mx * my;

            let num = (2.0 * mx * my + SSIM_C1) * (2.0 * cov + SSIM_C2);
            let den = (mx * mx + my * my + SSIM_C1) * (vx + vy + SSIM_C2);
            let ssim = (num / den).clamp(0.0, 1.0);
            let d = 1.0 - ssim;

            if d > TILE_NOISE_FLOOR {
                total_diff += d;
            }
        }
    }

    if unmasked_tiles == 0 {
        return 0.0;
    }

    (total_diff / unmasked_tiles as f64) as f32
}

// ═══════════════════════════════════════════════════════════════════════════
// WASM EXPORTS
// ═══════════════════════════════════════════════════════════════════════════

#[wasm_bindgen]
pub fn init_arena() {
    let _ = arena();
}

#[wasm_bindgen]
pub fn get_rgba_buffer_ptr() -> *mut u8 {
    arena().rgba_buf.as_mut_ptr()
}

/// Rotate current grayscale frame into previous buffer (raw_b → raw_prev).
#[wasm_bindgen]
pub fn shift_current_to_prev() {
    let a = arena();
    a.raw_prev.copy_from_slice(&a.raw_b);
}

/// Convert RGBA staging buffer into grayscale in current buffer (raw_b).
#[wasm_bindgen]
pub fn copy_rgba_to_gray() {
    let a = arena();
    rgba_to_gray_into(&a.rgba_buf, &mut a.raw_b);
}

/// Commit current grayscale frame as the new baseline (raw_b → raw_a).
#[wasm_bindgen]
pub fn commit_baseline() {
    let a = arena();
    a.raw_a.copy_from_slice(&a.raw_b);
}

/// Structural dissimilarity between Baseline (raw_a) and Current (raw_b) in [0.0, 1.0].
#[wasm_bindgen]
pub fn compare_baseline_current(mask: u64) -> f32 {
    let a = arena();
    compare_tiled_dssim(&a.raw_a, &a.raw_b, mask)
}

/// Structural dissimilarity between Previous (raw_prev) and Current (raw_b) in [0.0, 1.0].
#[wasm_bindgen]
pub fn compare_prev_current(mask: u64) -> f32 {
    let a = arena();
    compare_tiled_dssim(&a.raw_prev, &a.raw_b, mask)
}

// ═══════════════════════════════════════════════════════════════════════════
// UNIT TESTS (run natively via `RUSTFLAGS="" cargo test --target x86_64-unknown-linux-gnu`)
// ═══════════════════════════════════════════════════════════════════════════

#[cfg(test)]
mod tests {
    use super::*;

    fn fill_rect(buf: &mut [u8], x0: usize, y0: usize, w: usize, h: usize, val: u8) {
        for y in y0..(y0 + h).min(ARENA_HEIGHT) {
            for x in x0..(x0 + w).min(ARENA_WIDTH) {
                buf[y * ARENA_WIDTH + x] = val;
            }
        }
    }

    #[test]
    fn identical_frames_score_zero() {
        let a = vec![200u8; ARENA_SIZE];
        let b = a.clone();
        assert_eq!(compare_tiled_dssim(&a, &b, 0), 0.0);
    }

    #[test]
    fn dark_h264_banding_suppressed() {
        let a = vec![0u8; ARENA_SIZE];
        let b = vec![3u8; ARENA_SIZE];
        assert_eq!(compare_tiled_dssim(&a, &b, 0), 0.0);
    }

    #[test]
    fn global_brightness_flicker_suppressed() {
        // Textured slide shifted uniformly by +10 gray levels
        let mut a = vec![100u8; ARENA_SIZE];
        for y in 0..ARENA_HEIGHT {
            for x in 0..ARENA_WIDTH {
                if (x + y) % 5 == 0 {
                    a[y * ARENA_WIDTH + x] = 140;
                }
            }
        }
        let b: Vec<u8> = a.iter().map(|&p| p.saturating_add(10)).collect();
        assert_eq!(compare_tiled_dssim(&a, &b, 0), 0.0);
    }

    #[test]
    fn blinking_cursor_below_threshold() {
        let a = vec![20u8; ARENA_SIZE];
        let mut b = a.clone();
        // Single 2×8 blinking cursor in one tile
        fill_rect(&mut b, 4, 1, 2, 8, 240);
        let score = compare_tiled_dssim(&a, &b, 0);
        assert!(score < 0.005, "cursor score too high: {score}");
    }

    #[test]
    fn bullet_point_addition_detectable() {
        let a = vec![250u8; ARENA_SIZE];
        let mut b = a.clone();
        // Simulate a line of dark text spanning ~16 tiles wide × 2 tiles tall
        for x in (32..288).step_by(4) {
            fill_rect(&mut b, x, 90, 2, 12, 30);
        }
        let score = compare_tiled_dssim(&a, &b, 0);
        assert!(score > 0.03 && score < 0.25, "unexpected bullet score: {score}");
    }

    #[test]
    fn full_slide_change_scores_high() {
        let a = vec![245u8; ARENA_SIZE];
        let mut b = vec![25u8; ARENA_SIZE];
        // Add structured content on dark slide
        for y in (20..190).step_by(12) {
            fill_rect(&mut b, 30, y, 300, 4, 230);
        }
        let score = compare_tiled_dssim(&a, &b, 0);
        assert!(score > 0.5, "full slide score too low: {score}");
    }

    #[test]
    fn ignore_mask_excludes_webcam_region() {
        let a = vec![240u8; ARENA_SIZE];
        let mut b = a.clone();
        // Put high-contrast webcam activity strictly inside bottom-right 2×2 mask cells:
        // mask rows 6..8 (y = 162..216), mask cols 6..8 (x = 288..384)
        for y in (162..216).step_by(3) {
            for x in (288..384).step_by(3) {
                b[y * ARENA_WIDTH + x] = 10;
            }
        }
        assert!(compare_tiled_dssim(&a, &b, 0) > 0.04);

        let mut mask: u64 = 0;
        for r in 6..8 {
            for c in 6..8 {
                mask |= 1u64 << (r * 8 + c);
            }
        }
        assert_eq!(compare_tiled_dssim(&a, &b, mask), 0.0);
    }

    #[test]
    fn all_blocks_masked_returns_zero_without_nan() {
        let a = vec![0u8; ARENA_SIZE];
        let b = vec![255u8; ARENA_SIZE];
        let score = compare_tiled_dssim(&a, &b, u64::MAX);
        assert_eq!(score, 0.0);
        assert!(!score.is_nan());
    }

    #[test]
    fn rgba_to_gray_bt601() {
        let mut rgba = vec![0u8; RGBA_SIZE];
        // Pixel 0: pure white -> (77+150+29)*255 >> 8 = 255
        rgba[0..4].copy_from_slice(&[255, 255, 255, 255]);
        // Pixel 1: pure green -> (150*255) >> 8 = 149
        rgba[4..8].copy_from_slice(&[0, 255, 0, 255]);
        let mut gray = vec![0u8; ARENA_SIZE];
        rgba_to_gray_into(&rgba, &mut gray);
        assert_eq!(gray[0], 255);
        assert_eq!(gray[1], 149);
    }
}
