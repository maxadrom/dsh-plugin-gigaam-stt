//! GigaAM v4 (RNNT, Zapformer) dictation worker for the DSH voice-input plugin.
//!
//! A Rust rewrite of the old Python worker: same line-delimited JSON over
//! stdio, but the model runs on wavo (wgpu/Metal or CPU) from a Q8_0 GGUF
//! instead of Python + MLX, so there is no Metal buffer cache to grow to ten
//! gigabytes. The model file decides the architecture: v4 (Zapformer) here,
//! v3 (Conformer) through `--model`.
//!
//! Long-running mode (default):
//!
//!     stdout  {"type": "ready", "model": "rnnt", "modelDir": "/..."}
//!     stdin   {"id": 1, "wav": "<base64 16 kHz mono PCM16 WAV>", "language": "ru"}
//!     stdout  {"id": 1, "type": "result", "text": "...", "audioSeconds": 4.24}
//!     stdout  {"id": 1, "type": "error", "code": "audio"|"inference", "message": "..."}
//!
//! The `code` field is additive: `audio` means the request itself is broken
//! (no `wav`, bad base64, over the size limit, not a decodable WAV), so the
//! host answers the caller immediately instead of retrying with a fresh
//! process; `inference` means the model failed on a valid request. Older
//! binaries omit `code` and older hosts ignore it.
//!
//! One-shot mode (`--once`), used as a fallback when the warm worker dies:
//! one request on stdin, one result on stdout, exit.
//!
//! Audio never touches the disk: no temp files, no logs of the recording.

mod audio;
mod audio_file;
mod file_mode;

use std::io::{self, BufRead, Write};
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};
use std::time::Instant;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use serde_json::{json, Value};
use wavo::{Backend, Model, Options};

/// Name of the GGUF file inside the model directory.
const MODEL_FILE: &str = "gigaam-v4-e2e-rnnt-Q8_0.gguf";
/// Short wavo model name used for downloads.
const MODEL_NAME: &str = "gigaam-v4";
/// wavo's window for GigaAM is 25 s; keep a little margin for chunk cuts.
const DEFAULT_WINDOW_MS: u32 = 24_000;
/// 8 MiB of WAV in base64 is ~11 MiB; leave room for the JSON envelope.
const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;
const DEFAULT_MAX_AUDIO_BYTES: usize = 8 * 1024 * 1024;
/// Download progress is emitted at most once per this many bytes, so a 255 MB
/// pull produces a bounded stream of frames instead of one per network chunk.
const PROGRESS_STEP_BYTES: u64 = 4 * 1024 * 1024;

fn log(message: &str) {
    eprintln!("[gigaam] {message}");
}

struct Args {
    model: Option<PathBuf>,
    model_dir: PathBuf,
    backend: String,
    max_audio_bytes: usize,
    window_ms: u32,
    once: bool,
    fetch_model: bool,
    download: bool,
    has_model: bool,
    allow_download: bool,
    max_requests: u64,
    file_worker: bool,
}

fn default_engine_root() -> PathBuf {
    let home = engine_home(std::env::var("HOME").ok(), std::env::var("USERPROFILE").ok());
    Path::new(&home).join(".dsh").join("speech-to-text").join("gigaam")
}

/// Home directory for the engine root as a pure function over the environment
/// values (tests never touch the process environment).
///
/// `HOME` first — as on macOS and Linux; then `USERPROFILE` — where the
/// plugin's `os.homedir()` resolves on Windows (cmd and PowerShell leave `HOME`
/// unset, so `--fetch-model` used to download the model into the current
/// directory); then the current directory. Empty values behave as unset.
fn engine_home(home: Option<String>, userprofile: Option<String>) -> String {
    home.filter(|value| !value.is_empty())
        .or_else(|| userprofile.filter(|value| !value.is_empty()))
        .unwrap_or_else(|| ".".to_string())
}

