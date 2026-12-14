//! WAV decoding for the GigaAM worker: any PCM/float WAV -> 16 kHz mono f32.
//!
//! Mirrors the old Python worker's soundfile/scipy path: decode, downmix,
//! resample with linear interpolation, drop quiet head/tail so the recognizer
//! does not hallucinate on silence.

pub const SR: usize = 16_000;

const SILENCE_RMS: f32 = 0.01;
const EDGE_FRAME_SEC: f32 = 0.02;
const EDGE_PAD_SEC: f32 = 0.15;

pub struct DecodedAudio {
    /// 16 kHz mono samples in [-1, 1], quiet head/tail removed.
    pub samples: Vec<f32>,
    /// Duration of the recording as received, in seconds.
    pub seconds: f32,
}

pub fn decode_wav(raw: &[u8]) -> Result<DecodedAudio, String> {
    let wav = parse_wav(raw)?;
    let seconds = if wav.sample_rate == 0 || wav.channels == 0 {
        0.0
    } else {
        wav.samples.len() as f32 / wav.channels as f32 / wav.sample_rate as f32
    };
    let mono = downmix(&wav.samples, wav.channels);
    let resampled = if wav.sample_rate == SR as u32 {
        mono
    } else {
        resample_linear(&mono, wav.sample_rate, SR as u32)
    };
    let samples = trim_edges(&resampled);
    Ok(DecodedAudio { samples, seconds })
}

struct Wav {
    channels: usize,
    sample_rate: u32,
    samples: Vec<f32>,
}

/// Minimal RIFF/WAVE reader: PCM (8/16/24/32-bit) and IEEE float 32/64.
fn parse_wav(raw: &[u8]) -> Result<Wav, String> {
    if raw.len() < 12 || &raw[0..4] != b"RIFF" || &raw[8..12] != b"WAVE" {
        return Err("не WAV-файл (нет RIFF/WAVE)".into());
    }
    let mut offset = 12usize;
    let mut format: Option<(u16, u16, u32, u16)> = None; // (format, channels, rate, bits)
    let mut data: Option<&[u8]> = None;
    while offset + 8 <= raw.len() {
        let id = &raw[offset..offset + 4];
        let size = u32::from_le_bytes(raw[offset + 4..offset + 8].try_into().unwrap()) as usize;
        let body_start = offset + 8;
        let body_end = body_start.saturating_add(size).min(raw.len());
        if id == b"fmt " && size >= 16 {
            let body = &raw[body_start..body_end];
            let audio_format = u16::from_le_bytes(body[0..2].try_into().unwrap());
            let channels = u16::from_le_bytes(body[2..4].try_into().unwrap());
            let rate = u32::from_le_bytes(body[4..8].try_into().unwrap());
            let bits = u16::from_le_bytes(body[14..16].try_into().unwrap());
            // WAVE_FORMAT_EXTENSIBLE: the real format is the subformat GUID's first two bytes.
            let effective = if audio_format == 0xFFFE && size >= 40 {
                let sub = u16::from_le_bytes(body[24..26].try_into().unwrap());
                sub
            } else {
                audio_format
            };
            format = Some((effective, channels, rate, bits));
        } else if id == b"data" {
            data = Some(&raw[body_start..body_end]);
        }
        // Chunks are word-aligned.
        offset = body_start + size + (size & 1);
        if data.is_some() && format.is_some() {
            break;
        }
    }
    let (format, channels, sample_rate, bits) = format.ok_or("в WAV нет fmt-чанка")?;
    let data = data.ok_or("в WAV нет data-чанка")?;
    let channels = channels as usize;
    if channels == 0 {
        return Err("в WAV 0 каналов".into());
    }
    let samples = match (format, bits) {
        (1, 8) => data.iter().map(|v| (*v as f32 - 128.0) / 128.0).collect(),
        (1, 16) => data
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32_768.0)
            .collect(),
        (1, 24) => data
            .chunks_exact(3)
            .map(|c| {
                let value = i32::from_le_bytes([0, c[0], c[1], c[2]]) >> 8;
                value as f32 / 8_388_608.0
            })
            .collect(),
        (1, 32) => data
            .chunks_exact(4)
            .map(|c| i32::from_le_bytes([c[0], c[1], c[2], c[3]]) as f32 / 2_147_483_648.0)
            .collect(),
        (3, 32) => data
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect(),
        (3, 64) => data
            .chunks_exact(8)
            .map(|c| {
                f64::from_le_bytes([c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]]) as f32
            })
            .collect(),
        (format, bits) => {
            return Err(format!("неподдерживаемый WAV: format={format}, {bits} бит"));
        }
    };
    Ok(Wav { channels, sample_rate, samples })
}

