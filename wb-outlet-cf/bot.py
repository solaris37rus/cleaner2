"""
Склад уценки — Telegram-бот для продавцов Wildberries.

Сценарий: продавец присылает фото зависшего товара и голосом (или текстом)
рассказывает, что это. YandexGPT собирает из этого готовую карточку лота,
продавец подтверждает, платит 249₽ за размещение на 48 часов — лот
появляется в каталоге на сайте и в его персональном Авито-фиде.

Переменные окружения (см. .env.example):
    BOT_TOKEN           — токен от @BotFather                    (обязательно)
    API_URL             — URL воркера с API                      (обязательно)
    SITE_URL            — URL каталога (Pages / Mini App)        (обязательно)
    YANDEX_API_KEY      — ключ сервисного аккаунта Yandex Cloud  (для ИИ)
    YANDEX_FOLDER_ID    — идентификатор каталога Yandex Cloud    (для ИИ)
    YANDEX_GPT_MODEL    — модель, по умолчанию yandexgpt-lite

Запуск:
    pip install -r requirements.txt
    python bot.py
"""

from __future__ import annotations

import asyncio
import contextlib
import html
import json
import logging
import os
import re
from dataclasses import dataclass, field

import httpx
from aiogram import Bot, Dispatcher, F, Router
from aiogram.client.default import DefaultBotProperties
from aiogram.enums import ParseMode
from aiogram.filters import Command, CommandStart
from aiogram.fsm.context import FSMContext
from aiogram.fsm.state import State, StatesGroup
from aiogram.types import (
    CallbackQuery,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    KeyboardButton,
    Message,
    ReplyKeyboardMarkup,
    WebAppInfo,
)

try:  # .env удобен локально, в проде переменные задаёт systemd/планировщик
    from dotenv import load_dotenv

    load_dotenv()
except ImportError:
    pass

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("outlet-bot")

BOT_TOKEN = os.getenv("BOT_TOKEN", "").strip()
API_URL = os.getenv("API_URL", "http://127.0.0.1:8787").strip().rstrip("/")
SITE_URL = os.getenv("SITE_URL", "").strip().rstrip("/")
YANDEX_API_KEY = os.getenv("YANDEX_API_KEY", "").strip()
YANDEX_FOLDER_ID = os.getenv("YANDEX_FOLDER_ID", "").strip()
YANDEX_GPT_MODEL = os.getenv("YANDEX_GPT_MODEL", "yandexgpt-lite").strip()

PRICE_PUBLISH = 249
PRICE_BOOST = 149
MAX_PHOTOS = 5

CONDITIONS = ["излишки", "невыкуп", "уценка", "брак", "пожар"]
CONDITION_TITLES = {
    "излишки": "Излишки склада",
    "невыкуп": "Невыкупы",
    "уценка": "Уценка",
    "брак": "Брак / некондиция",
    "пожар": "Товар с пострадавшего склада",
}

router = Router()
http = httpx.AsyncClient(timeout=30.0)


# --------------------------------------------------------------------------- #
#  Состояния сценария «Продать товар»
# --------------------------------------------------------------------------- #


class Sell(StatesGroup):
    photos = State()
    story = State()
    confirm = State()
    price = State()
    old_price = State()
    quantity = State()
    city = State()


@dataclass
class Card:
    """Карточка лота, которую собирает ИИ и правит продавец."""

    title: str = ""
    description: str = ""
    category: str = "Прочее"
    condition: str = "излишки"
    photos: list[str] = field(default_factory=list)
    price: int = 0
    old_price: int | None = None
    quantity: int = 1
    city: str = ""


# --------------------------------------------------------------------------- #
#  Клавиатуры
# --------------------------------------------------------------------------- #


def main_kb() -> ReplyKeyboardMarkup:
    rows = [
        [KeyboardButton(text="📦 Продать товар")],
        [KeyboardButton(text="📋 Мои лоты"), KeyboardButton(text="🔗 Авито-фид")],
    ]
    catalog = (
        KeyboardButton(text="🛍 Каталог", web_app=WebAppInfo(url=SITE_URL))
        if SITE_URL.startswith("https://")
        else KeyboardButton(text="🛍 Каталог")
    )
    rows.append([catalog, KeyboardButton(text="❓ Как это работает")])
    return ReplyKeyboardMarkup(keyboard=rows, resize_keyboard=True)


