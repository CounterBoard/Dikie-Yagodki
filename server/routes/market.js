const express = require('express');
const router = express.Router();
const db = require('../db');
const itemsCatalog = require('../data/itemsCatalog.json');
const { promisify } = require('util');
const { getPrimaryAccount, syncSelectedToUsers } = require('../accounts');
const { getTreasuryNumberAsync, getServicePayoutAccountAsync } = require('../treasury');

const dbAll = promisify(db.all.bind(db));
const dbGet = promisify(db.get.bind(db));
const dbRun = promisify(db.run.bind(db));
const getPrimary = promisify(getPrimaryAccount);
const syncSelected = promisify(syncSelectedToUsers);

const BOT_TOKEN = process.env.BOT_TOKEN;const notif = require('../notify');

const catalogByName = {};
itemsCatalog.forEach(c => { catalogByName[c.name] = c; });

// Находит наименьший свободный номер ячейки склада.
// Занятыми считаются: все ячейки уже закреплённых товаров + ячейки, зарезервированные
// заявками на выставление нового товара, которые ещё не одобрены/отклонены.
async function getNextAvailableCellNumber() {
  const itemRows = await dbAll('SELECT cell_number FROM items WHERE cell_number IS NOT NULL', []);
  const pendingRows = await dbAll("SELECT cell_number FROM market_requests WHERE type = 'LISTING' AND status = 'PENDING' AND cell_number IS NOT NULL", []);
  const occupied = new Set([...itemRows.map(r => r.cell_number), ...pendingRows.map(r => r.cell_number)]);
  let n = 1;
  while (occupied.has(n)) n++;
  return n;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Отправляет сообщение в чат склада и сохраняет его в admin_notifications (чтобы работала
// кнопка "Взяться за заявку"). Делает до 2 попыток и во всех случаях подробно пишет в лог,
// что именно произошло — раньше ошибка тут просто терялась в общем console.error без деталей.
async function sendWarehouseMessage(requestId, textMsg, replyMarkup) {
  let chatId = '-1004428785975';
  try {
    const setting = await dbGet("SELECT value FROM settings WHERE key = 'warehouse_chat_id'", []);
    if (setting && setting.value && setting.value.trim()) {
      chatId = setting.value.trim();
    }
  } catch (e) {
    console.error(`[склад] Не удалось прочитать warehouse_chat_id из настроек, использую резервный ID. Заявка: ${requestId}`, e);
  }

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      console.log(`[склад] Отправка заявки ${requestId} в чат ${chatId} (попытка ${attempt})`);

      const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, parse_mode: 'HTML', text: textMsg, reply_markup: replyMarkup })
      });
      const data = await res.json();

      if (data.ok) {
        console.log(`[склад] Заявка ${requestId} успешно отправлена в чат ${chatId}, message_id=${data.result.message_id}`);
        await dbRun(
          `INSERT INTO admin_notifications (request_id, admin_tg_id, message_id, original_text) VALUES (?, ?, ?, ?)`,
          [requestId, chatId, data.result.message_id, textMsg]
        );
        return true;
      }

      console.error(`[склад] Telegram отклонил заявку ${requestId} (попытка ${attempt}) для чата ${chatId}:`, JSON.stringify(data));
    } catch (e) {
      console.error(`[склад] Сетевая ошибка при отправке заявки ${requestId} (попытка ${attempt}) в чат ${chatId}:`, e);
    }

    if (attempt === 1) await sleep(1500);
  }

  console.error(`[склад] Заявка ${requestId} НЕ была доставлена в чат ${chatId} после 2 попыток. Проверьте: 1) бот добавлен в этот чат, 2) ID чата верный (для супергрупп начинается с -100), 3) BOT_TOKEN верный.`);
  return false;
}

router.get('/', (req, res) => {
  const search = req.query.q || '';
  const category = req.query.category || '';
  const page = parseInt(req.query.page, 10) || 1;
  const limit = parseInt(req.query.limit, 10) || 30;
  // Порцию товаров можно запросить либо по номеру страницы (как раньше), либо напрямую
  // по смещению. Смещение надёжнее для «бесконечной» подгрузки: витрина живая (товары
  // появляются и раскупаются), и клиент считает следующую порцию от фактического числа
  // уже показанных карточек, а не от номера страницы, который легко разъезжается.
  const offsetParam = parseInt(req.query.offset, 10);
  const offset = Number.isFinite(offsetParam) && offsetParam >= 0 ? offsetParam : (page - 1) * limit;

  // Условия отбора нужны дважды — для самой выдачи и для подсчёта общего количества
  // товаров. Держим их в одной переменной, иначе счётчик со временем разъедется
  // с реальным списком (например, при добавлении нового фильтра только в одно место).
  let where = `WHERE status = 'ACTIVE' AND stock_qty >= unit_qty
      AND NOT EXISTS (SELECT 1 FROM users su WHERE su.tg_id = items.tg_id AND su.is_banned = 1)
      AND EXISTS (SELECT 1 FROM accounts sa WHERE sa.tg_id = items.tg_id AND sa.status = 'ACTIVE')`;
  const filterParams = [];

  if (search) {
    where += ' AND name LIKE ?';
    filterParams.push(`%${search}%`);
  }
  if (category) {
    where += ' AND category = ?';
    filterParams.push(category);
  }

  const selectFields = `SELECT id, name, price, description, image_url, category, unit_qty, stock_qty, purchases_count, mc_nickname as seller, tg_id,
      CASE WHEN promo_expires_at IS NOT NULL AND promo_expires_at > datetime('now') THEN promo_color ELSE NULL END as promo_color,
      CASE WHEN promo_expires_at IS NOT NULL AND promo_expires_at > datetime('now') THEN promo_label ELSE NULL END as promo_label`;

  const orderBy = ` ORDER BY
    CASE
      WHEN promo_expires_at IS NOT NULL AND promo_expires_at > datetime('now') AND promo_label IS NOT NULL AND TRIM(promo_label) != '' THEN 0
      WHEN promo_expires_at IS NOT NULL AND promo_expires_at > datetime('now') THEN 1
      ELSE 2
    END,
    CASE category
      WHEN 'Расходники' THEN 1
      WHEN 'Ресурсы' THEN 2
      WHEN 'Блоки' THEN 3
      WHEN 'Инструменты' THEN 4
      WHEN 'Броня' THEN 5
      WHEN 'Книги' THEN 6
      WHEN 'Предметы MP' THEN 7
      WHEN 'Шаблоны' THEN 8
      WHEN 'Зелья' THEN 9
      ELSE 10
    END,
    name ASC,
    price ASC,
    id ASC`;

  const listQuery = `${selectFields} FROM items ${where}${orderBy} LIMIT ? OFFSET ?`;
  const countQuery = `SELECT COUNT(*) as total FROM items ${where}`;

  db.get(countQuery, filterParams, (countErr, countRow) => {
    if (countErr) return res.status(500).json({ error: 'Ошибка базы данных' });

    db.all(listQuery, [...filterParams, limit, offset], (err, rows) => {
      if (err) return res.status(500).json({ error: 'Ошибка базы данных' });
      // total — сколько товаров подходит под фильтр ВСЕГО (а не сколько вернулось
      // в этой порции): именно это число клиент показывает в заголовке витрины
      // и по нему же понимает, осталось ли что подгружать.
      res.json({ items: rows || [], total: countRow ? countRow.total : (rows || []).length, offset, limit });
    });
  });
});

