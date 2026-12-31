//! Offline multi-video Stage 1 benchmark & calibration harness.
//!
//! Compares candidate Stage 1 detectors side-by-side on real video files (via
//! `ffmpeg` + `ffprobe`, cached in `test-cases/.cache/`) OR on built-in synthetic
//! lecture suites (PPT, PPT+unmasked webcam, coaching smartboard, MIT OCW camera).
//!
//! Usage:
//!   # Run built-in synthetic suite (no video files required)
//!   cargo run --release --example bench --target x86_64-unknown-linux-gnu -- --synthetic
//!
//!   # Benchmark every video in ../test-cases (both Turbo keyframes and Sequential 1fps)
//!   cargo run --release --example bench --target x86_64-unknown-linux-gnu -- --dir ../test-cases
//!
//!   # Benchmark specific video file(s)
//!   cargo run --release --example bench --target x86_64-unknown-linux-gnu -- video1.mp4 video2.mp4
//!
//!   # Mode filter: --mode turbo | seq | both (default: both)
//!   # Refresh cached frames: --no-cache

use std::collections::VecDeque;
use std::env;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Instant;

const W: usize = 384;
const H: usize = 216;
const SIZE: usize = W * H;
const GRID: usize = 8;
const CELLS: usize = GRID * GRID;
const CELL_W: usize = W / GRID; // 48
const CELL_H: usize = H / GRID; // 27
const MIN_COOLDOWN_SEC: f64 = 3.0;

struct VideoFrames {
    name: String,
    mode: String,
    duration_sec: f64,
    timestamps: Vec<f64>,
    frames: Vec<Vec<u8>>,
}

struct AlgoResult {
    algo: String,
    emits: Vec<f64>,
    elapsed_ms: f64,
    prev_scores: Vec<f32>,
}

// ─── Core Image Primitives ──────────────────────────────────────────────────

fn compute_sobel(pixels: &[u8], edge_threshold: i16, out: &mut [u8]) {
    out.fill(0);
    for y in 1..H - 1 {
        let rp = (y - 1) * W;
        let rc = y * W;
        let rn = (y + 1) * W;
        for x in 1..W - 1 {
            let p00 = pixels[rp + x - 1] as i16;
            let p01 = pixels[rp + x] as i16;
            let p02 = pixels[rp + x + 1] as i16;
            let p10 = pixels[rc + x - 1] as i16;
            let p12 = pixels[rc + x + 1] as i16;
            let p20 = pixels[rn + x - 1] as i16;
            let p21 = pixels[rn + x] as i16;
            let p22 = pixels[rn + x + 1] as i16;

            let gx = (p02 + (p12 << 1) + p22) - (p00 + (p10 << 1) + p20);
            let gy = (p20 + (p21 << 1) + p22) - (p00 + (p01 << 1) + p02);
            out[rc + x] = (((gx.abs() + gy.abs()) >> 2) > edge_threshold) as u8;
        }
    }
}