def photos_kb() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [InlineKeyboardButton(text="✅ Фото готовы", callback_data="photos_done")],
            [InlineKeyboardButton(text="✖️ Отмена", callback_data="cancel")],
        ]
    )


def confirm_kb() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [InlineKeyboardButton(text="✅ Всё верно", callback_data="card_ok")],
            [InlineKeyboardButton(text="✏️ Переписать название", callback_data="edit_title")],
            [InlineKeyboardButton(text="🔄 Рассказать заново", callback_data="edit_story")],
            [InlineKeyboardButton(text="✖️ Отмена", callback_data="cancel")],
        ]
    )


def condition_kb() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [InlineKeyboardButton(text=CONDITION_TITLES[c], callback_data=f"cond_{c}")]
            for c in CONDITIONS
        ]
    )


def pay_kb(payment_id: int, url: str | None) -> InlineKeyboardMarkup:
    rows: list[list[InlineKeyboardButton]] = []
    if url:
        rows.append([InlineKeyboardButton(text=f"💳 Оплатить {PRICE_PUBLISH} ₽", url=url)])
    rows.append([InlineKeyboardButton(text="🔄 Проверить оплату", callback_data=f"check_{payment_id}")])
    return InlineKeyboardMarkup(inline_keyboard=rows)


# --------------------------------------------------------------------------- #
#  Обращения к API воркера
# --------------------------------------------------------------------------- #


async def api_post(path: str, payload: dict) -> dict:
    resp = await http.post(f"{API_URL}{path}", json=payload)
    data = resp.json() if resp.content else {}
    if resp.status_code >= 400:
        raise RuntimeError(data.get("error") or f"HTTP {resp.status_code}")
    return data


async def api_get(path: str) -> dict:
    resp = await http.get(f"{API_URL}{path}")
    data = resp.json() if resp.content else {}
    if resp.status_code >= 400:
        raise RuntimeError(data.get("error") or f"HTTP {resp.status_code}")
    return data


async def register_seller(message: Message) -> dict:
    user = message.from_user
    return await api_post(
        "/api/sellers",
        {
            "tg_id": user.id,
            "tg_username": user.username,
            "name": user.full_name,
        },
    )


# --------------------------------------------------------------------------- #
#  ИИ: расшифровка голоса и сборка карточки
# --------------------------------------------------------------------------- #


AI_SYSTEM_PROMPT = (
    "Ты помогаешь продавцу маркетплейса быстро составить объявление о распродаже "
    "зависшего товара (излишки, невыкупы, уценка, брак). По сбивчивому рассказу "
    "продавца собери аккуратную карточку товара.\n"
    "Верни СТРОГО JSON без markdown и без пояснений, с полями:\n"
    '{"title": "...", "description": "...", "category": "...", "condition": "..."}\n'
    "Требования:\n"
    "- title: до 70 символов, конкретно что за товар (тип, бренд, размер/объём), без CAPS и эмодзи;\n"
    "- description: 2-4 коротких предложения живым языком: что за товар, в каком состоянии, "
    "почему продаётся дёшево, что важно знать покупателю. Без выдуманных фактов и без цены;\n"
    "- category: одна из «Одежда и обувь», «Детские товары», «Электроника», «Дом и сад», "
    "«Красота и здоровье», «Спорт и отдых», «Автотовары», «Продукты», «Прочее»;\n"
    f"- condition: одно из {CONDITIONS}.\n"
    "Не придумывай характеристики, которых не было в рассказе."
)


async def transcribe_voice(audio: bytes) -> str:
    """Голос → текст через Yandex SpeechKit. Без ключей возвращает пустую строку."""
    if not (YANDEX_API_KEY and YANDEX_FOLDER_ID):
        return ""
    resp = await http.post(
        "https://stt.api.cloud.yandex.net/speech/v1/stt:recognize",
        params={"folderId": YANDEX_FOLDER_ID, "lang": "ru-RU", "format": "oggopus"},
        headers={"Authorization": f"Api-Key {YANDEX_API_KEY}"},
        content=audio,
    )
    if resp.status_code >= 400:
        log.warning("SpeechKit %s: %s", resp.status_code, resp.text[:200])
        return ""
    return (resp.json().get("result") or "").strip()


