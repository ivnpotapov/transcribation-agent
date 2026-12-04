# Parakeet transcription (TypeScript)

Рекурсивная обработка папки `input/` в Markdown внутри `output/` — порт
`parakeet-script/src/transcription.py` на TypeScript.

| Что на входе | Что делаем | Результат |
|---|---|---|
| `pdf` | извлечение текста (`@opendocsg/pdf2md`) | `output/**/*.md` |
| `docx` | конвертация (`mammoth`) | `output/**/*.md` |
| `doc`, `rtf`, `odt` | конвертация через macOS `textutil` | `output/**/*.md` |
| текст (`txt`, `md`, `csv`, `json`, ...) | чтение текста | `output/**/*.md` |
| видео (`mp4`, `mov`, `mkv`, ...) | извлечение аудио -> `input-audio/`, затем Parakeet | `output/**/*.md` |
| аудио (`mp3`, `wav`, `m4a`, ...) | конвертация в `wav` -> `input-audio/`, затем Parakeet | `output/**/*.md` |
| всё остальное | копирование как есть | `output/**/<имя>` |

Структура вложенных папок из `input/` сохраняется в `output/` и `input-audio/`.
Файлы `.DS_Store` и другие скрытые файлы пропускаются. Уже готовые результаты
пропускаются (возобновляемый запуск), для перезаписи используйте `--force`.
Одноимённые файлы с разными расширениями (`talk.pdf` и `talk.docx`) не
перезаписывают друг друга: второй получает имя `talk.docx.md`.

## Требования

- Node.js >= 20.11 (проверено на 24), зависимости из `app/package.json`
  (`yarn install`)
- `ffmpeg`
- macOS `textutil` (для `.doc`/`.rtf`/`.odt`)
- CLI `parakeet-mlx` в `PATH` (транскрибация; модель
  `mlx-community/parakeet-tdt-0.6b-v3` берётся из кеша Hugging Face).
  Транскрибация запускается отдельным процессом на каждый медиафайл через
  `--output-format txt`, `--chunk-duration 120`, `--overlap-duration 15`.

## Установка

```bash
cd "/Users/macbook/dev/ai/speech-to-text/parakeet-ts/app"
yarn install
```

## Запуск

```bash
# из корня проекта parakeet-ts (прокси в корневой package.json)
yarn start

# или из папки app
cd app && yarn start
```

Пути по умолчанию (`input`, `output`, `input-audio`) определяются относительно
корня репозитория (родителя папки `app/`), поэтому запускать можно откуда угодно:

```bash
yarn tsx "/Users/macbook/dev/ai/speech-to-text/parakeet-ts/app/src/transcription.ts"
```

### Полезные флаги

```bash
# переобработать всё заново
yarn start --force

# удалять извлечённый wav после успешной транскрибации
yarn start --clean-audio

# свои папки и своя модель
yarn start \
  --input ../parakeet-script/input \
  --output ../parakeet-script/output \
  --audio-dir ../parakeet-script/input-audio \
  --model mlx-community/parakeet-tdt-0.6b-v3
```

### Сборка

```bash
# сборка (выполняется в app/)
yarn build      # -> app/dist/*.js
node app/dist/transcription.js -h
```

## Структура проекта

```
.
├── app/
│   ├── src/
│   │   ├── main.ts            # точка входа (заготовка)
│   │   └── transcription.ts   # основной скрипт
│   ├── package.json
│   └── tsconfig.json
├── input/                 # исходные файлы (рекурсивно)
├── input-audio/           # извлечённое/сконвертированное аудио (wav)
├── output/                # markdown и скопированные файлы
├── package.json           # прокси-скрипты (yarn start -> app/)
└── README.md
```
