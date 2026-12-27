# Права на бинарь воркера и устаревший `~/.dsh/.../bin/gigaam-worker`

Дата: 2026-12-27 · Автор: исследовательский агент · Статус: исследование (первичные источники)

Область: разбор падения `transcribe_audio` после выхода 0.7.0 и системной проблемы
с правами файлов в опубликованных npm-пакетах `@maxadrom/gigaam-worker-*`.

## TL;DR

- **Причина конкретного падения подтверждена:** в `~/.dsh/speech-to-text/gigaam/bin/`
  лежал старый локально собранный бинарь (без `--file-worker`), и резолвер
  `resolveWorkerBinary` **по замыслу** отдаёт приоритет `engineRoot/bin/gigaam-worker`
  перед npm-пакетом (`lib/worker-path.mjs:58-70`). Старый бинарь перекрыл свежий
  npm-пакет 0.7.0. Новый бинарь пользователя — копия `rust/target/release/gigaam-worker`
  (совпадает SHA-256), он содержит `--file-worker` и работает
  (`rust/src/main.rs:125,129,134,453`).
- **Системная проблема подтверждена:** во всех проверенных tarball-ах
  `@maxadrom/gigaam-worker-*` версий **0.7.0, 0.6.1, 0.5.0** по всем 5 платформам
  (15 tarball-ов) бинарь лежит с правами **`-rw-r--r--` (0644)**. В 0.7.0 сам бинарь
  исправен и поддерживает `--file-worker` — сломан только режим файла. Причина
  подтверждена официальной документацией `actions/upload-artifact@v4` («Permission
  Loss»: все файлы получают `644`) и отсутствием `chmod`/проверки в
  `.github/workflows/release.yml` и `.github/workflows/publish-worker.yml`.
- **У обычного пользователя на чистой машине macOS/Linux** `engine/bin` отсутствует,
  поэтому резолвер выберет npm-бинарь с правами 0644, и `spawn()` упадёт с `EACCES`
  уже на обычной диктовке (а также на подготовке/скачивании модели и файловом
  режиме). На локальной машине это воспроизводится буквально: установленный
  профилем npm-бинарь 0.7.0 имеет `-rw-r--r--`, а `spawn` даёт `EACCES`.
- **Вывод:** нужен общий патч **0.7.1** (основной пакет + все 5 worker-пакетов):
  `chmod +x` и проверка прав в обоих workflow, проверка исполняемости и
  best-effort самолечение в резолвере, синхронный бамп версий, запись в
  `market-index.json`, тесты. Ручная замена бинаря у пользователя — не
  единственная проблема: без патча чистые установки ломаются.

## Методика и источники

Проверялись только первичные источники и фактические выводы команд:

- локальный репозиторий `dsh-plugin-gigaam-stt` (код, workflow, тесты, git-история,
  теги) — ссылки на файлы и строки ниже;
- локальное состояние машины: `~/.dsh/speech-to-text/gigaam/bin/*` (stat, shasum,
  `--help`) и установленный профиль
  `~/.dsh/profiles/desktop/node_modules/@maxadrom/gigaam-worker-darwin-arm64`;
- npm registry: `npm view`, скачивание tarball-ов через `dist.tarball`, `tar -tvzf`,
  `shasum -a 256`; отдельный эксперимент с `npm pack`/`npm install` о сохранении
  прав;
