# HANDOFF: Linux x64-проверка, сравнение GigaAM v4/v3 и интеграция с Hermes

**Дата:** 2026-12-14
**Кому:** следующему агенту в репозитории `dsh-plugin-gigaam-stt`
**Статус:** исследование и проверки выполнены; код этого репозитория документом не менялся.
**Обновление 2026-12-14:** вариант А уже внедрён на Hermes (см. «Статус внедрения» в разделе 4);
в этом репозитории код по-прежнему не менялся.
**Решение владельца:** интеграцию с Hermes делаем по **варианту А — command-provider, без плагина Hermes и без каталога Hermes**. Подробности в разделе 4.

---

## TL;DR

1. **Linux x64-бинарь воркера рабочий.** Опубликованный `@maxadrom/gigaam-worker-linux-x64-gnu@0.6.0` проверен на Linux-хосте (Ubuntu 24.04 x64, без GPU): `--backend auto` сам ушёл на CPU (`AVX2+FMA, 4 threads`), ошибок нет. Тексты на трёх фикстурах **совпали с macOS M4**.
2. **GigaAM v4 лучше GigaAM v3, который сейчас стоит в Hermes.** На одинаковом аудио: русский — примерно паритет (на простых фразах оба точны), английский — у v4 точное совпадение против транслитерации/искажений у v3. Подробные цифры — в разделах 2–3.
3. **Hermes сейчас использует не Rust-воркер, а Python-сервер с GigaAM v3** (`onnx-asr`, `gigaam-v3-e2e-rnnt`, порт 9121). Его можно заменить нашим Rust-воркером без написания плагина Hermes — через встроенный `local_command`/command-provider.
4. Для `dsh-plugin-gigaam-stt` полезно: зафиксировать Linux x64 как проверенный, добавить Linux CPU smoke-тест, сделать CLI-режим/обёртку под Hermes `local_command` и закрыть известные ограничения (см. раздел 5).

---

## 1. Что где стояло на момент проверки

### Hermes (эталон для сравнения)
- Hermes Agent **v1.0.3**, Docker-контейнер; gateway слушает `9120`, dashboard — `9119`.
- Штатный STT-модуль Hermes: `/opt/hermes/speech/transcription/` (`speech.transcription.transcriber`), вход для gateway — `/opt/hermes/gateway/run_inbound_transcription.py`.
- Активный провайдер в Hermes — встроенный **`local_command`**:
  - `stt.enabled: true`, `stt.language: "ru"`, `stt.provider: local_command`;
  - `HERMES_LOCAL_STT_COMMAND=<wrapper> {input_path} {output_dir}`.
- За `local_command` стоит **Python HTTP-сервер** `gigaam-server.py` на `127.0.0.1:9121` (systemd-юнит `gigaam-asr.service`):
  - модель: **`gigaam-v3-e2e-rnnt`** через `onnx-asr` (HF-кэш `istupakov--gigaam-v3-onnx`, ~852 МБ);
  - обёртка `<wrapper>` шлёт WAV в `POST /transcribe` и пишет ответ в `$output_dir/transcript.txt`;
  - память процесса — ~1,1 ГБ RSS (по данным systemd на момент проверки).
- Пользовательский сценарий: голосовые сообщения из Telegram (OGG/Opus) и desktop/web.

### DSH-плагин (этот репозиторий)
- Версия **0.6.0**, модель **GigaAM v4 e2e RNNT** (Zapformer), GGUF Q8_0 (`gigaam-v4-e2e-rnnt-Q8_0.gguf`, 255 076 352 байта, sha256 `debd6179b9948beba5c60c0944285e577f732610dd50dee1233884e4b46e3e29`).
- Движок — Rust-воркер `gigaam-worker` на `wavo 0.7.2` (wgpu: Metal/Vulkan/DX12 + CPU-фолбэк).
- Протокол: строки JSON по stdio; запрос `{id, wav: "<base64 16 kHz mono WAV>", language}`; ответ `{id, type: "result", text, audioSeconds, inferenceSeconds}`; режимы `--once`, `--download`, `--has-model`, `--fetch-model` (см. [rust/src/main.rs](../rust/src/main.rs)).
- Локальный `~/`-каталог воркера: `~/.dsh/speech-to-text/gigaam/{bin,models,control.sock}`.

