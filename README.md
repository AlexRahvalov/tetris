# Tetris Online (Классика и Баттл 1×1)

Мультиплеерный «Тетрис» с собственным сервером, поддержкой **обоих режимов** («Классика» и «Баттл 1×1»), входом через **Telegram** (через бота или автоматически как Telegram Mini App) и сборкой Android `.apk` в **GitHub Actions**.

## Структура проекта

- `shared/` — единое игровое ядро (7-bag, SRS wall kicks, одинаковый `seed` для честных матчей, логика мусорных линий для Battle) + автотесты.
- `server/` — сервер на Node.js (`express`, `ws`, встроенный SQLite `node:sqlite`):
  - Регистрация/вход через Telegram-бота (`/start auth_<code>`), Telegram Mini App (`initData`) и гостевой вход.
  - Быстрый поиск соперника и приватные комнаты по 4-значному коду.
  - Живая синхронизация поля соперника, отправка «мусора» в режиме **Баттл**, таблица лидеров.
- `client/` — мобильный клиент (Vite + Canvas 2D + Capacitor):
  - Сенсорные кнопки (с автоповтором при удержании) + свайпы и тапы по полю + клавиатура.
  - Работает как **Android APK**, **веб-приложение** и **Telegram Mini App**.
- `.github/workflows/android.yml` — автоматическая сборка `tetris-online-debug.apk` в GitHub Actions.

## Скачать Android APK

После каждого пуша в ветку `main` GitHub Actions автоматически собирает APK:

1. Откройте вкладку **Releases** в репозитории → релиз **Latest**.
2. Скачайте `tetris-online-debug.apk` прямо на телефон и установите.
3. При первом входе укажите **Адрес сервера** (например, `https://ваш-домен` или временную ссылку `cloudflared`). Также можно играть **офлайн** без сервера.

## Запуск сервера

```bash
cd server
npm install
cp .env.example .env
# Заполните TELEGRAM_BOT_TOKEN и TELEGRAM_BOT_USERNAME (от @BotFather), если нужен вход через Telegram
npm start
```

По умолчанию сервер слушает `http://localhost:3001` и автоматически раздаёт собранный клиент из `client/dist`, если он есть.

## Сборка клиента (Web)

```bash
npm run build:client
```

## Проверка логики (тесты)

```bash
npm run test:core
```

## Подключение входа через Telegram

1. Создайте бота у `@BotFather` и получите токен и `username`.
2. Укажите их в переменных окружения сервера:
   - `TELEGRAM_BOT_TOKEN=...`
   - `TELEGRAM_BOT_USERNAME=...` (без `@`)
3. Перезапустите сервер — бот автоматически начнёт подтверждать ссылки вида `https://t.me/<bot>?start=auth_<code>`.
4. При открытии клиента как **Telegram Mini App** вход выполняется автоматически по `initData`.
