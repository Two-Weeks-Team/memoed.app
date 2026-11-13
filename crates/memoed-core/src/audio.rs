//! PCM quality screening, deliberately not a speech detector or a place recognizer.
use crate::{CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
pub const MAX_WAV_BYTES: usize = 1024 * 1024;
pub const MAX_SAMPLES: usize = 480_000;
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AudioStatus {
    SignalPresent,
    Rerecord,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AudioReason {
    ZeroPcm,
    DcSignal,
    LowSignal,
    Clipping,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AudioReport {
    pub status: AudioStatus,
    pub reason: Option<AudioReason>,
    pub sample_count: usize,
    pub duration_ms: usize,
    pub clipped_samples: usize,
    pub active_duration_ms: usize,
    pub speech: SpeechStatus,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpeechStatus {
    NotEvaluated,
}
fn u16le(b: &[u8], p: usize) -> u16 {
    u16::from_le_bytes([b[p], b[p + 1]])
}
fn u32le(b: &[u8], p: usize) -> u32 {
    u32::from_le_bytes([b[p], b[p + 1], b[p + 2], b[p + 3]])
}
/// Strict RIFF/WAVE with exactly one 16-byte PCM fmt chunk and one data chunk.
/// Unknown chunks (including odd-byte padding) are allowed within the RIFF boundary.
pub fn audio_gate(wav: &[u8]) -> CoreResult<AudioReport> {
    let invalid = || crate::CoreError::from(ErrorCode::InvalidWav);
    if wav.len() > MAX_WAV_BYTES {
        return Err(ErrorCode::InputTooLarge.into());
    }
    if wav.len() < 12 || wav.len() > MAX_WAV_BYTES || &wav[..4] != b"RIFF" || &wav[8..12] != b"WAVE"
    {
        return Err(invalid());
    }
    if (u32le(wav, 4) as u64) + 8 != wav.len() as u64 {
        return Err(invalid());
    }
    let mut pos = 12;
    let mut format = None;
    let mut pcm = None;
    while pos < wav.len() {
        if wav.len() - pos < 8 {
            return Err(invalid());
        }
        let size = u32le(wav, pos + 4) as usize;
        let start = pos + 8;
        let end = start.checked_add(size).ok_or_else(invalid)?;
        let padded = end.checked_add(size % 2).ok_or_else(invalid)?;
        if padded > wav.len() {
            return Err(invalid());
        }
        match &wav[pos..pos + 4] {
            b"fmt " => {
                if format.is_some() || size != 16 {
                    return Err(invalid());
                }
                format = Some(&wav[start..end]);
            }
            b"data" => {
                if pcm.is_some() {
                    return Err(invalid());
                }
                pcm = Some(&wav[start..end]);
            }
            _ => {}
        }
        pos = padded;
    }
    let fmt = format.ok_or_else(invalid)?;
    let data = pcm.ok_or_else(invalid)?;
    if u16le(fmt, 0) != 1 || u16le(fmt, 2) != 1 || u32le(fmt, 4) != 16000 || u16le(fmt, 14) != 16 {
        return Err(ErrorCode::UnsupportedAudio.into());
    }
    if u32le(fmt, 8) != 32000 || u16le(fmt, 12) != 2 || data.is_empty() || data.len() % 2 != 0 {
        return Err(invalid());
    }
    let n = data.len() / 2;
    if n > MAX_SAMPLES {
        return Err(ErrorCode::DurationExceeded.into());
    }
    let mut sum = 0i64;
    let mut squares = 0u64;
    let mut clipped = 0usize;
    let mut nonzero = false;
    let mut active_samples = 0usize;
    for frame in data.chunks(640) {
        let mut frame_sum = 0i64;
        let mut frame_squares = 0i64;
        for sample in frame.as_chunks::<2>().0 {
            let value = i16::from_le_bytes(*sample) as i64;
            frame_sum += value;
            frame_squares += value * value;
        }
        let count = (frame.len() / 2) as i64;
        if frame_squares * count - frame_sum * frame_sum >= 100 * 100 * count * count {
            active_samples += frame.len() / 2;
        }
    }
    for sample in data.as_chunks::<2>().0 {
        let value = i16::from_le_bytes([sample[0], sample[1]]) as i64;
        sum += value;
        squares += (value * value) as u64;
        clipped += usize::from(value.abs() >= 32760);
        nonzero |= value != 0;
    }
    // Integer variance avoids target-dependent float thresholds. Bounds above fit i128.
    let count = n as i128;
    let energy = (squares as i128) * count;
    let dc = (sum as i128) * (sum as i128);
    let ac = energy - dc;
    let reason = if !nonzero {
        Some(AudioReason::ZeroPcm)
    } else if clipped * 100 >= n {
        Some(AudioReason::Clipping)
    } else if energy > 0 && ac * 100 < energy {
        Some(AudioReason::DcSignal)
    } else if ac < 100 * 100 * count * count || active_samples < 1600 {
        Some(AudioReason::LowSignal)
    } else {
        None
    };
    Ok(AudioReport {
        status: if reason.is_some() {
            AudioStatus::Rerecord
        } else {
            AudioStatus::SignalPresent
        },
        reason,
        sample_count: n,
        duration_ms: n * 1000 / 16000,
        clipped_samples: clipped,
        active_duration_ms: active_samples * 1000 / 16000,
        speech: SpeechStatus::NotEvaluated,
    })
}