---

## 2. Сравнение GigaAM v4 (у нас) vs GigaAM v3 (Hermes)

### 2.1. Замер из [rust/VERIFICATION.md](../rust/VERIFICATION.md)

7 синтезированных фраз (`say`: Milena ru_RU / Samantha en_US), 80 слов, пословный WER к эталону:

| Метрика | GigaAM v3 (Hermes) | GigaAM v4 (наш воркер) |
|---|---:|---:|
| WER, русский (54 слова) | 27,8 % | **22,2 %** |
| WER, английский (26 слов) | 61,5 % | **3,8 %** |
| WER, всего (80 слов) | 38,8 % | **16,2 %** |

Оговорка: это небольшой синтетический срез, а не полноценный бенчмарк на реальных голосовых с микрофона.

### 2.2. Независимая проверка на одинаковых WAV (2026-12-14)

Фикстуры: 16 кГц моно PCM16 WAV (`say` + `ffmpeg`). Для v3 — HTTP-вызов сервера Hermes, для v4 — локальный Rust-воркер (Mac M4, Metal).

| Фраза | GigaAM v3 (Hermes) | GigaAM v4 (Rust-воркер) |
|---|---|---|
| «Привет, это проверка распознавания русской речи в дипсик Хорнессе» | `Привет. Это проверка распознавания русской речи в Dipsikarness.` | `Привет, это проверка распознавания русской речи в дипсик Хорнессе.` |
| «Купи, пожалуйста, хлеб и молоко по дороге домой.» | точно | точно |
| «Почему приложение так долго запускается?» | точно | точно |
| «Please buy bread and milk on your way home.» | `Place by Brathan Milkan Your Way Home.` | `Please buy bread and milk on your way home.` |

Выводы:
- На простом русском разница между v3 и v4 минимальна; v4 чуть аккуратнее в пунктуации/регистре.
- На английском и смешанной речи разница принципиальная: v3 транслитерирует, v4 распознаёт корректно.
- Обе модели не знают имя «Дипсик Харнесс» (v4: «дипсик Хорнессе», v3: «Dipsikarness») — это общий класс ошибок на именах собственных/редких словах.
- В Hermes включён `echo_transcripts` по умолчанию: транскрипт возвращается в чат, так что качество STT пользователь видит сразу.

---

## 3. Проверка Linux x64 (главный новый результат)

**Стенд:** Linux-хост, Ubuntu 24.04 x64, без GPU; 4 потока CPU (AVX2+FMA). Использовался **опубликованный** бинарь из npm, не локальная сборка.

**Бинарь:** `@maxadrom/gigaam-worker-linux-x64-gnu@0.6.0`
- 10 202 208 байт, ELF 64-bit x86-64, stripped, sha256 `cf11c3b0fc63e3429b15a3d179e18c49382cbef6e34047b1775bcb0dd25d4e22`.
- `ldd`: только `libgcc_s.so.1`, `libm.so.6`, `libc.so.6`, динамический загрузчик. Для CPU-фолбэка системный Vulkan не понадобился.

**Модель:** скачана самим воркером (`--fetch-model`) из закреплённого снапшота `vladkens/gigaam-v4-e2e-rnnt-gguf` (коммит `d139db8fea0461923be7d06b832dcbdcd8288b06`), 255 МБ.

**Результаты:**

