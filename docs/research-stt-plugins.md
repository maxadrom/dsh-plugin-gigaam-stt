# Исследование STT-плагинов для DSH и кандидаты для dsh-plugin-gigaam-stt

Дата: 2026-12-13 · Автор: maxadrom · Статус: исследование (не реализация)

## 1. Цель

Собрать, какие ещё плагины транскрибации голоса существуют под DeepSeek Harness
(DSH), сравнить их возможности с нашим `dsh-plugin-gigaam-stt` и зафиксировать
таблицу кандидатов: название опции → описание простыми словами → оценка пользы →
оценка сложности. На выходе — приоритетный список того, что реально стоит
перенести в наш плагин.

## 2. Соглашение DSH `speechToText` (что даёт фреймворк)

Проверено через `cordis_inspect` на работающем DSH 0.3.0-rc.1:

- `SpeechProvider` = `{ info, preparation?, transcribe() }`.
- `SpeechProviderInfo` = `{ id, name, location, languages, setupEstimate?, downloadSources? }`.
- `SpeechPreparation` — полноценный жизненный цикл подготовки: фазы
  `unprepared | ready | standby | cancelled | unavailable | downloading | checking |
  loading | waking | cancelling | failed`. Фаза `downloading` несёт `completedBytes`
  и `totalBytes` (прогресс), фаза `failed` — `message` и деталь `download`
  (`reason: network | dns | timeout | certificate | http | integrity | storage | unknown`).
- `SpeechSetupEstimate` = `{ recommendedDiskBytes, expectedMemoryBytes, minimumMinutes, maximumMinutes }`.
- `Transcript` = `{ text, audioSeconds, inferenceSeconds }`.

Где мы сейчас: `lib/index.js` регистрирует провайдера с
`info = { id, name, location, languages }` — **без** `setupEstimate`, `downloadSources`
и `preparation`. Модель (243 МБ) скачивается «в фоне» через `prefetchModel` без
прогресса и без отмены; при ошибке — только запись в лог. В `Transcript` не
возвращается `inferenceSeconds`. Управление памятью вынесено в собственный
control-сокет (`provider.memory.status/free`), который UI DSH пока не показывает.

## 3. Другие плагины (обзор)