// Один товар по id — используется при открытии приложения по прямой ссылке на товар
// (кнопка "поделиться" в карточке товара формирует такую ссылку).
router.get('/item/:id', (req, res) => {
  const query = `SELECT id, name, price, description, image_url, category, unit_qty, stock_qty, purchases_count, mc_nickname as seller, tg_id,
      CASE WHEN promo_expires_at IS NOT NULL AND promo_expires_at > datetime('now') THEN promo_color ELSE NULL END as promo_color,
      CASE WHEN promo_expires_at IS NOT NULL AND promo_expires_at > datetime('now') THEN promo_label ELSE NULL END as promo_label
    FROM items WHERE id = ? AND status = 'ACTIVE'
      AND NOT EXISTS (SELECT 1 FROM users su WHERE su.tg_id = items.tg_id AND su.is_banned = 1)
      AND EXISTS (SELECT 1 FROM accounts sa WHERE sa.tg_id = items.tg_id AND sa.status = 'ACTIVE')`;

  db.get(query, [req.params.id], (err, item) => {
    if (err) return res.status(500).json({ error: 'Ошибка базы данных' });
    if (!item) return res.status(404).json({ error: 'Товар не найден или уже продан' });
    res.json({ item });
  });
});

// Username бота — нужен на клиенте, чтобы собрать прямую ссылку вида
// t.me/<username>?startapp=item_123 для кнопки "поделиться". Спрашиваем у Telegram
// один раз и кэшируем в памяти процесса, чтобы не дёргать API на каждый клик.
let cachedBotUsername = null;
router.get('/bot-username', async (req, res) => {
  if (cachedBotUsername) return res.json({ username: cachedBotUsername });
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getMe`);
    const data = await r.json();
    if (data.ok && data.result && data.result.username) {
      cachedBotUsername = data.result.username;
      return res.json({ username: cachedBotUsername });
    }
    res.status(500).json({ error: 'Не удалось получить username бота' });
  } catch (e) {
    res.status(500).json({ error: 'Ошибка запроса к Telegram API' });
  }
});

router.get('/ads', (req, res) => {
  db.all("SELECT * FROM ads WHERE status = 'ACTIVE' AND start_date <= date('now', '+3 hours') AND end_date >= date('now', '+3 hours') ORDER BY id ASC", [], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Ошибка БД' });
    res.json({ ads: rows || [] });
  });
});

router.get('/ad-price', (req, res) => {
  db.get("SELECT value FROM settings WHERE key = 'ad_price'", [], (err, row) => {
    res.json({ price: row ? parseInt(row.value, 10) : 1 });
  });
});

router.get('/promotion-price', (req, res) => {
  db.all("SELECT key, value FROM settings WHERE key IN ('promotion_price_per_day', 'promotion_label_price')", [], (err, rows) => {
    let pricePerDay = 5;
    let labelPrice = 15;
    (rows || []).forEach(r => {
      if (r.key === 'promotion_price_per_day') pricePerDay = parseInt(r.value, 10) || 5;
      if (r.key === 'promotion_label_price') labelPrice = parseInt(r.value, 10) || 15;
    });
    res.json({ price_per_day: pricePerDay, label_price: labelPrice });
  });
});

const SECRET_KEY = 'smp_bank_secret_key_2026';
const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const MIXED_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789АБВГДЕЖ";

// Экранирует спецсимволы HTML в пользовательских строках (ник, почтовый адрес и т.д.),
// иначе Telegram с parse_mode: 'HTML' молча отклоняет сообщение, если в тексте встретится
// "<", ">" или "&" — и уведомление на склад просто не приходит, хотя заказ уже оформлен.
function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Короткая случайная ссылка для кнопки "Взяться за заявку" у заказов.
// У Telegram жёсткий лимит в 64 байта на callback_data кнопки — а закодированный код заказа
// (с зашитым составом корзины) легко превышает 100 байт, из-за чего Telegram отклоняет
// ВСЁ сообщение целиком. Поэтому для кнопки используем отдельную короткую метку,
// а не сам длинный код заказа.
function generateShortRef() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < 10; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

function encodeReceipt(text) {
  let xored = '';
  for(let i=0; i<text.length; i++) {
    xored += String.fromCharCode(text.charCodeAt(i) ^ SECRET_KEY.charCodeAt(i % SECRET_KEY.length));
  }
  const b64 = Buffer.from(xored, 'utf8').toString('base64url');
  let res = '';
  for(let i=0; i<b64.length; i++) {
    const idx = B64_CHARS.indexOf(b64[i]);
    res += idx !== -1 ? MIXED_CHARS[idx] : b64[i];
  }
  return res;
}

router.post('/ads/order', async (req, res) => {
  const { tg_id, title, description, button_text, link_url, image_url, bg_position, bg_size, days } = req.body;

  const daysCount = parseInt(days, 10);

  if (!title || title.length > 30 || !description || description.length > 80 || !button_text || button_text.length > 15 || !image_url || !daysCount || daysCount < 1) {
    return res.status(400).json({ error: 'Заполните все поля корректно (превышен лимит символов)' });
  }

  try {
    const settingsRows = await dbAll("SELECT key, value FROM settings WHERE key IN ('ad_price', 'ad_card_number')", []);
    let adPrice = 1;
    let recipientAccount = '';
    (settingsRows || []).forEach(r => {
      if (r.key === 'ad_price') adPrice = parseInt(r.value, 10) || 1;
      if (r.key === 'ad_card_number') recipientAccount = r.value || '';
    });
    const totalPrice = daysCount * adPrice;

    const user = await dbGet('SELECT id, balance, account_number, account_status, mc_nickname FROM users WHERE tg_id = ?', [String(tg_id)]);
    if (!user) return res.status(500).json({ error: 'Пользователь не найден' });
    if (user.account_status !== 'ACTIVE') return res.status(400).json({ error: 'Ваш счет заблокирован или удален' });
    if (user.balance < totalPrice) return res.status(400).json({ error: 'Недостаточно средств на счете' });

    // Счёт зачисления: выбранный админом вручную, иначе — счёт казны по умолчанию.
    const recipient = await getServicePayoutAccountAsync(recipientAccount);
    const treasuryNum = await getTreasuryNumberAsync();
    // Если оплата уходит в казну, её номер не зашивается даже в код квитанции —
    // игрок видит только сам факт оплаты услуги.
    const recipientIsTreasury = !!(recipient && treasuryNum !== null && recipient.account_number === treasuryNum);

    // Реклама публикуется сразу после оплаты, без одобрения администрации
    const startDate = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const endDate = new Date(Date.now() + 3 * 60 * 60 * 1000 + (daysCount - 1) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const receiptToken = encodeReceipt(`A|${user.account_number}|${(recipient && !recipientIsTreasury) ? recipient.account_number : 0}|${totalPrice}|${Math.floor(Date.now()/1000).toString(36)}`);

    await dbRun('BEGIN TRANSACTION');
    try {
      await dbRun('UPDATE accounts SET balance = balance - ? WHERE account_number = ?', [totalPrice, user.account_number]);
      if (recipient) {
        await dbRun('UPDATE accounts SET balance = balance + ? WHERE account_number = ?', [totalPrice, recipient.account_number]);
      }
      await dbRun(
        `INSERT INTO transactions (type, from_tg_id, from_account, to_tg_id, to_account, to_nickname, amount, comment, receipt_id) VALUES ('AD_PURCHASE', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [String(tg_id), user.account_number, recipient ? recipient.tg_id : null, recipient ? recipient.account_number : null, recipient ? recipient.mc_nickname : null, totalPrice, `Оплата рекламы: ${title}`, receiptToken]
      );
      await dbRun(
        `INSERT INTO ads (tg_id, author_nickname, title, description, button_text, link_url, image_url, bg_position, bg_size, start_date, end_date, total_price, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`,
        [String(tg_id), user.mc_nickname, title.trim(), description.trim(), button_text.trim(), link_url ? link_url.trim() : '', image_url, bg_position, bg_size, startDate, endDate, totalPrice]
      );
      await dbRun('COMMIT');
    } catch (txErr) {
      await dbRun('ROLLBACK');
      throw txErr;
    }

    await syncSelected(String(tg_id));
    if (recipient) await syncSelected(String(recipient.tg_id));

    res.json({ success: true });
  } catch (e) {
    console.error('Ошибка покупки рекламы', e);
    res.status(500).json({ error: 'Ошибка при создании рекламы' });
  }
});

