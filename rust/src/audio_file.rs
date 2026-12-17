//! Streaming audio-file decoding for voice notes: any supported container ->
//! 16 kHz mono f32, in bounded chunks, without loading the recording into RAM.
//!
//! The warm dictation path still uses `audio::decode_wav` (a whole WAV in
//! memory, base64 in JSON). This module is only used by `--file-worker`.

use std::fs::File;
use std::io::Read;
use std::path::Path;

use symphonia::core::codecs::audio::{AudioDecoder, AudioDecoderOptions};
use symphonia::core::errors::Error;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, FormatReader, TrackType};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;

pub const SR: usize = 16_000;

/// Failure with a stable, host-facing code and a Russian message.
#[derive(Debug, Clone)]
pub struct FileError {
    pub code: &'static str,
    pub message: String,
}

impl FileError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

fn format_hint() -> &'static str {
    "Поддерживаются WAV, MP3, M4A/AAC, FLAC и OGG/Vorbis."
}

/// Inspect the first bytes and extension for containers/codecs we intentionally
/// reject before Symphonia reports a vague probe error.
fn reject_known_unsupported(path: &Path) -> Result<(), FileError> {
    let mut head = [0u8; 4096];
    let mut file = File::open(path).map_err(|error| FileError::new(
        "file-not-found",
        format!("не удалось открыть файл {}: {error}", path.display()),
    ))?;
    let n = file.read(&mut head).unwrap_or(0);
    let bytes = &head[..n];
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .unwrap_or_default();

    if bytes.starts_with(b"#!AMR") || ext == "amr" || ext == "awb" {
        return Err(FileError::new(
            "unsupported-format",
            "формат AMR/AMR-WB не поддерживается в 0.7.0. Пересохраните запись в M4A, WAV, MP3, FLAC или OGG/Vorbis.",
        ));
    }
    if bytes.starts_with(b"OggS") && bytes.windows(8).any(|window| window == b"OpusHead")
        || ext == "opus"
        || (bytes.starts_with(b"OggS") && bytes.windows(8).any(|window| window == b"OpusTags"))
    {
        return Err(FileError::new(
            "unsupported-format",
            "формат OGG/Opus не поддерживается в 0.7.0. Пересохраните запись в M4A, WAV, MP3, FLAC или OGG/Vorbis.",
        ));
    }
    // Raw ADTS AAC: 12-bit sync word 0xFFF and layer bits 00.
    if (ext == "aac" || ext == "adts")
        && bytes.len() >= 2
        && bytes[0] == 0xFF
        && (bytes[1] & 0xF6) == 0xF0
    {
        return Err(FileError::new(
            "unsupported-format",
            "сырой поток AAC/ADTS не поддерживается в 0.7.0. Сохраните запись в контейнер M4A (.m4a).",
        ));
    }
    Ok(())
}

/// Opened streaming decoder with its duration estimate.
pub struct FileDecoder {
    format: Box<dyn FormatReader>,
    decoder: Box<dyn AudioDecoder>,
    track_id: u32,
    sample_rate: u32,
    total_ms: Option<u64>,
}