def _extract_json(text: str) -> dict:
    """YandexGPT иногда оборачивает JSON в ```json — достаём объект как есть."""
    cleaned = re.sub(r"^```(?:json)?|```$", "", text.strip(), flags=re.MULTILINE).strip()
    match = re.search(r"\{.*\}", cleaned, flags=re.DOTALL)
    if not match:
        raise ValueError(f"в ответе модели нет JSON: {text[:200]}")
    return json.loads(match.group(0))


def _fallback_card(story: str) -> dict:
    """Если YandexGPT не настроен или недоступен — собираем карточку из текста."""
    text = " ".join(story.split())
    first = re.split(r"(?<=[.!?])\s", text)[0] if text else "Товар со склада"
    condition = next((c for c in CONDITIONS if c in text.lower()), "излишки")
    return {
        "title": first[:70] or "Товар со склада",
        "description": text[:600],
        "category": "Прочее",
        "condition": condition,
    }


async def generate_card_via_ai(story: str) -> dict:
    """
    Собирает карточку лота из рассказа продавца через YandexGPT
    (Foundation Models, синхронный /completion).
    """
    if not (YANDEX_API_KEY and YANDEX_FOLDER_ID):
        log.info("YandexGPT не настроен — карточка собрана без ИИ")
        return _fallback_card(story)

    payload = {
        "modelUri": f"gpt://{YANDEX_FOLDER_ID}/{YANDEX_GPT_MODEL}/latest",
        "completionOptions": {"stream": False, "temperature": 0.3, "maxTokens": 1200},
        "messages": [
            {"role": "system", "text": AI_SYSTEM_PROMPT},
            {"role": "user", "text": story.strip()[:4000]},
        ],
    }

    try:
        resp = await http.post(
            "https://llm.api.cloud.yandex.net/foundationModels/v1/completion",
            headers={
                "Authorization": f"Api-Key {YANDEX_API_KEY}",
                "x-folder-id": YANDEX_FOLDER_ID,
                "Content-Type": "application/json",
            },
            json=payload,
        )
        if resp.status_code >= 400:
            raise RuntimeError(f"HTTP {resp.status_code}: {resp.text[:300]}")
        answer = resp.json()["result"]["alternatives"][0]["message"]["text"]
        data = _extract_json(answer)
    except Exception as err:  # сеть, квоты, кривой JSON — лот всё равно должен собраться
        log.warning("YandexGPT недоступен (%s) — используем запасной вариант", err)
        return _fallback_card(story)

    condition = str(data.get("condition", "")).strip().lower()
    return {
        "title": str(data.get("title", "")).strip()[:120] or _fallback_card(story)["title"],
        "description": str(data.get("description", "")).strip()[:2000],
        "category": str(data.get("category", "Прочее")).strip()[:60] or "Прочее",
        "condition": condition if condition in CONDITIONS else "излишки",
    }


# --------------------------------------------------------------------------- #
#  Главное меню
# --------------------------------------------------------------------------- #

WELCOME = (
    "<b>Склад уценки</b> — площадка, где продавцы WB распродают зависший товар "
    "напрямую покупателям.\n\n"
    "Как это работает:\n"
    "1. Присылаете фото товара и рассказываете голосом, что это.\n"
    "2. ИИ собирает карточку — вы её подтверждаете.\n"
    f"3. Платите {PRICE_PUBLISH} ₽ за размещение на 48 часов.\n"
    "4. Лот появляется в каталоге и в вашем Авито-фиде.\n\n"
    "Комиссии с продажи нет: договариваетесь и отправляете товар сами, "
    "как на Авито."
)