| Проверка | Результат |
|---|---|
| `--backend auto` | GPU не найден → автоматический CPU-фолбэк; в stderr: `CPU (AVX2+FMA, 4 threads)`; падения нет |
| `--backend cpu` | Работает идентично |
| Старт (загрузка модели) | ~1,5–1,7 с |
| Тёплая транскрибация | ~1,5–2,1 с на фразу длительностью 2,25–4,17 с |
| Память (VmRSS) | ~275 МБ после загрузки/после тёплого запроса |
| Текст на 3 фикстурах | Совпал с macOS M4 (см. таблицу ниже) |

Тексты на Linux (`--backend auto` и `--backend cpu`):

| Фикстура | Длительность | Текст |
|---|---:|---|
| `gigaam-fixture.wav` | 4,17 с | `Привет, это проверка распознавания русской речи в дипсик Хорнессе.` |
| `ru1.wav` («Купи, пожалуйста, хлеб и молоко по дороге домой.») | 3,45 с | `Купи, пожалуйста, хлеб и молоко по дороге домой.` |
| `en1.wav` («Please buy bread and milk on your way home.») | 2,25 с | `Please buy bread and milk on your way home.` |

**Что не проверено:**
- Linux GPU/Vulkan-путь (на тестовом хосте GPU нет; проверен только CPU-фолбэк).
- Linux arm64 (бинарь собран в CI, вживую не запускался).
- Более старые дистрибутивы/glibc (проверялся только Ubuntu 24.04 x64).
- Полноценный DSH desktop на Linux (проверен только сам Rust-воркер; JS-хост/UI DSH на Linux не запускались).

Все временные файлы теста на Linux-хосте удалены; на Hermes и в этом репозитории ничего не менялось.

---

## 4. Решение по Hermes: вариант А — command-provider, без плагина

Владелец выбрал быстрый путь: **не делать Hermes-плагин и не идти в каталог Hermes**. Используем встроенный command-provider Hermes с Rust-воркером.

### Целевая схема

```
Telegram / desktop / gateway
  → Hermes speech.transcription (stt.provider: local_command)
  → HERMES_LOCAL_STT_COMMAND=<wrapper> {input_path} {output_dir}
  → <wrapper> → gigaam-worker (GigaAM v4, Rust, GGUF) → transcript.txt
```

### Что уже известно про контракт Hermes `local_command`

- Hermes сам готовит входной файл: **не-WAV контейнеры (OGG/Opus из Telegram, WebM, M4A и т.п.) конвертируются через ffmpeg в WAV** перед вызовом команды (SILK — через `pilk`).
  - Нюанс: WAV и AIFF считаются «нативными» и отдаются как есть; воркер понимает только WAV. Для AIFF/нестандартных форматов лучше нормализовать в обёртке.
- Команда должна положить текст в **`*.txt` внутри `{output_dir}`** (Hermes читает первый найденный `.txt`).
- Доступные плейсхолдеры: `{input_path}`, `{output_dir}`, `{language}`, `{model}`. Сейчас в Hermes настроено `stt.local.model: "small"` — для GigaAM это поле не нужно/не используется.
- `stt.language: "ru"` сейчас передаётся в команду; **Rust-воркер поле `language` в запросе игнорирует** (в `rust/src/main.rs` читается только `wav`). GigaAM v4 e2e самоопределяет ru/en. Если Hermes-обёртка обещает жёсткий выбор языка — это надо либо реализовать в воркере, либо явно описать как ограничение.
- Таймаут `local_command` по умолчанию 300 с; на Linux CPU старт воркера ~1,5–1,7 с, инференс ~2 с на короткую фразу — укладывается.
- Hermes передаёт путь к временному WAV; обёртке не нужно ничего оставлять после себя.

### Что нужно от `dsh-plugin-gigaam-stt`

Сделать воркер удобным для вызова из Hermes без JS/Node на сервере:

1. **CLI-режим (предпочтительно)** — например:
   ```
   gigaam-worker --once --input-file /path/audio.wav --output-file /path/transcript.txt \
     --model-dir <dir> [--backend auto|cpu]
   ```
   или отдельный маленький бинарь/скрипт `gigaam-stt <input.wav> <output_dir>`.
   Сейчас `--once` ждёт JSON с base64 WAV в stdin и печатает JSON — для Hermes-обёртки это лишний слой, но обёртка на shell/Python тоже сработает.