| Плагин | Что делает | Ссылка |
|---|---|---|
| 0nt-one/dsh-voice-input | Кнопка микрофона в composer, браузерный Web Speech (Chrome/Edge), переключение языка | [GitHub](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/tree/5d007057fe3f5721a3cfa65230caacb8f65a3873) |
| baisama-cloud/dsh-stt-input | Web Speech «без настроек» или OpenAI-совместимый Whisper (OpenAI/Groq), выбор модели и языка в настройках | [GitHub](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) |
| @huakirax/dsh-ears | Web Speech + локальный Whisper + облачные ASR (MiMo и др.), несколько бэкендов | [ecosyste.ms](https://packages.ecosyste.ms/registries/npmjs.org/packages/@huakirax%2fdsh-ears) |
| dsh-voice-scribe | Tap/hold Alt для диктовки, локальный SenseVoice по умолчанию, автофолбэк на Web Speech, опциональная OpenAI-совместимая цепочка, «полировка» через модели DSH | [dshfind](https://dshfind.com/en/plugins/PensiveFei/dsh-voice-scribe) |
| dsh-deepseek-toolkit | ASR с горячей клавишей, живая волна в реальном времени, безопасный возврат в черновик (PCM16 16 кГц, до 120 с) | [ecosyste.ms](https://packages.ecosyste.ms/registries/npmjs.org/packages/dsh-deepseek-toolkit) |
| dsh-space-ptt | «Держи пробел — говори» (push-to-talk) через git-индекс рынка | [npm](https://www.npmjs.com/package/dsh-space-ptt) |
| dushaobindoudou/dsh-stt | whisper.cpp, push-to-talk + hands-free, локально | [GitHub](https://github.com/dushaobindoudou/dsh-plugin/tree/main/packages/dsh-stt) |
| Feahter/dsh-plugins | Непрерывная офлайн-диктовка, авто-чистка предложений, опциональный перевод | [GitHub](https://github.com/Feahter/dsh-plugins) |
| dsh-voice-input (qdchuan) | Локальный Whisper-сервер с `/health`, setup-скрипты, своя служба ASR | [dshplugin.online](https://dshplugin.online/plugins/qdchuan--dsh-voice-input) |
| dsh-robot-ear | Вытаскивает аудио из видео и транскрибирует (локальный Whisper ~74 МБ или OpenAI-совместимый ASR) | [GitHub](https://github.com/qiumingzhi2006-web/dsh-robot-ear) |

Общий вывод: конкуренты сильны в **клиентском UX** (push-to-talk, волна,
переключение языка, чистка текста) и **в гибкости бэкендов** (Web Speech / cloud /
локальный Whisper). Наш плагин сильнее всех в **качестве локального распознавания
при малой памяти** (GigaAM v4, ~400 МБ против ~11 ГБ у SenseVoice). Пунктуацию и регистр
GigaAM v4 ставит сама (см. `rust/VERIFICATION.md`), отдельный постпроцессор для этого
не нужен.

## 4. Таблица кандидатов

Легенда: **Польза** ★★★★★ (очень высокая) … ★☆☆☆☆ (низкая).
**Сложность** ★☆☆☆☆ (минуты–часы) … ★★★★★ (дни–недели).

| # | Опция | Описание простыми словами | Польза | Сложность |
|---|---|---|---|---|
| 1 | `preparation`: прогресс и отмена скачивания модели | При первом запуске модель 243 МБ качается молча; если упало — только лог. Сделать штатный жизненный цикл DSH: в настройках Голосового ввода виден прогресс в байтах, кнопка отмены и понятная ошибка («нет сети», «нет места»). | ★★★★★ | ★★☆☆☆ |
| 2 | `setupEstimate` + `downloadSources` в `info` | Показать в карточке провайдера «~400 МБ ОЗУ, ~250 МБ диска, ~1 мин на подготовку» и источник модели — пользователь понимает цену до выбора. | ★★★☆☆ | ★☆☆☆☆ |
| 3 | Возвращать `inferenceSeconds` | Сейчас `Transcript` отдаётся без обязательного поля `inferenceSeconds` — его требует контракт. Плюс появится честная задержка распознавания. | ★★☆☆☆ | ★☆☆☆☆ |
| 4 | Пунктуация и капитализация | Не требуется: GigaAM v4 e2e сама ставит запятые, точки, вопросительные знаки и регистр — это подтверждено в `rust/VERIFICATION.md`. Постпроцессор пунктуации не делаем. | — | — |
| 5 | Улучшенная VAD-нарезка по паузам | Сейчас длинные записи режутся окном ~25 с «по паузам». Сделать честный voice-activity-детектор, чтобы фразы не резались и не склеивались. | ★★★☆☆ | ★★★★☆ |
| 6 | Push-to-talk / горячая клавиша | «Держи пробел/Alt — говори, отпусти — распозналось». Самая частая фича конкурентов; ускоряет диктовку. Требует клиентской половины. | ★★★★☆ | ★★★☆☆ |
| 7 | Hands-free непрерывная диктовка | Говоришь, а каждое предложение само дописывается в composer. Как у Feahter/dsh-stt. Требует клиентской половины. | ★★★☆☆ | ★★★★☆ |
| 8 | Волна / индикатор уровня микрофона | Живой индикатор записи в composer (как в dsh-deepseek-toolkit). UX-украшение. Требует клиентской половины. | ★★☆☆☆ | ★★★☆☆ |
| 9 | Полировка текста через LLM | После распознавания прогнать текст через модель DSH (пунктуация, опечатки, стиль). Качество выше, чем правила, но сеть/задержка. Клиентская половина или связка с LLM. | ★★★☆☆ | ★★☆☆☆ |
| 10 | Fallback: Web Speech / облачный ASR | Если локальной модели нет — отдать в браузерный Web Speech или OpenAI-совместимый API. Повышает отказоустойчивость, но размывает наш офлайн-смысл. | ★★★☆☆ | ★★★☆☆ |
| 11 | Транскрибация аудио/видео файлов | Как dsh-robot-ear: вытащить дорожку из файла и распознать. Расширяет область применения за пределы диктовки. | ★★★☆☆ | ★★★★☆ |
| 12 | Word timestamps (тайминги слов) | Метки времени на каждое слово. Для диктовки почти не нужны; RNNT их сам не выдаёт (нужен forced alignment). | ★★☆☆☆ | ★★★★★ |
| 13 | Больше языков (кроме ru/en) | GigaAM заточен под ru/en; другие языки — это другая модель/движок (например, Whisper). | ★★★☆☆ | ★★★★★ |
| 14 | Windows arm64 бинарь | Собрать воркер под Windows ARM (сейчас только из исходников). | ★★☆☆☆ | ★★☆☆☆ |

## 5. Рекомендация (что делать первым)

1. **№1 + №2 + №3 вместе** — довести провайдер до штатного контракта DSH:
   `preparation` (прогресс/отмена скачивания), `setupEstimate`/`downloadSources`
   и `inferenceSeconds`. Максимальная польза на единицу усилий, без клиентской половины.
2. **№4 (пунктуация)** — закрыт: GigaAM v4 ставит пунктуацию и регистр сама, постпроцессор не нужен.
3. **№6 (PTT)** — отдельной клиентской половиной (или проверкой, есть ли уже штатная
   настройка голосового ввода в DSH), после первых двух.

Низкий приоритет: №11–13 (большой объём или уход от ядра «локальная ru/en диктовка»).