#[inline(always)]
fn has_neighbor_edge(edges: &[u8], x: usize, y: usize) -> bool {
    let r0 = (y - 1) * W + x - 1;
    let r1 = y * W + x - 1;
    let r2 = (y + 1) * W + x - 1;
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

fn dilated_cell_diffs(edge_a: &[u8], edge_b: &[u8]) -> ([f64; CELLS], u32, u32) {
    let mut diffs = [0.0_f64; CELLS];
    let mut ec_a = 0u32;
    let mut ec_b = 0u32;

    for r in 0..GRID {
        let y0 = (r * CELL_H).max(1);
        let y1 = ((r + 1) * CELL_H).min(H - 1);
        for c in 0..GRID {
            let x0 = (c * CELL_W).max(1);
            let x1 = ((c + 1) * CELL_W).min(W - 1);
            let mut unmatched = 0u32;
            for y in y0..y1 {
                let row = y * W;
                for x in x0..x1 {
                    let a = edge_a[row + x];
                    let b = edge_b[row + x];
                    ec_a += a as u32;
                    ec_b += b as u32;
                    if a != b
                        && ((a != 0 && !has_neighbor_edge(edge_b, x, y))
                            || (b != 0 && !has_neighbor_edge(edge_a, x, y)))
                    {
                        unmatched += 1;
                    }
                }
            }
            diffs[r * GRID + c] = unmatched as f64 / ((x1 - x0) * (y1 - y0)) as f64;
        }
    }
    (diffs, ec_a, ec_b)
}

fn blank_luma_mad(a: &[u8], b: &[u8]) -> f32 {
    let mut sum = 0u64;
    for (&pa, &pb) in a.iter().zip(b.iter()) {
        sum += pa.abs_diff(pb) as u64;
    }
    let mad = sum as f64 / SIZE as f64;
    if mad >= 20.0 {
        (mad / 255.0) as f32
    } else {
        0.0
    }
}

fn xor_blocks_changed(edge_a: &[u8], edge_b: &[u8], density_pct: u32) -> u32 {
    let mut changed = 0u32;
    for r in 0..GRID {
        let y0 = r * CELL_H;
        let y1 = y0 + CELL_H;
        for c in 0..GRID {
            let x0 = c * CELL_W;
            let mut diff = 0u32;
            for y in y0..y1 {
                let start = y * W + x0;
                for (&a, &b) in edge_a[start..start + CELL_W].iter().zip(&edge_b[start..start + CELL_W]) {
                    diff += (a ^ b) as u32;
                }
            }
            if diff * 100 > density_pct * (CELL_W * CELL_H) as u32 {
                changed += 1;
            }
        }
    }
    changed
}

fn robust_median_sigma(window: &VecDeque<f32>) -> (f32, f32) {
    if window.is_empty() {
        return (0.0, 0.0);
    }
    let mut vals: Vec<f32> = window.iter().copied().collect();
    vals.sort_by(f32::total_cmp);
    let mid = vals.len() / 2;
    let median = if vals.len() % 2 == 0 {
        0.5 * (vals[mid - 1] + vals[mid])
    } else {
        vals[mid]
    };
    let mut abs_devs: Vec<f32> = vals.iter().map(|v| (v - median).abs()).collect();
    abs_devs.sort_by(f32::total_cmp);
    let mad = if abs_devs.len() % 2 == 0 {
        0.5 * (abs_devs[mid - 1] + abs_devs[mid])
    } else {
        abs_devs[mid]
    };
    (median, 1.4826 * mad)
}

// ─── Algorithms ─────────────────────────────────────────────────────────────

/// Baseline 1: Original c795faf Sobel XOR (edge=30, density=5%, blockThreshold=12).
fn run_c795faf_sobel(v: &VideoFrames) -> AlgoResult {
    let t0 = Instant::now();
    let mut emits = Vec::new();
    let mut prev_scores = Vec::new();
    let mut edge_base = vec![0u8; SIZE];
    let mut edge_prev = vec![0u8; SIZE];
    let mut edge_curr = vec![0u8; SIZE];
    let mut last_ts = f64::NEG_INFINITY;

    for (i, frame) in v.frames.iter().enumerate() {
        let ts = v.timestamps[i];
        compute_sobel(frame, 30, &mut edge_curr);
        if i == 0 {
            edge_base.copy_from_slice(&edge_curr);
            edge_prev.copy_from_slice(&edge_curr);
            emits.push(ts);
            last_ts = ts;
            continue;
        }
        let main_blocks = xor_blocks_changed(&edge_base, &edge_curr, 5);
        let prev_blocks = xor_blocks_changed(&edge_prev, &edge_curr, 5);
        prev_scores.push(prev_blocks as f32 / CELLS as f32);
        edge_prev.copy_from_slice(&edge_curr);

        if ts - last_ts >= MIN_COOLDOWN_SEC && main_blocks >= 12 {
            emits.push(ts);
            edge_base.copy_from_slice(&edge_curr);
            last_ts = ts;
        }
    }

    AlgoResult {
        algo: "c795faf_sobel12".into(),
        emits,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        prev_scores,
    }
}

/// Baseline 2: Current dilated Sobel + auto motion mask with configurable threshold.
fn run_dilated_automask(v: &VideoFrames, threshold: f32, label: &str) -> AlgoResult {
    let t0 = Instant::now();
    let mut emits = Vec::new();
    let mut prev_scores = Vec::new();
    let mut raw_base = vec![0u8; SIZE];
    let mut raw_prev = vec![0u8; SIZE];
    let mut edge_base = vec![0u8; SIZE];
    let mut edge_prev = vec![0u8; SIZE];
    let mut edge_curr = vec![0u8; SIZE];
    let mut activity = [0.0_f32; CELLS];
    let mut last_ts = f64::NEG_INFINITY;

    for (i, frame) in v.frames.iter().enumerate() {
        let ts = v.timestamps[i];
        compute_sobel(frame, 24, &mut edge_curr);
        if i == 0 {
            raw_base.copy_from_slice(frame);
            raw_prev.copy_from_slice(frame);
            edge_base.copy_from_slice(&edge_curr);
            edge_prev.copy_from_slice(&edge_curr);
            emits.push(ts);
            last_ts = ts;
            continue;
        }

        let mut dyn_mask = 0u64;
        for (idx, &a) in activity.iter().enumerate() {
            if a >= 0.35 {
                dyn_mask |= 1u64 << idx;
            }
        }

        let (bdiffs, ba, bb) = dilated_cell_diffs(&edge_base, &edge_curr);
        let bscore = if ba < 8 && bb < 8 {
            blank_luma_mad(&raw_base, frame)
        } else {
            let mut ch = 0u32;
            let mut act = 0u32;
            for (idx, &d) in bdiffs.iter().enumerate() {
                if (dyn_mask >> idx) & 1 == 1 {
                    continue;
                }
                act += 1;
                if d >= 0.03 {
                    ch += 1;
                }
            }
            if act == 0 { 0.0 } else { ch as f32 / act as f32 }
        };

        let (pdiffs, pa, pb) = dilated_cell_diffs(&edge_prev, &edge_curr);
        let moving = pdiffs.iter().filter(|&&d| d >= 0.03).count() as f32;
        if moving / CELLS as f32 >= 0.55 {
            activity.fill(0.0);
        } else {
            for (idx, &d) in pdiffs.iter().enumerate() {
                let s = if d >= 0.03 { 1.0 } else { 0.0 };
                activity[idx] = activity[idx] * 0.70 + s * 0.30;
            }
        }
        let pscore = if pa < 8 && pb < 8 {
            blank_luma_mad(&raw_prev, frame)
        } else {
            moving / CELLS as f32
        };
        prev_scores.push(pscore);

        raw_prev.copy_from_slice(frame);
        edge_prev.copy_from_slice(&edge_curr);

        if ts - last_ts >= MIN_COOLDOWN_SEC && bscore >= threshold {
            emits.push(ts);
            raw_base.copy_from_slice(frame);
            edge_base.copy_from_slice(&edge_curr);
            last_ts = ts;
        }
    }

    AlgoResult {
        algo: label.into(),
        emits,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        prev_scores,
    }
}

/// Candidate 3: Self-calibrating adaptive median + MAD detector (no fixed per-video cutoff).
/// Tracks rolling median + 1.4826*MAD of `Prev → Curr` dilated-Sobel scores so
/// clean decks stay sensitive while noisy/moving lectures raise their own bar.
fn run_adaptive_median_mad(v: &VideoFrames, k_sigma: f32, label: &str) -> AlgoResult {
    let t0 = Instant::now();
    let mut emits = Vec::new();
    let mut prev_scores = Vec::new();
    let mut raw_base = vec![0u8; SIZE];
    let mut raw_prev = vec![0u8; SIZE];
    let mut edge_base = vec![0u8; SIZE];
    let mut edge_prev = vec![0u8; SIZE];
    let mut edge_curr = vec![0u8; SIZE];
    let mut activity = [0.0_f32; CELLS];
    let mut window: VecDeque<f32> = VecDeque::with_capacity(32);
    let mut last_ts = f64::NEG_INFINITY;

    for (i, frame) in v.frames.iter().enumerate() {
        let ts = v.timestamps[i];
        compute_sobel(frame, 24, &mut edge_curr);
        if i == 0 {
            raw_base.copy_from_slice(frame);
            raw_prev.copy_from_slice(frame);
            edge_base.copy_from_slice(&edge_curr);
            edge_prev.copy_from_slice(&edge_curr);
            emits.push(ts);
            last_ts = ts;
            continue;
        }

        let mut dyn_mask = 0u64;
        for (idx, &a) in activity.iter().enumerate() {
            if a >= 0.35 {
                dyn_mask |= 1u64 << idx;
            }
        }

        let (pdiffs, pa, pb) = dilated_cell_diffs(&edge_prev, &edge_curr);
        let p_moving = pdiffs.iter().filter(|&&d| d >= 0.03).count() as f32;
        let is_hard_cut = p_moving / CELLS as f32 >= 0.55;
        let pscore = if pa < 8 && pb < 8 {
            blank_luma_mad(&raw_prev, frame)
        } else {
            let mut ch = 0u32;
            let mut act = 0u32;
            for (idx, &d) in pdiffs.iter().enumerate() {
                if !is_hard_cut && (dyn_mask >> idx) & 1 == 1 {
                    continue;
                }
                act += 1;
                if d >= 0.03 {
                    ch += 1;
                }
            }
            if act == 0 { 0.0 } else { ch as f32 / act as f32 }
        };

        let (bdiffs, ba, bb) = dilated_cell_diffs(&edge_base, &edge_curr);
        let bscore = if ba < 8 && bb < 8 {
            blank_luma_mad(&raw_base, frame)
        } else {
            let mut ch = 0u32;
            let mut act = 0u32;
            for (idx, &d) in bdiffs.iter().enumerate() {
                if (dyn_mask >> idx) & 1 == 1 {
                    continue;
                }
                act += 1;
                if d >= 0.03 {
                    ch += 1;
                }
            }
            if act == 0 { 0.0 } else { ch as f32 / act as f32 }
        };

        let (median, sigma) = robust_median_sigma(&window);
        let adaptive_thresh = (median + k_sigma * sigma).max(0.08);
        prev_scores.push(pscore);

        if is_hard_cut {
            activity.fill(0.0);
        } else {
            for (idx, &d) in pdiffs.iter().enumerate() {
                let s = if d >= 0.03 { 1.0 } else { 0.0 };
                activity[idx] = activity[idx] * 0.70 + s * 0.30;
            }
        }
        if window.len() == 30 {
            window.pop_front();
        }
        window.push_back(pscore);

        raw_prev.copy_from_slice(frame);
        edge_prev.copy_from_slice(&edge_curr);

        if ts - last_ts >= MIN_COOLDOWN_SEC && (bscore >= adaptive_thresh || is_hard_cut) {
            emits.push(ts);
            raw_base.copy_from_slice(frame);
            edge_base.copy_from_slice(&edge_curr);
            last_ts = ts;
        }
    }

    AlgoResult {
        algo: label.into(),
        emits,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        prev_scores,
    }
}

/// Candidate 4: Stillness-gated dilated Sobel + auto motion mask.
/// Waits for camera pans, zooms, fades, and scrolls to hold still before emitting,
/// while dilated Sobel + auto motion mask preserves brightness/jitter/bullet accuracy.
fn run_stillness_dilated(v: &VideoFrames, still_th: f32, hold_k: u32, emit_th: f32, label: &str) -> AlgoResult {
    let t0 = Instant::now();
    let mut emits = Vec::new();
    let mut prev_scores = Vec::new();
    let mut raw_base = vec![0u8; SIZE];
    let mut raw_prev = vec![0u8; SIZE];
    let mut edge_base = vec![0u8; SIZE];
    let mut edge_prev = vec![0u8; SIZE];
    let mut edge_curr = vec![0u8; SIZE];
    let mut activity = [0.0_f32; CELLS];
    let mut last_ts = f64::NEG_INFINITY;
    let mut calm = 0u32;

    for (i, frame) in v.frames.iter().enumerate() {
        let ts = v.timestamps[i];
        compute_sobel(frame, 24, &mut edge_curr);
        if i == 0 {
            raw_base.copy_from_slice(frame);
            raw_prev.copy_from_slice(frame);
            edge_base.copy_from_slice(&edge_curr);
            edge_prev.copy_from_slice(&edge_curr);
            emits.push(ts);
            last_ts = ts;
            continue;
        }

        // Brightness-invariant fast pixel motion between consecutive frames
        let mut ma = 0i64;
        let mut mb = 0i64;
        let step = 8;
        let cnt = (SIZE / step) as i64;
        for j in (0..SIZE).step_by(step) {
            ma += raw_prev[j] as i64;
            mb += frame[j] as i64;
        }
        let da = ma / cnt;
        let db = mb / cnt;
        let mut diff_sum = 0i64;
        for j in (0..SIZE).step_by(step) {
            diff_sum += ((raw_prev[j] as i64 - da) - (frame[j] as i64 - db)).abs();
        }
        let z_l1 = diff_sum as f32 / (cnt as f32 * 255.0);
        prev_scores.push(z_l1);

        let mut dyn_mask = 0u64;
        for (idx, &a) in activity.iter().enumerate() {
            if a >= 0.35 {
                dyn_mask |= 1u64 << idx;
            }
        }

        let (pdiffs, _, _) = dilated_cell_diffs(&edge_prev, &edge_curr);
        let moving = pdiffs.iter().filter(|&&d| d >= 0.03).count() as f32;
        if moving / CELLS as f32 >= 0.55 {
            activity.fill(0.0);
        } else {
            for (idx, &d) in pdiffs.iter().enumerate() {
                let s = if d >= 0.03 { 1.0 } else { 0.0 };
                activity[idx] = activity[idx] * 0.70 + s * 0.30;
            }
        }

        if z_l1 <= still_th {
            calm += 1;
        } else {
            calm = 0;
        }

        if calm >= hold_k && ts - last_ts >= MIN_COOLDOWN_SEC {
            let (bdiffs, ba, bb) = dilated_cell_diffs(&edge_base, &edge_curr);
            let bscore = if ba < 8 && bb < 8 {
                blank_luma_mad(&raw_base, frame)
            } else {
                let mut ch = 0u32;
                let mut act = 0u32;
                for (idx, &d) in bdiffs.iter().enumerate() {
                    if (dyn_mask >> idx) & 1 == 1 {
                        continue;
                    }
                    act += 1;
                    if d >= 0.03 {
                        ch += 1;
                    }
                }
                if act == 0 { 0.0 } else { ch as f32 / act as f32 }
            };

            if bscore >= emit_th {
                emits.push(ts);
                raw_base.copy_from_slice(frame);
                edge_base.copy_from_slice(&edge_curr);
                last_ts = ts;
                calm = 0;
            }
        }

        raw_prev.copy_from_slice(frame);
        edge_prev.copy_from_slice(&edge_curr);
    }

    AlgoResult {
        algo: label.into(),
        emits,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        prev_scores,
    }
}

/// Candidate 5: Stillness-gated using ONLY dilated Sobel (tests pure edge stillness).
fn run_edge_stillness(v: &VideoFrames, still_th: f32, hold_k: u32, emit_th: f32, label: &str) -> AlgoResult {
    let t0 = Instant::now();
    let mut emits = Vec::new();
    let mut prev_scores = Vec::new();
    let mut raw_base = vec![0u8; SIZE];
    let mut edge_base = vec![0u8; SIZE];
    let mut edge_prev = vec![0u8; SIZE];
    let mut edge_curr = vec![0u8; SIZE];
    let mut activity = [0.0_f32; CELLS];
    let mut last_ts = f64::NEG_INFINITY;
    let mut calm = 0u32;

    for (i, frame) in v.frames.iter().enumerate() {
        let ts = v.timestamps[i];
        compute_sobel(frame, 24, &mut edge_curr);
        if i == 0 {
            raw_base.copy_from_slice(frame);
            edge_base.copy_from_slice(&edge_curr);
            edge_prev.copy_from_slice(&edge_curr);
            emits.push(ts);
            last_ts = ts;
            continue;
        }

        let mut dyn_mask = 0u64;
        for (idx, &a) in activity.iter().enumerate() {
            if a >= 0.35 {
                dyn_mask |= 1u64 << idx;
            }
        }

        let (pdiffs, _, _) = dilated_cell_diffs(&edge_prev, &edge_curr);
        let p_all = pdiffs.iter().filter(|&&d| d >= 0.03).count() as f32;
        let is_hard_cut = p_all / CELLS as f32 >= 0.55;
        let mut pch = 0u32;
        let mut pact = 0u32;
        for (idx, &d) in pdiffs.iter().enumerate() {
            if !is_hard_cut && (dyn_mask >> idx) & 1 == 1 {
                continue;
            }
            pact += 1;
            if d >= 0.03 {
                pch += 1;
            }
        }
        let pscore = if pact == 0 { 0.0 } else { pch as f32 / pact as f32 };
        prev_scores.push(pscore);

        if is_hard_cut {
            activity.fill(0.0);
        } else {
            for (idx, &d) in pdiffs.iter().enumerate() {
                let s = if d >= 0.03 { 1.0 } else { 0.0 };
                activity[idx] = activity[idx] * 0.70 + s * 0.30;
            }
        }

        if pscore <= still_th {
            calm += 1;
        } else {
            calm = 0;
        }

        if calm >= hold_k && ts - last_ts >= MIN_COOLDOWN_SEC {
            let (bdiffs, ba, bb) = dilated_cell_diffs(&edge_base, &edge_curr);
            let bscore = if ba < 8 && bb < 8 {
                blank_luma_mad(&raw_base, frame)
            } else {
                let mut ch = 0u32;
                let mut act = 0u32;
                for (idx, &d) in bdiffs.iter().enumerate() {
                    if (dyn_mask >> idx) & 1 == 1 {
                        continue;
                    }
                    act += 1;
                    if d >= 0.03 {
                        ch += 1;
                    }
                }
                if act == 0 { 0.0 } else { ch as f32 / act as f32 }
            };

            if bscore >= emit_th {
                emits.push(ts);
                raw_base.copy_from_slice(frame);
                edge_base.copy_from_slice(&edge_curr);
                last_ts = ts;
                calm = 0;
            }
        }

        edge_prev.copy_from_slice(&edge_curr);
    }

    AlgoResult {
        algo: label.into(),
        emits,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        prev_scores,
    }
}

// ─── Real Video Decoding via ffmpeg (cached in test-cases/.cache/) ─────────

fn cache_key(cache_dir: &Path, path: &Path, mode: &str) -> PathBuf {
    let _ = fs::create_dir_all(cache_dir);
    let stem = path
        .file_name()
        .map(|s| s.to_string_lossy().replace(|c: char| !c.is_alphanumeric() && c != '_' && c != '-', "_"))
        .unwrap_or_else(|| "video".into());
    let sz = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    cache_dir.join(format!("{stem}_{sz}_{mode}.bin"))
}

fn save_cache(path: &Path, v: &VideoFrames) {
    let Ok(mut f) = File::create(path) else { return };
    let n = v.frames.len() as u32;
    let _ = f.write_all(&n.to_le_bytes());
    let _ = f.write_all(&v.duration_sec.to_le_bytes());
    for ts in &v.timestamps {
        let _ = f.write_all(&ts.to_le_bytes());
    }
    for fr in &v.frames {
        let _ = f.write_all(fr);
    }
}

fn load_cache(path: &Path, name: &str, mode: &str) -> Option<VideoFrames> {
    let mut f = File::open(path).ok()?;
    let mut u32b = [0u8; 4];
    let mut f64b = [0u8; 8];
    f.read_exact(&mut u32b).ok()?;
    let n = u32::from_le_bytes(u32b) as usize;
    f.read_exact(&mut f64b).ok()?;
    let duration_sec = f64::from_le_bytes(f64b);
    let mut timestamps = Vec::with_capacity(n);
    for _ in 0..n {
        f.read_exact(&mut f64b).ok()?;
        timestamps.push(f64::from_le_bytes(f64b));
    }
    let mut frames = Vec::with_capacity(n);
    for _ in 0..n {
        let mut buf = vec![0u8; SIZE];
        f.read_exact(&mut buf).ok()?;
        frames.push(buf);
    }
    Some(VideoFrames {
        name: name.into(),
        mode: mode.into(),
        duration_sec,
        timestamps,
        frames,
    })
}

fn probe_duration(video: &Path) -> f64 {
    let out = Command::new("ffprobe")
        .args(["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0"])
        .arg(video)
        .output();
    out.ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.trim().parse::<f64>().ok())
        .unwrap_or(0.0)
}