// Заявка на выставление товара (LISTING) или пополнение остатка (TOPUP)
// Игрок указывает количество ЛОТОВ, которое он отправляет — общее кол-во товара считается на сервере (лоты * размер лота)
router.post('/request', async (req, res) => {
  const { tg_id, type, item_id, item_name, lots, unit_qty, price, description } = req.body;
  const tg_id_str = String(tg_id);
  const lotsCount = parseInt(lots, 10);

  if (type !== 'LISTING' && type !== 'TOPUP') {
    return res.status(400).json({ error: 'Неверный тип заявки' });
  }
  if (isNaN(lotsCount) || lotsCount <= 0) {
    return res.status(400).json({ error: 'Укажите корректное количество лотов' });
  }

  try {
    const user = await dbGet('SELECT id, account_number, mc_nickname, account_status, has_account, postal_address FROM users WHERE tg_id = ?', [tg_id_str]);
    if (!user) return res.status(500).json({ error: 'Пользователь не найден' });
    if (!user.has_account || user.account_status !== 'ACTIVE') return res.status(400).json({ error: 'Откройте счет в банке, чтобы торговать на маркетплейсе' });
    if (!user.postal_address || !user.postal_address.trim()) return res.status(400).json({ error: 'Укажите почтовый адрес в профиле, чтобы торговать на маркетплейсе' });

    let finalItemName, finalCategory, finalUnitQty, finalPrice, finalImage, linkedItemId, cellNumber;

    if (type === 'LISTING') {
      if (!item_name || !item_name.trim()) return res.status(400).json({ error: 'Укажите название товара' });
      const catalogEntry = catalogByName[item_name.trim()];
      if (!catalogEntry) return res.status(400).json({ error: 'Выберите товар из списка доступных ресурсов' });
      const uQty = parseInt(unit_qty, 10);
      const pr = parseInt(price, 10);
      if (isNaN(uQty) || uQty <= 0) return res.status(400).json({ error: 'Укажите корректное количество товара в одном лоте продажи' });
      if (isNaN(pr) || pr <= 0) return res.status(400).json({ error: 'Укажите корректную цену' });

      finalItemName = catalogEntry.name;
      finalCategory = catalogEntry.category;
      finalUnitQty = uQty;
      finalPrice = pr;
      finalImage = catalogEntry.image || '';
      linkedItemId = null;
      // Новому товару сразу резервируем свободную ячейку склада
      cellNumber = await getNextAvailableCellNumber();
    } else {
      const itemId = parseInt(item_id, 10);
      if (!itemId) return res.status(400).json({ error: 'Товар не найден' });

      const item = await dbGet('SELECT * FROM items WHERE id = ?', [itemId]);
      if (!item) return res.status(404).json({ error: 'Товар не найден' });
      if (String(item.tg_id) !== tg_id_str) return res.status(403).json({ error: 'Это не ваш товар' });
      if (item.status !== 'ACTIVE') return res.status(400).json({ error: 'Товар недоступен для пополнения' });

      finalItemName = item.name;
      finalCategory = item.category;
      finalUnitQty = item.unit_qty;
      finalPrice = item.price;
      finalImage = item.image_url;
      linkedItemId = item.id;
      // Пополнение — та же самая ячейка, где уже лежит товар
      cellNumber = item.cell_number;
    }

    const qty = lotsCount * finalUnitQty;
    // Номер ячейки склада шифруется вместе с остальными данными операции —
    // добавляем его седьмым полем В КОНЕЦ строки (а не куда-то в середину),
    // чтобы не сломать разбор уже выданных ранее квитанций по фиксированным
    // позициям полей (server/routes/admin.js, /decrypt): у старых квитанций
    // этого поля просто не будет, и парсер продолжит читать их как раньше.
    const reqId = encodeReceipt(`M|${type === 'LISTING' ? 'L' : 'T'}|${user.account_number}|${qty}|${Math.floor(Date.now()/1000).toString(36)}|P|${cellNumber || 0}`);

    await dbRun(`INSERT INTO market_requests (request_id, tg_id, mc_nickname, type, item_id, item_name, category, image_url, total_qty, unit_qty, price, description, receipt_id, cell_number)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [reqId, tg_id_str, user.mc_nickname, type, linkedItemId, finalItemName, finalCategory, finalImage || '', qty, finalUnitQty, finalPrice, (description || '').trim(), reqId, cellNumber]);

    const setting = await dbGet("SELECT value FROM settings WHERE key = 'warehouse_chat_id'", []);
    const chatId = (setting && setting.value && setting.value.trim()) ? setting.value.trim() : '-1004428785975';
    const replyMarkup = { inline_keyboard: [[ { text: 'Взяться за заявку', callback_data: `take_${reqId}` } ]] };
    const cellLine = cellNumber ? `\nЯчейка склада: <b>№${cellNumber}</b>` : '';
    const textMsg = `${notif.E.bell} <b>НОВАЯ ЗАЯВКА</b>\n\n${notif.E.store} ${type === 'LISTING' ? 'Выставление товара на маркетплейс' : 'Пополнение остатка товара'}\nID: <code>${reqId}</code>\nИгрок: ${escapeHtml(user.mc_nickname)}\nТовар: ${escapeHtml(finalItemName)}\nЛотов: ${lotsCount} (${finalUnitQty} шт./лот) — всего ${qty} шт.\nЦена за лот: ${finalPrice} сц${cellLine}\nОжидается на почте: <b>Azon</b>`;

    fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, parse_mode: 'HTML', text: textMsg, reply_markup: replyMarkup })
    }).then(r => r.json()).then(data => {
      if (data.ok) {
        db.run(`INSERT INTO admin_notifications (request_id, admin_tg_id, message_id, original_text) VALUES (?, ?, ?, ?)`, [reqId, chatId, data.result.message_id, textMsg]);
      } else {
        console.error('Telegram отклонил уведомление о заявке на склад:', data);
      }
    }).catch(e => console.error('Ошибка отправки уведомления на склад:', e));

    res.json({ success: true, request_id: reqId });
  } catch (e) {
    console.error('Ошибка создания заявки:', e);
    res.status(500).json({ error: 'Ошибка создания заявки' });
  }
});

// Корзина: получить содержимое с деталями по каждому товару
router.get('/cart/:tg_id', (req, res) => {
  const tg_id_str = String(req.params.tg_id);

  const query = `SELECT c.item_id, c.lots, i.name, i.price, i.image_url, i.unit_qty, i.stock_qty, i.status, i.tg_id as seller_tg_id, i.mc_nickname as seller
                 FROM cart_items c JOIN items i ON i.id = c.item_id
                 WHERE c.tg_id = ?
                 ORDER BY c.created_at DESC`;

  db.all(query, [tg_id_str], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Ошибка базы данных' });

    const items = (rows || []).map(r => ({
      ...r,
      max_lots: r.unit_qty > 0 ? Math.floor(r.stock_qty / r.unit_qty) : 0,
      line_total: r.lots * r.price
    }));
    const totalLots = items.reduce((sum, i) => sum + i.lots, 0);
    const totalPrice = items.reduce((sum, i) => sum + i.line_total, 0);

    res.json({ items, total_lots: totalLots, total_price: totalPrice });
  });
});

// Корзина: установить количество лотов для товара (0 — удаляет из корзины)
router.post('/cart/set', (req, res) => {
  const { tg_id, item_id, lots } = req.body;
  const tg_id_str = String(tg_id);
  const itemId = parseInt(item_id, 10);
  const lotsCount = parseInt(lots, 10);

  if (!itemId || isNaN(lotsCount) || lotsCount < 0) return res.status(400).json({ error: 'Некорректные данные' });

  db.get(
    `SELECT items.*,
       (SELECT is_banned FROM users WHERE tg_id = items.tg_id) as seller_banned,
       (SELECT COUNT(*) FROM accounts WHERE tg_id = items.tg_id AND status = 'ACTIVE') as seller_active_accounts
     FROM items WHERE id = ?`,
    [itemId], (err, item) => {
    if (err || !item) return res.status(404).json({ error: 'Товар не найден' });
    if (item.status !== 'ACTIVE') return res.status(400).json({ error: 'Товар недоступен' });
    // Товары забаненного продавца или продавца без единого активного счёта для зачисления
    // выручки временно недоступны для покупки — их не должно быть возможности добавить в корзину.
    if (item.seller_banned || !item.seller_active_accounts) return res.status(400).json({ error: 'Товар временно недоступен' });
    if (String(item.tg_id) === tg_id_str) return res.status(400).json({ error: 'Нельзя добавить в корзину свой же товар' });

    if (lotsCount === 0) {
      db.run('DELETE FROM cart_items WHERE tg_id = ? AND item_id = ?', [tg_id_str, itemId], (err) => {
        if (err) return res.status(500).json({ error: 'Ошибка базы данных' });
        res.json({ success: true, lots: 0 });
      });
      return;
    }

    const maxLots = item.unit_qty > 0 ? Math.floor(item.stock_qty / item.unit_qty) : 0;
    if (maxLots < 1) return res.status(400).json({ error: 'Товара нет в наличии' });
    const finalLots = Math.min(lotsCount, maxLots);

    db.run(`INSERT INTO cart_items (tg_id, item_id, lots) VALUES (?, ?, ?)
            ON CONFLICT(tg_id, item_id) DO UPDATE SET lots = excluded.lots`,
      [tg_id_str, itemId, finalLots], (err) => {
        if (err) return res.status(500).json({ error: 'Ошибка базы данных' });
        res.json({ success: true, lots: finalLots, capped: finalLots < lotsCount });
      });
  });
});

// Оформление заказа: списывает средства с покупателя (заморозка), создаёт заявку на сборку
router.post('/checkout', async (req, res) => {
  const tg_id_str = String(req.body.tg_id);

  try {
    const user = await dbGet('SELECT id, balance, account_number, account_status, has_account, mc_nickname, postal_address FROM users WHERE tg_id = ?', [tg_id_str]);
    if (!user) return res.status(500).json({ error: 'Пользователь не найден' });
    if (!user.has_account || user.account_status !== 'ACTIVE') return res.status(400).json({ error: 'Откройте счет в банке, чтобы оформить заказ' });
    if (!user.postal_address || !user.postal_address.trim()) return res.status(400).json({ error: 'Укажите почтовый адрес в профиле, чтобы оформить заказ' });

    const cartRows = await dbAll(
      `SELECT c.item_id, c.lots, i.name, i.price, i.image_url, i.unit_qty, i.stock_qty, i.status, i.tg_id as seller_tg_id, i.mc_nickname as seller, i.cell_number,
         (SELECT is_banned FROM users WHERE tg_id = i.tg_id) as seller_banned,
         (SELECT COUNT(*) FROM accounts WHERE tg_id = i.tg_id AND status = 'ACTIVE') as seller_active_accounts
       FROM cart_items c JOIN items i ON i.id = c.item_id WHERE c.tg_id = ?`,
      [tg_id_str]
    );

    if (!cartRows || cartRows.length === 0) return res.status(400).json({ error: 'Корзина пуста' });

    for (const row of cartRows) {
      if (row.status !== 'ACTIVE') return res.status(400).json({ error: `Товар «${row.name}» больше недоступен, уберите его из корзины` });
      if (row.lots * row.unit_qty > row.stock_qty) return res.status(400).json({ error: `Товара «${row.name}» стало меньше в наличии, обновите количество в корзине` });
      if (String(row.seller_tg_id) === tg_id_str) return res.status(400).json({ error: `Нельзя купить свой же товар («${row.name}»)` });
      // Продавец забанен или потерял все активные счета для зачисления выручки — товар
      // мог остаться в корзине с момента, когда всё ещё было доступно, поэтому перепроверяем здесь.
      if (row.seller_banned || !row.seller_active_accounts) return res.status(400).json({ error: `Товар «${row.name}» временно недоступен, уберите его из корзины` });
    }

    const totalPrice = cartRows.reduce((sum, r) => sum + r.lots * r.price, 0);
    if (user.balance < totalPrice) return res.status(400).json({ error: 'Недостаточно средств на счете' });

    const itemsComposition = cartRows.map(r => `${r.name}:${r.lots * r.unit_qty}:${r.cell_number || ''}`).join(';');
    const orderId = encodeReceipt(`M|O|${user.account_number}|${totalPrice}|${itemsComposition}|${Math.floor(Date.now()/1000).toString(36)}|P`);
    const shortRef = generateShortRef();

    await dbRun('BEGIN TRANSACTION');
    try {
      await dbRun('UPDATE accounts SET balance = balance - ? WHERE account_number = ?', [totalPrice, user.account_number]);

      await dbRun(
        `INSERT INTO orders (order_id, tg_id, mc_nickname, account_number, postal_address, total_price, status, short_ref)
         VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
        [orderId, tg_id_str, user.mc_nickname, user.account_number, user.postal_address, totalPrice, shortRef]
      );

      const sellerAccountCache = {};
      for (const row of cartRows) {
        if (sellerAccountCache[row.seller_tg_id] === undefined) {
          const seller = await dbGet('SELECT account_number, market_payout_account_number FROM users WHERE tg_id = ?', [row.seller_tg_id]);
          let sellerAccountNumber = seller ? seller.account_number : null;
          if (seller && seller.market_payout_account_number) {
            const chosen = await dbGet("SELECT account_number FROM accounts WHERE account_number = ? AND tg_id = ? AND status = 'ACTIVE'", [seller.market_payout_account_number, row.seller_tg_id]);
            if (chosen) sellerAccountNumber = chosen.account_number;
          }
          sellerAccountCache[row.seller_tg_id] = sellerAccountNumber;
        }
        const sellerAccountNumber = sellerAccountCache[row.seller_tg_id];
        await dbRun(
          `INSERT INTO order_items (order_id, item_id, item_name, image_url, lots, unit_qty, price, seller_tg_id, seller_nickname, seller_account_number, cell_number)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [orderId, row.item_id, row.name, row.image_url, row.lots, row.unit_qty, row.price, row.seller_tg_id, row.seller, sellerAccountNumber, row.cell_number]
        );
        // Замораживаем товар: списываем со склада сразу при оформлении заказа, а не при одобрении
        await dbRun('UPDATE items SET stock_qty = stock_qty - ? WHERE id = ?', [row.lots * row.unit_qty, row.item_id]);
        // Если это распродало остаток товара полностью — запоминаем момент, с которого
        // отсчитываются 3 суток на пополнение, после чего товар удалится автоматически.
        await dbRun("UPDATE items SET out_of_stock_at = CURRENT_TIMESTAMP WHERE id = ? AND stock_qty < unit_qty AND out_of_stock_at IS NULL", [row.item_id]);
      }

      const itemsBreakdown = cartRows.map(r => `${r.name} ×${r.lots * r.unit_qty} шт.`).join(', ');
      await dbRun(
        `INSERT INTO transactions (type, from_tg_id, from_account, amount, comment, receipt_id) VALUES ('ORDER_PAYMENT', ?, ?, ?, ?, ?)`,
        [tg_id_str, user.account_number, totalPrice, `Заказ на маркетплейсе (со счёта #${user.account_number}): ${itemsBreakdown}`, orderId]
      );

      await dbRun('DELETE FROM cart_items WHERE tg_id = ?', [tg_id_str]);
      await dbRun('COMMIT');
    } catch (txErr) {
      await dbRun('ROLLBACK');
      throw txErr;
    }

    await syncSelected(tg_id_str);

    // Уведомление в чат склада отправляем ПОСЛЕ фиксации заказа в базе и ЖДЁМ результат —
    // если Telegram его отклонит, это будет видно в логах сервера сразу, а не потеряется в фоне.
    let notified = false;
    try {
      const setting = await dbGet("SELECT value FROM settings WHERE key = 'warehouse_chat_id'", []);
      const chatId = (setting && setting.value && setting.value.trim()) ? setting.value.trim() : '-1004428785975';
      const itemsList = cartRows.map(r => `• ${escapeHtml(r.name)} — ${r.lots * r.unit_qty} шт. (ячейка №${r.cell_number}, продавец: ${escapeHtml(r.seller)})`).join('\n');
      const textMsg = `${notif.E.order} <b>НОВЫЙ ЗАКАЗ НА СБОРКУ</b>\n\nID: <code>${orderId}</code>\nПокупатель: ${escapeHtml(user.mc_nickname)}\nПочта доставки: <b>${escapeHtml(user.postal_address)}</b>\n\n${itemsList}\n\nСумма: ${totalPrice} сц`;
      // Кнопка ссылается на короткую метку (short_ref), а НЕ на длинный код заказа —
      // у Telegram лимит 64 байта на callback_data, а код заказа с составом корзины легко его превышает,
      // из-за чего Telegram молча отклонял всё сообщение целиком.
      const replyMarkup = { inline_keyboard: [[ { text: 'Взяться за заявку', callback_data: `take_${shortRef}` } ]] };

      console.log(`[checkout] Отправка уведомления о заказе ${orderId} в чат ${chatId}, callback_data длина: ${Buffer.byteLength('take_' + shortRef, 'utf8')} байт`);

      const tgRes = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, parse_mode: 'HTML', text: textMsg, reply_markup: replyMarkup })
      });
      const tgData = await tgRes.json();

      if (tgData.ok) {
        notified = true;
        await dbRun(`INSERT INTO admin_notifications (request_id, admin_tg_id, message_id, original_text) VALUES (?, ?, ?, ?)`, [orderId, chatId, tgData.result.message_id, textMsg]);
        console.log(`[checkout] Уведомление о заказе ${orderId} успешно отправлено в чат ${chatId}`);
      } else {
        console.error(`[checkout] Telegram ОТКЛОНИЛ уведомление о заказе ${orderId} в чат ${chatId}:`, JSON.stringify(tgData));
      }
    } catch (notifyErr) {
      console.error(`[checkout] Ошибка отправки уведомления о заказе ${orderId} на склад:`, notifyErr);
    }

    res.json({ success: true, order_id: orderId, total_price: totalPrice, warehouse_notified: notified });
  } catch (e) {
    console.error('Ошибка оформления заказа:', e);
    res.status(500).json({ error: 'Ошибка оформления заказа' });
  }
});

