const express = require('express');
const router = express.Router();
const db = require('../db');
const fs = require('fs');
const path = require('path');const notif = require('../notify');

const BOT_TOKEN = process.env.BOT_TOKEN;
const PUBLIC_BASE_URL = process.env.PUBLIC_URL || 'https://azon-admag.online';
const RECEIPTS_DIR = path.join(__dirname, '..', 'uploads', 'receipts');

// Роут для приема Webhook от Telegram Bot API
router.post('/webhook', async (req, res) => {
  const update = req.body;
  console.log('Получен апдейт от Telegram:', update);
  
  if (update.callback_query) {
    const callbackQuery = update.callback_query;
    const data = callbackQuery.data;
    const adminId = callbackQuery.from.id;

    if (data.startsWith('take_')) {
      let reqId = data.replace('take_', '');

      fetch(`https://api.telegram.org/bot${BOT_TOKEN}/answerCallbackQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ callback_query_id: callbackQuery.id, text: 'Вы взяли заявку в работу!' })
      }).catch(e => console.error(e));

      // Кнопки заказов ссылаются на короткую метку (short_ref), а не на длинный код заказа —
      // у Telegram лимит 64 байта на callback_data. Резолвим её обратно в настоящий order_id.
      db.get('SELECT order_id FROM orders WHERE short_ref = ?', [reqId], (err, orderRow) => {
        if (orderRow) reqId = orderRow.order_id;

        // Если это заказ покупателя — переводим его в статус "Приняли" (для всплывающего окошка в приложении)
        db.run("UPDATE orders SET status = 'ACCEPTED' WHERE order_id = ? AND status = 'PENDING'", [reqId], () => {});

        db.get('SELECT * FROM admin_notifications WHERE request_id = ?', [reqId], (err, row) => {
          if (row) {
            const adminName = callbackQuery.from.username ? `@${callbackQuery.from.username}` : callbackQuery.from.first_name;
            const time = new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short' });
            const newText = row.original_text + `\n\n${notif.E.clock} <b>Взято в работу:</b> ${adminName} (${time})`;

            fetch(`https://api.telegram.org/bot${BOT_TOKEN}/editMessageText`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: row.admin_tg_id,
                message_id: row.message_id,
                text: newText,
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: [] }
              })
            });
            fetch(`https://api.telegram.org/bot${BOT_TOKEN}/editMessageCaption`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: row.admin_tg_id,
                message_id: row.message_id,
                caption: newText,
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: [] }
              })
            });
            db.run('UPDATE admin_notifications SET original_text = ? WHERE id = ?', [newText, row.id]);
          }
        });
      });
    }
  }

  // Инлайн-шаринг чека из мини-аппа (см. handleShareReceipt в client/src/components/HistoryShared.js
  // и POST /api/bank/receipt-image). Игрок жмёт "Поделиться" → мини-апп грузит PNG чека на сервер
  // и открывает выбор чата через Telegram.WebApp.switchInlineQuery(id) → Telegram шлёт нам этот
  // inline_query с query = id картинки → отвечаем единственным результатом-фото, которое игрок
  // тапает в выбранном чате. Требует включённого инлайн-режима у бота (@BotFather → Bot Settings → Inline Mode).
  if (update.inline_query) {
    const inlineQuery = update.inline_query;
    const id = (inlineQuery.query || '').trim();
    const isValidId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    let results = [];

    if (isValidId) {
      // Файл сохраняется как .jpg (обычный случай — Telegram для инлайн-фото
      // принимает только JPEG, см. POST /receipt-image в bank.js) либо как
      // .png (старые файлы/запасной случай) — проверяем оба расширения.
      const jpgPath = path.join(RECEIPTS_DIR, `${id}.jpg`);
      const pngPath = path.join(RECEIPTS_DIR, `${id}.png`);
      const receiptPath = fs.existsSync(jpgPath) ? jpgPath : (fs.existsSync(pngPath) ? pngPath : null);
      if (receiptPath) {
        const photoUrl = `${PUBLIC_BASE_URL}/receipts/${path.basename(receiptPath)}`;
        results = [{
          type: 'photo',
          id,
          photo_url: photoUrl,
          thumbnail_url: photoUrl
        }];
      }
    }

    fetch(`https://api.telegram.org/bot${BOT_TOKEN}/answerInlineQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inline_query_id: inlineQuery.id, results, cache_time: 0, is_personal: true })
    }).catch(e => console.error('Ошибка answerInlineQuery:', e));
  }

  // Пример обработки входящего текстового сообщения
  if (update.message && update.message.text) {
    const chatId = update.message.chat.id;
    const text = update.message.text;

    if (text === '/start') {
      try {
        // Отправляем ответ пользователю прямо в ТГ с кнопкой
        await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: 'Привет! Azon - маркетплейс для сервера MultiPunk. Здесь вы можете продавать или покупать необходимые товары!',
            reply_markup: {
              inline_keyboard: [[
                { 
                  text: 'Открыть Azon', 
                  web_app: { url: 'https://azon-admag.online/' } 
                }
              ]]
            }
          })
        });
      } catch (e) {
        console.error('Ошибка отправки сообщения в ТГ:', e);
      }
    }
  }
  
  // Обязательно возвращаем 200 OK, иначе Телеграм будет повторять запрос
  res.sendStatus(200);
});

module.exports = router;
