[🇬🇧 English](README.md) · [🇷🇺 Русский](README.ru.md)

# dsh-plugin-gigaam-stt

Локальное распознавание русской и английской речи для диктовки DeepSeek Harness на
**GigaAM v4 e2e RNNT** (Zapformer). Движок — **Rust-воркер на
[wavo](https://docs.rs/wavo) 0.7.2** (wgpu: Metal / Vulkan / DX12, CPU-фолбэк) с моделью
**GGUF Q8_0** от transcribe.cpp. Прежний Python/MLX-движок удалён.

**Автор:** [maxadrom](https://vk.ru/maxadrom) — ВКонтакте.

## Почему Rust

Python/MLX-движок в простое держал ~3 ГБ и раздувался почти до **11 ГБ** (10,8 ГБ
Metal-кеша, своп). Rust-воркер держит **около 400 МБ** физической памяти
(замеры footprint 304–421 МБ) и мгновенно выгружается.

По скорости — холодный старт (~1 с на загрузку модели), зато тёплая транскрипция
**в разы быстрее** Python: фраза 4,2 с распознаётся за ~35–50 мс.

## Что умеет

- **Готовые бинари** под macOS (arm64/x64), Linux (x64/arm64) и Windows (x64) —
  ставятся платформенными `optionalDependencies`; Rust не нужен.
- **Модель 243 МБ скачивается один раз** при первом использовании (MIT, пинится wavo),
  с живым прогрессом и кнопкой «Отмена» в UI голосового ввода (контракт `preparation`).
- Тёплый воркер, one-shot failover, ограниченная очередь, footprint-guard,
  idle-release и локальный control-сокет.
- Аудио не покидает компьютер и не пишется на диск.
- **Голосовые заметки**: файловый режим воркера (`--file-worker`) и инструмент `transcribe_audio` для аудиофайлов из чата, а также `gigaam-ctl transcribe <file>`. Короткое до 300 с (настраивается) возвращается текстом, длинное сохраняется в `.md` в рабочую папку проекта или выбранную папку. Аудио декодируется потоково, память не растёт с длительностью; файл обрабатывается отдельным процессом, не блокируя диктовку.

## Требования

- DeepSeek Harness `>=0.2.2-rc.5 <0.5.0` (проверено на 0.4.0-rc.1).
- Node.js `^24.22.3 || >=26.13.1` для установки из CLI/исходников (минимум DSH 0.4).
- macOS, Linux или Windows. GPU не обязателен: Metal на macOS, Vulkan/DX12 на
  Linux/Windows, CPU — везде.
- ~400 МБ ОЗУ на воркер и ~250 МБ диска на модель.

## Статус платформ

Готовые бинари публикуются под все платформы ниже, но не все проверены вживую.

| Платформа | Бинари | Проверено вживую |
|---|---|---|
| macOS (Apple Silicon, arm64) | ✅ есть | ✅ проверено |
| Windows x64 | ✅ есть | ✅ проверено (бэкенд CPU) |
| Linux x64 | ✅ есть | ✅ проверено (CPU-фолбэк; GPU/Vulkan не проверялся) |
| Linux arm64 | ✅ есть | ⚠️ собрано в CI, не проверено |
| macOS (Intel, x64) | ✅ есть | ⚠️ собрано в CI, не проверено |
| Windows arm64 | ❌ нет | сборка из исходников |

На Linux x64 проверен опубликованный бинарь 0.6.0 на Ubuntu 24.04 x64 без GPU:
`--backend auto` сам ушёл на CPU (AVX2+FMA), тексты совпали с macOS. GPU/Vulkan-путь и
Linux arm64 вживую не проверялись. Если запустите на Intel-Mac, Linux arm64 или Linux с
GPU — расскажите, как пошло (см. [Обратная связь](#обратная-связь)).

## Быстрая установка

1. Открой **Плагины** в левой боковой панели.
2. Нажми **Добавить плагин**.
3. Введи `dsh-plugin-gigaam-stt` и подтверди.
4. Дождись установки и **включи** плагин.
5. Открой настройки **Голосового ввода**.
6. В поле **«Служба распознавания»** выбери **GigaAM v4 (RNNT)**.

Бандл уже делает GigaAM распознавателем по умолчанию; при первой диктовке скачается
модель 243 МБ. SenseVoice остаётся как запасной.

## Установка из командной строки

```bash
dsh plugin --profile <name> add dsh-plugin-gigaam-stt@0.7.0
```

Скачать модель заранее (до первой диктовки):

```bash
npx gigaam-worker --fetch-model
```

Плагин также появляется во вкладке **Discover** после добавления URL plugin-market
индекса (см. `PUBLISH.md`).

## Как это работает

```
браузер (микрофон) → api-speech-to-text (валидирует base64/WAV)
                   → ctx.speechToText.transcribe()
                   → provider.transcribe({audio, language})
                   → lib/index.js (очередь, один воркер, failover, footprint-guard)
                   → gigaam-worker (JSON-строки по stdio)
                   → wavo: wgpu (Metal/Vulkan/DX12) или CPU + GGUF Q8_0
                   → {text, audioSeconds, inferenceSeconds}
```

- Тёплый воркер: ~35–50 мс на фразу 4,2 с; 120 с — ~1,3 с.
- Холодный старт (загрузка модели) — ~1 с.
- Записи длиннее окна модели (~25 с) режутся по паузам, текст склеивается.
- Failover: если тёплый воркер упал, запрос уходит в одноразовый
  `gigaam-worker --once` (~0,8 с) вместо потери диктовки.

## Интеграция с Hermes (command-provider)

Hermes Agent v1.0.3 подключается без плагина Hermes: через встроенный `local_command` и
внешнюю обёртку, которая нормализует вход через ffmpeg и вызывает `gigaam-worker --once`.
Настройка, контракт обёртки и ограничения — в [docs/HERMES.md](docs/HERMES.md).

## Конфигурация

Патч бандла передаёт `engineRoot` через `dshHomePath`, путь следует за `DSH_HOME`.
Поля записи `gigaam-stt`:

| Поле | По умолчанию | Смысл |
|---|---|---|
| `providerId` | `gigaam-local` | id провайдера в каталоге |
| `engineRoot` | `~/.dsh/speech-to-text/gigaam` | корень с `bin/`, `models/`, `control.sock` |
| `workerPath` | из `bin/` или готового пакета | путь к бинарю воркера |
| `modelPath` | `<engineRoot>/models/gigaam-v4-e2e-rnnt-Q8_0.gguf` | файл GGUF |
| `backend` | `auto` (Windows: `cpu`) | `auto` (GPU, иначе CPU), `gpu`, `cpu`. На Windows по умолчанию CPU: некоторые Intel Vulkan-драйверы роняют воркер; для GPU задай `gpu` + `WGPU_BACKEND=dx12` |
| `windowMs` | `24000` | окно нарезки длинных записей |
| `recycleAfterRequests` | `0` | перезапускать воркер каждые N записей (`0` — никогда) |
| `allowModelDownload` | `true` | скачать GGUF при старте/первом использовании, если нет |
| `maxFootprintBytes` | `1610612736` (1,5 ГиБ) | выгрузить воркер при превышении; `0` — выкл. |
| `modelDir` | `<engineRoot>/models` | каталог с GGUF |
| `maxAudioBytes` | `8388608` | предел размера WAV |
| `maxPending` | `4` | одновременных записей в очереди |
| `startupTimeoutMs` | `120000` | предел на запуск и загрузку модели |
| `inferenceTimeoutMs` | `60000` | предел на одну диктовку |
| `downloadTimeoutMs` | `1800000` | предел на скачивание модели в `prepare()` |
| `progressIntervalMs` | `100` | минимальный интервал между обновлениями прогресса |
| `fileStallTimeoutMs` | `300000` | сколько ждать кадр прогресса файлового воркера, прежде чем считать его зависшим |
| `idleTimeoutMs` | `600000` | через сколько выгружать процесс (`0` — не выгружать) |
| `prewarm` | `true` | прогревать воркер при старте |
| `oneShotFallback` | `true` | разрешить fallback на одноразовый процесс |
| `controlSocket` | `true` | открывать control-сокет |
| `controlSocketPath` | `<engineRoot>/control.sock` | путь сокета |
| `maxLogBytes` | `65536` | сколько держать вывода воркера для диагностики |

### Голосовые заметки

Настройки хранятся в `<engineRoot>/voice-notes.json` и редактируются в секции
**«Голосовые заметки»** на странице плагина: `inlineMaxSeconds` (по умолчанию 300,
`0` — всегда файлом), `outputDir` (пусто — рабочая папка проекта), `timestamps`
(метки времени только в сохранённых Markdown-файлах, не в коротком тексте в чате).
Инструмент `transcribe_audio` сохраняет длинные расшифровки в `<имя>.md` с уникальным
суффиксом при совпадении имени и возвращает агенту путь и превью. CLI на том же ядре:

```bash
npx gigaam-ctl transcribe <file> [--mode auto|inline|file] [--out path]
```

## Управление памятью

Пока плагин запущен, рядом с движком открыт control-сокет (права `0600`):

```bash
npx gigaam-ctl status   # phase, pid, rss/footprint, idleReleaseAt
npx gigaam-ctl free     # остановить воркер, вернуть freedBytes/freedFootprintBytes
npx gigaam-ctl wake     # поднять и прогреть, вернуть coldStartMs
```

Те же операции — через `provider.memory.status()` / `provider.memory.free()`.
`footprintBytes` снимается `/usr/bin/footprint` на macOS; на других платформах —
fallback на `rssBytes` или `undefined`.

## Сборка из исходников (по желанию)

Нужно, только если хотите локальный бинарь или неподдерживаемую платформу
(например, Linux musl). Rust 1.85+ (проверено на 1.100.1):

```bash
cd dsh-plugin-gigaam-stt
./scripts/build-rust-worker.sh
GIGAAM_INSTALL_BIN="$HOME/.dsh/speech-to-text/gigaam/bin/gigaam-worker" \
  ./scripts/build-rust-worker.sh
```

## Диагностика

| Симптом | Причина и что делать |
|---|---|
| Нет `GigaAM v4 (RNNT)` в списке | бандл выключен: Plugins → dsh-plugin-gigaam-stt → On; при `restart-required` перезапустить |
| «воркер не найден» | нет готового бинаря под платформу и пусто в `bin/`: собрать из исходников |
| «файл модели не найден» | скачать GGUF: `npx gigaam-worker --fetch-model` |
| «GPU не поднялся … пробую CPU» | нет GPU-адаптера — воркер уходит на CPU (~5–10× медленнее) |
| Первая диктовка долгая | воркер выгрузился по `idleTimeoutMs`: включить `prewarm`, поднять таймаут или `wake` |
| Текст пустой | запись без речи (тишина) — штатное поведение |
| Воркер выгружается сразу после диктовки | сработал `maxFootprintBytes`: поднять лимит или `0` |
| `gigaam-ctl` отвечает `not-running` | провайдер не запущен или плагин выключен |

## Обратная связь

Нашли баг или не хватает фичи? Быстрее всего починить так:

- **Баг / предложение**:
  [GitHub Issues](https://github.com/maxadrom/dsh-plugin-gigaam-stt/issues/new/choose).
- **Диагностика одной командой**: `npx gigaam-ctl report` — напечатает снимок
  (платформа, версии, воркер/модель, живое состояние, лог воркера) и готовую
  ссылку на issue.

## Ограничения

- Язык: GigaAM v4 определяет русский, английский и смешанную речь сама. Провайдер DSH
  объявляет только `auto` (`info.languages = ['auto']`), поэтому выбор языка в DSH не
  предлагается. Поле `language` в запросе воркер принимает для совместимости, но не
  читает; принудительный выбор языка не поддерживается.
- Обычная диктовка (`speechToText`) по-прежнему принимает только несжатый PCM/float WAV
  (RIFF/WAVE, PCM 8/16/24/32 бит или float 32/64, включая `WAVE_FORMAT_EXTENSIBLE`);
  частота и число каналов могут быть любыми (воркер сам сводит в моно 16 кГц). Файловый
  режим (`transcribe_audio`, `gigaam-ctl transcribe`) дополнительно читает M4A/AAC, MP3,
  FLAC, OGG/Vorbis и WAV с диска без base64. OGG/Opus и AMR в 0.7.0 не поддерживаются —
  возвращается понятная ошибка с подсказкой пересохранить файл.
- `maxAudioBytes` по умолчанию 8 МиБ — это примерно 4 минуты 16 кГц моно PCM16 WAV;
  строка JSON ограничена 16 МиБ. На файловый режим этот лимит не распространяется.
- Потокового распознавания нет: DSH передаёт запись целиком.
- Готовых бинарей нет под Linux musl и Windows arm64 — там сборка из исходников.
- Control-сокет — провайдерская половина; UI DSH пока не показывает память провайдера.
  Прогресс и отмена скачивания модели **показываются** через `preparation`.

## Лицензия и атрибуция

MIT — см. `LICENSE`. Веса GigaAM v4 (Сбер AI / ai-sage) и GGUF-конверсия
(`vladkens/gigaam-v4-e2e-rnnt-gguf`) — MIT; wavo — MIT. См. `NOTICE`.
