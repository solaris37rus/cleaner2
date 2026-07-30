# Склад уценки

Площадка для продавцов Wildberries, у которых завис товар — излишки, невыкупы,
брак, товар с пострадавших от пожара складов. Помогаем распродать его напрямую
покупателям, без комиссии площадки.

* Продавцы работают в **Telegram-боте**: фото + голос → ИИ собирает карточку лота.
* Покупатели — на **сайте-каталоге**, он же Telegram Mini App.
* Монетизация — **платное размещение**: 249 ₽ за публикацию лота на 48 часов,
  149 ₽ за буст в топ. Комиссии с продажи нет.
* Сделка и доставка — **вне платформы**, как на Авито.
* Дополнительный канал сбыта — персональный **XML-фид для Авито**.

Весь код и инструкции по развёртыванию: [`wb-outlet-cf/README.md`](wb-outlet-cf/README.md).

```
wb-outlet-cf/
  wrangler.toml            конфиг Cloudflare Worker + D1
  migrations/0001_init.sql схема базы
  src/index.ts             API на Hono: продавцы, лоты, оплата, Авито-фид
  public/index.html        сайт-каталог для покупателей
  bot.py                   Telegram-бот для продавцов
  deploy/                  автозапуск бота (systemd / Windows Task Scheduler)
```

## Быстрый старт

```bash
cd wb-outlet-cf
npm install
npx wrangler login
npx wrangler d1 create outlet-db     # database_id → wrangler.toml
npm run db:migrate:remote
npm run deploy                       # API
npm run pages:deploy                 # сайт

pip install -r requirements.txt
cp .env.example .env                 # BOT_TOKEN, API_URL, SITE_URL
python bot.py
```

Подробности каждого шага, ключи YandexGPT/SpeechKit, подключение ЮKassa и
ручная публикация первых лотов — в [`wb-outlet-cf/README.md`](wb-outlet-cf/README.md).