2. **Инструкция для Hermes** (можно отдельным `docs/HERMES.md` или разделом README): пример обёртки и настройки `HERMES_LOCAL_STT_COMMAND`, где хранить бинарь и модель, как проверить.
3. **Нормализация входа**: для Telegram OGG/Opus Hermes уже отдаёт WAV, но обёртке стоит уметь принять и WAV, и (на всякий случай) AIFF/другой контейнер; либо описать, что вход — только WAV.
4. **Проверка на реальном OGG/Opus**: после внедрения прогнать голосовое из Telegram (или сгенерированный ffmpeg OGG/Opus) через `local_command` и убедиться, что Hermes конвертирует и получает текст.

### Внедрение на стороне Hermes (когда дойдёт очередь)

- Положить Linux-бинарь и модель в постоянные каталоги внутри смонтированного `/home/hermes/...` (например, `~/.dsh/speech-to-text/gigaam/`), чтобы они переживали пересоздание контейнера; **не** в `/tmp`.
- Заменить `HERMES_LOCAL_STT_COMMAND` на новую обёртку (или добавить `stt.providers.<name>: type: command`).
- Старый `gigaam-asr.service`/`gigaam-server.py` (GigaAM v3) оставить как fallback на время проверки; после подтверждения — отключить и убрать из эксплуатации.
- Проверить: голосовое OGG/Opus, WAV, длинное голосовое (>8 МБ WAV — см. ограничения ниже), холодный старт контейнера, `echo_transcripts` в чате.

### Статус внедрения (2026-12-14, уже сделано на стороне Hermes)

Вариант А реализован **вне этого репозитория** — обёрткой на сервере Hermes; менять Rust-воркер
для этого не понадобилось:

- Linux-бинарь `gigaam-worker` 0.6.0 и модель GigaAM v4 разложены в постоянном каталоге
  `/home/hermes/.dsh/speech-to-text/gigaam/{bin,models}` (на смонтированном `/home/hermes`,
  переживают пересоздание контейнера и overlay-обновления).
- Обёртка `/home/hermes/bin/gigaam-stt` (Python, она же в VPS-репозитории как `hermes/gigaam-stt`):
  нормализует вход через ffmpeg в 16 кГц моно PCM16 WAV, при размере >11 МБ режет на чанки
  (по паузам, fallback — 200 с), вызывает `gigaam-worker --once --model-dir … --backend auto
  --max-audio-bytes 11000000` с JSON/base64 WAV через stdin и пишет `$output_dir/transcript.txt`.
- Конфиг Hermes и `.env` не менялись: `stt.provider: local_command`,
  `HERMES_LOCAL_STT_COMMAND=/home/hermes/bin/gigaam-stt {input_path} {output_dir}`; рестарт
  gateway/контейнера не потребовался.
- Старая обёртка сохранена как `/home/hermes/bin/gigaam-stt.v3`; старый `gigaam-asr.service`
  (GigaAM v3, `:9121`) остановлен и **disabled** после успешной проверки (юнит и модель
  оставлены для отката).
- Проверено на Hermes: прямой вызов обёртки на WAV/OGG/M4A/AIFF и реальный
  `transcribe_audio()` на WAV и OGG/Opus → `success`, `provider=local_command`, текст GigaAM v4
  («…дипсик Хорнессе»; старый v3 давал `Dipsikarness`). После отключения v3-сервиса
  транскрибация повторно проверена — работает.
- Фактические тайминги на сервере (CPU 4 потока, без GPU): ~2,8 с на OGG 4,17 с в тёплом
  процессе Hermes (включая запуск воркера и загрузку модели), первый вызов в новом процессе —
  ~8 с за счёт ленивых импортов Hermes. Воркер в режиме `--once` грузит модель на каждое
  сообщение; если понадобится скорость — следующий шаг: тёплый Rust-воркер (демон/сокет),
  конфиг Hermes при этом менять не нужно.
