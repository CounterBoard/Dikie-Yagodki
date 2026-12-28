const db = require('./db');
const { promisify } = require('util');

const dbGet = promisify(db.get.bind(db));
const dbRun = promisify(db.run.bind(db));

// Ключ в таблице settings, где лежит номер счёта казны. Пустая строка — казна не назначена.
const TREASURY_SETTING_KEY = 'treasury_account_number';
// Название, под которым счёт казны виден в приложении и по которому на него можно
// перевести средства (вместо ника игрока-владельца).
const TREASURY_NAME = 'Бюджет';
// Подпись, которой помечаются ЛЮБЫЕ операции, уходящие СО счёта казны — игрок на
// другой стороне видит именно её, а не ник администратора, который нажал кнопку.
const TREASURY_SENDER_LABEL = 'Azon';
// Фон карточки казны — логотип приложения (client/public/logo.png).
const TREASURY_CARD_IMAGE = '/logo.png';
// Цвет-подложка карточки казны (логотип нарисован на чёрном фоне).
const TREASURY_CARD_COLOR = '#1d1d21';

// Готовый SQL-подзапрос «номер счёта казны, либо -1, если казна не назначена».
// Позволяет исключать счёт казны прямо внутри существующих запросов, не разбивая
// их на дополнительные асинхронные шаги. -1 не может совпасть с реальным номером
// счёта (допустимый диапазон 0..9999), поэтому условие безопасно и когда казны нет.
// Ключ настройки — константа этого файла, а не пользовательский ввод, поэтому
// подстановка в текст запроса не создаёт риска SQL-инъекции.
const TREASURY_NUM_SQL = `IFNULL((SELECT CAST(value AS INTEGER) FROM settings WHERE key = '${TREASURY_SETTING_KEY}' AND TRIM(value) != ''), -1)`;

// Номер счёта казны (число) или null, если казна не назначена.
function getTreasuryNumber(callback) {
  db.get('SELECT value FROM settings WHERE key = ?', [TREASURY_SETTING_KEY], (err, row) => {
    if (err) return callback(err);
    callback(null, parseTreasuryValue(row ? row.value : null));
  });
}

function parseTreasuryValue(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (raw === '') return null;
  const num = parseInt(raw, 10);
  return Number.isNaN(num) ? null : num;
}

function getTreasuryNumberAsync() {
  return new Promise((resolve, reject) => {
    getTreasuryNumber((err, num) => (err ? reject(err) : resolve(num)));
  });
}

// Сама строка счёта казны из accounts (или null, если казна не назначена/счёт удалён).
async function getTreasuryAccountAsync() {
  const row = await dbGet(`SELECT * FROM accounts WHERE account_number = ${TREASURY_NUM_SQL} AND status != 'DELETED'`, []);
  return row || null;
}

// Зачисление средств в казну. Операция пишется в историю ТОЛЬКО со стороны казны
// (to_tg_id — владелец счёта казны), поэтому у игрока, чей счёт удалили, в истории
// не появится ни строчки о том, что его самоцветы куда-то перевелись.
// excludeAccountId — счёт, который сам сейчас удаляют: если казну и удаляют,
// начислять ей же бессмысленно.
async function creditTreasuryAsync(amount, comment, excludeAccountId) {
  const sum = parseInt(amount, 10);
  if (Number.isNaN(sum) || sum <= 0) return null;

  const treasury = await getTreasuryAccountAsync();
  if (!treasury) return null;
  if (excludeAccountId !== undefined && excludeAccountId !== null && String(treasury.id) === String(excludeAccountId)) return null;

  await dbRun('UPDATE accounts SET balance = balance + ? WHERE id = ?', [sum, treasury.id]);
  await dbRun(
    `INSERT INTO transactions (type, to_tg_id, to_account, to_nickname, amount, comment) VALUES ('TREASURY_INCOME', ?, ?, ?, ?, ?)`,
    [treasury.tg_id, treasury.account_number, TREASURY_NAME, sum, comment || 'Поступление в казну']
  );
  return treasury;
}

// Счёт, на который зачисляется оплата за рекламу, продвижение и дизайн карты.
// Приоритет — счёт, выбранный администратором вручную (settings.ad_card_number);
// если он не выбран или больше недоступен, деньги по умолчанию идут в казну.
async function getServicePayoutAccountAsync(configuredNumber) {
  const raw = (configuredNumber === null || configuredNumber === undefined) ? '' : String(configuredNumber).trim();
  if (raw !== '') {
    const chosen = await dbGet(
      `SELECT a.*, u.mc_nickname FROM accounts a JOIN users u ON u.tg_id = a.tg_id WHERE a.account_number = ? AND a.status = 'ACTIVE'`,
      [parseInt(raw, 10)]
    );
    if (chosen) return chosen;
  }
  const treasury = await getTreasuryAccountAsync();
  if (!treasury || treasury.status !== 'ACTIVE') return null;
  const owner = await dbGet('SELECT mc_nickname FROM users WHERE tg_id = ?', [String(treasury.tg_id)]);
  return { ...treasury, mc_nickname: owner ? owner.mc_nickname : '' };
}

// Скрывает счёт казны как ПОЛУЧАТЕЛЯ в истории обычного игрока: он по-прежнему
// видит, что оплатил услугу (комментарий и сумма остаются), но не видит, куда
// именно ушли средства. Для администраторов маскировка не применяется.
function maskTreasuryForViewer(rows, treasuryNumber) {
  if (treasuryNumber === null || treasuryNumber === undefined) return rows || [];
  return (rows || []).map(row => {
    let out = row;
    if (out.to_account !== null && out.to_account !== undefined && Number(out.to_account) === Number(treasuryNumber)) {
      out = { ...out, to_account: null, to_tg_id: null, to_nickname: null };
    }
    // У инвойса счёт зачисления склеен третьим полем в comment ("статус|причина|счёт")
    if (out.type === 'INVOICE' && typeof out.comment === 'string') {
      const parts = out.comment.split('|');
      if (parts.length >= 3 && parts[2].trim() === String(treasuryNumber)) {
        parts[2] = '';
        out = { ...out, comment: parts.join('|') };
      }
    }
    return out;
  });
}

module.exports = {
  TREASURY_SETTING_KEY,
  TREASURY_NAME,
  TREASURY_SENDER_LABEL,
  TREASURY_CARD_IMAGE,
  TREASURY_CARD_COLOR,
  TREASURY_NUM_SQL,
  getTreasuryNumber,
  getTreasuryNumberAsync,
  getTreasuryAccountAsync,
  creditTreasuryAsync,
  getServicePayoutAccountAsync,
  maskTreasuryForViewer
};
