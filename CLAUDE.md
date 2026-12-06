# gphotos-storage-recovery — контекст для Claude

> **Основная кодовая база — `Gui/`** (веб-интерфейс). Старые CLI-скрипты в корне (`scan-quota-items.mjs` и др.) **не существуют**. Весь код — в `Gui/`. Подробный контекст GUI: [Gui/CLAUDE.md](Gui/CLAUDE.md).

## Что делает проект

Node.js веб-приложение (GUI), которое освобождает квоту Google Photos. Находит фото/видео, занимающие место, скачивает их, удаляет из облака, пушит на Pixel 1 через ADB — Google Photos на Pixel перезаливает их бесплатно (у Pixel 1 есть вечное исключение на Original quality бэкап).

## Быстрый старт

```
cd Gui && node server.mjs
# → http://localhost:8080
```

Chrome должен быть запущен с `--remote-debugging-port=9222`.

## Структура Gui/

```
Gui/
  server.mjs          — тонкая обёртка: http.createServer → handle()
  api/router.mjs      — всё HTTP-роутирование, SSE, обработка операций
  lib/
    cdp.mjs           — CDP-соединение с Chrome
    rpc.mjs           — Google Photos RPC: getTokens, callRpc, enumerateAll,
                        batchQuotaInfo, listAllAlbums, enumerateAlbumCached,
                        clearAlbumsCache, archivePhoto
    manifest.mjs      — readManifest / writeManifest / manifestStats
    sse.mjs           — SSE broadcast, log, opStart, opEnd
    adb.mjs, chrome.mjs, config.mjs
  steps/
    scanStep.mjs      — Шаг 2: scan + enrich + saveAlbumMemberships
    enrichStep.mjs    — Шаг 3 (standalone enrich)
    miscSteps.mjs     — match, cleanup-pixel, switch-account
    trashReuploadStep.mjs — Шаг 4: trash + ADB push (необратимо)
    verifyStep.mjs    — Шаг 5: проверка quota-free после бэкапа Pixel
    albumsStep.mjs    — Шаг 6: restore album memberships + re-archive
  index.html          — весь фронтенд (CSS + HTML + JS, ~1800 строк)
```

## RPC-коды

| RPC | Действие |
|-----|----------|
| `lcxiM` | Постраничный обход библиотеки (mode 1), архива (mode 2); album via `snAcKc` |
| `fDcn4b` | Квота/качество одного фото (используется в batchQuotaInfo) |
| `EWgK9e` | Пакетная проверка квоты до 5000 ключей (не реализован в GUI пока) |
| `pLFTfd` | Подписанный URL для скачивания |
| `XwAOJf` | Корзина: `[null,1,[dk],3]` /photos; удалить: `[null,2,[dk],2]` /trash |
| `snAcKc` | Перечислить альбом: `[albumId, pageToken, null, null]` |
| `E1Cajb` | Добавить в альбом: `[[mediaKeys], albumId]`, source-path=/album/{id} |
| `w7TP3c` | Архивировать фото |
| `Z5xsfc` | Все страницы альбомов: `[pageToken,null,null,null,1,null,null,100,[2],5]`; ответ `[0]` = альбомы, `[1]` = следующий токен |

## Схема manifest.json

```jsonc
{
  "mediaKey": "...",        // ID в API (нестабилен — меняется после re-upload)
  "dedupKey": "...",        // стабильный ID физического файла (нужен для XwAOJf)
  "filename": "IMG_0001.jpg",
  "sizeBytes": 4200000,
  "consumesQuota": true,
  "isOriginalQuality": true,
  "isArchived": false,
  "albums": [{ "albumId": "...", "albumTitle": "..." }],
  // — опционально при fetchEdits (автоскачивание включено):
  "captureTime": 1556966096000,   // эффективная дата, UTC ms (fDcn4b [3])
  "captureOffsetMs": 7200000,     // локальное смещение ms (fDcn4b [4])
  "latitude": 48.8584,            // fDcn4b [9][0], может отсутствовать
  "longitude": 2.2945,
  // — после шагов:
  "downloaded": true, "downloadedAs": "C:\\...\\IMG_0001.jpg",
  "pushedAs": "IMG_0001.jpg",   // имя на Pixel (уникальное)
  "reuploadComplete": true,
  "verified": true, "newMediaKey": "...", "verifiedAt": "...",
  "albumsRestored": true, "archivedRestored": true
}
```