- Для Hermes **CLI-режим воркера больше не обязателен**: обёртка сама собирает base64/JSON.
  Он остаётся полезным улучшением для переиспользования воркера в других интеграциях.

---

## 5. Что полезно взять/сделать в `dsh-plugin-gigaam-stt`

По убыванию пользы:

1. **Зафиксировать Linux x64 в статусах.** В [README.ru.md](../README.ru.md) / `README.md` сейчас Linux x64 — «собрано в CI, не проверено». По результатам раздела 3 его можно перевести в «проверено (CPU-фолбэк)» с оговоркой, что GPU/Vulkan и arm64 не проверялись. В [rust/VERIFICATION.md](../rust/VERIFICATION.md) добавить короткий раздел «Linux x64» с цифрами и текстами.
2. **Linux CPU smoke в CI/release.** Добавить job на `ubuntu-24.04` (или шаг в release-workflow), который запускает `gigaam-worker --backend cpu --once` на короткой WAV-фикстуре и сверяет текст. Это закроет риск регрессий Linux-пути без ручных прогонов.
3. **Command-режим для Hermes (вариант А) — опционально.** Hermes-интеграция уже работает через
   внешнюю Python-обёртку `gigaam-stt` (см. «Статус внедрения» в разделе 4): она сама делает
   ffmpeg-нормализацию/чанки и шлёт base64/JSON в `gigaam-worker --once`. Добавить
   `--input-file/--output-file` в воркер всё ещё полезно для других интеграций и для отказа
   от Python-обёртки, но это уже не блокер.
4. **Ограничения, которые всплывут в Hermes:**
   - **Длинное аудио:** `maxAudioBytes` по умолчанию 8 МБ, лимит строки JSON 16 МБ. Голосовое сообщение длиннее ~4 минут в 16 кГц моно WAV может не пройти. Варианты: поднять лимиты, резать в обёртке или перенести идею `chunking.py` из Hermes (нарезка по паузам).
   - **Форматы:** воркер сейчас принимает только WAV (PCM/float); Hermes `local_command` конвертирует OGG/Opus, но не AIFF. Если DSH когда-нибудь получит файловую транскрибацию или Hermes будет вызываться через command-provider без нормализации — понадобится ffmpeg/Rust-декодер (OGG/Opus/WebM/M4A).
   - **`language` пока не работает:** поле принимается протоколом, но Rust-воркер его не читает. Если это обещано пользователю — реализовать или убрать из описания.
   - **Имена собственные:** обе версии путают «Дипсик Харнесс». В Hermes есть `stt.prompt` и хуки `pre_transcription` (словарные подсказки); можно подсмотреть идею и добавить опциональную пост-коррекцию/словарь в DSH-плагин.
5. **Релизная гигиена для будущего Hermes-плагина (если вернёмся к варианту Б).** В каталоге Hermes бинарники нельзя коммитить: нужен публичный GitHub Actions-сборка с build attestation и checksum. Если сразу добавить sha256/аттестацию к релизам `@maxadrom/gigaam-worker-*`, это пригодится и для npm-потребителей, и для возможного Hermes-плагина/каталога позже.
6. **Что не копировать:** Python-сервер `gigaam-server.py` с `onnx-asr` и ~1,1 ГБ RSS — это legacy-путь Hermes v3; для Hermes лучше Rust-воркер, а для DSH тем более.

---

## 6. Открытые вопросы