fn decode_video(
    video: &Path,
    display_name: &str,
    cache_dir: &Path,
    mode: &str,
    use_cache: bool,
) -> Result<VideoFrames, String> {
    let cpath = cache_key(cache_dir, video, mode);
    if use_cache {
        if let Some(cached) = load_cache(&cpath, display_name, mode) {
            return Ok(cached);
        }
    }

    let duration_sec = probe_duration(video);
    let mut timestamps = Vec::new();
    let mut cmd = Command::new("ffmpeg");
    cmd.args(["-v", "error"]);

    if mode == "turbo" {
        let pts_out = Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-skip_frame",
                "nokey",
                "-show_entries",
                "frame=pts_time",
                "-of",
                "csv=p=0",
            ])
            .arg(video)
            .output()
            .map_err(|e| format!("ffprobe failed: {e}"))?;
        let pts_str = String::from_utf8_lossy(&pts_out.stdout);
        for line in pts_str.lines() {
            if let Ok(t) = line.trim().trim_end_matches(',').parse::<f64>() {
                timestamps.push(t);
            }
        }
        cmd.args(["-skip_frame", "nokey", "-i"])
            .arg(video)
            .args(["-fps_mode", "passthrough"]);
    } else {
        cmd.args(["-i"]).arg(video).args(["-vf", "fps=1,scale=384:216:flags=bilinear"]);
    }

    if mode == "turbo" {
        cmd.args(["-vf", "scale=384:216:flags=bilinear"]);
    }
    cmd.args(["-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let out = cmd.output().map_err(|e| format!("ffmpeg failed: {e}"))?;
    if !out.status.success() {
        return Err(format!("ffmpeg error: {}", String::from_utf8_lossy(&out.stderr)));
    }

    let count = out.stdout.len() / SIZE;
    let mut frames = Vec::with_capacity(count);
    for i in 0..count {
        frames.push(out.stdout[i * SIZE..(i + 1) * SIZE].to_vec());
    }
    if mode == "seq" || timestamps.len() != frames.len() {
        timestamps = (0..frames.len()).map(|i| i as f64).collect();
    }

    let vf = VideoFrames {
        name: display_name.into(),
        mode: mode.into(),
        duration_sec: if duration_sec > 0.0 {
            duration_sec
        } else {
            timestamps.last().copied().unwrap_or(0.0)
        },
        timestamps,
        frames,
    };
    if use_cache {
        save_cache(&cpath, &vf);
    }
    Ok(vf)
}

// ─── Built-in Synthetic Multi-Lecture Suite ─────────────────────────────────

fn make_frame(f: impl Fn(usize, usize) -> u8) -> Vec<u8> {
    let mut buf = vec![0u8; SIZE];
    for y in 0..H {
        for x in 0..W {
            buf[y * W + x] = f(x, y);
        }
    }
    buf
}

fn ppt_deck_template(slide_idx: usize, x: usize, y: usize) -> u8 {
    let title_y0 = 18 + (slide_idx % 3) * 14;
    if (title_y0..=title_y0 + 10).contains(&y) && (24..340).contains(&x) && ((x + slide_idx * 17) % 14) < 10 {
        return 25;
    }
    let body_shift = (slide_idx * 23) % 40;
    if (60..180).contains(&y) && ((y + body_shift) % 22) < 6 && (30..330).contains(&x) && ((x + slide_idx * 11) % 7) < 4 {
        return 45;
    }
    if slide_idx % 2 == 1 && (90..150).contains(&y) && (190..335).contains(&x) && ((x + y) % 12) < 6 {
        return 90;
    }
    244
}

fn build_synthetic_suite() -> Vec<(VideoFrames, usize)> {
    let mut suite = Vec::new();

    // 1. Clean 10-slide PPT (120s, 1fps)
    {
        let mut frames = Vec::new();
        let mut timestamps = Vec::new();
        for t in 0..120 {
            let s = t / 12;
            frames.push(make_frame(|x, y| ppt_deck_template(s, x, y)));
            timestamps.push(t as f64);
        }
        suite.push((VideoFrames { name: "syn_ppt_clean".into(), mode: "seq".into(), duration_sec: 120.0, timestamps, frames }, 10));
    }

    // 2. 6-slide PPT + constantly moving unmasked 2×2 corner webcam (120s, 1fps)
    {
        let mut frames = Vec::new();
        let mut timestamps = Vec::new();
        for t in 0..120 {
            let s = t / 20;
            let cx = 310 + ((t * 17) % 52) as isize;
            let cy = 178 + ((t * 11) % 24) as isize;
            frames.push(make_frame(|x, y| {
                if x >= 288 && y >= 162 {
                    let dx = x as isize - cx;
                    let dy = y as isize - cy;
                    if dx * dx + dy * dy < 140 { 220 } else { 30 }
                } else {
                    ppt_deck_template(s, x, y)
                }
            }));
            timestamps.push(t as f64);
        }
        suite.push((VideoFrames { name: "syn_ppt_webcam".into(), mode: "seq".into(), duration_sec: 120.0, timestamps, frames }, 6));
    }

    // 3. Coaching smartboard: 3 boards slowly filled over 35s each, then cleared (120s, 1fps)
    {
        let mut frames = Vec::new();
        let mut timestamps = Vec::new();
        for t in 0..120 {
            let board = t / 40;
            let phase = (t % 40).min(30); // writes for 30s, pauses 10s, clears at 40s
            let max_y = 30 + phase * 5;
            frames.push(make_frame(|x, y| {
                if y < max_y && y >= 30 && ((y + board * 9) % 18) < 5 && (28..340).contains(&x) && ((x + board * 7) % 6) < 4 {
                    235
                } else {
                    24 // dark smartboard
                }
            }));
            timestamps.push(t as f64);
        }
        suite.push((VideoFrames { name: "syn_coaching_board".into(), mode: "seq".into(), duration_sec: 120.0, timestamps, frames }, 3));
    }

    // 4. MIT OCW chalkboard: 3 board cuts + professor pacing continuously across 20% width (120s, 1fps)
    {
        let mut frames = Vec::new();
        let mut timestamps = Vec::new();
        for t in 0..120 {
            let board = t / 40;
            let prof_x = 80 + ((t * 19) % 220) as isize;
            let jitter = (t % 2) as usize; // 1px camera shake
            frames.push(make_frame(|x, y| {
                let sx = x.saturating_sub(jitter);
                if (x as isize - prof_x).abs() < 22 && y > 60 {
                    return 38; // moving professor silhouette
                }
                if (24..140).contains(&y) && ((y + board * 11) % 20) < 4 && (20..360).contains(&sx) && ((sx + board * 13) % 7) < 4 {
                    220
                } else {
                    52 // green/dark chalkboard
                }
            }));
            timestamps.push(t as f64);
        }
        suite.push((VideoFrames { name: "syn_mit_ocw".into(), mode: "seq".into(), duration_sec: 120.0, timestamps, frames }, 3));
    }

    suite
}

// ─── Reporting ──────────────────────────────────────────────────────────────

fn percentile(sorted: &[f32], p: f32) -> f32 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() - 1) as f32 * p).round() as usize;
    sorted[idx]
}