impl FileDecoder {
    /// Open and probe a file. No audio is decoded yet.
    pub fn open(path: &str) -> Result<Self, FileError> {
        let path = Path::new(path);
        let meta = std::fs::metadata(path).map_err(|error| {
            let code = if error.kind() == std::io::ErrorKind::NotFound {
                "file-not-found"
            } else {
                "file-unreadable"
            };
            FileError::new(code, format!("не удалось открыть файл {}: {error}", path.display()))
        })?;
        if !meta.is_file() {
            return Err(FileError::new(
                "file-not-found",
                format!("путь не является обычным файлом: {}", path.display()),
            ));
        }
        if meta.len() == 0 {
            return Err(FileError::new("decode", format!("файл пустой: {}", path.display())));
        }
        reject_known_unsupported(path)?;

        let file = File::open(path).map_err(|error| {
            FileError::new("file-unreadable", format!("не удалось открыть файл {}: {error}", path.display()))
        })?;
        let ext = path.extension().and_then(|value| value.to_str());
        let mut hint = Hint::new();
        if let Some(ext) = ext {
            hint.with_extension(&ext.to_ascii_lowercase());
        }
        let source = MediaSourceStream::new(Box::new(file), Default::default());
        let probed = symphonia::default::get_probe().probe(
            &hint,
            source,
            FormatOptions::default(),
            MetadataOptions::default(),
        );
        let format = match probed {
            Ok(format) => format,
            Err(error) => {
                let text = error.to_string();
                return Err(FileError::new(
                    if matches!(error, Error::Unsupported(_)) {
                        "unsupported-format"
                    } else {
                        "decode"
                    },
                    format!("не удалось распознать аудиофайл {}: {text}. {}", path.display(), format_hint()),
                ));
            }
        };
        let track = match format.default_track(TrackType::Audio) {
            Some(track) => track,
            None => {
                return Err(FileError::new(
                    "no-audio",
                    format!("в файле {} нет аудиодорожки", path.display()),
                ));
            }
        };
        let track_id = track.id;
        let params = match track.codec_params.as_ref().and_then(|params| params.audio()).cloned() {
            Some(params) => params,
            None => {
                return Err(FileError::new(
                    "no-audio",
                    format!("в файле {} нет параметров аудиодорожки", path.display()),
                ));
            }
        };
        let sample_rate = params.sample_rate.unwrap_or(0);
        if !(1000..=384_000).contains(&sample_rate) {
            return Err(FileError::new(
                "decode",
                format!("неподдерживаемая частота дискретизации {sample_rate} Гц (допустимо 1–384 кГц)"),
            ));
        }
        let channels = params.channels.as_ref().map_or(1, |channels| channels.count());
        if channels == 0 || channels > 32 {
            return Err(FileError::new(
                "decode",
                format!("неподдерживаемое число каналов: {channels}"),
            ));
        }
        let max_packet = params
            .max_frames_per_packet
            .unwrap_or(0)
            .saturating_mul(channels as u64);
        if max_packet > (1 << 20) {
            return Err(FileError::new(
                "decode",
                format!("слишком большой пакет аудиоданных ({max_packet} отсчётов)"),
            ));
        }
        let codecs = symphonia::default::get_codecs();
        let decoder = match codecs.make_audio_decoder(&params, &AudioDecoderOptions::default()) {
            Ok(decoder) => decoder,
            Err(error) => {
                return Err(FileError::new(
                    "unsupported-format",
                    format!("кодек аудиофайла {} не поддерживается: {error}. {}", path.display(), format_hint()),
                ));
            }
        };
        let total_ms = track
            .num_frames
            .map(|frames| frames.saturating_mul(1000) / u64::from(sample_rate))
            .filter(|value| *value > 0);

        let _ = channels;
        Ok(Self { format, decoder, track_id, sample_rate, total_ms })
    }

    pub fn total_ms(&self) -> Option<u64> {
        self.total_ms
    }

    /// Decode sequentially. Calls `on_samples` with 16 kHz mono chunks bounded by
    /// the decoder packet sizes. Returns `Ok(false)` when `on_samples` asks to stop.
    pub fn decode<F>(&mut self, mut on_samples: F) -> Result<bool, FileError>
    where
        F: FnMut(&[f32]) -> bool,
    {
        let mut resampler = StreamingResampler::new(self.sample_rate, SR as u32);
        let mut frame: Vec<f32> = Vec::new();
        let mut mono: Vec<f32> = Vec::new();
        let mut out: Vec<f32> = Vec::new();
        loop {
            let packet = match self.format.next_packet() {
                Ok(Some(packet)) => packet,
                Ok(None) => break,
                Err(Error::IoError(error)) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
                Err(error) => {
                    return Err(FileError::new(
                        "decode",
                        format!("ошибка чтения аудиофайла: {error}"),
                    ));
                }
            };
            if packet.track_id != self.track_id {
                continue;
            }
            let audio = match self.decoder.decode(&packet) {
                Ok(audio) => audio,
                Err(Error::DecodeError(_)) => continue,
                Err(error) => {
                    return Err(FileError::new(
                        "decode",
                        format!("ошибка декодирования аудио: {error}"),
                    ));
                }
            };
            let channels = audio.spec().channels().count().max(1);
            frame.clear();
            audio.copy_to_vec_interleaved(&mut frame);
            mono.clear();
            if channels == 1 {
                mono.extend_from_slice(&frame);
            } else {
                mono.extend(frame.chunks(channels).map(|chunk| {
                    let sum: f32 = chunk.iter().copied().sum();
                    sum / chunk.len() as f32
                }));
            }
            if mono.is_empty() {
                continue;
            }
            out.clear();
            resampler.process(&mono, &mut out);
            if !out.is_empty() && !on_samples(&out) {
                return Ok(false);
            }
        }
        out.clear();
        resampler.finish(&mut out);
        if !out.is_empty() && !on_samples(&out) {
            return Ok(false);
        }
        Ok(true)
    }
}

/// Streaming mono linear resampler. Constant memory; carries interpolation
/// state across decoder chunks. A 16 kHz stream passes through unchanged.
struct StreamingResampler {
    identity: bool,
    step: f64,
    pos: f64,
    total_in: u64,
    prev: Option<f32>,
}

impl StreamingResampler {
    fn new(from: u32, to: u32) -> Self {
        Self {
            identity: from == to,
            step: from as f64 / to as f64,
            pos: 0.0,
            total_in: 0,
            prev: None,
        }
    }

    fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        if input.is_empty() {
            return;
        }
        if self.identity {
            out.extend_from_slice(input);
            self.total_in += input.len() as u64;
            return;
        }
        let start = self.total_in;
        let end = start + input.len() as u64;
        let mut local: Vec<f32> = Vec::with_capacity(input.len() + 1);
        let local_start: i64;
        match self.prev {
            Some(prev) => {
                local.push(prev);
                local.extend_from_slice(input);
                local_start = start as i64 - 1;
            }
            None => {
                local.extend_from_slice(input);
                local_start = start as i64;
            }
        }
        loop {
            let left = self.pos.floor() as i64;
            let right = left + 1;
            if right >= end as i64 {
                break;
            }
            if left < local_start {
                // Should not happen: previous chunk emitted everything that fits.
                self.pos += self.step;
                continue;
            }
            let li = (left - local_start) as usize;
            let ri = (right - local_start) as usize;
            if ri >= local.len() {
                break;
            }
            let t = (self.pos - left as f64) as f32;
            let value = local[li] * (1.0 - t) + local[ri] * t;
            out.push(value.clamp(-1.0, 1.0));
            self.pos += self.step;
        }
        self.prev = input.last().copied();
        self.total_in = end;
    }

    fn finish(&mut self, out: &mut Vec<f32>) {
        if self.identity || self.total_in == 0 {
            return;
        }
        let end = self.total_in as i64;
        loop {
            let left = self.pos.floor() as i64;
            if left >= end {
                break;
            }
            let right = (left + 1).min(end - 1);
            let (a, b) = match self.prev {
                Some(last) => {
                    let a = if left == end - 1 { last } else { last };
                    (a, if right == left { last } else { last })
                }
                None => break,
            };
            // Only the final tail is handled here; earlier samples were emitted
            // while the corresponding chunk was available. Extrapolate with the
            // last sample, which affects at most one output frame.
            let _ = (a, b, right);
            out.push(a.clamp(-1.0, 1.0));
            self.pos += self.step;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_file(name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "gigaam-audio-file-{}-{}-{}",
            std::process::id(),
            name,
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::write(&path, bytes).unwrap();
        path
    }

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
    fn resampler_identity_and_downsample() {
        let mut r = StreamingResampler::new(16_000, 16_000);
        let mut out = Vec::new();
        r.process(&[0.1, 0.2, 0.3], &mut out);
        assert_eq!(out, vec![0.1, 0.2, 0.3]);

        let mut r = StreamingResampler::new(48_000, 16_000);
        let mut out = Vec::new();
        for chunk in [vec![0.5f32; 48_000], vec![0.25f32; 48_000]] {
            r.process(&chunk, &mut out);
        }
        r.finish(&mut out);
        assert!((out.len() as i64 - 32_000).abs() <= 2, "len={}", out.len());
    }

    #[test]
    fn decodes_wav_in_streaming_chunks() {
        let samples = vec![2_000i16; 8_000];
        let path = temp_file("ok.wav", &wav_pcm16(&samples, 16_000, 1));
        let mut decoder = FileDecoder::open(path.to_str().unwrap()).expect("open wav");
        assert_eq!(decoder.total_ms(), Some(500));
        let mut chunks = 0usize;
        let mut total = 0usize;
        let completed = decoder
            .decode(|chunk| {
                chunks += 1;
                total += chunk.len();
                true
            })
            .expect("decode");
        assert!(completed);
        assert!(chunks >= 1);
        assert_eq!(total, 8_000);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn rejects_opus_and_amr_with_specific_messages() {
        let opus = temp_file("fake.opus", b"OggS\0\x02\0\0\0\0\0\0\0\0\0\0OpusHead\x01");
        let error = FileDecoder::open(opus.to_str().unwrap()).err().expect("opus must fail");
        assert_eq!(error.code, "unsupported-format");
        assert!(error.message.contains("Opus"), "{}", error.message);
        let _ = std::fs::remove_file(opus);

        let amr = temp_file("fake.amr", b"#!AMR\n");
        let error = FileDecoder::open(amr.to_str().unwrap()).err().expect("amr must fail");
        assert_eq!(error.code, "unsupported-format");
        assert!(error.message.contains("AMR"), "{}", error.message);
        let _ = std::fs::remove_file(amr);
    }

    #[test]
    fn rejects_missing_and_empty_files() {
        let missing = std::env::temp_dir().join("gigaam-definitely-missing-audio-file.m4a");
        let error = FileDecoder::open(missing.to_str().unwrap()).err().expect("missing must fail");
        assert_eq!(error.code, "file-not-found");
        let empty = temp_file("empty.wav", b"");
        let error = FileDecoder::open(empty.to_str().unwrap()).err().expect("empty must fail");
        assert_eq!(error.code, "decode");
        let _ = std::fs::remove_file(empty);
    }
}