HOW_IT_WORKS = (
    "<b>Что вы платите</b>\n"
    f"• {PRICE_PUBLISH} ₽ — размещение лота на 48 часов\n"
    f"• {PRICE_BOOST} ₽ — поднять лот в топ каталога\n"
    "Комиссии с продажи нет.\n\n"
    "<b>Что делаем мы</b>\n"
    "• показываем ваш лот покупателям в каталоге и в Telegram;\n"
    "• даём персональную XML-ссылку для Авито (Автозагрузка объявлений) — "
    "новые оплаченные лоты попадают туда сами.\n\n"
    "<b>Что делаете вы</b>\n"
    "• общаетесь с покупателем в Telegram;\n"
    "• сами договариваетесь об оплате и доставке "
    "(встреча, СДЭК, Почта России, Авито Доставка).\n\n"
    "Площадка в сделке не участвует и её не гарантирует."
)


@router.message(CommandStart())
async def cmd_start(message: Message, state: FSMContext) -> None:
    await state.clear()
    try:
        await register_seller(message)
    except Exception as err:
        log.error("Регистрация продавца не удалась: %s", err)
        await message.answer(
            "Не получилось связаться с сервером каталога. "
            "Проверьте переменную <code>API_URL</code> и попробуйте /start ещё раз."
        )
        return
    await message.answer(WELCOME, reply_markup=main_kb())


@router.message(Command("help"))
@router.message(F.text == "❓ Как это работает")
async def cmd_help(message: Message) -> None:
    await message.answer(HOW_IT_WORKS, reply_markup=main_kb())


@router.message(Command("cancel"))
async def cmd_cancel(message: Message, state: FSMContext) -> None:
    await state.clear()
    await message.answer("Отменил. Что дальше?", reply_markup=main_kb())


@router.message(F.text == "🛍 Каталог")
async def show_catalog(message: Message) -> None:
    await message.answer(
        f"Каталог покупателей: {SITE_URL or 'адрес сайта ещё не задан (SITE_URL)'}"
    )


@router.message(Command("feed"))
@router.message(F.text == "🔗 Авито-фид")
async def show_feed(message: Message) -> None:
    try:
        seller = await api_get(f"/api/sellers/{message.from_user.id}")
    except Exception:
        await message.answer("Сначала отправьте /start.")
        return
    await message.answer(
        "<b>Ваша персональная ссылка для Авито</b>\n\n"
        f"<code>{html.escape(seller['avito_feed_url'])}</code>\n\n"
        "Куда вставить: Авито → Настройки → Автозагрузка объявлений → "
        "«Загрузить по ссылке». Вставьте один раз — новые оплаченные лоты "
        "будут появляться на Авито автоматически.",
        reply_markup=main_kb(),
    )


@router.message(Command("my"))
@router.message(F.text == "📋 Мои лоты")
async def show_my(message: Message) -> None:
    try:
        data = await api_get(f"/api/sellers/{message.from_user.id}/listings")
    except Exception:
        await message.answer("Сначала отправьте /start.")
        return

    items = data.get("items", [])
    if not items:
        await message.answer("У вас пока нет лотов. Нажмите «📦 Продать товар».", reply_markup=main_kb())
        return

    for it in items[:10]:
        if it["is_active"] and not it["expired"]:
            status = f"🟢 в каталоге до {it['expires_at']}"
            buttons = [
                [InlineKeyboardButton(text=f"🔥 В топ за {PRICE_BOOST} ₽", callback_data=f"boost_{it['id']}")],
                [InlineKeyboardButton(text="🚫 Снять с публикации", callback_data=f"off_{it['id']}")],
            ]
        elif it["expired"]:
            status = "⏳ срок размещения истёк"
            buttons = [[InlineKeyboardButton(text=f"🔁 Продлить за {PRICE_PUBLISH} ₽", callback_data=f"renew_{it['id']}")]]
        elif not it["is_paid"]:
            status = "⚪️ не оплачен"
            buttons = [[InlineKeyboardButton(text=f"💳 Оплатить {PRICE_PUBLISH} ₽", callback_data=f"renew_{it['id']}")]]
        else:
            status = "⚫️ снят с публикации"
            buttons = [[InlineKeyboardButton(text=f"🔁 Опубликовать снова за {PRICE_PUBLISH} ₽", callback_data=f"renew_{it['id']}")]]

        await message.answer(
            f"<b>{html.escape(it['title'])}</b>\n"
            f"{it['price']} ₽ · {it['quantity']} шт. · {html.escape(it['condition'])}\n"
            f"{status}\n"
            f"👁 просмотров: {it['views']} · контактов: {it.get('contacts', 0)}",
            reply_markup=InlineKeyboardMarkup(inline_keyboard=buttons),
        )