- официальные README GitHub Actions:
  [`actions/upload-artifact@v4`](https://github.com/actions/upload-artifact/blob/v4/README.md#permission-loss)
  и [`actions/download-artifact`](https://github.com/actions/download-artifact#maintaining-file-permissions);
- прогон имеющихся тестов: `node --test test/*.test.mjs` (36/36 pass).

---

## 1. Код: как выбирается воркер и где падает старый бинарь

### 1.1 Резолвер

`lib/worker-path.mjs`:

- порядок кандидатов задокументирован и реализован в `resolveWorkerBinary`
  (`lib/worker-path.mjs:1-8,58-70`):
  1. явный `explicitWorkerPath` (если передан) — строки 60-62;
  2. `<engineRoot>/bin/gigaam-worker` (на Windows `.exe`) — строки 21, 63;
  3. бинарь из optionalDependency `@maxadrom/gigaam-worker-<triple>` — строки
     20-21, 40-51, 64-65;
- выбор кандидата — **только `existsSync(candidate)`**, без проверки исполняемости
  (`lib/worker-path.mjs:66-68`); права `X_OK` не проверяются, `chmod` не делается;
- `optionalDependencyBinary()` ищет пакет через
  `require.resolve('@maxadrom/gigaam-worker-<triple>/package.json')` и возвращает
  путь к бинарю, если он существует (`lib/worker-path.mjs:40-51`);
- если ни один кандидат не существует, возвращается `candidates[0]`
  (`lib/worker-path.mjs:69`) — чтобы вызывающий код выдал понятную ошибку.

Как резолвер вызывается:

- `lib/index.js:139-151` (`normalizeConfig`): если в конфиге задан `workerPath`,
  используется он как есть (строки 142-144); иначе вызывается
  `resolveWorkerBinary(engineRoot, null)` (строка 144). То есть порядок из
  гипотезы верен: явный `workerPath` → `engineRoot/bin` → npm-пакет.
- `lib/control.mjs:164` (`gigaam-ctl transcribe`) передаёт `--worker` как
  `explicitWorkerPath`; `lib/control.mjs:292` (`gigaam-ctl report`) вызывает
  `resolveWorkerBinary(engineRoot, null)`.

### 1.2 Какие аргументы получает воркер

- Тёплая диктовка (`lib/index.js:284-299`, `#command`): `--model` (если файл есть),
  `--model-dir`, `--backend`, `--max-audio-bytes`, `--window-ms`, и `--once` или
  `--max-requests`. `--file-worker` здесь не передаётся.
- Файловый режим / `transcribe_audio` (`lib/file-transcribe.mjs:120-132`,
  `workerArgs`): `--model` (если есть), `--model-dir`, `--backend`, `--window-ms`,
  **`--file-worker`** (строка 129). Именно этот процесс запускается из
  `transcribeFile` (`lib/file-transcribe.mjs:235-239`).
- Подготовка/скачивание модели: `--has-model --model-dir ...`
  (`lib/index.js:975-1006`) и `--download --model-dir ...`
  (`lib/index.js:1075-1164`).

### 1.3 Обработка ошибок `spawn` и fallback

- **Файловый режим:** перед spawn проверяется только `existsSync(workerPath)`
  (`lib/file-transcribe.mjs:195-201`). Ошибка `spawn` (`EACCES`) ловится в
  `child.on('error')` и приводит к отказу:
  `GigaAM: не удалось запустить файловый воркер (<path>): <error.message>`
  (`lib/file-transcribe.mjs:491-493`). **Fallback на npm-бинарь или `chmod` нет.**
- **Тёплая диктовка:** аналогично проверяется только `existsSync(command)`
  (`lib/index.js:307-312`), затем `spawn` (`lib/index.js:317-321`); ошибка
  `spawn` уходит в `child.on('error')` → `#fail(...)`:
  `GigaAM: не удалось запустить воркер (<command>): <error.message>`
  (`lib/index.js:332-336`). При отказе `transcribe` пробует `oneShot`
  (`lib/index.js:507-533`), но `oneShot` запускает **тот же** `command`
  (`lib/index.js:547-552`) и тоже получает `EACCES`
  (`lib/index.js:617-619`), после чего ещё раз пробует CPU-oneShot с тем же
  бинарём (`lib/index.js:522-530`). Итог — ошибка, fallback не помогает.
- **Подготовка модели:** `#probeModel` при ошибке spawn возвращает
  `#flatModelPresent()` (`lib/index.js:1004`); `download()` запускает `--download`
  (`lib/index.js:1085`) и при ошибке `spawn` отклоняет подготовку сообщением
  `GigaAM: не удалось запустить скачивание: <error.message>`
  (`lib/index.js:1154-1156`). На чистой машине без модели это значит, что даже
  скачивание модели не стартует, если бинарь не исполняем.

### 1.4 Почему старый бинарь даёт именно ошибку про `--file-worker`

Rust-воркер разбирает аргументы в `rust/src/main.rs:72-137`: `--file-worker`
поддерживается начиная с 0.7.0 (строка 125; в справке — строка 129; запуск
`file_mode::run` — строка 453), неизвестный флаг возвращает
`неизвестный аргумент <arg>` (строка 134).

Проверка старого бинаря пользователя (локальный файл
`~/.dsh/speech-to-text/gigaam/bin/gigaam-worker.bak-20261227-183453`):

```text
$ ~/.dsh/speech-to-text/gigaam/bin/gigaam-worker.bak-20261227-183453 --file-worker --model-dir /tmp
[gigaam] неизвестный аргумент --file-worker
exit=2
```

`lib/file-transcribe.mjs:501-507` ловит в stderr `/--file-worker|неизвестный аргумент/`
и превращает это в сообщение: «установленный воркер не поддерживает файловый режим
(`--file-worker`). Обновите платформенный worker-пакет или соберите воркер из rust/».
Это и есть сценарий падения `transcribe_audio`: инструмент
(`lib/tool.mjs:141-173`) вызывает `transcribeFile` с `config.workerPath`, который был
выбран резолвером как `engineRoot/bin/gigaam-worker` (старый бинарь).

Справка обоих локальных бинарей:

```text
$ ~/.dsh/speech-to-text/gigaam/bin/gigaam-worker --help
gigaam-worker [... --once] [--file-worker] [--fetch-model] [--download] [--has-model] [--allow-download]
$ .../gigaam-worker.bak-20261227-183453 --help
gigaam-worker [... --once] [--fetch-model] [--download] [--has-model] [--allow-download]
```

---

## 2. Откуда взялся старый бинарь в `~/.dsh/.../bin`

Факты с локальной машины:

```text
$ ls -la ~/.dsh/speech-to-text/gigaam/bin/
-rwxr-xr-x  9332960 Dec 27 18:34 gigaam-worker
-rwxr-xr-x  8272608 Dec 27 18:34 gigaam-worker.bak-20261227-183453

$ shasum -a 256 ...
f3009214f40ea059ed4837f6c04b56c48cbb92a8a260f75e9a170f6b71c291f4  gigaam-worker
f1626165de0238ddd3129cdc1030b9ee1e10df494ff3f89c0218c5bf15f0732a  gigaam-worker.bak-20261227-183453
f3009214f40ea059ed4837f6c04b56c48cbb92a8a260f75e9a170f6b71c291f4  rust/target/release/gigaam-worker
```

- Новый `gigaam-worker` побайтно совпадает с `rust/target/release/gigaam-worker`
  (сборка от 2026-12-17 15:45, SHA-256 `f3009214...`), то есть пользователь
  скопировал свежую локальную сборку из `rust/target/release/`.
- Старый `.bak` имеет размер 8 272 608 байт и SHA-256 `f1626165...`. Его хэш
  **не совпадает** ни с одним опубликованным бинарём `darwin-arm64` версий
  0.5.0/0.6.0/0.6.1/0.7.0 (см. раздел 3) — это локальная сборка, а не скачанный
  npm-пакет. По флагам (`--download`, `--has-model`, но без `--file-worker`) он
  соответствует исходникам 0.6.x: `--download`/`--has-model` появились в
  0.6.0 (`git log`: коммит `e7dba39` от 2026-12-14), а `--file-worker` — в
  0.7.0 (`4dbb08d` от 2026-12-17, тег `v0.7.0` указывает на `4dbb08d`).
- Метаданные: `birth` файла `gigaam-worker` — 2026-12-07 20:38:04, время до
  первого коммита репозитория (`13d51f8`, 2026-12-09 10:20:23) и до тега
  `v0.5.0`. Это согласуется с ручной dev-установкой через
  `GIGAAM_INSTALL_BIN` ещё на этапе разработки.
- `scripts/build-rust-worker.sh:39-43` при `GIGAAM_INSTALL_BIN` делает
  `cp` собранного бинаря и `chmod 755`; именно этот путь рекомендует README для
  ручной установки (`README.ru.md:173-177`, `README.md:177-181`). То есть
  документированный способ ручной установки кладёт бинарь именно в
  `$HOME/.dsh/speech-to-text/gigaam/bin/gigaam-worker`, который резолвер
  предпочитает npm-пакету.
- При этом установленный из npm профиль `~/.dsh/profiles/desktop/node_modules/`
  содержит `dsh-plugin-gigaam-stt@0.7.0` и
  `@maxadrom/gigaam-worker-darwin-arm64/gigaam-worker` размером 9 300 000 байт,
  SHA-256 `d558525f...` (= npm 0.7.0 darwin-arm64) и правами **`-rw-r--r--`**.
  Проверка `spawn` этого файла напрямую:

```text
$ node -e "spawn('~/.dsh/profiles/desktop/node_modules/@maxadrom/gigaam-worker-darwin-arm64/gigaam-worker', ['--help'])..."
error code=EACCES spawn .../gigaam-worker EACCES
```

**Вывод:** у пользователя на машине одновременно были (а) свежий npm-пакет 0.7.0
с бинарём, который не исполняем из-за прав, и (б) старый ручной бинарь 0.6.x в
`engine/bin`, который перекрыл npm-пакет по приоритету резолвера. Замена
`engine/bin` на свежую сборку устранила *конкретную* ошибку `--file-worker`, но
не устранила системную проблему с правами npm-пакетов.

Что именно было командой, создавшей `.bak`, установить не удалось: в
`~/.zsh_history` нет записей `GIGAAM_INSTALL_BIN`/`build-rust-worker`, а сам файл
перезаписан 2026-12-27 18:34:53 (когда его сохранили как `.bak-*`). Это
**непроверенный** факт (но косвенные признаки — размер/хэш/набор флагов/`birth` —
указывают на локальную dev-сборку 0.6.x, установленную через
`build-rust-worker.sh`/ручное копирование, а не на npm-пакет).

---

## 3. npm registry: права в опубликованных tarball-ах

### 3.1 Все 5 платформ × 3 версии

Команда: для каждого пакета берётся `dist.tarball` через
`npm view @maxadrom/gigaam-worker-<triple>@<version> dist.tarball`, tarball
скачивается и смотрится `tar -tvzf`. Пример URL:
`https://registry.npmjs.org/@maxadrom/gigaam-worker-darwin-arm64/-/gigaam-worker-darwin-arm64-0.7.0.tgz`.
Версии в registry присутствуют: `["0.0.0-stage","0.5.0","0.6.0","0.6.1","0.7.0"]`
(`npm view ... versions --json`, одинаково для всех пяти пакетов).

Результат `tar -tvzf` (все 15 tarball-ов):

| Версия | darwin-arm64 | darwin-x64 | linux-x64-gnu | linux-arm64-gnu | win32-x64-msvc |
|---|---|---|---|---|---|
| 0.7.0 | `-rw-r--r--` | `-rw-r--r--` | `-rw-r--r--` | `-rw-r--r--` | `-rw-r--r--` |
| 0.6.1 | `-rw-r--r--` | `-rw-r--r--` | `-rw-r--r--` | `-rw-r--r--` | `-rw-r--r--` |
| 0.5.0 | `-rw-r--r--` | `-rw-r--r--` | `-rw-r--r--` | `-rw-r--r--` | `-rw-r--r--` |

Пример полного листинга для 0.7.0 darwin-arm64:

```text
-rw-r--r--  0 0      0     9300000 Oct 26  1985 package/gigaam-worker
-rw-r--r--  0 0      0         331 Oct 26  1985 package/package.json
```

Дополнительно проверен 0.6.0 darwin-arm64 — тоже `-rw-r--r--`. Права `0644`
подтверждены для всех проверенных опубликованных worker-пакетов.

### 3.2 Содержимое 0.7.0 исправно, дело только в правах

- После извлечения `gigaam-worker-darwin-arm64-0.7.0.tgz` и `chmod +x`:

```text
$ ./run07/package/gigaam-worker --help
gigaam-worker [... --once] [--file-worker] [--fetch-model] [--download] [--has-model] [--allow-download]
exit=0

$ ./run07/package/gigaam-worker --model-dir /tmp/nonexistent-model-dir --file-worker
[gigaam] файл модели не найден: /tmp/nonexistent-model-dir/gigaam-v4-e2e-rnnt-Q8_0.gguf ...
```

  То есть 0.7.0 распознаёт `--file-worker` (доходит до загрузки модели), а
  `strings` находит `--file-worker` (1 вхождение). У 0.6.1 и у локального `.bak` —
  0 вхождений.
- SHA-256 бинаря 0.7.0 darwin-arm64 из tarball-а:
  `d558525f5030c51fe227748b079d798e68db40e43c90f72826ead004f3ba5133` — совпадает
  с установленным в профиле файлом.
- При этом `package.json` worker-пакетов не содержит поля `bin` и содержит только
  `files: ["gigaam-worker"]` (для Windows — `"gigaam-worker.exe"`), см.
  `worker/darwin-arm64/package.json:1-13`; в `npm view` метаданных 0.7.0 поля `bin`
  тоже нет. Нет и `postinstall`-скрипта, который мог бы сделать `chmod`.

### 3.3 Как npm обращается с правами (проверено экспериментом)

Создан временный пакет с `files: ["worker"]` и `worker/gigaam-worker` с `chmod 755`:
`npm pack` положил в tarball `-rwxr-xr-x`, а `npm install` этого tarball-а
сохранил `-rwxr-xr-x`. То есть **npm не выбрасывает бит исполнения** — если файл
исполняем в исходном дереве, он попадёт в tarball исполняемым. Потеря происходит
до `npm publish`, на этапе GitHub artifact (раздел 4).

Отдельный тест с `chmod 644` и `spawn()` из Node подтвердил:

```text
spawn error code= EACCES errno= -13 syscall= spawn .../noexec/gigaam-worker EACCES
existsSync 644: true
X_OK no EACCES
```

То есть `existsSync` возвращает `true` для неисполняемого файла, а `spawn` падает
с `EACCES` — ровно то, что делает резолвер (`lib/worker-path.mjs:66-67`).

Эксперимент с полем `bin` в `package.json`: `npm pack` сам выставляет файлу-цели
режим `0755`, а `npm install` создаёт symlink в `node_modules/.bin` и оставляет
цель исполняемой. Это возможная альтернатива, но для worker-пакетов она создаёт
лишний CLI-шим и не нужна, если починить права в CI (см. рекомендации).

---

## 4. Причина в GitHub Actions

### 4.1 Workflow сейчас

`.github/workflows/release.yml`:

- сборка и staging: `cp ... worker/<triple>/<bin>` и `ls -l` (строки 72-76);
- загрузка артефакта: `actions/upload-artifact@v4` (строки 78-82);
- публикация: `actions/download-artifact@v4` (строки 91-94), затем
  `for d in dist/*/; do (cd "$d" && npm publish --access public); done` (строки
  103-110). **Ни `chmod`, ни проверки прав перед `npm publish` нет.**

`.github/workflows/publish-worker.yml`:

- скачивание артефакта: `gh run download <run-id> --name <triple> --dir pkg`
  (строки 37-40);
- публикация: `(cd pkg && npm publish --access public)` (строки 42-45).
  **`chmod`/проверки прав тоже нет.**

`git log -p -- .github/workflows/release.yml .github/workflows/publish-worker.yml`
не содержит `chmod` ни в одном коммите (в истории только `upload-artifact`,
`download-artifact`, `npm publish`). `publish-main.yml` публикует только основной
пакет (`publish-main.yml:18-21`), к worker-бинарям отношения не имеет.

### 4.2 Официальное подтверждение потери прав

[`actions/upload-artifact@v4` README, раздел «Permission Loss»](https://github.com/actions/upload-artifact/blob/v4/README.md#permission-loss):

> «File permissions are not maintained during artifact upload. All directories
> will have `755` and all files will have `644`. For example, if you make a file
> executable using `chmod` and then upload that file, post-download the file is no
> longer guaranteed to be set as an executable.
> If you must preserve permissions, you can `tar` all of your files together
> before artifact upload. Post download, the `tar` file will maintain file
> permissions and case sensitivity.»

Там же приведён рецепт `tar -cvf ...` + `upload-artifact` с `archive: false`;
в `release.yml`/`publish-worker.yml` он не используется — загружается каталог
`worker/<triple>` целиком.

[`actions/download-artifact` README, раздел «Maintaining File Permissions»](https://github.com/actions/download-artifact#maintaining-file-permissions):

> «Zipping files will remove file permissions during artifact upload. All
> directories will have `755` and all files will have `644`. ... If you must
> preserve permissions, you can `tar` all of your files together before artifact
> upload and upload it as a single file ...»

Механика полностью совпадает с наблюдаемым: в build-job бинарь после `cargo build`
и `cp` исполняем, но после `upload-artifact`/`download-artifact` в publish-job
получает `0644`, и `npm publish` (который сам по себе права сохраняет — см.
раздел 3.3) публикует tarball с `-rw-r--r--`. Артефакт конкретного релиза
напрямую не распаковывался (не проверялось), но совокупность официальной
документации и фактических прав во всех tarball-ах даёт однозначную причину.

---

## 5. Тесты по `worker-path`

В `test/` шесть автотестов: `cli.test.mjs`, `client.test.mjs`,
`file-transcribe.test.mjs`, `index.test.mjs`, `settings.test.mjs`,
`tool.test.mjs` (`ls test/*.test.mjs`). Поиск `resolveWorkerBinary` в `test/`
ничего не находит — **юнит-тестов на `lib/worker-path.mjs` нет**.

Фейковые воркеры в тестах всегда создаются исполняемыми:
`chmodSync(path, 0o755)` в `test/file-transcribe.test.mjs:91`,
`test/cli.test.mjs:34`, `test/tool.test.mjs:38`, `test/e2e.mjs:303`.
`test/index.test.mjs:31-39` передаёт `workerPath` явно в конфиге, поэтому резолвер
не задействован.

`release.yml:67-70` запускает `test/linux-smoke.sh` на бинаре **до** загрузки
артефакта (из `rust/target/...`), а `linux-smoke.yml:27-31` — тоже на локальной
сборке; ни один CI-шаг не проверяет права/исполнимость бинаря после
`download-artifact` и не запускает `npm pack`/проверку содержимого tarball-а.
Поэтому проблема не была поймана. `node --test test/*.test.mjs` проходит
36/36 (локальный прогон).

---

## 6. Воспроизводится ли проблема у обычных пользователей

Да, на **чистой машине macOS/Linux**:

1. `engineRoot/bin/gigaam-worker` не существует (его создаёт только ручная
   сборка `scripts/build-rust-worker.sh` с `GIGAAM_INSTALL_BIN` или ручное
   копирование; `README*.md` позиционирует это как «по желанию»).
2. `resolveWorkerBinary` проверяет `existsSync`: `engine/bin` нет, npm-бинарь
   существует (но `0644`), поэтому возвращается он (`lib/worker-path.mjs:64-68`).
3. `normalizeConfig` сохраняет этот путь (`lib/index.js:144-159`).
4. Дальше любой из путей падает на `spawn` с `EACCES`:
   - подготовка модели: `#probeModel` → `false`, затем `download()` →
     `не удалось запустить скачивание: ... EACCES`
     (`lib/index.js:1004,1085,1154-1156`);
   - обычная диктовка: `ensureStarted` → ошибка, `oneShot` с тем же бинарём тоже
     `EACCES` (`lib/index.js:332-336,547-552,617-619`; fallback в
     `lib/index.js:507-533` не спасает, т.к. путь тот же);
   - файловый режим/`transcribe_audio`: `не удалось запустить файловый воркер
     ... EACCES` (`lib/file-transcribe.mjs:491-493`).
5. Модель (≈243 МБ) при этом может быть уже в кэше или ещё не скачана — в обоих
   случаях воркер не стартует; на чистой установке даже `--download` не
   запускается.

**Windows:** код выбирает `gigaam-worker.exe` (`lib/worker-path.mjs:21`); на
Windows нет POSIX-бита исполнения, и tar-режим `0644` из npm-пакетов не должен
мешать `CreateProcess`/`spawn` `.exe`. Однако живого прогона на Windows в этом
исследовании не было, поэтому это **не проверено**; в патче `chmod`/`X_OK` надо
делать только для `process.platform !== 'win32'` (или безопасно ловить ошибки),
чтобы не сломать Windows.

Таким образом, системная проблема — не «только у пользователя»: она затрагивает
все опубликованные POSIX worker-пакеты 0.5.0–0.7.0 (и, вероятно, 0.0.0-stage/
0.6.0; 0.6.0 проверен на darwin-arm64 — 0644) и воспроизводится на любой чистой
установке macOS/Linux.

---

## 7. Рекомендация: нужен ли 0.7.1 и что должно войти

**Да, общий патч 0.7.1 нужен.** Опубликованные версии в npm неизменяемы, поэтому
исправить права в уже выпущенных 0.5.0–0.7.0 нельзя; нужен новый релиз worker-пакетов
(и основного пакета, который на них ссылается). Исправление только у одного
пользователя (замена `engine/bin`) проблему чистых установок не решает.

### 7.1 Обязательно: CI-права в обоих workflow

1. В `.github/workflows/release.yml`, в job `publish`, **после**
   `actions/download-artifact@v4` и **до** `npm publish`:
   - выполнить `chmod +x dist/*/gigaam-worker dist/*/gigaam-worker.exe` (или
     `find dist -type f \( -name gigaam-worker -o -name gigaam-worker.exe \) -exec chmod +x {} +`);
   - проверить `test -x` для каждого не-Windows бинаря (например,
     `test -x "dist/$triple/gigaam-worker"`), чтобы регресс не ушёл в registry;
   - (опционально) в build-job тоже `chmod +x` после `cp`, но это не заменяет
     шаг в publish-job, так как upload-artifact обнуляет режим; альтернатива из
     документации — `tar` + `archive: false`, но `chmod` после download проще и
     сохраняет текущую структуру артефактов.
2. В `.github/workflows/publish-worker.yml`, после `gh run download` и до
   `npm publish`: `chmod +x pkg/gigaam-worker*` и `test -x pkg/gigaam-worker`
   (для `win32-x64-msvc` — `gigaam-worker.exe`; на ubuntu-раннере `chmod` над
   `.exe` безвреден, но проверку `-x` можно делать для не-Windows триплов или
   тоже для файла — режим tar всё равно `0755`).
3. Оставить `publish-main.yml` как есть: он публикует только основной пакет; его
   `bin` `gigaam-ctl` (`package.json:28-30`) npm пакует с `0755` (в tarball
   `dsh-plugin-gigaam-stt@0.7.0` файл `lib/control.mjs` — `-rwxr-xr-x`, проверено).

### 7.2 Резолвер: самолечение и откат (надёжность для старых установок)

В `lib/worker-path.mjs`:

- заменить проверку `existsSync(candidate)` на проверку
  «существует и исполняем»: на POSIX — `existsSync` + `accessSync(candidate, X_OK)`
  (или `statSync().mode & 0o111`), на Windows — достаточно `existsSync`;
- для кандидата из npm-пакета (и, возможно, любого не-explicit кандидата) при
  `existsSync` и отсутствии `X_OK` делать **best-effort** `chmodSync(candidate, 0o755)`
  в `try/catch` (ошибки `EPERM`/`EACCES`/`EROFS` не должны ронять резолвер), затем
  повторно проверять `X_OK`; если не получилось — переходить к следующему
  кандидату;
- если `engineRoot/bin/gigaam-worker` существует, но не исполняем — **пропускать
  его** и переходить к npm-бинарю (сейчас он возвращается и гарантированно даёт
  `EACCES`);
- сохранить поведение «если ни один кандидат не подошёл, вернуть `candidates[0]`»
  (`lib/worker-path.mjs:69`), чтобы ошибка «воркер не найден» осталась понятной;
- на Windows не вызывать `chmodSync`/`accessSync(X_OK)` (или вызывать только под
  `process.platform !== 'win32'`).

Опционально (улучшение для случая устаревшего `engine/bin`, как у пользователя):
при ошибке запуска `EACCES` в `index.js`/`file-transcribe.mjs` или при
`неизвестный аргумент --file-worker` в `file-transcribe.mjs:501-507` попробовать
npm-бинарь, если он отличается от выбранного и исполняем; это не обязательно для
исправления системного бага, но уберёт класс «старый ручной бинарь перекрывает
свежий npm-пакет». Как минимум стоит не ломать текущее понятное сообщение
`file-transcribe.mjs:501-507` и, возможно, добавить в `gigaam-ctl report`
(`lib/control.mjs:290-313`) вывод режима/исполнимости `workerPath` и наличие
npm-кандидата.

### 7.3 Версии, `market-index.json`, релиз

- Синхронно поднять версию до **0.7.1** в `package.json:3` и во всех пяти
  `worker/*/package.json:3` (`AGENTS.md`: версия основного пакета должна совпадать
  со всеми пятью worker-пакетами; `npm version` их не трогает), а также
  `optionalDependencies` в `package.json:61-67` → `"0.7.1"` для всех пяти.
- Добавить в `market-index.json` версию `0.7.1` с `publishTimestamp` и
  `engines.dsh`, **совпадающим** с `package.json` (`AGENTS.md` требует бампать их
  вместе).
- Обновить `CHANGELOG.md` (добавить раздел 0.7.1; сейчас верхний раздел
  `Unreleased — 2026-12-27`, `CHANGELOG.md:3-7`) и при необходимости README.
- Тег `v0.7.1` → `.github/workflows/release.yml` публикует 5 worker-пакетов, затем
  основной (`release.yml:101-110`); требуется `NPM_TOKEN`. Для восстановления
  потерянного пакета — `.github/workflows/publish-worker.yml` (после его починки).
- **Важно про состав 0.7.1:** main уже впереди тега `v0.7.0` на два коммита
  (`cd1f477` «Support DSH 0.4.0-rc.1» и `6ac74fd`): в `package.json` сейчас
  `engines.dsh: ">=0.2.2-rc.5 <0.5.0"` и `engines.node: "^24.22.3 || >=26.13.1"`,
  тогда как опубликованный npm `dsh-plugin-gigaam-stt@0.7.0` имеет
  `engines.dsh: ">=0.2.2-rc.5 <0.4.0"`, `engines.node: ">=20"`
  (`npm view dsh-plugin-gigaam-stt@0.7.0`; `git show v0.7.0:package.json`).
  Релиз 0.7.1 из текущего main включит поддержку DSH 0.4 — это нужно либо
  осознанно включить в 0.7.1 (с записью в CHANGELOG и проверкой на 0.4.0), либо
  сделать отдельную ветку/черри-пик только с фиксом прав; в документе это
  помечено как решение релиз-менеджера, а не скрытый факт.

### 7.4 Тесты

- Добавить `test/worker-path.test.mjs`: проверить приоритет
  `explicit → engine/bin → npm`, пропуск неисполняемого `engine/bin` и
  `chmod`-самолечение; для npm-кандидата можно использовать внедряемую функцию
  разрешения optional-пакета (или тест через временный `node_modules`, если
  рефакторить `createRequire`), чтобы не зависеть от реального `node_modules`.
- В CI: после `download-artifact` проверять `test -x` и, для `linux-x64-gnu`,
  хотя бы `--help` скачанного бинаря (он не требует модели). Это ловит и потерю
  прав, и битый артефакт.
- Прогнать `node --test test/*.test.mjs` и `test/linux-smoke.sh`.

### 7.5 Edge cases, которые надо учесть

- **Windows:** `gigaam-worker.exe`; POSIX-бит `X_OK` не применим, `chmod` на
  Windows — no-op/чтение; не делать `chmod`/`X_OK` на `win32` (см. 7.2), иначе
  можно получить ложную ошибку. Живой прогон на Windows не выполнялся
  (**непроверено**).
- **`noexec`-монтирование, SELinux/AppArmor:** `chmod` может пройти, но запуск всё
  равно запрещён (`EACCES`/`EPERM`); самолечение это не лечит, нужна понятная
  ошибка с путём и кодом (сейчас `error.message` содержит `EACCES`, см.
  `lib/index.js:332-336`, `lib/file-transcribe.mjs:491-493`).
- **Read-only `node_modules`, pnpm-store с hardlink-ами, Nix/global install:**
  `chmodSync` может упасть `EROFS`/`EPERM`; обязательно `try/catch`, и ошибка
  должна предлагать переустановку пакета/обновление до 0.7.1. После 0.7.1 свежие
  установки уже получают `0755` из tarball-а, самолечение — страховка для старых
  версий/нестандартных установщиков.
- **Ручные установки:** `engineRoot/bin` по-прежнему имеет приоритет (это
  документированный override для dev/manual, `lib/worker-path.mjs:4-7`); старый
  бинарь останется выбранным, пока пользователь сам его не обновит/удалит.
  Опциональный fallback из 7.2 п. «Опционально» смягчает это, но менять порядок
  приоритета (ставить npm выше `engine/bin`) не стоит — это сломает ручные сборки.
- **Явный `workerPath`:** в `lib/index.js:142-144` он используется без резолвера;
  самолечение/chmod в резолвере на него не распространяется (и не должно молча
  менять пользовательский путь; можно лишь явно проверять исполнимость и выдавать
  понятную ошибку).
- **Кэш модели:** исправление прав не требует перекачивания модели (~243 МБ):
  путь `~/.dsh/speech-to-text/gigaam/models/gigaam-v4-e2e-rnnt-Q8_0.gguf`
  (`lib/index.js:58-59,145-151`) и формат модели не меняются; 0.7.0-бинарь с
  `--file-worker` уже читает тот же GGUF (проверено запуском с `--model-dir`).
- **`bin`/`files` в пакетах:** worker-пакеты содержат только `files`
  (`worker/darwin-arm64/package.json:9`, аналогично все пять) и не содержат `bin`;
  основной пакет содержит `bin.gigaam-ctl` (`package.json:28-30`). Добавлять `bin`
  в worker-пакеты не требуется (npm тогда сам сделает `chmod` и создаст
  `.bin`-ссылку — проверено экспериментом), достаточно `chmod` в CI; лишний
  `.bin/gigaam-worker` может конфликтовать с PATH.

---

## 8. Что осталось непроверенным

- Точная команда, создавшая локальный `.bak` 0.6.x (в `~/.zsh_history` следов
  `GIGAAM_INSTALL_BIN`/сборки нет; вывод о локальной сборке сделан по
  размеру/хэшу/флагам/`birth`).
- Живое поведение на Windows (в том числе распаковка tarball-а с `0644` и запуск
  `.exe`) — не проверялось; вывод основан на семантике Windows/коде
  `lib/worker-path.mjs:21` и является ожиданием, а не экспериментом.
- Содержимое zip-артефактов GitHub Actions конкретных релизов напрямую не
  распаковывалось; причина «upload-artifact теряет права» подтверждена официальной
  документацией (`Permission Loss`) и фактическими правами всех опубликованных
  tarball-ов.
- Поведение `npm install` на других ОС/пакетных менеджерах (pnpm/yarn) в отношении
  сохранения `0755` из tarball-а не проверялось отдельно; проверен `npm install`
  локального tarball-а на macOS.
