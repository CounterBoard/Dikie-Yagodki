const express = require('express');
const router = express.Router();
const db = require('../db');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { getPrimaryAccount, getSelectedAccount, countActiveAccounts, reassignPrimaryIfNeeded, reassignMarketPayoutIfNeeded, syncSelectedToUsers, MAX_ACCOUNTS_PER_PLAYER } = require('../accounts');
const { isAdminId } = require('../roles');
const {
  TREASURY_NAME, TREASURY_SENDER_LABEL, TREASURY_NUM_SQL,
  getTreasuryNumberAsync, getTreasuryAccountAsync, creditTreasuryAsync,
  getServicePayoutAccountAsync, maskTreasuryForViewer
} = require('../treasury');

// Публичный домен приложения — нужен, чтобы дать Telegram-боту ссылку на
// картинку чека, которую он сможет сам скачать (см. POST /receipt-image
// и обработку inline_query в server/routes/bot.js).
const PUBLIC_BASE_URL = process.env.PUBLIC_URL || 'https://azon-admag.online';
// Временное хранилище PNG чеков для инлайн-шаринга в Telegram — файлы нужны
// буквально на несколько минут, пока игрок не тапнет по инлайн-результату
// в выбранном чате (после этого Telegram делает свою собственную копию).
// Старые файлы чистит setInterval в server/index.js.
const RECEIPTS_DIR = path.join(__dirname, '..', 'uploads', 'receipts');
fs.mkdirSync(RECEIPTS_DIR, { recursive: true });

const dbAll = promisify(db.all.bind(db));
const dbGet = promisify(db.get.bind(db));
const dbRun = promisify(db.run.bind(db));
const syncSelected = promisify(syncSelectedToUsers);
const getPrimary = promisify(getPrimaryAccount);
const getSelected = promisify(getSelectedAccount);
const countActive = promisify(countActiveAccounts);
const reassignPrimary = promisify(reassignPrimaryIfNeeded);
const reassignMarketPayout = promisify(reassignMarketPayoutIfNeeded);

const BOT_TOKEN = process.env.BOT_TOKEN;const notif = require('../notify');
const SECRET_KEY = 'smp_bank_secret_key_2026';
// Бирюзовый — совпадает с индексом 5 в палитре 16 цветов (см. Bank.js/Market.js на клиенте,
// PROMO_COLORS в server/routes/market.js). Указываем цвет явно при каждой вставке нового счёта:
// таблица accounts создаётся через "CREATE TABLE IF NOT EXISTS", поэтому смена DEFAULT в схеме
// не действует на уже существующую (боевую) базу — из-за этого новые счета продолжали получать
// старый цвет по умолчанию, несмотря на предыдущие правки DEFAULT в db.js.
const DEFAULT_ACCOUNT_COLOR = '#169c9c';

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const MIXED_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789АБВГДЕЖ";

// Компактное шифрование XOR + Base64url -> Смешанный алфавит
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

// Количество активных заявок, ожидающих действия банкира/админа — все
// заявки на вывод и пополнение в статусе PENDING от всех игроков (а не
// только текущего). Используется для бейджа у пункта "Банк" в боковом
// меню (виден только тем, у кого есть доступ к банковской админ-панели —
// доступ на клиенте, как и у остальных ручек этого файла).
// ВАЖНО: зарегистрирован до '/:tg_id' ниже — иначе однословный путь
// '/admin-pending-count' перехватывался бы как параметр :tg_id.
router.get('/admin-pending-count', async (req, res) => {
  try {
    const [withdrawalsRow, depositsRow] = await Promise.all([
      dbGet("SELECT COUNT(*) as c FROM withdrawals WHERE status = 'PENDING'", []),
      dbGet("SELECT COUNT(*) as c FROM deposits WHERE status = 'PENDING'", []),
    ]);
    const withdrawals = withdrawalsRow?.c || 0;
    const deposits = depositsRow?.c || 0;
    res.json({ count: withdrawals + deposits, withdrawals, deposits });
  } catch (e) {
    console.error('Ошибка подсчёта активных заявок банка:', e);
    res.status(500).json({ count: 0, withdrawals: 0, deposits: 0 });
  }
});

// Данные уровня игрока (не привязаны к конкретному счёту): почта, принятие политики,
// плюс поля ОСНОВНОГО счёта — оставлено для обратной совместимости с местами,
// которые ещё не знают о мультисчетах (шапка приложения, маркетплейс и т.д.)
router.get('/:tg_id', (req, res) => {
  const tg_id_str = String(req.params.tg_id);
  
  db.get('SELECT balance, postal_address, bank_policy_accepted, account_number, account_name, account_color, has_account, account_status, created_at FROM users WHERE tg_id = ?', [tg_id_str], (err, row) => {
    if (err) return res.status(500).json({ error: 'Ошибка базы данных' });
    res.json({ 
      balance: row ? row.balance : 0, 
      postal_address: row ? row.postal_address : '',
      policy_accepted: row ? Boolean(row.bank_policy_accepted) : false,
      has_account: row ? Boolean(row.has_account) : false,
      account_number: row ? row.account_number : 0,
      account_name: row ? row.account_name : 'Основной счет',
      account_color: row ? row.account_color : DEFAULT_ACCOUNT_COLOR,
      account_status: row ? row.account_status : 'ACTIVE',
      created_at: row ? row.created_at : null
    });
  });
});

router.post('/accept-policy', (req, res) => {
  const tg_id_str = String(req.body.tg_id);
  db.run('UPDATE users SET bank_policy_accepted = 1 WHERE tg_id = ?', [tg_id_str], function(err) {
    if (err) return res.status(500).json({ error: 'Ошибка базы данных' });
    res.json({ success: true });
  });
});

