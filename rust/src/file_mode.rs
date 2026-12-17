//! `--file-worker`: transcribe one audio file in a dedicated worker process.
//!
//! One request per process. Audio is decoded in bounded chunks by
//! `audio_file::FileDecoder`, fed to wavo in bounded windows, and emitted as
//! paragraph frames. The process exits after the result, error or cancel, so
//! the model memory is always released.

use std::io::{self};
use std::ops::ControlFlow;
use std::path::Path;
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use serde_json::{json, Value};
use wavo::{Model, Options};

use crate::audio_file::{FileDecoder, FileError, SR};
use crate::{emit, Args};

const FRAME_MS: u32 = 40;
const PAUSE_BREAK_MS: u32 = 800;
const PROGRESS_MIN_MS: u64 = 200;

struct Progress {
    id: Value,
    total_ms: Option<u64>,
    last_wall: Instant,
    last_done_ms: u64,
}

impl Progress {
    fn new(id: &Value, total_ms: Option<u64>) -> Self {
        Self {
            id: id.clone(),
            total_ms,
            last_wall: Instant::now() - std::time::Duration::from_secs(1),
            last_done_ms: 0,
        }
    }

    fn emit(&mut self, phase: &str, done_ms: u64, force: bool) {
        let now = Instant::now();
        if !force
            && now.duration_since(self.last_wall).as_millis() < 80
            && done_ms.saturating_sub(self.last_done_ms) < PROGRESS_MIN_MS
        {
            return;
        }
        self.last_wall = now;
        self.last_done_ms = done_ms.max(self.last_done_ms);
        let done = self.last_done_ms;
        let mut payload = json!({
            "id": self.id,
            "type": "progress",
            "phase": phase,
            "doneMs": done,
        });
        if let Some(total) = self.total_ms.filter(|total| *total > 0) {
            let percent = ((done as f64 / total as f64) * 100.0).clamp(0.0, 100.0);
            payload["totalMs"] = json!(total);
            payload["percent"] = json!((percent * 10.0).round() / 10.0);
        }
        emit(payload);
    }
}

struct ParagraphBuilder {
    id: Value,
    pause_ms: u32,
    current: String,
    start_ms: u32,
    last_token_ms: u32,
    need_piece_space: bool,
    paragraphs: u64,
    chars: u64,
}

impl ParagraphBuilder {
    fn new(id: &Value, pause_ms: u32) -> Self {
        Self {
            id: id.clone(),
            pause_ms,
            current: String::new(),
            start_ms: 0,
            last_token_ms: 0,
            need_piece_space: false,
            paragraphs: 0,
            chars: 0,
        }
    }

    fn begin_piece(&mut self) {
        if !self.current.is_empty() {
            self.need_piece_space = true;
        }
    }

    fn push_token(&mut self, piece: &str, start_ms: u32) {
        let text = piece.replace('\u{2581}', " ");
        let trimmed = text.trim();
        let has_text = !trimmed.is_empty();
        let is_punct = has_text
            && trimmed.chars().all(|c| ".,!?;:…—–-)\"»”’'".contains(c));
        let is_word = has_text && !is_punct;
        if !self.current.is_empty() && is_word && start_ms.saturating_sub(self.last_token_ms) > self.pause_ms {
            self.flush();
        }
        if self.current.is_empty() {
            if has_text {
                let leading = text.trim_start_matches(' ');
                if !leading.is_empty() {
                    self.start_ms = start_ms;
                    self.current.push_str(leading);
                    self.need_piece_space = false;
                }
            }
            if is_word {
                self.last_token_ms = start_ms;
            }
            return;
        }
        if self.need_piece_space && has_text && !is_punct {
            self.need_piece_space = false;
            if !self.current.ends_with(' ') && !text.starts_with(' ') && !text.starts_with('\u{2581}') {
                self.current.push(' ');
            }
        } else if is_punct {
            self.need_piece_space = false;
        }
        self.current.push_str(&text);
        if is_word {
            self.last_token_ms = start_ms;
        }
    }

    fn flush(&mut self) {
        let text = self.current.trim().to_string();
        self.current.clear();
        self.need_piece_space = false;
        if text.is_empty() {
            return;
        }
        let end_ms = self.last_token_ms.saturating_add(FRAME_MS);
        self.paragraphs += 1;
        self.chars += text.chars().count() as u64;
        emit(json!({
            "id": self.id,
            "type": "segment",
            "startMs": self.start_ms,
            "endMs": end_ms,
            "text": text,
        }));
    }

    fn finish(&mut self) -> (u64, u64) {
        self.flush();
        (self.paragraphs, self.chars)
    }
}

fn emit_error(id: &Value, error: &FileError) {
    emit(json!({
        "id": id,
        "type": "error",
        "code": error.code,
        "message": error.message,
    }));
}

fn emit_cancelled(id: &Value) {
    emit(json!({ "id": id, "type": "cancelled" }));
}