fn print_report(v: &VideoFrames, expected: Option<usize>) {
    let hrs = (v.duration_sec / 3600.0).max(1e-6);
    let exp_str = expected.map(|e| format!(" | expected~{e}")).unwrap_or_default();
    println!(
        "\n=== {} [{}] — {} frames, {:.1} min{} ===",
        v.name,
        v.mode,
        v.frames.len(),
        v.duration_sec / 60.0,
        exp_str
    );

    let hold_k = if v.mode == "turbo" { 1 } else { 2 };
    let z_still = if v.mode == "turbo" { 0.05 } else { 0.03 };
    let e_still = if v.mode == "turbo" { 0.15 } else { 0.10 };
    let results = vec![
        run_c795faf_sobel(v),
        run_dilated_automask(v, 0.085, "dilated_t0.085"),
        run_dilated_automask(v, 0.250, "dilated_t0.250"),
        run_adaptive_median_mad(v, 6.0, "adaptive_k6.0"),
        run_stillness_dilated(v, z_still, hold_k, 0.085, "zstill_dil0.085"),
        run_stillness_dilated(v, z_still, hold_k, 0.150, "zstill_dil0.150"),
        run_edge_stillness(v, e_still, hold_k, 0.085, "estill_dil0.085"),
        run_edge_stillness(v, e_still, hold_k, 0.150, "estill_dil0.150"),
    ];

    if let Some(ref sample) = results.get(1) {
        let mut ps = sample.prev_scores.clone();
        ps.sort_by(f32::total_cmp);
        println!(
            "  motion p50={:.3}  p75={:.3}  p90={:.3}  p95={:.3}  p99={:.3}  max={:.3}",
            percentile(&ps, 0.50),
            percentile(&ps, 0.75),
            percentile(&ps, 0.90),
            percentile(&ps, 0.95),
            percentile(&ps, 0.99),
            percentile(&ps, 1.00),
        );
    }

    println!(
        "  {:<18} {:>7} {:>10} {:>10}  {}",
        "Algorithm", "Emits", "Per Hour", "Time(ms)", "First timestamps(s)"
    );
    for r in &results {
        let per_hr = r.emits.len() as f64 / hrs;
        let preview: Vec<String> = r.emits.iter().take(12).map(|t| format!("{t:.0}")).collect();
        let suffix = if r.emits.len() > 12 { ", ..." } else { "" };
        println!(
            "  {:<18} {:>7} {:>10.1} {:>10.1}  [{}{}]",
            r.algo,
            r.emits.len(),
            per_hr,
            r.elapsed_ms,
            preview.join(", "),
            suffix
        );
    }
}

