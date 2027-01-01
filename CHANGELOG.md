# Changelog

## Unreleased

- Новый workflow `tests.yml` на каждое изменение (push в `main`, pull request, вручную) запускает
  JS-тесты на Node 24 и Rust-проверки: юнит-тесты и clippy с ошибками вместо предупреждений
  (включая тестовые цели). Замечания статического анализа на существующем коде устранены по
  существу; существующий smoke-workflow Linux не изменён.
- Индекс рынка честно указывает совместимость 0.7.0: восстановлен диапазон DSH опубликованного
  манифеста (`>=0.2.2-rc.5 <0.4.0`).
- Релиз останавливается до публикации, если версия основного пакета не совпадает с тегом, версии
  worker-манифестов различаются или ссылки на них в основном манифесте указывают на другую версию
  (новый беззависимостный скрипт `scripts/check-release.mjs`, вызывается из релизного workflow
  и ручной публикации основного пакета; логика покрыта тестом).
- Повторный запуск частично провалившегося релиза пропускает уже опубликованные версии
  (`scripts/publish-if-missing.sh`), не падая на них; относится к релизному workflow и ручной
  перепубликации worker-пакета.
- Входные параметры ручной перепубликации worker-пакета передаются в шаги через переменные
  окружения, а не интерполяцией в текст команды.
- Эндпоинт настроек голосовых заметок защищён от чужого источника: изменение настроек (PUT/POST)
  с `sec-fetch-site: cross-site` или с чужим `Origin` (включая «null») отклоняется с 403, запрос без
  `content-type: application/json` — с 415; чтение (GET) и собственный клиент плагина работают без
  изменений. На DSH ≥0.3.0 это дубль уже действующей проверки источника в составе DSH; на DSH 0.2.2-rc.5 (где
  именованные маршруты не проверяются и обработчик получает `peer === undefined`) это единственная
  защита — запросы без `peer`, прошедшие проверку источника, по-прежнему сохраняются.
- Очистка: удалён неиспользуемый предел памяти из стандартных настроек (фактический предел задаёт
  константа), поправлены задвоенный и устаревший комментарии host-половины (включая упоминание
  удалённого Python-воркера), из `.npmignore` убраны остатки Python, в Rust-воркере удалена
  неиспользуемая переменная числа каналов и упрощено завершение потокового ресемплера.
- `gigaam-ctl` можно импортировать как библиотеку: команда выполняется только при непосредственном
  запуске (включая запуск по символической ссылке из `npm`/`npx`), импорт ничего не печатает и не
  завершает процесс.
- Файловый режим: если речь не распознана, пустой Markdown-файл не создаётся (в том числе при явном
  `--out`), результат — текстовый с пустым текстом и причиной `no-speech`; инструмент и CLI
  сообщают «речь не распознана».
- Воркер сообщает свою версию: флаг `gigaam-worker --version` (указан в `--help`), а `gigaam-ctl report`
  печатает строку версии установленного бинаря (прочерк, если флаг не поддерживается или ответа нет).
  Версия крейта Rust равна версии npm-пакета (0.8.1) и поднимается вместе с ней; сообщения о
  неподдерживаемых форматах (OGG/Opus, AMR, сырой AAC) больше не ссылаются на устаревшую версию 0.7.0.
- `gigaam-worker --fetch-model` на Windows скачивает модель в домашний каталог пользователя
  (как плагин): корень движка определяется в порядке `HOME` → `USERPROFILE` → текущий каталог,
  поэтому больше не теряются 243 МБ в подкаталоге текущей папки. Поведение на macOS и Linux
  не изменилось; выбор корня покрыт юнит-тестом чистой функции.
- Вторая сессия DSH больше не перехватывает контрольный сокет: перед заменой существующего файла
  сокета провайдер проверяет коротким соединением, отвечает ли на нём живой провайдер; если да —
  сокет не удаляется и не занимается (второй экземпляр остаётся без контрольного сокета,
  `gigaam-ctl` продолжает управлять первым). При завершении экземпляр удаляет только созданный им
  сокет, устаревший файл без слушателя заменяется как раньше.
- Ошибка самого аудиофрагмента (нет поля `wav`, брак base64, превышение лимита размера, не WAV)
  доходит до пользователя сразу: кадр ошибки воркера получил аддитивное поле `code`
  (`audio` — проблема запроса, `inference` — ошибка модели), и хост больше не запускает
  одноразовый воркер дважды с полной загрузкой модели и не пишет ложное предупреждение
  «тёплый воркер недоступен». Падения, таймауты, ошибки запуска и ошибки модели
  сохраняют прежнюю цепочку отката; старые бинари без кода работают по-прежнему.
- Воркер после любого сбоя (кадр `fatal`, падение или сигнал, таймаут старта или распознавания)
  честно переходит в состояние `standby` без pid: `gigaam-ctl status` и `report` больше не показывают
  бессрочно `starting`/`ready` у несуществующего процесса. Следующая диктовка, как и раньше,
  запускает новый процесс.