## Особенности verifyStep

- `lcxiM` не возвращает имена файлов — только `mediaKey`, thumbnail URL, timestamp (`ci[2]`), `dedupKey` (`ci[3]`). Матчинг по имени возможен только через `batchQuotaInfo` (`qi[2]`).
- Для верификации нужно обойти всю библиотеку и архив через `enumerateAll` (не через ручной цикл с `allowEmpty` — он ломается на пустых ответах посередине). После получения всех `mediaKey` запускается `batchQuotaInfo` чанками, стоп — как только найдены все items.
- Если items в manifest имеют `isArchived: true` — нужно сканировать и архив (`enumerateAll` с `archive: true`), иначе фото не найдутся. После re-upload с Pixel архивные фото возвращаются в архив.
- `dedupKey` может измениться после re-upload если EXIF был изменён — матчинг по `dedupKey` ненадёжен, основной способ — по имени файла через `batchQuotaInfo`.

## Ручные правки даты/GPS

- `fDcn4b`: `[3]` — эффективная дата в UTC ms, `[4]` — локальное смещение ms, `[9][0]` — `[latE7, lonE7]` (null, если локации нет). Локальное время = `new Date(qi[3] + qi[4])`.
- Опция `fetchEdits` в шаге 2 требует автоскачивания. Скан сохраняет поля на новых и существующих элементах и пишет `manifest[0].metadataPlan = { write: true }`.
- Trash & Push обновляет метаданные через `quotaInfo()` до удаления из облака; Repush использует сохранённые значения.
- `lib/mediaMetadata.mjs` пишет во временную копию через `exiftool-vendored`: JPEG/PNG/WebP — EXIF (дата с offset, GPS), MP4/MOV — QuickTime (UTC date, ISO 6709). Оригинал `downloadedAs` не изменяется; при ошибке пишется `metadataError`, но push продолжается.
- Verify проверяет квоту и наличие motion payload у отслеживаемых Motion Photos, но не точность метаданных или воспроизведение; проверять на пробной партии.

## Критические ограничения

- **Шаг 4 необратим**: фото удаляется до бэкапа Pixel.
- `XwAOJf` требует `dedupKey`, не `mediaKey`.
- Архивные фото не видны в mode 1 (`lcxiM`) — нужен mode 2 / archive path.
- Скачивание (pLFTfd) нельзя делать через CDP страницы (CORS) — только Node.js fetch с куками.
- `mediaKey` нестабилен после re-upload — `dedupKey` стабилен, использовать его для дедупликации.

## Известные проблемы с файлами из Google Takeout

**GooglePhotosTakeoutHelper (и Neo-форки) зашивают oversized EXIF-thumbnail.**
Файлы, обработанные этим инструментом, содержат в EXIF-блоке (APP1) встроенную миниатюру ~496×280 px (~15 КБ) вместо стандартной 160×120. Это приводит к тому, что Android MediaStore / Google Photos на устройстве не видит файл совсем.

Симптом: APP1 сегмент > 5 КБ при том что файл — обычное JPEG без XMP.

Решение реализовано в `pushPhotoToPixel` (`Gui/steps/trashReuploadStep.mjs`): функция `stripExifThumbnail` для вручную сопоставленных файлов вырезает IFD1 + thumbnail байты и пересобирает APP1. Автоматически скачанные файлы сохраняют миниатюры. Оригинал на диске не изменяется — правка применяется только к временному файлу для передачи.

Алгоритм: найти IFD1 pointer в IFD0 → запомнить TIFF-offset IFD1 → обнулить pointer → обрезать APP1 до этого offset → пересобрать JPEG.