# --------------------------------------------------------------------------- #
#  Сценарий «Продать товар»
# --------------------------------------------------------------------------- #


@router.message(Command("sell"))
@router.message(F.text == "📦 Продать товар")
async def sell_start(message: Message, state: FSMContext) -> None:
    try:
        await register_seller(message)
    except Exception as err:
        log.error("Регистрация продавца не удалась: %s", err)
        await message.answer("Сервер каталога недоступен, попробуйте позже.")
        return

    await state.clear()
    await state.set_state(Sell.photos)
    await state.update_data(photos=[])
    await message.answer(
        f"Пришлите фото товара — до {MAX_PHOTOS} штук, одним альбомом или по одной.\n"
        "Когда закончите, нажмите «Фото готовы».",
        reply_markup=photos_kb(),
    )


@router.message(Sell.photos, F.photo)
async def sell_photo(message: Message, state: FSMContext) -> None:
    data = await state.get_data()
    photos: list[str] = data.get("photos", [])
    if len(photos) >= MAX_PHOTOS:
        return
    photos.append(message.photo[-1].file_id)
    await state.update_data(photos=photos)
    if len(photos) == 1:
        await message.answer(
            f"Фото принято ({len(photos)}/{MAX_PHOTOS}). Добавьте ещё или нажмите «Фото готовы».",
            reply_markup=photos_kb(),
        )


@router.callback_query(F.data == "photos_done")
async def sell_photos_done(call: CallbackQuery, state: FSMContext) -> None:
    data = await state.get_data()
    if not data.get("photos"):
        await call.answer("Сначала пришлите хотя бы одно фото", show_alert=True)
        return
    await call.answer()
    await state.set_state(Sell.story)
    await call.message.answer(
        "Теперь расскажите про товар — <b>голосовым сообщением</b> или текстом.\n\n"
        "Что сказать: что за товар, бренд, размеры или объём, состояние "
        "(излишки / невыкуп / уценка / брак), почему продаёте дёшево.\n"
        "ИИ соберёт из этого карточку — красиво формулировать не нужно."
    )


@router.message(Sell.story, F.voice)
async def sell_story_voice(message: Message, state: FSMContext) -> None:
    note = await message.answer("Слушаю голосовое…")
    file = await message.bot.get_file(message.voice.file_id)
    buffer = await message.bot.download_file(file.file_path)
    text = await transcribe_voice(buffer.read())

    if not text:
        await note.edit_text(
            "Не удалось расшифровать голос "
            "(не настроен SpeechKit или запись не распозналась).\n"
            "Напишите то же самое текстом, пожалуйста."
        )
        return

    await note.edit_text(f"Расшифровал: <i>{html.escape(text)}</i>")
    await build_card(message, state, text)


@router.message(Sell.story, F.text)
async def sell_story_text(message: Message, state: FSMContext) -> None:
    if len(message.text.strip()) < 10:
        await message.answer("Слишком коротко — расскажите чуть подробнее.")
        return
    await build_card(message, state, message.text)


async def build_card(message: Message, state: FSMContext, story: str) -> None:
    note = await message.answer("Собираю карточку…")
    card = await generate_card_via_ai(story)
    await state.update_data(story=story, **card)
    await state.set_state(Sell.confirm)
    await note.edit_text(card_preview(card), reply_markup=confirm_kb())


def card_preview(card: dict) -> str:
    return (
        "<b>Черновик карточки</b>\n\n"
        f"<b>{html.escape(card['title'])}</b>\n"
        f"{html.escape(card['description'])}\n\n"
        f"Категория: {html.escape(card['category'])}\n"
        f"Состояние: {html.escape(card['condition'])}\n\n"
        "Всё верно?"
    )