fn check_cancel(id: &Value, cancel: &AtomicBool) -> Option<ExitCode> {
    if cancel.load(Ordering::SeqCst) {
        emit_cancelled(id);
        return Some(ExitCode::SUCCESS);
    }
    None
}

/// Probe pass for containers without a reliable duration: decode everything,
/// discard samples, return exact length. Memory stays bounded.
fn count_samples(path: &str, id: &Value, cancel: &AtomicBool) -> Result<u64, (FileError, bool)> {
    let mut decoder = FileDecoder::open(path).map_err(|error| (error, false))?;
    let mut total: u64 = 0;
    let mut progress = Progress::new(id, None);
    let mut last_report = 0u64;
    let completed = decoder
        .decode(|samples| {
            if cancel.load(Ordering::SeqCst) {
                return false;
            }
            total += samples.len() as u64;
            let done_ms = total * 1000 / SR as u64;
            if done_ms.saturating_sub(last_report) >= 1000 {
                last_report = done_ms;
                progress.emit("probe", done_ms, false);
            }
            true
        })
        .map_err(|error| (error, false))?;
    Ok(if completed { total } else { 0 })
}

fn transcribe_range(
    model: &Model,
    pcm: &[f32],
    global_offset_ms: u64,
    window_ms: u32,
    cancel: &AtomicBool,
    builder: &mut ParagraphBuilder,
    progress: &mut Progress,
) -> Result<(), (FileError, bool)> {
    let mut options = Options::default();
    options.window_ms = Some(window_ms);
    let result = model.transcribe_long(pcm, &options, |piece| {
        if cancel.load(Ordering::SeqCst) {
            return ControlFlow::Break(());
        }
        builder.begin_piece();
        for token in &piece.transcript.tokens {
            let start = (global_offset_ms as u32).saturating_add(token.start_ms);
            builder.push_token(&token.piece, start);
        }
        ControlFlow::Continue(())
    });
    if cancel.load(Ordering::SeqCst) {
        return Err((
            FileError::new("cancelled", "расшифровка отменена"),
            true,
        ));
    }
    match result {
        Ok(_) => {
            let done = (global_offset_ms as u64) + (pcm.len() as u64 * 1000 / SR as u64);
            progress.emit("transcribe", done, false);
            Ok(())
        }
        Err(error) => Err((
            FileError::new("inference", format!("ошибка распознавания: {error}")),
            false,
        )),
    }
}

fn run_transcription(
    model: &Model,
    path: &str,
    id: &Value,
    cancel: &AtomicBool,
    window_ms: u32,
    total_ms: u64,
) -> Result<(u64, u64, f64, f32), (FileError, bool)> {
    let window = window_ms.clamp(5_000, 30_000);
    let buffer_limit_ms = (window as usize * 3).max(60_000).min(180_000);
    let max_buffer = buffer_limit_ms * SR / 1000;

    let mut decoder = FileDecoder::open(path).map_err(|error| (error, false))?;
    let mut builder = ParagraphBuilder::new(id, PAUSE_BREAK_MS);
    let mut progress = Progress::new(id, Some(total_ms));
    let mut buffer: Vec<f32> = Vec::new();
    let mut buffer_start_sample: u64 = 0;
    let mut total_samples: u64 = 0;
    let started = Instant::now();
    let mut cancelled = false;
    let mut transcribe_error: Option<(FileError, bool)> = None;

    let decode_result = decoder.decode(|samples| {
        if cancel.load(Ordering::SeqCst) {
            cancelled = true;
            return false;
        }
        buffer.extend_from_slice(samples);
        total_samples += samples.len() as u64;
        while buffer.len() >= max_buffer {
            let ranges = wavo::split(&buffer, window);
            if ranges.len() <= 1 {
                break;
            }
            let keep_from = ranges.last().map_or(0, |range| range.start);
            for range in &ranges[..ranges.len() - 1] {
                let offset_ms = (buffer_start_sample + range.start as u64) * 1000 / SR as u64;
                if let Err(error) = transcribe_range(
                    model,
                    &buffer[range.clone()],
                    offset_ms,
                    window,
                    cancel,
                    &mut builder,
                    &mut progress,
                ) {
                    transcribe_error = Some(error);
                    return false;
                }
                if cancel.load(Ordering::SeqCst) {
                    cancelled = true;
                    return false;
                }
            }
            if keep_from == 0 {
                break;
            }
            buffer.drain(..keep_from);
            buffer_start_sample += keep_from as u64;
            let done_ms = buffer_start_sample * 1000 / SR as u64;
            progress.emit("transcribe", done_ms, false);
        }
        true
    });
    if let Some(error) = transcribe_error {
        if error.1 || cancel.load(Ordering::SeqCst) {
            return Err((FileError::new("cancelled", "расшифровка отменена"), true));
        }
        return Err(error);
    }
    if let Err(error) = decode_result {
        if cancel.load(Ordering::SeqCst) {
            return Err((FileError::new("cancelled", "расшифровка отменена"), true));
        }
        return Err((error, false));
    }
    if cancelled || cancel.load(Ordering::SeqCst) {
        return Err((FileError::new("cancelled", "расшифровка отменена"), true));
    }

    // Flush the remaining buffer. Preserve the same bounded-range logic.
    if !buffer.is_empty() {
        let ranges = wavo::split(&buffer, window);
        for range in &ranges {
            let offset_ms = (buffer_start_sample + range.start as u64) * 1000 / SR as u64;
            transcribe_range(
                model,
                &buffer[range.clone()],
                offset_ms,
                window,
                cancel,
                &mut builder,
                &mut progress,
            )?;
        }
        buffer.clear();
    }
    if cancel.load(Ordering::SeqCst) {
        return Err((FileError::new("cancelled", "расшифровка отменена"), true));
    }
    let (paragraphs, chars) = builder.finish();
    let inference_seconds = started.elapsed().as_secs_f32();
    let audio_seconds = total_samples as f32 / SR as f32;
    let final_ms = total_samples * 1000 / SR as u64;
    progress.emit("transcribe", final_ms, true);
    Ok((paragraphs, chars, audio_seconds as f64, inference_seconds))
}