fn parse_args() -> Result<Args, String> {
    let engine_root = default_engine_root();
    let mut args = Args {
        model: None,
        model_dir: engine_root.join("models"),
        backend: "auto".to_string(),
        max_audio_bytes: DEFAULT_MAX_AUDIO_BYTES,
        window_ms: DEFAULT_WINDOW_MS,
        once: false,
        fetch_model: false,
        download: false,
        has_model: false,
        allow_download: false,
        max_requests: 0,
        file_worker: false,
    };
    let mut values = std::env::args().skip(1);
    while let Some(flag) = values.next() {
        let mut take = |name: &str| -> Result<String, String> {
            values
                .next()
                .ok_or_else(|| format!("{name}: нужно значение"))
        };
        match flag.as_str() {
            "--model" => args.model = Some(PathBuf::from(take("--model")?)),
            "--model-dir" => args.model_dir = PathBuf::from(take("--model-dir")?),
            "--backend" => {
                let value = take("--backend")?;
                if !matches!(value.as_str(), "auto" | "gpu" | "cpu") {
                    return Err(format!("--backend: неизвестное значение {value}"));
                }
                args.backend = value;
            }
            "--max-audio-bytes" => {
                args.max_audio_bytes = take("--max-audio-bytes")?
                    .parse()
                    .map_err(|_| "--max-audio-bytes: нужно число")?;
            }
            "--window-ms" => {
                args.window_ms = take("--window-ms")?
                    .parse()
                    .map_err(|_| "--window-ms: нужно число")?;
            }
            "--max-requests" => {
                args.max_requests = take("--max-requests")?
                    .parse()
                    .map_err(|_| "--max-requests: нужно число")?;
            }
            "--fetch-model" => args.fetch_model = true,
            "--download" => args.download = true,
            "--has-model" => args.has_model = true,
            "--allow-download" => args.allow_download = true,
            "--once" => args.once = true,
            "--file-worker" => args.file_worker = true,
            "--version" => {
                println!("gigaam-worker {}", env!("CARGO_PKG_VERSION"));
                std::process::exit(0);
            }
            "--help" | "-h" => {
                println!(
                    "gigaam-worker [--model PATH] [--model-dir DIR] [--backend auto|gpu|cpu] \
[--max-audio-bytes N] [--window-ms N] [--max-requests N] [--once] [--file-worker] \
[--fetch-model] [--download] [--has-model] [--allow-download] [--version]"
                );
                std::process::exit(0);
            }
            other => return Err(format!("неизвестный аргумент {other}")),
        }
    }
    if args.max_audio_bytes == 0 {
        args.max_audio_bytes = DEFAULT_MAX_AUDIO_BYTES;
    }
    if args.window_ms == 0 {
        args.window_ms = DEFAULT_WINDOW_MS;
    }
    Ok(args)
}

/// Locate the GGUF without touching the network: an explicit `--model`, the
/// flat file next to it, or a file the Hugging Face cache already holds.
fn model_present(args: &Args) -> Option<PathBuf> {
    if let Some(explicit) = &args.model {
        if explicit.is_file() {
            return Some(explicit.clone());
        }
    }
    let candidate = args.model_dir.join(MODEL_FILE);
    if candidate.is_file() {
        return Some(candidate);
    }
    wavo::hub::Hub::at(&args.model_dir).find(MODEL_NAME)
}

/// Locate the GGUF, downloading it once when allowed.
fn resolve_model(args: &Args) -> Result<PathBuf, String> {
    if let Some(path) = model_present(args) {
        return Ok(path);
    }
    if args.fetch_model || args.allow_download {
        return pull_model(&args.model_dir);
    }
    let missing = args
        .model
        .as_ref()
        .map(|path| path.display().to_string())
        .unwrap_or_else(|| args.model_dir.join(MODEL_FILE).display().to_string());
    Err(format!(
        "файл модели не найден: {missing} (скачать: gigaam-worker --fetch-model --model-dir {})",
        args.model_dir.display()
    ))
}

fn pull_model(model_dir: &Path) -> Result<PathBuf, String> {
    let hub = wavo::hub::Hub::at(model_dir);
    if let Some(found) = hub.find(MODEL_NAME) {
        return Ok(found);
    }
    log(&format!("скачиваю {MODEL_NAME} в {}", model_dir.display()));
    let mut last_report = 0u64;
    let path = hub
        .pull(MODEL_NAME, |progress| {
            if progress.total > 0 && progress.done >= last_report + 32 * 1024 * 1024 {
                last_report = progress.done;
                log(&format!(
                    "{:.0} / {:.0} МБ",
                    progress.done as f64 / 1e6,
                    progress.total as f64 / 1e6
                ));
            }
            ControlFlow::Continue(())
        })
        .map_err(|error| format!("не удалось скачать {MODEL_NAME}: {error}"))?;
    Ok(path)
}

/// Emit one structured failure frame for the `--download` protocol, mapping
/// wavo's error variants onto the localized, safe reasons the UI can display.
fn emit_download_error(error: wavo::Error) {
    use wavo::Error;
    match error {
        Error::Cancelled => emit(json!({ "type": "cancelled" })),
        Error::UnknownModel { name, .. } => emit(json!({
            "type": "fatal",
            "reason": "unknown",
            "message": format!("неизвестная модель {name}")
        })),
        Error::Http { status, message, .. } => {
            let reason = if status.is_some() { "http" } else { "network" };
            let payload = match status {
                Some(code) => json!({
                    "type": "fatal",
                    "reason": reason,
                    "status": code,
                    "message": message,
                }),
                None => json!({ "type": "fatal", "reason": reason, "message": message }),
            };
            emit(payload);
        }
        Error::Hub(message) => emit(json!({ "type": "fatal", "reason": "integrity", "message": message })),
        Error::Io(error) => emit(json!({
            "type": "fatal",
            "reason": "storage",
            "message": error.to_string(),
            "code": format!("{:?}", error.kind()),
        })),
        other => emit(json!({ "type": "fatal", "reason": "unknown", "message": other.to_string() })),
    }
}

