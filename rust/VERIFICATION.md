# Проверка Rust-движка (GigaAM v4, wavo 0.7.2, GGUF Q8_0)

Дата: 2026-12-07 21:15 MSK · машина: Apple M4, 24 ГБ · macOS 27.2.1

Движок — Rust, модель **GigaAM v4 e2e RNNT** (Zapformer-энкодер, языки ru+en).
Python/MLX-движок удалён ранее (venv, веса MLX, `lib/worker.py`); проверки ниже — только Rust.

```
rustc 1.100.1 (20ddd0171 2026-11-25) / cargo 1.100.1 (3acc79c0c 2026-11-05)
worker: 8256000 bytes
model:  255076352 bytes sha256=debd6179b9948beba5c60c0944285e577f732610dd50dee1233884e4b46e3e29
```

sha256 совпадает с пином `wavo::hub` (`ModelInfo { name: "gigaam-v4" }`), то есть файл — ровно
тот, что движок ожидает; источник — `vladkens/gigaam-v4-e2e-rnnt-gguf`, коммит
`d139db8fea0461923be7d06b832dcbdcd8288b06` (MIT, база `ai-sage/GigaAM-v4`).

## node test/e2e.mjs --rust /tmp/gigaam-fixtures/gigaam-fixture.wav
```
[rust] [gigaam] model loaded from /Users/maksimohapkin/.dsh/speech-to-text/gigaam/models/gigaam-v4-e2e-rnnt-Q8_0.gguf on Apple M4 (Metal, integrated)
rust ready in 744 ms
rust cold: 152 ms -> "Привет, это проверка распознавания русской речи в дипсик Хорнессе."
rust warm: 33 ms -> "Привет, это проверка распознавания русской речи в дипсик Хорнессе."
```

## node test/e2e.mjs --rust --cpu /tmp/gigaam-fixtures/gigaam-fixture.wav
```
[rust] [gigaam] model loaded from /Users/maksimohapkin/.dsh/speech-to-text/gigaam/models/gigaam-v4-e2e-rnnt-Q8_0.gguf on CPU (NEON, 10 threads)
rust ready in 66 ms
rust cold: 136 ms -> "Привет, это проверка распознавания русской речи в дипсик Хорнессе."
rust warm: 132 ms -> "Привет, это проверка распознавания русской речи в дипсик Хорнессе."
```

## node test/e2e.mjs --memory-growth /tmp/gigaam-fixtures/gigaam-fixture.wav
```
[rust] [gigaam] model loaded from /Users/maksimohapkin/.dsh/speech-to-text/gigaam/models/gigaam-v4-e2e-rnnt-Q8_0.gguf on Apple M4 (Metal, integrated)
rust 1s: 164 ms, chars=11, footprint=319 MB
rust 4s: 48 ms, chars=66, footprint=333 MB
rust 10s: 73 ms, chars=159, footprint=362 MB
rust 20s: 121 ms, chars=321, footprint=421 MB
rust 4s: 48 ms, chars=66, footprint=421 MB
footprint growth 4s -> last: 88 MB
```

## node test/e2e.mjs --memory /tmp/gigaam-fixtures/gigaam-fixture.wav
```
status: phase=ready pid=42964 rss=n/a footprint=304 MB idleReleaseAt=n/a
busy refusal: GigaAM: идёт распознавание, освобождение недоступно
free: wasRunning=true freedRss=n/a freedFootprint=456 MB phase=standby
after free: phase=standby
wake: coldStartMs=633
```

## node test/e2e.mjs --footprint-guard /tmp/gigaam-fixtures/gigaam-fixture.wav
```
guard: phase=standby footprint=n/a
```

## node test/e2e.mjs --queue /tmp/gigaam-fixtures/gigaam-fixture.wav
```
queue refusal: GigaAM: очередь распознавания заполнена (максимум 1)
```