fn downmix(samples: &[f32], channels: usize) -> Vec<f32> {
    if channels <= 1 {
        return samples.iter().copied().map(|v| v.clamp(-1.0, 1.0)).collect();
    }
    samples
        .chunks_exact(channels)
        .map(|frame| {
            let sum: f32 = frame.iter().sum();
            (sum / channels as f32).clamp(-1.0, 1.0)
        })
        .collect()
}

fn resample_linear(input: &[f32], from: u32, to: u32) -> Vec<f32> {
    if input.is_empty() || from == 0 || to == 0 {
        return Vec::new();
    }
    if from == to {
        return input.to_vec();
    }
    let target = ((input.len() as u64 * to as u64) / from as u64).max(1) as usize;
    let step = from as f64 / to as f64;
    let mut out = Vec::with_capacity(target);
    for index in 0..target {
        let position = index as f64 * step;
        let left = position.floor() as usize;
        let right = (left + 1).min(input.len() - 1);
        let t = (position - left as f64) as f32;
        let value = input[left] * (1.0 - t) + input[right] * t;
        out.push(value.clamp(-1.0, 1.0));
    }
    out
}

/// Drop quiet head/tail so GigaAM does not hallucinate on silence.
fn trim_edges(audio: &[f32]) -> Vec<f32> {
    let frame = (EDGE_FRAME_SEC * SR as f32) as usize;
    let count = audio.len() / frame;
    if count < 2 {
        return audio.to_vec();
    }
    let mut loud_first: Option<usize> = None;
    let mut loud_last: Option<usize> = None;
    for index in 0..count {
        let chunk = &audio[index * frame..(index + 1) * frame];
        let rms = (chunk.iter().map(|v| v * v).sum::<f32>() / frame as f32).sqrt();
        if rms > SILENCE_RMS {
            if loud_first.is_none() {
                loud_first = Some(index);
            }
            loud_last = Some(index);
        }
    }
    let (Some(first), Some(last)) = (loud_first, loud_last) else {
        return Vec::new();
    };
    let pad = (EDGE_PAD_SEC * SR as f32) as usize;
    let start = (first * frame).saturating_sub(pad);
    let end = (((last + 1) * frame) + pad).min(audio.len());
    audio[start..end].to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wav_pcm16(samples: &[i16], rate: u32, channels: u16) -> Vec<u8> {
        let data_len = samples.len() * 2;
        let mut out = Vec::with_capacity(44 + data_len);
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(36 + data_len as u32).to_le_bytes());
        out.extend_from_slice(b"WAVE");
        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&channels.to_le_bytes());
        out.extend_from_slice(&rate.to_le_bytes());
        out.extend_from_slice(&(rate * channels as u32 * 2).to_le_bytes());
        out.extend_from_slice(&(channels * 2).to_le_bytes());
        out.extend_from_slice(&16u16.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&(data_len as u32).to_le_bytes());
        for sample in samples {
            out.extend_from_slice(&sample.to_le_bytes());
        }
        out
    }

    #[test]
    fn rejects_non_wav() {
        let error = decode_wav(b"AIFF\x00\x00\x00\x04not a riff wave").err().expect("AIFF must be rejected");
        assert!(error.contains("не WAV"), "unexpected error: {error}");
        let error = decode_wav(b"OggS\x00\x02").err().expect("OGG must be rejected");
        assert!(error.contains("не WAV"), "unexpected error: {error}");
    }

    #[test]
    fn decodes_16k_mono() {
        let samples = vec![0i16; 16_000];
        let raw = wav_pcm16(&samples, 16_000, 1);
        let decoded = decode_wav(&raw).expect("decode");
        assert!((decoded.seconds - 1.0).abs() < 0.01);
        assert!(decoded.samples.is_empty(), "silence is trimmed");
    }

    #[test]
    fn downmixes_and_resamples() {
        let mut samples = Vec::new();
        for _ in 0..4_800 {
            samples.push(8_000i16);
            samples.push(8_000i16);
        }
        let raw = wav_pcm16(&samples, 48_000, 2);
        let decoded = decode_wav(&raw).expect("decode");
        assert!((decoded.seconds - 0.1).abs() < 0.01);
        assert!(decoded.samples.len() > 1_000 && decoded.samples.len() < 1_800);
        assert!(decoded.samples.iter().all(|v| (*v - 0.244).abs() < 0.01));
    }
}