// Список всех счетов игрока (до 4 штук), включая удалённые/заблокированные —
// клиент сам решает, что показывать в карусели, а что только в фильтре истории.
router.get('/:tg_id/accounts', async (req, res) => {
  const tg_id_str = String(req.params.tg_id);
  try {
    const accounts = await dbAll('SELECT * FROM accounts WHERE tg_id = ? ORDER BY id ASC', [tg_id_str]);
    const selected = await getSelected(tg_id_str);
    const treasury = await getTreasuryAccountAsync();

    // Счёт казны не показывается своему формальному владельцу как обычный счёт:
    // он доступен ТОЛЬКО администраторам приложения и всегда идёт последним
    // в списке. Сравниваем по id записи, а не по номеру: номер удалённого счёта
    // можно использовать повторно, и по одному номеру счета не различимы.
    let list = (accounts || []).filter(a => !(treasury && a.id === treasury.id));
    if (treasury && isAdminId(tg_id_str)) {
      list = [...list, treasury];
    }

    const withSelected = list.map(a => ({
      ...a,
      is_selected: !!(selected && selected.id === a.id),
      is_treasury: !!(treasury && a.id === treasury.id)
    }));
    res.json({ accounts: withSelected });
  } catch (e) {
    console.error('Ошибка загрузки счетов', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

// Выбор "активного" счёта — того, что сейчас пролистан в карусели. Именно с него
// дальше будут списываться покупки, оплата инвойсов и т.д., и его баланс будет
// показан в шапке приложения.
router.post('/select-account', async (req, res) => {
  const tg_id_str = String(req.body.tg_id);
  const accNum = parseInt(req.body.account_number, 10);

  if (isNaN(accNum)) return res.status(400).json({ error: 'Некорректный счёт' });

  try {
    // Счёт казны записан на создателя, но выбрать его активным может любой админ.
    const allowTreasury = isAdminId(tg_id_str) ? 1 : 0;
    const account = await dbGet(
      `SELECT id FROM accounts WHERE account_number = ? AND status != 'DELETED'
       AND (tg_id = ? OR (? = 1 AND account_number = ${TREASURY_NUM_SQL}))`,
      [accNum, tg_id_str, allowTreasury]
    );
    if (!account) return res.status(404).json({ error: 'Счёт не найден' });

    await dbRun('UPDATE users SET selected_account_number = ? WHERE tg_id = ?', [accNum, tg_id_str]);
    await syncSelected(tg_id_str);

    res.json({ success: true });
  } catch (e) {
    console.error('Ошибка выбора счёта', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

// Создание счёта — и первого, и любого следующего (до 4 штук суммарно).
router.post('/accounts', async (req, res) => {
  const tg_id_str = String(req.body.tg_id);
  const { account_number, account_name } = req.body;
  const accNum = parseInt(account_number, 10);

  if (isNaN(accNum) || accNum < 0 || accNum > 9999) {
    return res.status(400).json({ error: 'Номер счета должен быть от 0 до 9999' });
  }
  if (!account_name || account_name.trim() === '') {
    return res.status(400).json({ error: 'Введите название счета' });
  }

  try {
    const countRow = await countActive(tg_id_str);
    if ((countRow ? countRow.cnt : 0) >= MAX_ACCOUNTS_PER_PLAYER) {
      return res.status(400).json({ error: `Нельзя иметь больше ${MAX_ACCOUNTS_PER_PLAYER} счетов` });
    }

    // Если игрок уже когда-либо создавал максимум (4) счетов — на каждое следующее
    // создание (например, после удаления одного из них) действует кулдаун 2 часа
    // с момента последнего созданного счёта. Это защищает от бесконечного цикла
    // удаления/пересоздания счетов ради "перебора" номеров.
    const totalEverCreated = await dbGet('SELECT COUNT(*) as cnt FROM accounts WHERE tg_id = ?', [tg_id_str]);
    if ((totalEverCreated ? totalEverCreated.cnt : 0) >= MAX_ACCOUNTS_PER_PLAYER) {
      const lastCreate = await dbGet("SELECT timestamp FROM transactions WHERE type = 'CREATE_ACCOUNT' AND from_tg_id = ? ORDER BY timestamp DESC LIMIT 1", [tg_id_str]);
      if (lastCreate && lastCreate.timestamp) {
        const createdAt = new Date(lastCreate.timestamp + 'Z').getTime();
        const diffHours = (Date.now() - createdAt) / (1000 * 60 * 60);
        if (diffHours < 2) {
          const remainingMins = Math.ceil((2 - diffHours) * 60);
          return res.status(400).json({ error: `Вы уже создавали ${MAX_ACCOUNTS_PER_PLAYER} счёта — создать новый можно через ${remainingMins} мин.` });
        }
      }
    }

    const existing = await dbGet('SELECT id FROM accounts WHERE account_number = ? AND status != "DELETED"', [accNum]);
    if (existing) {
      return res.status(400).json({ error: 'Этот номер счета уже занят другим игроком' });
    }

    const isFirst = (countRow ? countRow.cnt : 0) === 0;

    await dbRun(
      'INSERT INTO accounts (tg_id, account_number, account_name, account_color, is_primary) VALUES (?, ?, ?, ?, ?)',
      [tg_id_str, accNum, account_name.trim(), DEFAULT_ACCOUNT_COLOR, isFirst ? 1 : 0]
    );

    await dbRun(`INSERT INTO transactions (type, from_tg_id, from_account) VALUES ('CREATE_ACCOUNT', ?, ?)`, [tg_id_str, accNum]);
    await syncSelected(tg_id_str);

    res.json({ success: true, account_number: accNum, account_name: account_name.trim() });
  } catch (e) {
    console.error('Ошибка создания счёта', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

// Настройки конкретного счёта (название, цвет)
router.post('/accounts/:account_number/settings', async (req, res) => {
  const tg_id_str = String(req.body.tg_id);
  const accNum = parseInt(req.params.account_number, 10);
  const { account_name, account_color } = req.body;

  if (!account_name || account_name.trim() === '') {
    return res.status(400).json({ error: 'Введите название счета' });
  }

  try {
    const treasuryNum = await getTreasuryNumberAsync();
    if (treasuryNum !== null && accNum === treasuryNum) {
      return res.status(403).json({ error: 'Название, цвет и фото счёта казны изменять нельзя' });
    }

    const row = await dbGet("SELECT * FROM accounts WHERE account_number = ? AND tg_id = ? AND status != 'DELETED'", [accNum, tg_id_str]);
    if (!row) return res.status(404).json({ error: 'Счёт не найден' });
    if (row.status !== 'ACTIVE') return res.status(400).json({ error: 'Счет не активен' });

    let changes = [];
    if (row.account_name !== account_name.trim()) changes.push('название');
    if (row.account_color !== account_color) changes.push('цвет');
    if (req.body.remove_image && row.card_image_url) changes.push('убрано фото дизайна');
    if (changes.length === 0) return res.json({ success: true });

    if (req.body.remove_image) {
      await dbRun('UPDATE accounts SET account_name = ?, account_color = ?, card_image_url = \'\' WHERE id = ?', [account_name.trim(), account_color, row.id]);
    } else {
      await dbRun('UPDATE accounts SET account_name = ?, account_color = ? WHERE id = ?', [account_name.trim(), account_color, row.id]);
    }
    await dbRun(`INSERT INTO transactions (type, from_tg_id, from_account, comment) VALUES ('UPDATE_ACCOUNT', ?, ?, ?)`, [tg_id_str, accNum, `Изменено: ${changes.join(', ')}`]);
    await syncSelected(tg_id_str);

    res.json({ success: true });
  } catch (e) {
    console.error('Ошибка обновления счёта', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

// Покупка уникального дизайна карты (фотография вместо однотонного цвета) — платно.
// Средства уходят на тот же счёт, что настроен для оплаты рекламы и продвижения.
router.post('/accounts/:account_number/card-design', async (req, res) => {
  const tg_id_str = String(req.body.tg_id);
  const accNum = parseInt(req.params.account_number, 10);
  const { image_data } = req.body;

  if (!image_data) return res.status(400).json({ error: 'Прикрепите изображение' });

  try {
    const treasuryNum = await getTreasuryNumberAsync();
    if (treasuryNum !== null && accNum === treasuryNum) {
      return res.status(403).json({ error: 'Фото счёта казны изменять нельзя' });
    }

    const account = await dbGet("SELECT * FROM accounts WHERE account_number = ? AND tg_id = ? AND status != 'DELETED'", [accNum, tg_id_str]);
    if (!account) return res.status(404).json({ error: 'Счёт не найден' });
    if (account.status !== 'ACTIVE') return res.status(400).json({ error: 'Счет не активен' });

    const priceRow = await dbGet("SELECT value FROM settings WHERE key = 'card_design_price'", []);
    const price = priceRow ? (parseInt(priceRow.value, 10) || 16) : 16;

    if (account.balance < price) return res.status(400).json({ error: `Недостаточно средств на счету (нужно ${price} сц)` });

    // Счёт зачисления: выбранный админом вручную, иначе — счёт казны по умолчанию.
    const cardNumRow = await dbGet("SELECT value FROM settings WHERE key = 'ad_card_number'", []);
    const recipient = await getServicePayoutAccountAsync(cardNumRow ? cardNumRow.value : '');
    // Если оплата уходит в казну, номер её счёта не зашивается даже в код квитанции —
    // игрок видит только сам факт оплаты услуги.
    const recipientIsTreasury = !!(recipient && treasuryNum !== null && recipient.account_number === treasuryNum);

    const receiptToken = encodeReceipt(`C|${account.account_number}|${(recipient && !recipientIsTreasury) ? recipient.account_number : 0}|${price}|${Math.floor(Date.now()/1000).toString(36)}`);

    await dbRun('BEGIN TRANSACTION');
    try {
      await dbRun('UPDATE accounts SET balance = balance - ?, card_image_url = ? WHERE id = ?', [price, image_data, account.id]);
      if (recipient) {
        await dbRun('UPDATE accounts SET balance = balance + ? WHERE id = ?', [price, recipient.id]);
      }
      await dbRun(
        `INSERT INTO transactions (type, from_tg_id, from_account, to_tg_id, to_account, to_nickname, amount, comment, receipt_id) VALUES ('CARD_DESIGN_PURCHASE', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [tg_id_str, account.account_number, recipient ? recipient.tg_id : null, recipient ? recipient.account_number : null, recipient ? recipient.mc_nickname : null, price, 'Покупка уникального дизайна карты', receiptToken]
      );
      await dbRun('COMMIT');
    } catch (txErr) {
      await dbRun('ROLLBACK');
      throw txErr;
    }

    await syncSelected(tg_id_str);
    if (recipient) await syncSelected(String(recipient.tg_id));

    res.json({ success: true });
  } catch (e) {
    console.error('Ошибка покупки дизайна карты', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

// Удаление конкретного счёта. Если это последний оставшийся счёт игрока (или у
// оставшихся других счетов не осталось ни одного активного, куда можно перенести
// деньги) — счёт удаляется вместе с балансом, а средства уходят в казну, как и раньше.
// Если у игрока есть другой активный счёт — блокировать удаление больше не нужно:
// остаток на удаляемом счету автоматически переносится на первый (самый старый) из
// оставшихся активных счетов игрока. Фронтенд заранее показывает игроку, на какой
// именно счёт уйдут деньги (см. модалку удаления в Bank.js).
router.post('/accounts/:account_number/delete', async (req, res) => {
  const tg_id_str = String(req.body.tg_id);
  const accNum = parseInt(req.params.account_number, 10);

  try {
    const treasuryNum = await getTreasuryNumberAsync();
    if (treasuryNum !== null && accNum === treasuryNum) {
      return res.status(403).json({ error: 'Счёт казны удалить нельзя' });
    }

    const row = await dbGet("SELECT * FROM accounts WHERE account_number = ? AND tg_id = ? AND status != 'DELETED'", [accNum, tg_id_str]);
    if (!row) return res.status(404).json({ error: 'Счёт не найден' });
    if (row.status !== 'ACTIVE') return res.status(400).json({ error: 'Счет не активен' });

    const countRow = await countActive(tg_id_str);
    const isLast = (countRow ? countRow.cnt : 1) <= 1;
    const burnedAmount = row.balance || 0;

    // Если остались средства и есть другой активный счёт — переносим остаток на него
    // (самый старый из оставшихся, по id) вместо того, чтобы требовать ручного перевода.
    let movedToAccount = null;
    if (!isLast && burnedAmount > 0) {
      const target = await dbGet(
        `SELECT * FROM accounts WHERE tg_id = ? AND status = 'ACTIVE' AND account_number != ? AND account_number != ${TREASURY_NUM_SQL} ORDER BY id ASC LIMIT 1`,
        [tg_id_str, accNum]
      );
      if (target) {
        const ownerUser = await dbGet('SELECT mc_nickname FROM users WHERE tg_id = ?', [tg_id_str]);
        const nickname = ownerUser ? ownerUser.mc_nickname : null;
        await dbRun('UPDATE accounts SET balance = balance + ? WHERE id = ?', [burnedAmount, target.id]);
        await dbRun(
          `INSERT INTO transactions (type, from_tg_id, from_account, from_nickname, to_tg_id, to_account, to_nickname, amount, comment)
           VALUES ('TRANSFER', ?, ?, ?, ?, ?, ?, ?, ?)`,
          [tg_id_str, accNum, nickname, tg_id_str, target.account_number, nickname, burnedAmount, `Перенос остатка при удалении счёта #${accNum}`]
        );
        movedToAccount = target.account_number;
      }
    }

    await dbRun(
      "UPDATE accounts SET status = 'DELETED', balance = 0, deleted_at = CURRENT_TIMESTAMP, delete_reason = 'Удален владельцем', deleted_by = 'Владелец', is_primary = 0 WHERE id = ?",
      [row.id]
    );
    await dbRun(`INSERT INTO transactions (type, from_tg_id, from_account, comment) VALUES ('DELETE_ACCOUNT', ?, ?, 'Удален владельцем')`, [tg_id_str, accNum]);

    // Если остаток никуда не перенесли (счёт был последним у игрока, либо у оставшихся
    // счетов не нашлось ни одного активного) — как и раньше, самоцветы уходят в казну.
    // Запись об этом делается ТОЛЬКО со стороны казны — в истории игрока остаётся лишь
    // факт удаления счёта, без упоминания, что средства куда-то перевелись.
    if (!movedToAccount) {
      const treasuryCredited = await creditTreasuryAsync(burnedAmount, `Остаток удалённого счёта #${accNum}`, row.id);
      if (treasuryCredited) await syncSelected(String(treasuryCredited.tg_id));
    }

    await reassignPrimary(tg_id_str);
    // Если удалённый счёт был счётом зачисления выручки с маркетплейса (или им неявно
    // считался основной счёт, а удалили как раз его) — переключаем на другой активный счёт;
    // если активных счетов не осталось, товары на маркетплейсе сами перестанут показываться.
    await reassignMarketPayout(tg_id_str);
    await syncSelected(tg_id_str);

    res.json({ success: true, movedToAccount });
  } catch (e) {
    console.error('Ошибка удаления счёта', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

router.get('/search/recipient', async (req, res) => {
  const { q, tg_id } = req.query;
  const tg_id_str = String(tg_id);
  if (!q || q.length < 1) return res.json({ results: [] });

  const likeQ = `%${q}%`;
  try {
    const rows = await dbAll(
      `SELECT u.mc_nickname, a.account_number FROM accounts a JOIN users u ON u.tg_id = a.tg_id
       WHERE a.status = 'ACTIVE' AND a.tg_id != ? AND a.account_number != ${TREASURY_NUM_SQL}
         AND (u.mc_nickname LIKE ? OR CAST(a.account_number AS TEXT) LIKE ?)
       ORDER BY u.mc_nickname ASC LIMIT 10`,
      [tg_id_str, likeQ, likeQ]
    );

    const results = [];
    const seenNicknames = new Set();
    const isNumeric = /^\d+$/.test(q);

    // Казна в подсказках есть только у администраторов — и по названию, и по номеру.
    // Обычный игрок её не найдёт ни тем, ни другим способом.
    if (isAdminId(tg_id_str)) {
      const treasury = await getTreasuryAccountAsync();
      if (treasury && treasury.status === 'ACTIVE') {
        const matchesName = TREASURY_NAME.toLowerCase().includes(q.toLowerCase());
        const matchesNumber = String(treasury.account_number).includes(q);
        if (matchesName || matchesNumber) {
          results.push({ type: 'nickname', value: TREASURY_NAME, display: `${TREASURY_NAME} (#${treasury.account_number})` });
          seenNicknames.add(TREASURY_NAME);
        }
      }
    }

    rows.forEach(row => {
      if (isNumeric && String(row.account_number).includes(q)) {
        results.push({ type: 'account', value: row.account_number, display: `${row.account_number} (${row.mc_nickname})` });
      } else if (row.mc_nickname.toLowerCase().includes(q.toLowerCase()) && !seenNicknames.has(row.mc_nickname)) {
        seenNicknames.add(row.mc_nickname);
        results.push({ type: 'nickname', value: row.mc_nickname, display: row.mc_nickname });
      }
    });

    res.json({ results: results.slice(0, 5) });
  } catch (e) {
    res.status(500).json({ error: 'Ошибка БД' });
  }
});

router.post('/transfer', async (req, res) => {
  const { sender_tg_id, from_account, recipient_type, recipient_value, amount, comment } = req.body;
  const sender_tg_id_str = String(sender_tg_id);
  const transferAmount = parseInt(amount, 10);

  if (isNaN(transferAmount) || transferAmount <= 0) {
    return res.status(400).json({ error: 'Неверная сумма перевода' });
  }

  try {
    const isAdminSender = isAdminId(sender_tg_id_str);
    const treasuryNum = await getTreasuryNumberAsync();

    // Счёт казны формально записан на своего создателя, поэтому списывать с него
    // может любой администратор, а не только владелец записи.
    const sender = await dbGet(
      `SELECT * FROM accounts WHERE account_number = ? AND status != 'DELETED'
       AND (tg_id = ? OR (? = 1 AND account_number = ${TREASURY_NUM_SQL}))`,
      [parseInt(from_account, 10), sender_tg_id_str, isAdminSender ? 1 : 0]
    );
    if (!sender) return res.status(404).json({ error: 'Счёт отправителя не найден' });
    if (sender.status !== 'ACTIVE') return res.status(400).json({ error: 'Этот счет заблокирован или удален' });
    if (sender.balance < transferAmount) return res.status(400).json({ error: 'Недостаточно средств на счете' });

    const senderIsTreasury = treasuryNum !== null && sender.account_number === treasuryNum;

    // Пополнить казну можно только будучи администратором — по её названию или номеру.
    // Обычному игроку в обоих случаях отвечаем тем же "Получатель не найден", что и
    // для несуществующего счёта, чтобы существование счёта казны не выдавалось ответом.
    const wantsTreasury = treasuryNum !== null && (
      recipient_type === 'nickname'
        ? String(recipient_value || '').trim().toLowerCase() === TREASURY_NAME.toLowerCase()
        : parseInt(recipient_value, 10) === treasuryNum
    );

    let recipientAccount, recipientUser;
    if (wantsTreasury) {
      if (!isAdminSender) return res.status(404).json({ error: 'Получатель не найден' });
      recipientAccount = await getTreasuryAccountAsync();
      if (!recipientAccount || recipientAccount.status !== 'ACTIVE') return res.status(400).json({ error: 'Счёт казны сейчас недоступен' });
      recipientUser = { tg_id: recipientAccount.tg_id, mc_nickname: TREASURY_NAME };
    } else if (recipient_type === 'nickname') {
      recipientUser = await dbGet('SELECT tg_id, mc_nickname FROM users WHERE mc_nickname = ?', [recipient_value]);
      if (!recipientUser) return res.status(404).json({ error: 'Получатель не найден' });
      recipientAccount = await getPrimary(String(recipientUser.tg_id));
      if (!recipientAccount) return res.status(400).json({ error: 'У получателя нет активного счета' });
    } else {
      recipientAccount = await dbGet(`SELECT * FROM accounts WHERE account_number = ? AND status = 'ACTIVE' AND account_number != ${TREASURY_NUM_SQL}`, [recipient_value]);
      if (!recipientAccount) return res.status(404).json({ error: 'Получатель не найден' });
      recipientUser = await dbGet('SELECT tg_id, mc_nickname FROM users WHERE tg_id = ?', [recipientAccount.tg_id]);
    }

    if (recipientAccount.id === sender.id) {
      return res.status(400).json({ error: 'Нельзя перевести средства самому себе на тот же счет' });
    }

    const safeComment = (comment || '').replace(/\|/g, '');
    const receiptToken = encodeReceipt(`T|${sender.account_number}|${recipientAccount.account_number}|${transferAmount}|${Math.floor(Date.now()/1000).toString(36)}|${safeComment}`);
    const senderUser = await dbGet('SELECT mc_nickname FROM users WHERE tg_id = ?', [sender_tg_id_str]);
    // Перевод со счёта казны подписывается именем приложения, а не ником админа,
    // который его выполнил.
    const senderLabel = senderIsTreasury ? TREASURY_SENDER_LABEL : (senderUser ? senderUser.mc_nickname : null);

    await dbRun('BEGIN TRANSACTION');
    try {
      await dbRun('UPDATE accounts SET balance = balance - ? WHERE id = ?', [transferAmount, sender.id]);
      await dbRun('UPDATE accounts SET balance = balance + ? WHERE id = ?', [transferAmount, recipientAccount.id]);
      await dbRun(
        `INSERT INTO transactions (type, from_tg_id, from_account, from_nickname, to_tg_id, to_account, to_nickname, amount, comment, receipt_id)
         VALUES ('TRANSFER', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [sender_tg_id_str, sender.account_number, senderLabel, recipientAccount.tg_id, recipientAccount.account_number, recipientUser ? recipientUser.mc_nickname : null, transferAmount, safeComment, receiptToken]
      );
      await dbRun('COMMIT');
    } catch (txErr) {
      await dbRun('ROLLBACK');
      throw txErr;
    }

    await syncSelected(sender_tg_id_str);
    await syncSelected(String(recipientAccount.tg_id));

    const newBalance = recipientAccount.balance + transferAmount;
    const senderMention = senderIsTreasury
      ? `<b>${TREASURY_SENDER_LABEL}</b> (счёт #${sender.account_number})`
      : `<a href="tg://user?id=${sender_tg_id_str}">${senderUser ? senderUser.mc_nickname : ''}</a>`;
    let textMsg = `${notif.header(notif.E.income, 'Поступление перевода', transferAmount)}\nНа счёт #${recipientAccount.account_number}\nОтправитель: ${senderMention}${senderIsTreasury ? '' : ` (счёт #${sender.account_number})`}\nБаланс счёта: ${newBalance} сц`;
    if (safeComment && safeComment.trim() !== '') textMsg += `\n\n${notif.E.comment} <i>${safeComment}</i>`;
    textMsg += notif.receiptBlock(receiptToken);

    notif.sendToPlayer(recipientAccount.tg_id, textMsg);

    res.json({ success: true });
  } catch (e) {
    console.error('Ошибка перевода', e);
    res.status(500).json({ error: 'Ошибка транзакции' });
  }
});

router.post('/withdraw', async (req, res) => {
  const { tg_id, account_number, amount, destination_type, destination_value } = req.body;
  const tg_id_str = String(tg_id);
  const withdrawAmount = parseInt(amount, 10);

  if (isNaN(withdrawAmount) || withdrawAmount <= 0) {
    return res.status(400).json({ error: 'Неверная сумма вывода' });
  }

  try {
    // Со счёта казны средства можно только переводить — вывод и пополнение недоступны.
    const treasuryNum = await getTreasuryNumberAsync();
    if (treasuryNum !== null && parseInt(account_number, 10) === treasuryNum) {
      return res.status(403).json({ error: 'С этого счёта доступен только перевод' });
    }

    const account = await dbGet("SELECT * FROM accounts WHERE account_number = ? AND tg_id = ? AND status != 'DELETED'", [parseInt(account_number, 10), tg_id_str]);
    if (!account) return res.status(404).json({ error: 'Счёт не найден' });
    if (account.status !== 'ACTIVE') return res.status(400).json({ error: 'Этот счет заблокирован или удален' });
    if (account.balance < withdrawAmount) return res.status(400).json({ error: 'Недостаточно средств на счете' });

    const user = await dbGet('SELECT mc_nickname FROM users WHERE tg_id = ?', [tg_id_str]);
    const destCode = destination_type === 'MAIL' ? 'M' : 'A';
    const reqId = encodeReceipt(`W|${account.account_number}|${withdrawAmount}|${destCode}|${destination_value}|${Math.floor(Date.now()/1000).toString(36)}|P`);

    await dbRun('BEGIN TRANSACTION');
    try {
      await dbRun('UPDATE accounts SET balance = balance - ? WHERE id = ?', [withdrawAmount, account.id]);
      await dbRun(
        `INSERT INTO withdrawals (request_id, tg_id, account_number, mc_nickname, amount, destination_type, destination_value, receipt_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [reqId, tg_id_str, account.account_number, user ? user.mc_nickname : '', withdrawAmount, destination_type, destination_value, reqId]
      );
      await dbRun('COMMIT');
    } catch (txErr) {
      await dbRun('ROLLBACK');
      throw txErr;
    }

    await syncSelected(tg_id_str);

    db.get("SELECT value FROM settings WHERE key = 'notification_chat_id'", [], (err, setting) => {
      const chatId = setting ? setting.value : '-5346282586';
      const textMsg = `${notif.E.bell} <b>НОВАЯ ЗАЯВКА</b>\n\n${notif.E.withdraw} Вывод средств\nID: <code>${reqId}</code>\nИгрок: ${user ? user.mc_nickname : ''}\nСчёт: #${account.account_number}\nСумма: ${withdrawAmount} сц\nКуда: ${destination_type === 'MAIL' ? 'Почта' : 'Счет MP'} (${destination_value})`;
      const replyMarkup = { inline_keyboard: [[ { text: 'Взяться за заявку', callback_data: `take_${reqId}` } ]] };

      fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, parse_mode: 'HTML', text: textMsg, reply_markup: replyMarkup })
      }).then(r => r.json()).then(data => {
        if (data.ok) {
          db.run(`INSERT INTO admin_notifications (request_id, admin_tg_id, message_id, original_text) VALUES (?, ?, ?, ?)`, [reqId, chatId, data.result.message_id, textMsg]);
        }
      }).catch(e => console.error(e));
    });

    res.json({ success: true });
  } catch (e) {
    console.error('Ошибка вывода', e);
    res.status(500).json({ error: 'Ошибка создания заявки' });
  }
});

router.post('/deposit', async (req, res) => {
  const { tg_id, account_number, amount, source_type, source_value, proof_image } = req.body;
  const tg_id_str = String(tg_id);
  const depositAmount = parseInt(amount, 10);

  if (isNaN(depositAmount) || depositAmount <= 0) {
    return res.status(400).json({ error: 'Неверная сумма пополнения' });
  }
  if (!source_value || source_value.trim() === '') {
    return res.status(400).json({ error: 'Укажите реквизиты отправителя' });
  }

  try {
    // Пополнять счёт казны заявками нельзя — только переводом от администратора.
    const treasuryNum = await getTreasuryNumberAsync();
    if (treasuryNum !== null && parseInt(account_number, 10) === treasuryNum) {
      return res.status(403).json({ error: 'С этого счёта доступен только перевод' });
    }

    const account = await dbGet("SELECT * FROM accounts WHERE account_number = ? AND tg_id = ? AND status != 'DELETED'", [parseInt(account_number, 10), tg_id_str]);
    if (!account) return res.status(404).json({ error: 'Счёт не найден' });
    if (account.status !== 'ACTIVE') return res.status(400).json({ error: 'Этот счет заблокирован или удален' });

    const user = await dbGet('SELECT mc_nickname FROM users WHERE tg_id = ?', [tg_id_str]);
    const reqId = encodeReceipt(`D|${account.account_number}|${depositAmount}|${Math.floor(Date.now()/1000).toString(36)}|P`);

    await dbRun(
      `INSERT INTO deposits (request_id, tg_id, account_number, mc_nickname, amount, source_type, source_value, proof_image, receipt_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [reqId, tg_id_str, account.account_number, user ? user.mc_nickname : '', depositAmount, source_type, source_value.trim(), proof_image || '', reqId]
    );

    db.get("SELECT value FROM settings WHERE key = 'notification_chat_id'", [], (err, setting) => {
      const chatId = setting ? setting.value : '-1004333556038';
      const replyMarkup = { inline_keyboard: [[ { text: 'Взяться за заявку', callback_data: `take_${reqId}` } ]] };
      const textMsg = `${notif.E.bell} <b>НОВАЯ ЗАЯВКА</b>\n\n${notif.E.income} Пополнение счёта\nID: <code>${reqId}</code>\nИгрок: ${user ? user.mc_nickname : ''}\nСчёт: #${account.account_number}\nСумма: ${depositAmount} сц\nОткуда: ${source_type === 'MAIL' ? 'Почта' : 'Счет MP'} (${source_value.trim()})`;

      if (proof_image) {
        try {
          const base64Data = proof_image.split(',')[1];
          const buffer = Buffer.from(base64Data, 'base64');
          const blob = new Blob([buffer], { type: 'image/jpeg' });
          const formData = new FormData();
          formData.append('chat_id', chatId);
          formData.append('caption', textMsg);
          formData.append('parse_mode', 'HTML');
          formData.append('photo', blob, 'proof.jpg');
          formData.append('reply_markup', JSON.stringify(replyMarkup));

          fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`, {
            method: 'POST',
            body: formData
          }).then(r => r.json()).then(data => {
            if (data.ok) {
              db.run(`INSERT INTO admin_notifications (request_id, admin_tg_id, message_id, original_text) VALUES (?, ?, ?, ?)`, [reqId, chatId, data.result.message_id, textMsg]);
            }
          }).catch(e => console.error('TG Photo Error:', e));
        } catch (e) {
          console.error('Error preparing photo:', e);
          fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: chatId, parse_mode: 'HTML', text: textMsg + '\n(Ошибка прикрепления скриншота)', reply_markup: replyMarkup })
          }).then(r => r.json()).then(data => {
            if (data.ok) {
              db.run(`INSERT INTO admin_notifications (request_id, admin_tg_id, message_id, original_text) VALUES (?, ?, ?, ?)`, [reqId, chatId, data.result.message_id, textMsg]);
            }
          }).catch(e => console.error(e));
        }
      } else {
        fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, parse_mode: 'HTML', text: textMsg, reply_markup: replyMarkup })
        }).then(r => r.json()).then(data => {
          if (data.ok) {
            db.run(`INSERT INTO admin_notifications (request_id, admin_tg_id, message_id, original_text) VALUES (?, ?, ?, ?)`, [reqId, chatId, data.result.message_id, textMsg]);
          }
        }).catch(e => console.error(e));
      }
    });

    res.json({ success: true });
  } catch (e) {
    console.error('Ошибка пополнения', e);
    res.status(500).json({ error: 'Ошибка создания заявки' });
  }
});

router.get('/history/:tg_id', async (req, res) => {
  const tg_id_str = String(req.params.tg_id);
  const { type, account } = req.query;
  const page = parseInt(req.query.page, 10) || 1;
  const limit = parseInt(req.query.limit, 10) || 50;
  const offset = (page - 1) * limit;

  // Историю счёта казны видят все администраторы, а не только его формальный владелец.
  // Обычному игроку счёт казны как получатель оплаты не показывается вовсе.
  const viewerIsAdmin = isAdminId(tg_id_str);
  let treasuryNum = null;
  try {
    treasuryNum = await getTreasuryNumberAsync();
  } catch (e) {
    console.error('Не удалось прочитать счёт казны для истории:', e);
  }

  const baseQuery = `
    SELECT 'T' || t.id as unique_id, t.id, t.type, t.from_tg_id, t.from_account, t.from_nickname, t.to_tg_id, t.to_account, t.to_nickname, t.amount, t.comment, t.timestamp, t.receipt_id as req_id, o.status as order_status
    FROM transactions t
    LEFT JOIN orders o ON t.type = 'ORDER_PAYMENT' AND (o.order_id = t.receipt_id OR o.receipt_id = t.receipt_id)
    WHERE t.from_tg_id = ? OR t.to_tg_id = ?
    UNION ALL
    SELECT 'W' || id as unique_id, id, 'WITHDRAW' as type, tg_id as from_tg_id, account_number as from_account, mc_nickname as from_nickname, NULL as to_tg_id, NULL as to_account, NULL as to_nickname, amount, status || '|' || IFNULL(reject_reason, '') || '|' || destination_type || '|' || destination_value as comment, created_at as timestamp, CASE WHEN receipt_id != '' THEN receipt_id ELSE request_id END as req_id, NULL as order_status
    FROM withdrawals WHERE tg_id = ?
    UNION ALL
    SELECT 'D' || id as unique_id, id, 'DEPOSIT_REQ' as type, tg_id as from_tg_id, account_number as from_account, mc_nickname as from_nickname, NULL as to_tg_id, NULL as to_account, NULL as to_nickname, amount, status || '|' || IFNULL(reject_reason, '') || '|' || source_type || '|' || source_value as comment, created_at as timestamp, CASE WHEN receipt_id != '' THEN receipt_id ELSE request_id END as req_id, NULL as order_status
    FROM deposits WHERE tg_id = ?
    UNION ALL
    SELECT 'I' || id as unique_id, id, 'INVOICE' as type, tg_id as from_tg_id, account_number as from_account, NULL as from_nickname, NULL as to_tg_id, destination_account as to_account, NULL as to_nickname, amount, status || '|' || IFNULL(reason, '') || '|' || IFNULL(destination_account, '') as comment, created_at as timestamp, '' as req_id, NULL as order_status
    FROM invoices WHERE tg_id = ?
  `;

  // База для истории счёта казны: берём ВСЕ операции, где казна выступает
  // отправителем или получателем, по НОМЕРУ её счёта, без привязки к tg_id.
  // Благодаря этому историю казны все администраторы видят одинаково и целиком —
  // включая операции, выполненные другим админом (например, перевод с казны
  // себе), где ни from_tg_id, ни to_tg_id не совпадают с формальным владельцем
  // счёта казны. Ограничение по времени жизни счёта (created_at/deleted_at)
  // накладывается ниже — оно защищает от коллизии повторно использованного
  // номера счёта.
  const treasuryBaseQuery = `
    SELECT 'T' || t.id as unique_id, t.id, t.type, t.from_tg_id, t.from_account, t.from_nickname, t.to_tg_id, t.to_account, t.to_nickname, t.amount, t.comment, t.timestamp, t.receipt_id as req_id, o.status as order_status
    FROM transactions t
    LEFT JOIN orders o ON t.type = 'ORDER_PAYMENT' AND (o.order_id = t.receipt_id OR o.receipt_id = t.receipt_id)
    WHERE t.from_account = ? OR t.to_account = ?
  `;

  const runQuery = (wrapperQuery, params) => {
    db.all(wrapperQuery, params, (err, rows) => {
      if (err) {
        console.error('Ошибка запроса истории операций (tg_id=' + tg_id_str + '):', err.message);
        return res.status(500).json({ error: 'Ошибка БД: ' + err.message });
      }
      const history = viewerIsAdmin ? (rows || []) : maskTreasuryForViewer(rows || [], treasuryNum);
      res.json({ history });
    });
  };

  // ownerTgId — чью историю на самом деле читаем. Обычно это сам запрашивающий,
  // но при просмотре счёта казны админом это владелец записи о счёте казны.
  const buildAndRun = (accountTimeFilter, ownerTgId, isTreasury) => {
    // Единая история счёта казны: фильтр строго по номеру счёта, одинаково для
    // всех администраторов, без привязки к формальному владельцу счёта.
    if (isTreasury && accountTimeFilter) {
      const treasuryNumParam = accountTimeFilter.account_number;
      let wrapperQuery = `SELECT * FROM (${treasuryBaseQuery}) WHERE 1=1`;
      let params = [treasuryNumParam, treasuryNumParam];

      if (type === 'TRANSFER_OUT') {
        // Списания казны — операции, где деньги уходят СО счёта казны.
        wrapperQuery += ` AND from_account = ?`;
        params.push(treasuryNumParam);
      } else if (type === 'TRANSFER_IN') {
        // Поступления в казну — операции, где деньги приходят НА счёт казны.
        wrapperQuery += ` AND to_account = ?`;
        params.push(treasuryNumParam);
      } else if (type && type !== 'ALL') {
        wrapperQuery += ` AND type = ?`;
        params.push(type);
      }

      wrapperQuery += ` AND timestamp >= ?`;
      params.push(accountTimeFilter.created_at);
      if (accountTimeFilter.deleted_at) {
        wrapperQuery += ` AND timestamp <= ?`;
        params.push(accountTimeFilter.deleted_at);
      }

      wrapperQuery += ` ORDER BY timestamp DESC LIMIT ? OFFSET ?`;
      params.push(limit, offset);
      return runQuery(wrapperQuery, params);
    }

    const ownerId = String(ownerTgId || tg_id_str);
    let wrapperQuery = `SELECT * FROM (${baseQuery}) WHERE 1=1`;
    let params = [ownerId, ownerId, ownerId, ownerId, ownerId];

    if (type === 'TRANSFER_OUT') {
      // Все операции, где деньги СПИСЫВАЮТСЯ с этого игрока — не только переводы,
      // но и оплата товаров, рекламы, продвижения, инвойсов, дизайна карты, вывод средств.
      wrapperQuery += ` AND (type = 'WITHDRAW' OR (type IN ('TRANSFER','FINE_PAYMENT','AD_PURCHASE','ITEM_PROMOTION','ORDER_PAYMENT','CARD_DESIGN_PURCHASE') AND from_tg_id = ?))`;
      params.push(ownerId);
    } else if (type === 'TRANSFER_IN') {
      // Все операции, где деньги ПОСТУПАЮТ этому игроку — не только переводы,
      // но и прибыль с продаж на маркете, возвраты, пополнение счёта.
      wrapperQuery += ` AND (type = 'DEPOSIT_REQ' OR (type IN ('TRANSFER','FINE_PAYMENT','AD_PURCHASE','ITEM_PROMOTION','MARKET_SALE','ORDER_REFUND','WITHDRAW_REFUND','AD_REFUND','CARD_DESIGN_PURCHASE','TREASURY_INCOME') AND to_tg_id = ?))`;
      params.push(ownerId);
    } else if (type && type !== 'ALL') {
      wrapperQuery += ` AND type = ?`;
      params.push(type);
    }

    if (accountTimeFilter) {
      wrapperQuery += ` AND (from_account = ? OR to_account = ?) AND timestamp >= ?`;
      params.push(accountTimeFilter.account_number, accountTimeFilter.account_number, accountTimeFilter.created_at);
      if (accountTimeFilter.deleted_at) {
        wrapperQuery += ` AND timestamp <= ?`;
        params.push(accountTimeFilter.deleted_at);
      }
    }

    wrapperQuery += ` ORDER BY timestamp DESC LIMIT ? OFFSET ?`;
    params.push(limit, offset);

    runQuery(wrapperQuery, params);
  };

  if (account && account !== 'ALL') {
    // "account" — это внутренний id записи в таблице accounts (а не номер счёта), потому что
    // номер счёта после удаления можно использовать повторно, и одного номера уже недостаточно,
    // чтобы однозначно понять, к какому именно (старому или новому) счёту относится операция.
    // Поэтому дополнительно ограничиваем окно по времени жизни конкретного счёта.
    db.get(
      `SELECT account_number, created_at, deleted_at, tg_id FROM accounts
       WHERE id = ? AND (tg_id = ? OR (? = 1 AND account_number = ${TREASURY_NUM_SQL}))`,
      [account, tg_id_str, viewerIsAdmin ? 1 : 0],
      (err, accRow) => {
        if (err || !accRow) return res.json({ history: [] });
        const isTreasuryView = viewerIsAdmin && treasuryNum !== null && Number(accRow.account_number) === Number(treasuryNum);
        buildAndRun(accRow, accRow.tg_id, isTreasuryView);
      }
    );
  } else {
    buildAndRun(null, tg_id_str, false);
  }
});

router.get('/invoices/:tg_id', async (req, res) => {
  const tg_id_str = String(req.params.tg_id);
  let treasuryNum = null;
  try {
    treasuryNum = isAdminId(tg_id_str) ? null : await getTreasuryNumberAsync();
  } catch (e) {
    console.error('Не удалось прочитать счёт казны для инвойсов:', e);
  }

  db.all('SELECT * FROM invoices WHERE tg_id = ? AND status = "PENDING"', [tg_id_str], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Ошибка БД' });
    // Если инвойс выставлен в пользу казны, игрок видит сумму и причину, но не номер счёта.
    const invoices = (rows || []).map(inv => (
      treasuryNum !== null && Number(inv.destination_account) === Number(treasuryNum)
        ? { ...inv, destination_account: 0 }
        : inv
    ));
    res.json({ invoices });
  });
});

router.post('/invoices/pay', async (req, res) => {
  const { tg_id, invoice_id } = req.body;
  const tg_id_str = String(tg_id);

  try {
    const invoice = await dbGet('SELECT * FROM invoices WHERE id = ? AND tg_id = ? AND status = "PENDING"', [invoice_id, tg_id_str]);
    if (!invoice) return res.status(404).json({ error: 'Инвойс не найден или уже оплачен' });

    // Инвойс привязан к игроку, а не к конкретному его счёту — платит с того счёта,
    // который у него сейчас выбран как активный (или с основного, если ничего не выбрано).
    const account = await getSelected(tg_id_str);
    if (!account) return res.status(404).json({ error: 'Счет не найден' });
    if (account.status !== 'ACTIVE') return res.status(400).json({ error: 'Счет заблокирован или удален' });
    if (account.balance < invoice.amount) return res.status(400).json({ error: 'Недостаточно средств на выбранном счете для оплаты инвойса' });

    const destAccount = await dbGet("SELECT * FROM accounts WHERE account_number = ? AND status = 'ACTIVE'", [invoice.destination_account]);
    if (!destAccount) return res.status(400).json({ error: 'Счет получателя инвойса больше не существует' });

    const senderUser = await dbGet('SELECT mc_nickname FROM users WHERE tg_id = ?', [tg_id_str]);
    const destUser = await dbGet('SELECT tg_id, mc_nickname FROM users WHERE tg_id = ?', [destAccount.tg_id]);
    // Оплата со счёта казны подписывается именем приложения, а не ником администратора.
    const invoiceTreasuryNum = await getTreasuryNumberAsync();
    const payerIsTreasury = invoiceTreasuryNum !== null && account.account_number === invoiceTreasuryNum;
    const payerLabel = payerIsTreasury ? TREASURY_SENDER_LABEL : (senderUser ? senderUser.mc_nickname : '');

    const receiptToken = encodeReceipt(`F|${account.account_number}|${destAccount.account_number}|${invoice.amount}|${Math.floor(Date.now()/1000).toString(36)}`);

    await dbRun('BEGIN TRANSACTION');
    try {
      await dbRun('UPDATE accounts SET balance = balance - ? WHERE id = ?', [invoice.amount, account.id]);
      await dbRun('UPDATE accounts SET balance = balance + ? WHERE id = ?', [invoice.amount, destAccount.id]);
      await dbRun('UPDATE invoices SET status = "PAID", paid_at = CURRENT_TIMESTAMP WHERE id = ?', [invoice.id]);
      await dbRun(
        `INSERT INTO transactions (type, from_tg_id, from_account, from_nickname, to_tg_id, to_account, to_nickname, amount, comment, receipt_id) VALUES ('FINE_PAYMENT', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [tg_id_str, account.account_number, payerLabel, destAccount.tg_id, destAccount.account_number, destUser ? destUser.mc_nickname : '', invoice.amount, `Оплата инвойса: ${invoice.reason}`, receiptToken]
      );
      await dbRun('COMMIT');
    } catch (txErr) {
      await dbRun('ROLLBACK');
      throw txErr;
    }

    await syncSelected(tg_id_str);
    await syncSelected(String(destAccount.tg_id));

    notif.sendToPlayer(destAccount.tg_id, `${notif.header(notif.E.income, 'Оплата инвойса', invoice.amount)}\nНа счёт #${destAccount.account_number}\nОтправитель: ${payerIsTreasury ? `<b>${TREASURY_SENDER_LABEL}</b> (счёт #${account.account_number})` : `<a href=\"tg://user?id=${tg_id_str}\">${notif.escapeHtml(payerLabel)}</a> (счёт #${account.account_number})`}\nПричина: ${invoice.reason}${notif.receiptBlock(receiptToken)}`);

    res.json({ success: true });
  } catch (e) {
    console.error('Ошибка оплаты инвойса', e);
    res.status(500).json({ error: 'Ошибка оплаты' });
  }
});

// Сохраняет PNG чека на диск и возвращает id + публичную ссылку — используется
// клиентом перед Telegram.WebApp.switchInlineQuery() (см. handleShareReceipt
// в HistoryShared.js) и ботом при ответе на inline_query (см. bot.js).
router.post('/receipt-image', (req, res) => {
  try {
    const { image_base64 } = req.body || {};
    if (!image_base64 || typeof image_base64 !== 'string') {
      return res.status(400).json({ error: 'Нет данных изображения' });
    }
    // Клиент шлёт data URL (data:image/jpeg;base64,.... или data:image/png;base64,....)
    // — отрезаем префикс, если он есть, но перед этим смотрим на реальный MIME:
    // Telegram для инлайн-фото (InlineQueryResultPhoto.photo_url, см. bot.js)
    // принимает ТОЛЬКО JPEG, поэтому сохраняем файл с расширением, которое
    // действительно соответствует содержимому — иначе Content-Type от статики
    // (см. /receipts в server/index.js) не совпадает с реальным форматом, и
    // Telegram просто не показывает инлайн-результат.
    const mimeMatch = /^data:image\/(png|jpe?g);base64,/i.exec(image_base64);
    const ext = mimeMatch && /png/i.test(mimeMatch[1]) ? 'png' : 'jpg';
    const base64Data = image_base64.includes(',') ? image_base64.split(',')[1] : image_base64;
    const buffer = Buffer.from(base64Data, 'base64');
    if (!buffer.length) {
      return res.status(400).json({ error: 'Пустое изображение' });
    }
    // Чек — маленькая картинка, 5МБ с большим запасом хватает и защищает от злоупотреблений.
    if (buffer.length > 5 * 1024 * 1024) {
      return res.status(400).json({ error: 'Изображение слишком большое' });
    }
    const id = crypto.randomUUID();
    fs.writeFileSync(path.join(RECEIPTS_DIR, `${id}.${ext}`), buffer);
    res.json({ id, url: `${PUBLIC_BASE_URL}/receipts/${id}.${ext}` });
  } catch (e) {
    console.error('Ошибка сохранения картинки чека:', e);
    res.status(500).json({ error: 'Не удалось сохранить изображение' });
  }
});

// Надёжная отправка чека: бот сам шлёт готовую картинку чека прямо в личный
// чат игрока (sendPhoto). Работает всегда, не зависит от инлайн-режима бота и
// от капризов Web Share в вебвью Telegram — заменяет прежний хрупкий инлайн-
// шаринг (см. handleShareReceipt в client/src/components/HistoryShared.js).
router.post('/send-receipt', async (req, res) => {
  try {
    const { tg_id, image_base64 } = req.body || {};
    if (!tg_id) return res.status(400).json({ error: 'Не указан получатель' });
    if (!image_base64 || typeof image_base64 !== 'string') {
      return res.status(400).json({ error: 'Нет данных изображения' });
    }
    if (!BOT_TOKEN) {
      console.error('send-receipt: BOT_TOKEN не задан');
      return res.status(500).json({ error: 'Отправка временно недоступна' });
    }

    // Клиент шлёт JPEG data URL (data:image/jpeg;base64,....) — отрезаем префикс.
    const base64Data = image_base64.includes(',') ? image_base64.split(',')[1] : image_base64;
    const buffer = Buffer.from(base64Data, 'base64');
    if (!buffer.length) return res.status(400).json({ error: 'Пустое изображение' });
    if (buffer.length > 5 * 1024 * 1024) return res.status(400).json({ error: 'Изображение слишком большое' });

    // Отправляем как multipart/form-data через sendPhoto — так Telegram получает
    // сам файл, без промежуточного публичного URL (в отличие от инлайн-фото).
    const form = new FormData();
    form.append('chat_id', String(tg_id));
    form.append('caption', '🧾 Ваш чек Azon банка. Перешлите его кому нужно.');
    form.append('photo', new Blob([buffer], { type: 'image/jpeg' }), 'receipt.jpg');

    const tgResp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`, {
      method: 'POST',
      body: form
    });
    const tgData = await tgResp.json().catch(() => ({}));
    if (!tgData || !tgData.ok) {
      console.error('send-receipt: Telegram вернул ошибку:', tgData);
      // 403 от Telegram = игрок не начинал диалог с ботом / заблокировал его.
      const blocked = tgData && (tgData.error_code === 403);
      return res.status(502).json({ error: blocked ? 'Откройте чат с ботом (нажмите Start) и попробуйте снова' : 'Не удалось отправить чек' });
    }

    res.json({ success: true });
  } catch (e) {
    console.error('Ошибка отправки чека ботом:', e);
    res.status(500).json({ error: 'Не удалось отправить чек' });
  }
});

module.exports = router;