## node test/e2e.mjs --failover /tmp/gigaam-fixtures/gigaam-fixture.wav
```
[warn] GigaAM: тёплый воркер недоступен, пробую одноразовый запуск GigaAM: воркер завершился (код 7)
failover: 809 ms -> "Привет, это проверка распознавания русской речи в дипсик Хорнессе."
```

## node test/e2e.mjs --fetch-model /tmp/gigaam-fixtures/gigaam-fixture.wav
```
model: /Users/maksimohapkin/.dsh/speech-to-text/gigaam/models/gigaam-v4-e2e-rnnt-Q8_0.gguf
```

## node test/e2e.mjs /tmp/gigaam-fixtures/gigaam-fixture.wav
```
provider: gigaam-local / GigaAM v4 (RNNT) / host-local
cold: 772 ms -> "Привет, это проверка распознавания русской речи в дипсик Хорнессе."
warm: 29 ms -> "Привет, это проверка распознавания русской речи в дипсик Хорнессе."
```

## v4 против v3 на одном и том же аудио

7 фраз, синтез `say` (Milena ru_RU, Samantha en_US) → 16 кГц моно WAV, `--once`, Metal.
Метрика — пословное расстояние Левенштейна к эталону, до нормализации.

| # | язык | v3 | v4 |
|---|---|---|---|
| 1 | ru | err 2 | err 2 |
| 2 | ru | err 0 | err 0 |
| 3 | ru | err 4 | **err 3** |
| 4 | ru | err 6 | err 6 |
| 5 | ru | err 3 | **err 1** |
| 6 | en | err 6 | **err 0** |
| 7 | en | err 10 | **err 1** |
| | **WER, ru (54 слова)** | 27,8 % | **22,2 %** |
| | **WER, en (26 слов)** | 61,5 % | **3,8 %** |
| | **WER, всего (80 слов)** | 38,8 % | **16,2 %** |

Расхождения по русскому — в основном цифры и редкие слова: v3 пишет «12 декабря,
−7 °C», v4 — «12 декабря, минус 7°»; v3 «…читает его до 16 кг» и v4 так же (TTS
обрезает «WAV-файл» одинаково для обеих). На английском разница принципиальная:
v3 транслитерирует и капитализирует каждое слово, v4 выдаёт чистый текст.

Регистр и пунктуация у v4 в порядке: «Купи, пожалуйста, хлеб и молоко по дороге домой.»,
«Почему приложение так долго запускается?», «Сегодня отличная погода, но вечером
обещают дождь.» — точное совпадение с эталоном. Собственное имя «Дипсик Харнесс»
v4 не узнаёт и пишет строчными, как и v3 (v3 — «Dipsikarnes»).

Цена: footprint вырос с 330–349 МБ (v3) до 319–421 МБ (v4) — при лимите защиты 1,5 ГиБ
и мгновенном `free` это не влияет ни на своп, ни на диктовку.


## v4 против v3 на одинаковых WAV (2026-12-14)

Фикстуры — 16 кГц моно PCM16 WAV. Для v3 — HTTP-вызов сервера Hermes
(`gigaam-v3-e2e-rnnt`, `onnx-asr`), для v4 — локальный Rust-воркер (Mac M4, Metal).

| Фраза | GigaAM v3 | GigaAM v4 (Rust-воркер) |
|---|---|---|
| «Привет, это проверка распознавания русской речи в дипсик Хорнессе» | `Привет. Это проверка распознавания русской речи в Dipsikarness.` | `Привет, это проверка распознавания русской речи в дипсик Хорнессе.` |
| «Купи, пожалуйста, хлеб и молоко по дороге домой.» | точно | точно |
| «Почему приложение так долго запускается?» | точно | точно |
| «Please buy bread and milk on your way home.» | `Place by Brathan Milkan Your Way Home.` | `Please buy bread and milk on your way home.` |

На простом русском разница минимальна, на английском и смешанной речи — принципиальная:
v3 транслитерирует, v4 распознаёт корректно. Имя «Дипсик Харнесс» не узнаёт ни одна
модель.

## Linux x64 (2026-12-14)