- Нужен ли принудительный выбор языка (`ru`/`en`) в воркере, или достаточно автоопределения GigaAM v4?
- Нужна ли поддержка длинных записей (>8 МБ WAV) в DSH/Hermes, и где её делать — в воркере или в адаптере?
- Нужна ли файловая транскрибация (OGG/MP3/видео) в DSH-плагине, или только диктовка WAV?
- Стоит ли добавлять словарь/пост-обработку для имён и терминов?
- Кто и когда проверяет полный DSH на Linux (не только воркер), Linux arm64 и Linux GPU/Vulkan?
- Нужно ли оформлять Hermes-интеграцию как отдельный документ в этом репозитории или достаточно раздела в README?

---

## 7. Как воспроизвести Linux-проверку

Коротко (на Linux x64 с доступом к npm и Hugging Face):

```bash
# 1. Скачать опубликованный Linux-бинарь (можно с любой машины):
npm pack --cache /tmp/npm-cache @maxadrom/gigaam-worker-linux-x64-gnu@0.6.0
tar -xzf maxadrom-gigaam-worker-linux-x64-gnu-0.6.0.tgz

# 2. На Linux-хосте скачать модель (≈255 МБ) в отдельный каталог:
/tmp/gigaam-test/gigaam-worker --fetch-model --model-dir /tmp/gigaam-test/models

# 3. Подать WAV (пример через Python):
python3 - <<'PY'
import base64, json, subprocess
worker = "/tmp/gigaam-test/gigaam-worker"
model_dir = "/tmp/gigaam-test/models"
wav = open("/path/to/audio.wav", "rb").read()
p = subprocess.Popen(
    [worker, "--model-dir", model_dir, "--backend", "auto"],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1,
)
print("ready:", p.stdout.readline().strip())
p.stdin.write(json.dumps({"id": 1, "wav": base64.b64encode(wav).decode(), "language": "ru"}) + "\n")
p.stdin.flush()
print("result:", p.stdout.readline().strip())
p.terminate()
PY
```

Ожидаемый результат: в stderr — `model loaded ... on CPU (...)`; в stdout — JSON с `type: "result"` и текстом. Для времени/памяти смотреть `inferenceSeconds` в ответе и `VmRSS` процесса.

---

## 8. Ссылки

- [rust/VERIFICATION.md](../rust/VERIFICATION.md) — проверки Rust-движка, в т.ч. таблица v4 против v3.
- [README.ru.md](../README.ru.md) / [README.md](../README.md) — статус платформ и описание контракта DSH.
- [rust/src/main.rs](../rust/src/main.rs) — CLI и stdio-протокол `gigaam-worker`.
- [test/e2e.mjs](../test/e2e.mjs) — ручной e2e-харнесс (включая `--rust`, `--cpu`, `--memory`, `--failover`).
- [docs/research-stt-plugins.md](research-stt-plugins.md) — обзор STT-плагинов DSH и кандидатов на развитие.
- Внешние (на Hermes-хосте, вне этого репозитория): `speech/transcription/audio.py`, `speech/transcription/chunking.py`, `speech/transcription/command.py` — источники идей по форматам, нарезке и `pre_transcription`-хукам.

---

## 9. Чек-лист для следующего агента

- [ ] Обновить Linux-статус в `README.ru.md` и `README.md` (Linux x64: проверено на CPU; GPU/Vulkan и arm64 — нет).
- [ ] Добавить раздел «Linux x64» в `rust/VERIFICATION.md` с датой, стендом и цифрами из раздела 3.
- [ ] Добавить/запланировать Linux CPU smoke-тест (CI или release workflow).
- [x] Hermes `local_command` (вариант А) внедрён внешней обёрткой `gigaam-stt` (не в этом
      репозитории; см. «Статус внедрения» в разделе 4) — для проекта остаётся опциональный
      CLI-режим в воркере.
- [ ] Проверить и, если нужно, закрыть: `language` в протоколе, лимит 8 МБ/длинное аудио, форматы кроме WAV, AIFF-край в `local_command`.
- [ ] Опционально: словарь/пост-обработка для имён собственных, build attestation/checksums в релизах воркера.
- [ ] Опционально: проверить полный DSH на Linux, Linux arm64 и GPU/Vulkan.
