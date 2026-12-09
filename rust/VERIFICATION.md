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