/// `--download`: pull the model with structured, throttled progress frames and
/// a final `done`/`fatal`/`cancelled` line. Cancellation is the caller's
/// `SIGTERM`; the partial blob stays in the cache and the next pull resumes it.
fn download_mode(args: &Args) -> std::process::ExitCode {
    if let Some(path) = model_present(args) {
        emit(json!({ "type": "done", "path": path.display().to_string() }));
        return std::process::ExitCode::SUCCESS;
    }
    let hub = wavo::hub::Hub::at(&args.model_dir);
    let mut last_report = 0u64;
    match hub.pull(MODEL_NAME, |progress| {
        if let Some(step) = progress.preparing {
            emit(json!({ "type": "progress", "phase": "loading", "step": format!("{step:?}") }));
        } else if progress.retrying.is_some() {
            emit(json!({
                "type": "progress",
                "phase": "downloading",
                "done": progress.done,
                "total": progress.total,
                "retrying": true,
            }));
            last_report = progress.done;
        } else if progress.done >= last_report + PROGRESS_STEP_BYTES || progress.done >= progress.total {
            last_report = progress.done;
            emit(json!({
                "type": "progress",
                "phase": "downloading",
                "done": progress.done,
                "total": progress.total,
            }));
        }
        ControlFlow::Continue(())
    }) {
        Ok(path) => {
            emit(json!({ "type": "done", "path": path.display().to_string() }));
            std::process::ExitCode::SUCCESS
        }
        Err(error) => {
            emit_download_error(error);
            std::process::ExitCode::from(1)
        }
    }
}

fn load_model(args: &Args, path: &Path) -> Result<Model, String> {
    let explicit = match args.backend.as_str() {
        "gpu" => Some(Backend::Gpu),
        "cpu" => Some(Backend::Cpu),
        _ => None,
    };
    match explicit {
        None => match Model::load(path) {
            Ok(model) => Ok(model),
            Err(error) => {
                log(&format!("GPU не поднялся ({error}), пробую CPU"));
                Model::load_with(path, Backend::Cpu)
                    .map_err(|error| format!("не удалось загрузить модель: {error}"))
            }
        },
        Some(backend) => Model::load_with(path, backend)
            .map_err(|error| format!("не удалось загрузить модель: {error}")),
    }
}

pub(crate) fn emit(payload: Value) {
    let mut stdout = io::stdout().lock();
    let _ = serde_json::to_writer(&mut stdout, &payload);
    let _ = stdout.write_all(b"\n");
    let _ = stdout.flush();
}

/// Stable code of a per-request error frame, read by the host.
///
/// `Audio` — the request itself is broken (no `wav`, bad base64, over the
/// size limit, not a decodable WAV): a fresh process or a CPU retry would fail
/// the same way, so the host reports it immediately. `Inference` — the model
/// failed while the request was valid.
enum ErrorKind {
    Audio,
    Inference,
}

impl ErrorKind {
    fn code(self) -> &'static str {
        match self {
            ErrorKind::Audio => "audio",
            ErrorKind::Inference => "inference",
        }
    }
}

fn transcribe(
    model: &Model,
    request: &Value,
    args: &Args,
) -> Result<(String, f32, f32), (ErrorKind, String)> {
    let encoded = request
        .get("wav")
        .and_then(Value::as_str)
        .ok_or((ErrorKind::Audio, "в запросе нет поля wav".to_string()))?;
    let raw = BASE64
        .decode(encoded)
        .map_err(|error| (ErrorKind::Audio, format!("не удалось разобрать base64: {error}")))?;
    if raw.len() > args.max_audio_bytes {
        return Err((
            ErrorKind::Audio,
            format!(
                "аудиофрагмент слишком большой: {} байт (лимит {})",
                raw.len(),
                args.max_audio_bytes
            ),
        ));
    }
    let decoded = audio::decode_wav(&raw).map_err(|error| (ErrorKind::Audio, error))?;
    if decoded.samples.len() < audio::SR / 10 {
        return Ok((String::new(), decoded.seconds, 0.0));
    }
    let mut options = Options::default();
    options.window_ms = Some(args.window_ms);
    let started = Instant::now();
    let transcript = model
        .transcribe_long(&decoded.samples, &options, |_| ControlFlow::Continue(()))
        .map_err(|error| (ErrorKind::Inference, format!("ошибка распознавания: {error}")))?;
    let inference_seconds = started.elapsed().as_secs_f32();
    Ok((transcript.text.trim().to_string(), decoded.seconds, inference_seconds))
}

