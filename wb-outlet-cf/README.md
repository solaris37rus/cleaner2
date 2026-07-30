# Склад уценки — площадка для распродажи зависшего товара продавцов WB

Продавцы Wildberries (излишки, невыкупы, брак, товар с пострадавших складов)
размещают лоты через Telegram-бота и распродают их напрямую покупателям.
Комиссии с продажи нет — продавец платит только за размещение.

## Модель продукта

| Решение | Как сделано |
|---|---|
| Продавцы | Telegram-бот (`bot.py`): фото + голос → ИИ собирает карточку |
| Покупатели | Сайт `public/index.html` — он же Telegram Mini App, один файл |
| Монетизация | 249 ₽ за публикацию лота на 48 ч, 149 ₽ — буст в топ каталога |
| Сделка | Вне платформы, как на Авито: продавец и покупатель договариваются сами |
| Доп. канал | Персональный XML-фид для Авито (Автозагрузка объявлений) |

Мы не отслеживаем и не гарантируем, состоялась ли сделка, не участвуем
в расчётах и не организуем доставку.

## Что в папке

```
wrangler.toml            конфиг Cloudflare Worker + D1
migrations/0001_init.sql схема базы (sellers, listings, payments)
src/index.ts             API на Hono: продавцы, лоты, оплата, Авито-фид, фото
public/index.html        сайт-каталог для покупателей (он же Mini App)
bot.py                   Telegram-бот для продавцов (aiogram 3)
requirements.txt         зависимости бота
.env.example             шаблон переменных окружения для бота
deploy/outlet-bot.service  systemd-юнит для постоянного запуска (Linux)
deploy/run_bot.bat       перезапускающий цикл для Windows Task Scheduler
```

## Архитектура

```
Telegram-бот (bot.py)                Сайт / Mini App (public/index.html)
   │  фото → file_id                    │  fetch /api/listings
   │  голос → SpeechKit → текст         │
   │  текст → YandexGPT → карточка      │
   ▼                                    ▼
        Cloudflare Worker (src/index.ts, Hono)
                │            │            │
                ▼            ▼            ▼
             D1 (SQLite)  ЮKassa    /feed/avito/<token>.xml → Авито
```

Фото не хранятся: бот отдаёт Telegram `file_id`, а воркер проксирует картинку
через `/img/<file_id>` (нужен секрет `BOT_TOKEN` в воркере) и кеширует её на CDN.

### Основные ручки API

| Метод | Путь | Зачем |
|---|---|---|
| GET | `/api/health` | проверка живости, видно, подключены ли ЮKassa и фото |
| POST | `/api/sellers` | регистрация продавца из бота, отдаёт ссылку Авито-фида |
| GET | `/api/sellers/:tg_id/listings` | лоты продавца (в т.ч. неоплаченные) |
| POST | `/api/listings` | создать черновик лота |
| GET | `/api/listings` | публичный каталог: `q, city, category, condition, sort, page` |
| GET | `/api/listings/:id` | карточка лота (+1 просмотр) |
| POST | `/api/listings/:id/deactivate` | снять лот с публикации |
| POST | `/api/payments/request-payment` | оплата размещения или буста |
| GET | `/api/payments/:id/status` | бот проверяет оплату по кнопке |
| POST | `/api/payments/yookassa/webhook` | вебхук ЮKassa |
| POST | `/api/admin/listings/:id/activate` | ручная публикация (нужен `ADMIN_TOKEN`) |
| GET | `/feed/avito/:token.xml` | персональный фид продавца для Авито |

Лот виден в каталоге только если `is_paid=1`, `is_active=1` и `expires_at`
в будущем. Буст поднимает лот в выдаче, пока не истёк `boost_until`.

---

## Развёртывание

### 1. Бот в Telegram