// Активные (и недавно завершённые) заказы пользователя — для всплывающего окошка со статусом сборки.
// Возвращает не только последний заказ, а все, что ещё не закрыты, плюс закрытые за последние 2 минуты
// (чтобы финальный статус успел показаться, даже если пользователь переключил вкладку).
router.get('/my-active-orders/:tg_id', async (req, res) => {
  try {
    const orders = await dbAll(
      `SELECT * FROM orders WHERE tg_id = ?
       AND (status IN ('PENDING', 'ACCEPTED') OR (closed_at IS NOT NULL AND closed_at > datetime('now', '-2 minutes')))
       ORDER BY created_at DESC LIMIT 10`,
      [String(req.params.tg_id)]
    );
    if (!orders || orders.length === 0) return res.json({ orders: [] });

    const orderIds = orders.map(o => o.order_id);
    const placeholders = orderIds.map(() => '?').join(',');
    const itemRows = await dbAll(`SELECT * FROM order_items WHERE order_id IN (${placeholders})`, orderIds);

    const itemsByOrder = {};
    (itemRows || []).forEach(it => {
      if (!itemsByOrder[it.order_id]) itemsByOrder[it.order_id] = [];
      itemsByOrder[it.order_id].push({ name: it.item_name, qty: it.lots * it.unit_qty });
    });

    const result = orders.map(o => ({ ...o, items: itemsByOrder[o.order_id] || [] }));
    res.json({ orders: result });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

// Список товаров текущего игрока (продавца) + его актуальные заявки
router.get('/my-items/:tg_id', (req, res) => {
  const tg_id_str = String(req.params.tg_id);

  db.get('SELECT market_payout_account_number FROM users WHERE tg_id = ?', [tg_id_str], (err, userRow) => {
    db.all(`SELECT * FROM items WHERE tg_id = ? AND status != 'HIDDEN' ORDER BY created_at DESC`, [tg_id_str], (err, items) => {
      if (err) return res.status(500).json({ error: 'Ошибка базы данных' });

      db.all(`SELECT * FROM market_requests WHERE tg_id = ? ORDER BY created_at DESC LIMIT 30`, [tg_id_str], (err, requests) => {
        if (err) return res.status(500).json({ error: 'Ошибка базы данных' });
        // Номер ячейки склада — служебная информация, видна только админам/складу, игрокам не отдаём
        const strip = rows => (rows || []).map(({ cell_number, ...rest }) => rest);
        res.json({
          items: strip(items),
          requests: strip(requests),
          payout_account_number: userRow ? userRow.market_payout_account_number : 0
        });
      });
    });
  });
});

// Мгновенное изменение цены собственного товара (не требует одобрения)
router.post('/update-price', (req, res) => {
  const { tg_id, item_id, price } = req.body;
  const tg_id_str = String(tg_id);
  const itemId = parseInt(item_id, 10);
  const newPrice = parseInt(price, 10);

  if (isNaN(newPrice) || newPrice <= 0) return res.status(400).json({ error: 'Укажите корректную цену' });

  db.get('SELECT * FROM items WHERE id = ?', [itemId], (err, item) => {
    if (err || !item) return res.status(404).json({ error: 'Товар не найден' });
    if (String(item.tg_id) !== tg_id_str) return res.status(403).json({ error: 'Это не ваш товар' });
    if (item.status !== 'ACTIVE') return res.status(400).json({ error: 'Товар недоступен для изменения' });

    db.run('UPDATE items SET price = ? WHERE id = ?', [newPrice, itemId], (err) => {
      if (err) return res.status(500).json({ error: 'Ошибка базы данных' });
      res.json({ success: true });
    });
  });
});

// Единая настройка продавца: на какой счёт зачислять всю выручку с маркетплейса
router.post('/update-payout-account', (req, res) => {
  const { tg_id, account_number } = req.body;
  const tg_id_str = String(tg_id);
  const accNum = parseInt(account_number, 10);

  if (isNaN(accNum) || accNum <= 0) return res.status(400).json({ error: 'Укажите счёт' });

  db.get("SELECT id FROM accounts WHERE account_number = ? AND tg_id = ? AND status = 'ACTIVE'", [accNum, tg_id_str], (err, acc) => {
    if (!acc) return res.status(400).json({ error: 'Это не ваш активный счёт' });

    db.run('UPDATE users SET market_payout_account_number = ? WHERE tg_id = ?', [accNum, tg_id_str], (err) => {
      if (err) return res.status(500).json({ error: 'Ошибка базы данных' });
      res.json({ success: true });
    });
  });
});

router.post('/update-description', (req, res) => {
  const { tg_id, item_id, description } = req.body;
  const tg_id_str = String(tg_id);
  const itemId = parseInt(item_id, 10);
  const newDescription = (description || '').trim().slice(0, 300);

  db.get('SELECT * FROM items WHERE id = ?', [itemId], (err, item) => {
    if (err || !item) return res.status(404).json({ error: 'Товар не найден' });
    if (String(item.tg_id) !== tg_id_str) return res.status(403).json({ error: 'Это не ваш товар' });
    if (item.status !== 'ACTIVE') return res.status(400).json({ error: 'Товар недоступен для изменения' });

    db.run('UPDATE items SET description = ? WHERE id = ?', [newDescription, itemId], (err) => {
      if (err) return res.status(500).json({ error: 'Ошибка базы данных' });
      res.json({ success: true });
    });
  });
});

// Продавец удаляет (скрывает) свой товар из маркетплейса — обычно применяется к закончившимся позициям
router.post('/delete-item', (req, res) => {
  const { tg_id, item_id } = req.body;
  const tg_id_str = String(tg_id);
  const itemId = parseInt(item_id, 10);

  db.get('SELECT * FROM items WHERE id = ?', [itemId], (err, item) => {
    if (err || !item) return res.status(404).json({ error: 'Товар не найден' });
    if (String(item.tg_id) !== tg_id_str) return res.status(403).json({ error: 'Это не ваш товар' });

    db.run("UPDATE items SET status = 'HIDDEN', cell_number = NULL, out_of_stock_at = NULL WHERE id = ?", [itemId], (err) => {
      if (err) return res.status(500).json({ error: 'Ошибка базы данных' });
      res.json({ success: true });
    });
  });
});

// 16 стандартных цветов красителей Minecraft, в порядке: чёрный, белый,
// синий, коричневый, голубой, бирюзовый, зелёный, фиолетовый, жёлтый,
// красный, пурпурный, серый, оранжевый, светло-серый, лаймовый, розовый.
// Список должен буквально совпадать с client/src/components/Market.js —
// сервер сверяет цвет строго по этому списку (см. /promote).
const PROMO_COLORS = ['#1d1d21', '#f9fffe', '#3c44aa', '#835432', '#3ab3da', '#169c9c', '#5e7c16', '#8932b8', '#fed83d', '#b02e26', '#c74ebd', '#474f52', '#f9801d', '#9d9d97', '#80c71f', '#f38baa'];

// Покупка продвижения товара: цветное выделение на N дней + опциональный ярлык с текстом
router.post('/promote', async (req, res) => {
  const { tg_id, item_id, days, color, label } = req.body;
  const tg_id_str = String(tg_id);
  const itemId = parseInt(item_id, 10);
  const daysCount = parseInt(days, 10);
  const labelText = (label || '').trim().slice(0, 15);

  if (!daysCount || daysCount < 1) return res.status(400).json({ error: 'Укажите корректное количество дней' });
  if (!PROMO_COLORS.includes(color)) return res.status(400).json({ error: 'Выберите цвет из списка' });

  try {
    const item = await dbGet('SELECT * FROM items WHERE id = ?', [itemId]);
    if (!item) return res.status(404).json({ error: 'Товар не найден' });
    if (String(item.tg_id) !== tg_id_str) return res.status(403).json({ error: 'Это не ваш товар' });
    if (item.status !== 'ACTIVE') return res.status(400).json({ error: 'Товар недоступен для продвижения' });

    const settingsRows = await dbAll("SELECT key, value FROM settings WHERE key IN ('promotion_price_per_day', 'promotion_label_price', 'ad_card_number')", []);
    let pricePerDay = 5;
    let labelPrice = 15;
    let recipientAccount = '';
    (settingsRows || []).forEach(r => {
      if (r.key === 'promotion_price_per_day') pricePerDay = parseInt(r.value, 10) || 5;
      if (r.key === 'promotion_label_price') labelPrice = parseInt(r.value, 10) || 15;
      if (r.key === 'ad_card_number') recipientAccount = r.value || '';
    });
    const totalPrice = daysCount * pricePerDay + (labelText ? daysCount * labelPrice : 0);

    const user = await dbGet('SELECT id, balance, account_number, account_status, has_account, mc_nickname FROM users WHERE tg_id = ?', [tg_id_str]);
    if (!user) return res.status(500).json({ error: 'Пользователь не найден' });
    if (!user.has_account || user.account_status !== 'ACTIVE') return res.status(400).json({ error: 'Откройте счет в банке, чтобы пользоваться маркетплейсом' });
    if (user.balance < totalPrice) return res.status(400).json({ error: 'Недостаточно средств на счете' });

    // Счёт зачисления: выбранный админом вручную, иначе — счёт казны по умолчанию.
    const recipient = await getServicePayoutAccountAsync(recipientAccount);

    // Аналогично шифруем номер ячейки продвигаемого товара — тем же
    // способом (в конец строки), что и в заявках на выставление/пополнение.
    const receiptToken = encodeReceipt(`M|P|${user.account_number}|${totalPrice}|${Math.floor(Date.now()/1000).toString(36)}|A|${item.cell_number || 0}`);

    await dbRun('BEGIN TRANSACTION');
    try {
      await dbRun('UPDATE accounts SET balance = balance - ? WHERE account_number = ?', [totalPrice, user.account_number]);
      if (recipient) {
        await dbRun('UPDATE accounts SET balance = balance + ? WHERE account_number = ?', [totalPrice, recipient.account_number]);
      }
      await dbRun(
        `INSERT INTO transactions (type, from_tg_id, from_account, to_tg_id, to_account, to_nickname, amount, comment, receipt_id) VALUES ('ITEM_PROMOTION', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [tg_id_str, user.account_number, recipient ? recipient.tg_id : null, recipient ? recipient.account_number : null, recipient ? recipient.mc_nickname : null, totalPrice, `Продвижение товара: ${item.name}`, receiptToken]
      );
      await dbRun(
        `UPDATE items SET promo_notified = 0, promo_color = ?, promo_label = ?, promo_expires_at = datetime(
                  CASE WHEN promo_expires_at IS NOT NULL AND promo_expires_at > datetime('now') THEN promo_expires_at ELSE datetime('now') END,
                  '+' || ? || ' days'
                ) WHERE id = ?`,
        [color, labelText, daysCount, itemId]
      );
      await dbRun('COMMIT');
    } catch (txErr) {
      await dbRun('ROLLBACK');
      throw txErr;
    }

    await syncSelected(tg_id_str);
    if (recipient) await syncSelected(String(recipient.tg_id));

    res.json({ success: true, total_price: totalPrice, receipt_id: receiptToken });
  } catch (e) {
    console.error('Ошибка активации продвижения', e);
    res.status(500).json({ error: 'Ошибка при активации продвижения' });
  }
});

// Количество активных заявок, ожидающих действия склада/админа — все
// заявки на выставление/пополнение товара в статусе PENDING плюс все
// заказы, ещё не собранные и не отменённые (от всех игроков). Используется
// для бейджа у пункта "Маркетплейс" в боковом меню (виден только тем, у
// кого есть доступ к складской админ-панели — доступ на клиенте, как и у
// остальных ручек этого файла).
router.get('/admin-pending-count', async (req, res) => {
  try {
    const [requestsRow, ordersRow] = await Promise.all([
      dbGet("SELECT COUNT(*) as c FROM market_requests WHERE status = 'PENDING'", []),
      dbGet("SELECT COUNT(*) as c FROM orders WHERE status IN ('PENDING', 'ACCEPTED')", []),
    ]);
    const requests = requestsRow?.c || 0;
    const orders = ordersRow?.c || 0;
    res.json({ count: requests + orders, requests, orders });
  } catch (e) {
    console.error('Ошибка подсчёта активных заявок маркетплейса:', e);
    res.status(500).json({ count: 0, requests: 0, orders: 0 });
  }
});

module.exports = router;