Стенд: Ubuntu 24.04 x64, без GPU, 4 потока CPU (AVX2+FMA). Проверялся **опубликованный**
бинарь `@maxadrom/gigaam-worker-linux-x64-gnu@0.6.0`: ELF 64-bit x86-64, stripped,
sha256 `cf11c3b0fc63e3429b15a3d179e18c49382cbef6e34047b1775bcb0dd25d4e22`, зависимости —
только `libgcc_s.so.1`, `libm.so.6`, `libc.so.6`. Модель скачана самим воркером
(`--fetch-model`) из закреплённого снапшота `vladkens/gigaam-v4-e2e-rnnt-gguf`.

| Проверка | Результат |
|---|---|
| `--backend auto` | GPU не найден → автоматический CPU-фолбэк, в stderr `CPU (AVX2+FMA, 4 threads)`, падения нет |
| `--backend cpu` | Работает идентично |
| Старт (загрузка модели) | ~1,5–1,7 с |
| Тёплая транскрибация | ~1,5–2,1 с на фразу длительностью 2,25–4,17 с |
| Память (VmRSS) | ~275 МБ после загрузки и тёплого запроса |
| Текст на 3 фикстурах | Совпал с macOS M4 |

| Фикстура | Длительность | Текст на Linux |
|---|---:|---|
| `gigaam-fixture.wav` | 4,17 с | `Привет, это проверка распознавания русской речи в дипсик Хорнессе.` |
| `ru1.wav` («Купи, пожалуйста, хлеб и молоко по дороге домой.») | 3,45 с | `Купи, пожалуйста, хлеб и молоко по дороге домой.` |
| `en1.wav` («Please buy bread and milk on your way home.») | 2,25 с | `Please buy bread and milk on your way home.` |

Не проверялись: Linux GPU/Vulkan-путь, Linux arm64 (бинарь собран в CI, вживую не
запускался), старые дистрибутивы/glibc (только Ubuntu 24.04 x64) и полный DSH desktop на
Linux (проверялся только Rust-воркер). Регулярный Linux CPU smoke-тест в CI —
`.github/workflows/linux-smoke.yml`.

## Файловый режим 0.7.0 (2026-12-17, macOS arm64)

Проверено на Apple M4 (Metal) release-бинарем после добавления Symphonia 0.6.1
(streaming decode) и `--file-worker`.

- Размер бинаря: **9 332 960 байт** против 8 272 608 в 0.6.1 (+1 060 352 байта, ~+1,0 МиБ).
- Форматы (одна и та же фраза 4,17 с): WAV, M4A/AAC, MP3 128k, FLAC, OGG/Vorbis —
  все декодируются и распознаются; текст совпадает с эталоном (в MP3/M4A модель может
  писать имя «дипсикхарнесс» без пробела — артефакт кодека, не декодера).
- OGG/Opus и AMR (по magic/расширению) возвращают `type=error`, `code=unsupported-format`
  с русской подсказкой пересохранить файл.
- Абзацы: на записи с паузами 1,5 с получено 3 абзаца с монотонными `startMs`
  (160, 5840, 11480 мс), пунктуация не отрывается от предыдущего абзаца.
- Память на длинной записи (WAV, `--backend auto`, максимум RSS по `/usr/bin/time -l`):
  66,7 с — 294 387 712 байт, 333,5 с — 294 567 936 байт (рост ~0,18 МБ, не зависит от
  длительности). Инференс 333,5 с занял 1,66 с.
- Отмена: `{"type":"cancel"}` во время инференса длинного файла → кадр `cancelled`,
  процесс завершается с кодом 0.
- Обычная диктовка: старый WAV-протокол и `--once` не менялись; `cargo test` — 7 тестов
  (старые WAV-тесты + потоковый декодер/ресемплер/ошибки Opus/AMR).
- Остальные платформы (Linux x64/arm64, Windows x64, macOS x64) собираются тем же
  `release.yml`; Linux x64 smoke дополнен проверкой файлового режима на WAV.