fn is_video_file(p: &Path) -> bool {
    matches!(
        p.extension().and_then(|e| e.to_str()).map(|s| s.to_ascii_lowercase()).as_deref(),
        Some("mp4" | "mov" | "mkv" | "webm" | "avi" | "m4v" | "ts")
    )
}

fn collect_videos_recursive(root: &Path, cur: &Path, out: &mut Vec<(PathBuf, String, PathBuf)>) {
    let Ok(entries) = fs::read_dir(cur) else { return };
    for ent in entries.flatten() {
        let p = ent.path();
        let fname = ent.file_name();
        let fname_str = fname.to_string_lossy();
        if fname_str.starts_with('.') {
            continue;
        }
        if p.is_dir() {
            collect_videos_recursive(root, &p, out);
        } else if p.is_file() && is_video_file(&p) {
            let rel = p
                .strip_prefix(root)
                .map(|r| r.to_string_lossy().into_owned())
                .unwrap_or_else(|_| fname_str.into_owned());
            out.push((p, rel, root.join(".cache")));
        }
    }
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let mut synthetic = false;
    let mut use_cache = true;
    let mut mode_opt = "both".to_string();
    let mut inputs: Vec<(PathBuf, String, PathBuf)> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--synthetic" => synthetic = true,
            "--no-cache" => use_cache = false,
            "--mode" if i + 1 < args.len() => {
                mode_opt = args[i + 1].clone();
                i += 1;
            }
            "--dir" if i + 1 < args.len() => {
                let dir = PathBuf::from(&args[i + 1]);
                collect_videos_recursive(&dir, &dir, &mut inputs);
                i += 1;
            }
            other => {
                let p = PathBuf::from(other);
                let name = p
                    .file_name()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| other.into());
                let cache_dir = p.parent().unwrap_or_else(|| Path::new(".")).join(".cache");
                inputs.push((p, name, cache_dir));
            }
        }
        i += 1;
    }

    if synthetic || inputs.is_empty() {
        for (v, exp) in build_synthetic_suite() {
            print_report(&v, Some(exp));
        }
        if inputs.is_empty() && !synthetic {
            println!("\n(Tip: pass --dir ../test-cases or video file paths to benchmark real lectures.)");
        }
        return;
    }

    inputs.sort_by(|a, b| a.1.cmp(&b.1));
    let modes: Vec<&str> = match mode_opt.as_str() {
        "turbo" => vec!["turbo"],
        "seq" => vec!["seq"],
        _ => vec!["turbo", "seq"],
    };

    for (video, display_name, cache_dir) in &inputs {
        for &m in &modes {
            match decode_video(video, display_name, cache_dir, m, use_cache) {
                Ok(v) => print_report(&v, None),
                Err(err) => eprintln!("Failed to decode {} [{}]: {err}", display_name, m),
            }
        }
    }
}