- Опоздавшие события и кадры от заменённого процесса воркера игнорируются: выход старого процесса
  после запуска нового больше не роняет свежий воркер.
- Жизненный цикл воркера покрыт автотестами на поддельном воркере без модели
  (`test/worker.test.mjs`): фазы после сбоя, очередь, таймауты, одноразовый откат.

## 0.8.1 — 2026-12-27

- Исправлено описание пакета для npm: укорочено до 255 символов (npm обрезал более длинное посреди слова) и синхронизировано в `package.json`, `locale/en.json`, `locale/ru.json` и `market-index.json`.
- Обзор плагина в DSH переписан на русский (`docs/DETAIL.md`) и дополнен примерами использования: диктовка в чат, короткие и длинные аудиозаметки, CLI `gigaam-ctl transcribe`, настройки «Голосовых заметок», диагностика. Добавлена английская версия `docs/DETAIL.en.md` для `locale/en.json`.
- Workflow публикации переведены на Node.js 24 (`release.yml`, `publish-main.yml`, `publish-worker.yml`).

## 0.8.0 — 2026-12-27

- Поддержка DSH 0.4.0-rc.1: `engines.dsh` расширен с `<0.4.0` до `<0.5.0`, `engines.node` поднят до `^24.22.3 || >=26.13.1` (минимум DSH 0.4); `market-index.json` обновлён.
- Проверено на DSH 0.4.0-rc.1: провайдер `speechToText` (по умолчанию `gigaam-local`, прогресс/отмена/ошибка подготовки, тёплая и `--once` диктовка), инструмент `transcribe_audio` (сырой `ToolDefinition`, Native tool root), owner-only маршрут `/dsh-plugin-gigaam-stt/api/settings` через `webServer`, патч бандла (`!!js dshHomePath`, `defaultProvider`, `dsh.client.inject`) и клиентская секция «Голосовые заметки».
- `transcribe_audio` находит рабочую папку проекта через сервис `workingDirectory` (`ensure()`, затем `get()`) с fallback на `session.header.cwd` для DSH 0.4 (без зависимости от удалённого API делегирования `working_directory`).
- Исправлены права на бинарь воркера в опубликованных worker-пакетах: CI выставляет `+x` после `download-artifact`, проверяет исполнимость до `npm publish` и валит сборку, если в итоговом tarball-е нет `x`-бита (`release.yml`, `publish-worker.yml`, `scripts/verify-worker-package.sh`).
- Резолвер воркера (`lib/worker-path.mjs`) на POSIX проверяет исполняемость кандидатов, best-effort лечит права через `chmod`, пропускает неисполняемый `engine/bin` в пользу worker-пакета и не трогает явный `workerPath`; на Windows поведение прежнее.
- Для устаревшего ручного `engine/bin` без `--file-worker` **голосовые заметки** откатываются на исполняемый worker-пакет (если он есть); явный `workerPath` не подменяется.
- `gigaam-ctl report` показывает выбранный путь воркера, его исполнимость и кандидата из worker-пакета; добавлены автотесты резолвера, fallback файлового режима и CLI.
- Документация и витрина: README переписан (русский основной + английский `README.en.md`), техническая часть вынесена в `docs/ARCHITECTURE.md`, добавлены `docs/DETAIL.md`, `GLOSSARY.md` и индекс `docs/README.md`; обновлены описания плагина в `locale/*.json` и `market-index.json`. Внутренние исследования и планы убраны из публичного дерева.

## 0.7.0 — 2026-12-17

- **Голосовые заметки**: новый файловый режим Rust-воркера `--file-worker` — принимает путь к файлу с диска без base64, потоково декодирует M4A/AAC, MP3, FLAC, OGG/Vorbis и WAV (Symphonia) с ограниченной памятью, отдаёт абзацы с таймстемпами по токенам wavo, прогресс и отмену. OGG/Opus и AMR отклоняются с понятной ошибкой.
- Файл обрабатывается отдельным процессом воркера с той же моделью и выгружается после работы; тёплая диктовка не блокируется и не меняется.
- Инструмент агента `transcribe_audio`: короткие записи (порог по умолчанию 300 с, настраивается, 0 — всегда файлом) возвращаются полным текстом в чат; длинные сохраняются как `<имя>.md` в рабочую папку проекта (или выбранную папку) с уникальным суффиксом при совпадении имени, а инструмент возвращает путь и краткое превью. Переопределение `mode=inline|file` («текстом»/«файлом»); жёсткий лимит inline-символов защищает контекст модели. Метки времени — только в файлах и по настройке.
- CLI `gigaam-ctl transcribe <file> [--mode auto|inline|file] [--out path]` на том же ядре, с прогрессом в stderr и отменой по Ctrl-C.
- Клиентская половина плагина (`lib/client.js`, без сборки): секция «Голосовые заметки» на странице плагина (`plugins.bundle.config`) — порог, папка длинных расшифровок, метки времени. Настройки хранятся в `<engineRoot>/voice-notes.json`, отдаются owner-only endpoint `/dsh-plugin-gigaam-stt/api/settings` (через опциональный `webServer`).
- Честный язык: GigaAM сама определяет русский, английский и смешанную речь; `info.languages = ['auto']`, выбор языка в DSH убран. Поле `language` в протоколе принимается для совместимости и игнорируется.
- Документация: исправлено устаревшее утверждение о пунктуации/регистре GigaAM v4, уточнены `docs/HERMES.md`, `README*.md`, `AGENTS.md`.
- Все пять worker-пакетов и основной пакет версионируются синхронно 0.7.0.