Создать бота у [@BotFather](https://t.me/BotFather) (`/newbot`), username должен
заканчиваться на `_bot`. Сохранить токен — он понадобится дважды: боту и воркеру
(для показа фото).

### 2. Backend и сайт на Cloudflare (бесплатно)

```bash
cd wb-outlet-cf
npm install
npx wrangler login
npx wrangler d1 create outlet-db
# вписать выданный database_id в wrangler.toml -> [[d1_databases]]
npm run db:migrate:remote
npm run deploy
# сохранить URL вида https://wb-outlet-api.<subdomain>.workers.dev

npx wrangler pages deploy public --project-name=wb-outlet
# сохранить URL вида https://wb-outlet.pages.dev
```

Секрет для показа фото лотов (без него картинки не отдаются):

```bash
npx wrangler secret put BOT_TOKEN
```

### 3. Подставить реальные URL

1. В `wrangler.toml` → `[vars]`: `PUBLIC_API_URL` = URL воркера,
   `SITE_URL` = URL Pages. Затем `npm run deploy` ещё раз.
2. В `public/index.html` (внизу, блок «Настройка»): `API_URL` = URL воркера,
   `BOT_USERNAME` = username бота без `@`.
3. Передеплоить сайт: `npm run pages:deploy`.

### 4. Запуск бота

```bash
pip install -r requirements.txt        # при необходимости --break-system-packages
cp .env.example .env                   # заполнить BOT_TOKEN, API_URL, SITE_URL
python bot.py
```

Постоянная работа (не разовый запуск в терминале):

* **Linux** — `deploy/outlet-bot.service`: скопировать в `/etc/systemd/system/`,
  `sudo systemctl enable --now outlet-bot`. Юнит перезапускает бота при падении.
* **Windows** — `deploy/run_bot.bat` в Task Scheduler по триггеру «At startup»,
  как настроен пайплайн Shorts. Скрипт сам поднимает бота после сбоя.

Для Mini App: в @BotFather → Bot Settings → Menu Button → указать URL сайта.

### 5. ИИ-карточки (YandexGPT + SpeechKit)

В `bot.py` функция `generate_card_via_ai()` вызывает YandexGPT
(`foundationModels/v1/completion`), а `transcribe_voice()` — SpeechKit STT.
Нужны переменные `YANDEX_API_KEY` (API-ключ сервисного аккаунта с ролями
`ai.languageModels.user` и `ai.speechkit-stt.user`) и `YANDEX_FOLDER_ID`.

Без этих ключей бот не падает: карточка собирается из текста продавца без ИИ,
а на голосовое бот попросит продублировать текстом.

### 6. Приём платежей (когда появится ЮKassa)

```bash
npx wrangler secret put YOOKASSA_SHOP_ID
npx wrangler secret put YOOKASSA_SECRET_KEY
```

В личном кабинете ЮKassa включить СБП и указать вебхук
`https://<воркер>/api/payments/yookassa/webhook` на события
`payment.succeeded` и `payment.canceled`.

Без секретов `request-payment` отдаёт заглушку-ссылку: бот и сайт полностью
работают для разработки и демонстрации, деньги просто не списываются.

### 7. Первые продавцы (ручная задача)

Для первых 15–20 лотов размещение можно открывать бесплатно:

```bash
npx wrangler secret put ADMIN_TOKEN     # один раз
curl -X POST "https://<воркер>/api/admin/listings/12/activate" \
     -H "X-Admin-Token: <ваш токен>"
```

Либо напрямую в базе:

```bash
npx wrangler d1 execute outlet-db --remote \
  --command="UPDATE listings SET is_active=1, is_paid=1, published_at=datetime('now'), expires_at=datetime('now','+48 hours') WHERE id=12"
```

---

## Локальная разработка

```bash
npm install
npm run db:migrate:local
npm run dev                    # API на http://127.0.0.1:8787
npm run typecheck
```

Сайт: подставить `API_URL = 'http://127.0.0.1:8787'` в `public/index.html`
и открыть файл через любой статический сервер
(`python3 -m http.server 8080 --directory public`).

Бот против локального API: `API_URL=http://127.0.0.1:8787 python bot.py`.

Локальные секреты кладутся в `.dev.vars` (в git не попадает):

```
BOT_TOKEN=...
ADMIN_TOKEN=devtoken
```

## Проверка, что всё работает

1. Открыть URL сайта — пустой каталог с сообщением «Пока нет лотов» (это норма).
2. Написать боту `/start` — приходит приветствие с кнопками.
3. Пройти «Продать товар»: фото → рассказ → цена → количество → город →
   приходит ссылка на оплату размещения.
4. Проверить лот в базе:
   `npx wrangler d1 execute outlet-db --remote --command="SELECT id,title,price,is_paid,is_active FROM listings"`.
5. Активировать лот вручную (шаг 7) и обновить сайт — лот появился в каталоге.
6. Открыть `/feed/avito/<token>.xml` — там же должен быть этот лот.

## Что осознанно не сделано

* **VK-логин и регистрация на сайте.** Покупателю не нужен аккаунт: он пишет
  продавцу в Telegram. Лишний шаг только снижает конверсию.
* **Эскроу и платежи за товар внутри площадки.** Мы продаём размещение, а не
  сделку. Эскроу требует лицензий, поддержки и споров — это отдельный продукт.
* **Синхронизация с Ozon и Яндекс.Маркетом.** Первая цель — привлечь продавцов
  WB на простую модель; интеграции усложняют продукт без пользы для этой цели.
* **Своя логистика.** Доставку продавец и покупатель организуют сами (встреча,
  СДЭК, Почта России, Авито Доставка).
* **Модерация лотов.** Пока лотов десятки, дешевле смотреть глазами, чем строить
  автомодерацию.