@router.callback_query(F.data == "edit_story")
async def card_redo(call: CallbackQuery, state: FSMContext) -> None:
    await call.answer()
    await state.set_state(Sell.story)
    await call.message.answer("Хорошо, расскажите заново — голосом или текстом.")


@router.callback_query(F.data == "edit_title")
async def card_edit_title(call: CallbackQuery, state: FSMContext) -> None:
    await call.answer()
    await state.update_data(awaiting_title=True)
    await call.message.answer("Пришлите название лота одной строкой (до 120 символов).")


@router.message(Sell.confirm, F.text)
async def card_new_title(message: Message, state: FSMContext) -> None:
    data = await state.get_data()
    if not data.get("awaiting_title"):
        return
    await state.update_data(title=message.text.strip()[:120], awaiting_title=False)
    card = await state.get_data()
    await message.answer(card_preview(card), reply_markup=confirm_kb())


@router.callback_query(F.data == "card_ok")
async def card_ok(call: CallbackQuery, state: FSMContext) -> None:
    await call.answer()
    await state.set_state(Sell.price)
    await call.message.answer("За сколько продаёте? Пришлите цену в рублях, например: 1290")


@router.message(Sell.price, F.text)
async def sell_price(message: Message, state: FSMContext) -> None:
    price = parse_int(message.text)
    if not price or price <= 0:
        await message.answer("Нужно число в рублях, например: 1290")
        return
    await state.update_data(price=price)
    await state.set_state(Sell.old_price)
    await message.answer(
        "Какая была цена на Wildberries? Пришлите число — покажем скидку в каталоге.\n"
        "Если не нужно, напишите «нет»."
    )


@router.message(Sell.old_price, F.text)
async def sell_old_price(message: Message, state: FSMContext) -> None:
    data = await state.get_data()
    old = parse_int(message.text)
    if old and old > data["price"]:
        await state.update_data(old_price=old)
    await state.set_state(Sell.quantity)
    await message.answer("Сколько штук в наличии? Пришлите число.")


@router.message(Sell.quantity, F.text)
async def sell_quantity(message: Message, state: FSMContext) -> None:
    qty = parse_int(message.text)
    if not qty or qty <= 0:
        await message.answer("Нужно число, например: 12")
        return
    await state.update_data(quantity=qty)
    await state.set_state(Sell.city)
    await message.answer("Из какого вы города? Покупателям важно понимать, откуда поедет товар.")


@router.message(Sell.city, F.text)
async def sell_city(message: Message, state: FSMContext) -> None:
    city = message.text.strip()[:60]
    data = await state.get_data()
    user = message.from_user

    try:
        await api_post(
            "/api/sellers",
            {"tg_id": user.id, "tg_username": user.username, "name": user.full_name, "city": city},
        )
        created = await api_post(
            "/api/listings",
            {
                "tg_id": user.id,
                "title": data["title"],
                "description": data["description"],
                "category": data["category"],
                "condition": data["condition"],
                "price": data["price"],
                "old_price": data.get("old_price"),
                "quantity": data["quantity"],
                "city": city,
                "photos": data.get("photos", []),
            },
        )
    except Exception as err:
        log.error("Не удалось создать лот: %s", err)
        await message.answer(f"Не получилось сохранить лот: {html.escape(str(err))}")
        await state.clear()
        return

    await state.clear()

    if not user.username:
        await message.answer(
            "⚠️ У вас не задан @username в Telegram — покупатели не смогут вам написать. "
            "Задайте его в настройках Telegram, лот от этого не пропадёт."
        )

    await send_payment(message, created["id"], user.id, kind="publish")


@router.message(Sell.photos)
async def sell_photos_hint(message: Message) -> None:
    await message.answer("Жду фото товара. Или нажмите «Фото готовы» / /cancel.")


def parse_int(text: str) -> int | None:
    digits = re.sub(r"[^\d]", "", text or "")
    return int(digits) if digits else None


# --------------------------------------------------------------------------- #
#  Оплата
# --------------------------------------------------------------------------- #