fn handle(model: &Model, request: &Value, args: &Args) {
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    match transcribe(model, request, args) {
        Ok((text, seconds, inference_seconds)) => emit(json!({
            "id": id,
            "type": "result",
            "text": text,
            "audioSeconds": (seconds * 100.0).round() / 100.0,
            "inferenceSeconds": (inference_seconds * 100.0).round() / 100.0,
        })),
        Err((kind, message)) => {
            log(&format!("запрос {id} не выполнен: {message}"));
            emit(json!({
                "id": id,
                "type": "error",
                "code": kind.code(),
                "message": message,
            }));
        }
    }
}

fn read_request(line: &str) -> Option<Value> {
    let line = line.trim();
    if line.is_empty() {
        return None;
    }
    if line.len() > MAX_LINE_BYTES {
        log("строка запроса больше лимита, пропускаю");
        return None;
    }
    match serde_json::from_str::<Value>(line) {
        Ok(value) if value.is_object() => Some(value),
        Ok(_) => {
            log("запрос не объект, пропускаю");
            None
        }
        Err(error) => {
            log(&format!("некорректный JSON-запрос: {error}"));
            None
        }
    }
}

fn main() -> std::process::ExitCode {
    let args = match parse_args() {
        Ok(args) => args,
        Err(message) => {
            log(&message);
            return std::process::ExitCode::from(2);
        }
    };

    if args.has_model {
        return match model_present(&args) {
            Some(path) => {
                emit(json!({ "type": "present", "path": path.display().to_string() }));
                std::process::ExitCode::SUCCESS
            }
            None => {
                emit(json!({ "type": "absent" }));
                std::process::ExitCode::SUCCESS
            }
        };
    }

    if args.download {
        return download_mode(&args);
    }

    if args.fetch_model {
        return match resolve_model(&args) {
            Ok(path) => {
                println!("{}", path.display());
                std::process::ExitCode::SUCCESS
            }
            Err(message) => {
                log(&message);
                emit(json!({ "type": "fatal", "message": format!("GigaAM: {message}") }));
                std::process::ExitCode::from(1)
            }
        };
    }

    let model_path = match resolve_model(&args) {
        Ok(path) => path,
        Err(message) => {
            log(&message);
            emit(json!({ "type": "fatal", "message": format!("GigaAM: {message}") }));
            return std::process::ExitCode::from(1);
        }
    };

    let model = match load_model(&args, &model_path) {
        Ok(model) => model,
        Err(message) => {
            log(&message);
            emit(json!({ "type": "fatal", "message": format!("GigaAM: {message}") }));
            return std::process::ExitCode::from(1);
        }
    };
    log(&format!("model loaded from {} on {}", model_path.display(), model.device()));

    if args.once {
        let stdin = io::stdin();
        let mut lines = stdin.lock().lines();
        if let Some(Ok(line)) = lines.next() {
            if let Some(request) = read_request(&line) {
                handle(&model, &request, &args);
            }
        }
        return std::process::ExitCode::SUCCESS;
    }

    emit(json!({
        "type": "ready",
        "model": "rnnt",
        "modelDir": model_path.parent().unwrap_or(Path::new("")).display().to_string(),
    }));

    if args.file_worker {
        return file_mode::run(&model, &args);
    }

    let stdin = io::stdin();
    let lines = stdin.lock().lines();
    let mut served: u64 = 0;
    for line in lines {
        let line = match line {
            Ok(line) => line,
            Err(error) => {
                log(&format!("ошибка чтения stdin: {error}"));
                break;
            }
        };
        let Some(request) = read_request(&line) else {
            continue;
        };
        handle(&model, &request, &args);
        served += 1;
        if args.max_requests > 0 && served >= args.max_requests {
            log(&format!("recycling after {served} requests"));
            break;
        }
    }
    std::process::ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Pins the protocol strings the JS host branches on (additive field,
    /// see the module docs): renaming them would silently change the fallback
    /// behavior for every installed worker.
    #[test]
    fn error_kind_codes_match_the_host_contract() {
        assert_eq!(ErrorKind::Audio.code(), "audio");
        assert_eq!(ErrorKind::Inference.code(), "inference");
    }

    /// The plugin resolves the model under `os.homedir()` (USERPROFILE on
    /// Windows); `--fetch-model` must land the GGUF in the same place.
    #[test]
    fn engine_root_home_prefers_home_then_userprofile_then_cwd() {
        assert_eq!(engine_home(Some("/home/u".into()), None), "/home/u");
        assert_eq!(engine_home(None, Some("C:\\Users\\u".into())), "C:\\Users\\u");
        assert_eq!(engine_home(None, None), ".");
        assert_eq!(engine_home(Some(String::new()), Some("C:\\Users\\u".into())), "C:\\Users\\u");
    }
}