## 0.6.1 — 2026-12-14

- Linux x64 отмечен как проверенный на CPU-фолбэке в `README.md` / `README.ru.md`;
  добавлен раздел «Linux x64» и сравнение v4/v3 на одинаковых WAV в `rust/VERIFICATION.md`.
- Добавлен Linux CPU smoke-тест (`test/linux-smoke.sh`, `.github/workflows/linux-smoke.yml`)
  и прогон в `release.yml` для `linux-x64-gnu`.
- Документация: интеграция с Hermes через `local_command` (`docs/HERMES.md`), ограничения
  по формату входа (только несжатый PCM/float WAV), `maxAudioBytes` и полю `language`.

## 0.6.0 — 2026-12-13

- Подготовка модели через контракт DSH `preparation`: прогресс скачивания в байтах, отмена (частичный файл остаётся в hub-кэше и докачивается при следующей попытке), шаги `check → model → load` и фазы `unprepared/downloading/loading/ready/failed/cancelled`.
- `info` теперь отдаёт `setupEstimate` (диск ~256 МБ, память ~400 МБ, 1–10 мин) и `downloadSources` (`https://huggingface.co`, пусто при `allowModelDownload: false`).
- `transcribe()` возвращает `inferenceSeconds` (замеряет Rust-воркер; fallback на замер в JS для старого бинаря).
- Воркер получил режимы `--download` (структурированный прогресс/ошибки на stdout) и `--has-model` (проверка модели без сети); `resolve_model` теперь находит модель в hub-снапшоте без перекачивания.
- Скачивание больше не запускается скрыто из тёплого воркера: `--allow-download` убран из его argv, загрузкой владеет `preparation`.
- Воркер-пакеты `@maxadrom/gigaam-worker-*` обновлены до 0.6.0 (требуются для `--download`/`--has-model`); публикуются вместе с плагином.

## 0.5.3 — 2026-12-13

- DSH 0.3.x compatibility: widened `engines.dsh` from `<0.3.0` to `<0.4.0`, so the plugin loads on 0.3.0-rc.1 today and stays enabled when 0.3.0 stable ships. Declaration-only change; no code or worker changes.

## 0.5.2 — 2026-12-09

- `gigaam-ctl report`: prints a diagnostic snapshot (platform, versions, worker/model, live state, worker stderr tail) and a pre-filled GitHub issue URL — works even when the provider is not running.
- `gigaam-ctl status` now reports the effective `backend`.
- GitHub issue forms (bug report / feature request) for structured feedback.
- READMEs: platform-status table (Linux and Intel Mac marked as CI-built, not runtime-tested) and a Feedback section.

## 0.5.1 — 2026-12-09

- Windows defaults to the CPU backend (`auto`/`gpu` can crash inside some Intel Vulkan drivers — `igvk64.dll` ACCESS_VIOLATION — before the CPU fallback can run).
- One-shot fallback now survives a native GPU crash: if `auto`/`gpu` dies, it retries on CPU.
- Windows native crash codes are decoded in the error message (e.g. `ACCESS_VIOLATION`, `DLL_NOT_FOUND`).
- Control socket is cleanly disabled on Windows (no named pipe yet).
- Explicit `--model` is passed only when the flat GGUF path exists, so a hub-downloaded model is found without re-downloading.

## 0.5.0 — 2026-12-09

- Cross-platform prebuilt worker binaries via `optionalDependencies` and a GitHub Actions release matrix: macOS arm64/x64, Linux x64/arm64, Windows x64. No local Rust toolchain required to install.
- First-run model auto-download: `allowModelDownload` now defaults to `true`, and the warm worker passes `--allow-download` so a missing GGUF is fetched on demand.
- Plugin display metadata: English and Russian `meta.title` / `meta.description`, an original icon, and a single-image detail document.
- `engines.dsh` pins compatibility to DSH `>=0.2.2-rc.5 <0.3.0`.
- English primary `README.md`; Russian `README.ru.md`; `NOTICE` with model and wavo attribution.
- Bundle platforms widened from macOS to `darwin`, `linux`, `win32`.

## 0.4.0 — 2026-12-07

- Switched to the GigaAM v4 model (Zapformer). The Python/MLX engine was removed; only the Rust worker remains.

## 0.3.x and earlier

- Rust worker (wavo + GGUF) replacing the Python/MLX engine: warm worker, one-shot failover, provider-side memory control, idle release.