async def send_payment(message: Message, listing_id: int, tg_id: int, kind: str) -> None:
    try:
        payment = await api_post(
            "/api/payments/request-payment",
            {"listing_id": listing_id, "tg_id": tg_id, "kind": kind},
        )
    except Exception as err:
        await message.answer(f"Не удалось создать оплату: {html.escape(str(err))}")
        return

    amount = payment.get("amount", PRICE_PUBLISH)
    what = "поднятие лота в топ" if kind == "boost" else "размещение лота на 48 часов"
    text = f"Лот готов. Осталось оплатить {amount} ₽ — {what}."
    if not payment.get("live", False):
        text += (
            "\n\n⚠️ Приём платежей ещё не подключён (нет ключей ЮKassa), "
            "поэтому ссылка тестовая — деньги не спишутся."
        )

    await message.answer(
        text,
        reply_markup=pay_kb(payment["payment_id"], payment.get("confirmation_url")),
    )


@router.callback_query(F.data.startswith("check_"))
async def check_payment(call: CallbackQuery) -> None:
    payment_id = int(call.data.split("_", 1)[1])
    try:
        status = await api_get(f"/api/payments/{payment_id}/status")
    except Exception as err:
        await call.answer(f"Ошибка проверки: {err}", show_alert=True)
        return

    if status.get("paid"):
        await call.answer("Оплата прошла ✅")
        listing_id = (status.get("listing") or {}).get("id")
        link = f"\nСсылка на лот: {SITE_URL}/?listing={listing_id}" if SITE_URL and listing_id else ""
        await call.message.edit_text(
            "✅ Оплата получена. Лот опубликован на 48 часов — он уже в каталоге "
            f"и в вашем Авито-фиде.{link}"
        )
    else:
        await call.answer("Оплата пока не поступила. Попробуйте через минуту.", show_alert=True)


@router.callback_query(F.data.startswith("boost_"))
async def boost_listing(call: CallbackQuery) -> None:
    listing_id = int(call.data.split("_", 1)[1])
    await call.answer()
    await send_payment(call.message, listing_id, call.from_user.id, kind="boost")


@router.callback_query(F.data.startswith("renew_"))
async def renew_listing(call: CallbackQuery) -> None:
    listing_id = int(call.data.split("_", 1)[1])
    await call.answer()
    await send_payment(call.message, listing_id, call.from_user.id, kind="publish")


@router.callback_query(F.data.startswith("off_"))
async def deactivate_listing(call: CallbackQuery) -> None:
    listing_id = int(call.data.split("_", 1)[1])
    try:
        await api_post(f"/api/listings/{listing_id}/deactivate", {"tg_id": call.from_user.id})
    except Exception as err:
        await call.answer(f"Не получилось: {err}", show_alert=True)
        return
    await call.answer("Лот снят с публикации")
    await call.message.edit_text("🚫 Лот снят с публикации.")


@router.callback_query(F.data == "cancel")
async def cancel_cb(call: CallbackQuery, state: FSMContext) -> None:
    await state.clear()
    await call.answer("Отменено")
    await call.message.answer("Отменил. Что дальше?", reply_markup=main_kb())


# --------------------------------------------------------------------------- #
#  Запуск
# --------------------------------------------------------------------------- #


async def main() -> None:
    if not BOT_TOKEN:
        raise SystemExit("Не задан BOT_TOKEN — возьмите токен у @BotFather (см. .env.example)")

    bot = Bot(BOT_TOKEN, default=DefaultBotProperties(parse_mode=ParseMode.HTML))
    dp = Dispatcher()
    dp.include_router(router)

    try:
        health = await api_get("/api/health")
        log.info("API на связи: %s", health)
    except Exception as err:
        log.warning("API %s недоступен (%s) — бот запустится, но лоты сохранять не сможет", API_URL, err)

    log.info("Бот запущен. Каталог: %s", SITE_URL or "SITE_URL не задан")
    try:
        await bot.delete_webhook(drop_pending_updates=True)
        await dp.start_polling(bot)
    finally:
        await http.aclose()
        await bot.session.close()


if __name__ == "__main__":
    with contextlib.suppress(KeyboardInterrupt, SystemExit):
        asyncio.run(main())