/// Entry point after the model has loaded and `ready` was emitted.
pub fn run(model: &Model, args: &Args) -> ExitCode {
    let mut line = String::new();
    let read = io::stdin().read_line(&mut line);
    if read.is_err() || line.trim().is_empty() {
        emit(json!({
            "type": "error",
            "code": "bad-request",
            "message": "файловый воркер ожидает JSON-запрос на stdin",
        }));
        return ExitCode::from(1);
    }
    let request = match serde_json::from_str::<Value>(line.trim()) {
        Ok(value) if value.is_object() => value,
        _ => {
            emit(json!({
                "type": "error",
                "code": "bad-request",
                "message": "некорректный JSON-запрос",
            }));
            return ExitCode::from(1);
        }
    };
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let file = match request.get("file").and_then(Value::as_str) {
        Some(value) if !value.trim().is_empty() => value.trim().to_string(),
        _ => {
            emit_error(&id, &FileError::new("bad-request", "в запросе нет поля file"));
            return ExitCode::from(1);
        }
    };

    let cancel = Arc::new(AtomicBool::new(false));
    let cancel_reader = Arc::clone(&cancel);
    std::thread::spawn(move || {
        let stdin = io::stdin();
        let mut line = String::new();
        loop {
            line.clear();
            match stdin.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
                        if value.get("type").and_then(Value::as_str) == Some("cancel") {
                            cancel_reader.store(true, Ordering::SeqCst);
                            break;
                        }
                    }
                }
            }
        }
    });

    if let Some(code) = check_cancel(&id, &cancel) {
        return code;
    }

    let path = Path::new(&file);
    let initial = match FileDecoder::open(&file) {
        Ok(decoder) => decoder,
        Err(error) => {
            emit_error(&id, &error);
            return ExitCode::from(1);
        }
    };
    let mut total_ms = initial.total_ms();
    drop(initial);
    if total_ms.is_none() {
        match count_samples(&file, &id, &cancel) {
            Ok(0) => {
                if cancel.load(Ordering::SeqCst) {
                    emit_cancelled(&id);
                    return ExitCode::SUCCESS;
                }
                emit_error(&id, &FileError::new("decode", format!("в файле {} нет аудиоданных", path.display())));
                return ExitCode::from(1);
            }
            Ok(samples) => total_ms = Some(samples * 1000 / SR as u64),
            Err((_error, true)) => {
                emit_cancelled(&id);
                return ExitCode::SUCCESS;
            }
            Err((error, _)) => {
                emit_error(&id, &error);
                return ExitCode::from(1);
            }
        }
    }
    if let Some(code) = check_cancel(&id, &cancel) {
        return code;
    }
    let total_ms = total_ms.unwrap_or(0);
    emit(json!({
        "id": id,
        "type": "start",
        "audioSeconds": (total_ms as f64 / 1000.0 * 100.0).round() / 100.0,
        "format": format_name(&file),
    }));

    let result = run_transcription(model, &file, &id, &cancel, args.window_ms, total_ms.max(1));
    match result {
        Err((_, true)) => {
            emit_cancelled(&id);
            ExitCode::SUCCESS
        }
        Err((error, _)) => {
            emit_error(&id, &error);
            ExitCode::from(1)
        }
        Ok((paragraphs, chars, audio_seconds, inference_seconds)) => {
            emit(json!({
                "id": id,
                "type": "result",
                "audioSeconds": (audio_seconds * 100.0).round() / 100.0,
                "inferenceSeconds": (inference_seconds * 100.0).round() / 100.0,
                "paragraphs": paragraphs,
                "chars": chars,
            }));
            ExitCode::SUCCESS
        }
    }
}

fn format_name(path: &str) -> String {
    Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .unwrap_or_else(|| "audio".to_string())
}
