# Hermes: command-provider на Rust-воркере

Проверено на Hermes Agent v1.0.3: встроенный `local_command` вызывает внешнюю обёртку,
а она — `gigaam-worker` с моделью GigaAM v4. Плагин Hermes и каталог Hermes не нужны.

```
Telegram / desktop / gateway
  → Hermes speech.transcription (stt.provider: local_command)
  → HERMES_LOCAL_STT_COMMAND=<wrapper> {input_path} {output_dir}
  → <wrapper> → gigaam-worker (GigaAM v4, Rust, GGUF) → transcript.txt
```

## Конфигурация Hermes

- `stt.enabled: true`, `stt.provider: local_command`, `stt.language: "ru"`.
- `HERMES_LOCAL_STT_COMMAND=/home/hermes/bin/gigaam-stt {input_path} {output_dir}`.
- `stt.local.model` для GigaAM не используется.
- Бинарь `gigaam-worker` и модель (`models/gigaam-v4-e2e-rnnt-Q8_0.gguf`) кладутся в
  постоянный каталог, например `/home/hermes/.dsh/speech-to-text/gigaam/{bin,models}`,
  чтобы переживать пересоздание контейнера. Не в `/tmp`.
- Модель можно скачать заранее: `gigaam-worker --fetch-model --model-dir <dir>`.

## Что делает обёртка

В этом репозитории обёртки нет; на стороне Hermes используется скрипт
`/home/hermes/bin/gigaam-stt` (Python). Его контракт:

- принимает `{input_path}` и `{output_dir}`;
- нормализует любой вход через `ffmpeg` в 16 кГц моно PCM16 WAV;
- для файлов больше ~11 МБ режет аудио на чанки (по паузам, fallback — 200 с);
- вызывает `gigaam-worker --once --model-dir <dir> --backend auto --max-audio-bytes 11000000`,
  передавая WAV как base64 в строке JSON через stdin;
- пишет текст в `{output_dir}/transcript.txt` — Hermes читает первый `.txt` в каталоге.

## Ограничения

- **WAV-протокол диктовки/`--once`**: этот путь принимает только несжатый WAV (RIFF/WAVE,
  PCM 8/16/24/32 бит или float 32/64, `WAVE_FORMAT_EXTENSIBLE`). С 0.7.0 у воркера появился
  отдельный режим `--file-worker` с потоковым декодированием M4A/AAC, MP3, FLAC, OGG/Vorbis и
  WAV по пути к файлу — но описанная здесь Hermes-обёртка его не использует и по-прежнему
  нормализует вход через `ffmpeg` в WAV/base64. OGG/Opus и AMR в файловом режиме 0.7.0
  отклоняются с понятной ошибкой; WebM и AIFF не входят в список поддерживаемых форматов.
- **Лимиты**: `maxAudioBytes` по умолчанию 8 МиБ (примерно 4 минуты 16 кГц моно PCM16),
  строка JSON — 16 МиБ. Длинные голосовые режутся в обёртке.
- **Язык**: поле `language` в запросе воркер принимает для совместимости, но не читает;
  GigaAM v4 сама определяет русский, английский и смешанную речь. Жёсткий выбор языка не
  поддерживается, а провайдер DSH объявляет только `auto`.
- **Таймаут** `local_command` по умолчанию 300 с; на Linux CPU старт воркера ~1,5–1,7 с,
  тёплый инференс короткой фразы ~1,5–2,1 с. В режиме `--once` модель грузится на каждое
  сообщение; на тёплом процессе Hermes вызов OGG 4,17 с занимает ~2,8 с (первый — ~8 с).

## Проверка

1. Прямой вызов обёртки на WAV, OGG/Opus, M4A и AIFF — текст должен совпасть с GigaAM v4.
2. Реальный `transcribe_audio()` Hermes на WAV и OGG/Opus: `success`,
   `provider=local_command`.
3. Холодный старт контейнера и длинное голосовое.

Статус на 2026-12-14: вариант А внедрён на Hermes и проверен на реальных WAV и OGG/Opus;
старый Python-сервер GigaAM v3 остановлен и отключён.
