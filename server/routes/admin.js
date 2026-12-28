const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const db = require('../db');
const { promisify } = require('util');
const { isAdminId, parseRoles, serializeRoles, ASSIGNABLE_ROLES, ROLE_LABELS } = require('../roles');
const { reassignPrimaryIfNeeded, reassignMarketPayoutIfNeeded, syncSelectedToUsers, getPrimaryAccount } = require('../accounts');
const {
  TREASURY_NAME, TREASURY_CARD_IMAGE, TREASURY_CARD_COLOR, TREASURY_SETTING_KEY, TREASURY_NUM_SQL,
  getTreasuryNumberAsync, getTreasuryAccountAsync, creditTreasuryAsync
} = require('../treasury');
const { sendDatabaseBackup, notifyBackupChat } = require('../backup');
const getPrimary = promisify(getPrimaryAccount);
const syncSelected = promisify(syncSelectedToUsers);
const reassignPrimary = promisify(reassignPrimaryIfNeeded);
const reassignMarketPayout = promisify(reassignMarketPayoutIfNeeded);

const dbAll = promisify(db.all.bind(db));
const dbGet = promisify(db.get.bind(db));
const dbRun = promisify(db.run.bind(db));

const BOT_TOKEN = process.env.BOT_TOKEN;const notif = require('../notify');
const SECRET_KEY = 'smp_bank_secret_key_2026';

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const MIXED_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789АБВГДЕЖ";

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

function decodeReceipt(token) {
  try {
    let b64 = '';
    for(let i=0; i<token.length; i++) {
      const idx = MIXED_CHARS.indexOf(token[i]);
      b64 += idx !== -1 ? B64_CHARS[idx] : token[i];
    }
    const xored = Buffer.from(b64, 'base64url').toString('utf8');
    let text = '';
    for(let i=0; i<xored.length; i++) {
      text += String.fromCharCode(xored.charCodeAt(i) ^ SECRET_KEY.charCodeAt(i % SECRET_KEY.length));
    }
    return text;
  } catch (e) {
    return null;
  }
}

const updateAdminNotification = (reqId, appendText) => {
  db.all('SELECT * FROM admin_notifications WHERE request_id = ?', [reqId], (err, rows) => {
    if (!err && rows) {
      rows.forEach(row => {
        const newText = row.original_text + '\n\n' + appendText;
        fetch(`https://api.telegram.org/bot${BOT_TOKEN}/editMessageText`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: row.admin_tg_id, message_id: row.message_id, text: newText, parse_mode: 'HTML' })
        }).catch(e => console.error(e));
        fetch(`https://api.telegram.org/bot${BOT_TOKEN}/editMessageCaption`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: row.admin_tg_id, message_id: row.message_id, caption: newText, parse_mode: 'HTML' })
        }).catch(e => console.error(e));
      });
    }
  });
};

const { adminActionLogger } = require('../adminLog');
// Прослойка журналирования: вешается на весь роутер ДО обработчиков, чтобы
// зафиксировать любое успешное привилегированное действие (см. adminLog.js).
router.use(adminActionLogger(db));

// Список привилегированных пользователей (все, кто НЕ обычный игрок: админы,
// модеры, банкиры, склад, продавцы) — для выпадающего списка в профиле действий.
// Доступно только суперадмину.
router.get('/privileged-users', (req, res) => {
  const requester = String(req.query.requester_tg_id || '');
  if (requester !== '1567618440') return res.status(403).json({ error: 'Нет прав' });
  const filePath = path.join(__dirname, '../admin_ids.txt');
  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(Boolean);
    db.all('SELECT tg_id, mc_nickname, roles FROM users ORDER BY LOWER(mc_nickname) ASC', [], (err2, rows) => {
      if (err2) return res.status(500).json({ error: 'Ошибка БД' });
      const idSet = new Set(adminIds.map(String));
      idSet.add('1567618440');
      const users = [];
      (rows || []).forEach(r => {
        const roles = parseRoles(r.roles);
        const isAdmin = idSet.has(String(r.tg_id));
        const isSuperAdmin = String(r.tg_id) === '1567618440';
        if (!isAdmin && roles.length === 0) return; // обычный игрок — пропускаем
        users.push({ tg_id: r.tg_id, nickname: r.mc_nickname, roles, isAdmin, isSuperAdmin });
      });
      // Плюс админы из файла, которых почему-то нет в users (на всякий случай).
      idSet.forEach(id => {
        if (!users.some(u => String(u.tg_id) === String(id))) {
          users.push({ tg_id: id, nickname: `ID ${id}`, roles: [], isAdmin: true, isSuperAdmin: String(id) === '1567618440' });
        }
      });
      users.sort((a, b) => String(a.nickname).toLowerCase().localeCompare(String(b.nickname).toLowerCase()));
      res.json({ users });
    });
  });
});

// Категории для фильтра в интерфейсе журнала действий — сопоставляют читаемое имя
// с тем, как реально устроены action_type в БД (см. describeAction() в adminLog.js):
// у большинства действий тип вида "префикс_конкретное_действие" (player_block,
// withdrawal_approve и т.п.) — матчим по префиксу; у остальных тип — фиксированная
// строка целиком — матчим точным совпадением. Значения (value) заданы только здесь,
// на сервере, а с клиента приходит лишь безопасный ключ категории (см. ниже).
const ACTION_LOG_CATEGORIES = {
  roles: { matchType: 'exact', value: 'roles_set' },
  settings: { matchType: 'prefix', value: 'settings_' },
  backups: { matchType: 'prefix', value: 'backup_' },
  announce: { matchType: 'exact', value: 'announce' },
  invoice: { matchType: 'exact', value: 'invoice' },
  player: { matchType: 'prefix', value: 'player_' },
  account: { matchType: 'prefix', value: 'account_' },
  withdrawal: { matchType: 'prefix', value: 'withdrawal_' },
  deposit: { matchType: 'prefix', value: 'deposit_' },
  order: { matchType: 'prefix', value: 'order_' },
  market_request: { matchType: 'prefix', value: 'market_request_' },
  market_item: { matchType: 'exact', value: 'market_item_delete' },
  ad: { matchType: 'prefix', value: 'ad_' },
  decrypt: { matchType: 'exact', value: 'decrypt' },
  other: { matchType: 'exact', value: 'admin_action' }
};

// Классификация действий по «важности» для журнала. Категория вычисляется из
// action_type НА ЛЕТУ при чтении, поэтому все уже существующие записи в БД
// автоматически получают категорию — никаких миграций и изменений схемы.
//   critical — «жёсткие»/важные действия: баны и модерация игроков, изменения
//              счетов и баланса, выдача ролей, инвойсы, восстановление БД,
//              рассылки, ключевые настройки (казна, техработы);
//   rejected — любые отклонения заявок (тип оканчивается на «_reject»);
//   normal   — всё остальное (одобрения обычных заявок, дешифратор, прочее).
const SEVERITY_CRITICAL_EXACT = ['roles_set', 'invoice', 'announce', 'backup_restore', 'settings_treasury', 'settings_maintenance'];
const SEVERITY_CRITICAL_SET = new Set(SEVERITY_CRITICAL_EXACT);

function classifyActionSeverity(actionType) {
  const t = String(actionType || '');
  if (/_reject$/.test(t)) return 'rejected';
  if (SEVERITY_CRITICAL_SET.has(t) || t.indexOf('player_') === 0 || t.indexOf('account_') === 0) return 'critical';
  return 'normal';
}

// SQL-условие фильтра по важности. С клиента приходит только безопасный ключ
// severity, который разворачивается здесь (значения не подставляются из ввода).
// Условия используют префикс a. — журнал читается с JOIN к users (см. /actions).
function severityWhere(severity) {
  const critList = "('" + SEVERITY_CRITICAL_EXACT.join("','") + "')";
  const NOT_REJECT = "a.action_type NOT LIKE '%\\_reject' ESCAPE '\\'";
  const IS_REJECT = "a.action_type LIKE '%\\_reject' ESCAPE '\\'";
  const IS_CRIT_CORE = `(a.action_type IN ${critList} OR a.action_type LIKE 'player\\_%' ESCAPE '\\' OR a.action_type LIKE 'account\\_%' ESCAPE '\\')`;
  if (severity === 'rejected') return IS_REJECT;
  if (severity === 'critical') return `(${NOT_REJECT} AND ${IS_CRIT_CORE})`;
  if (severity === 'normal') return `(${NOT_REJECT} AND NOT ${IS_CRIT_CORE})`;
  return null;
}

// Постраничный журнал действий выбранного привилегированного пользователя.
// 30 записей на страницу, самые свежие сверху. Поддерживает необязательные
// фильтры: category (см. ACTION_LOG_CATEGORIES выше), date_from/date_to
// (по дате в формате YYYY-MM-DD, включительно), q (поиск по тексту описания).
// Доступно только суперадмину.
router.get('/actions', (req, res) => {
  const requester = String(req.query.requester_tg_id || '');
  if (requester !== '1567618440') return res.status(403).json({ error: 'Нет прав' });
  // tg_id теперь НЕОБЯЗАТЕЛЕН: если пользователь не выбран — показываем действия
  // всех привилегированных пользователей единой лентой.
  const targetTgId = String(req.query.tg_id || '').trim();
  const allUsers = !targetTgId;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = 30;
  const offset = (page - 1) * limit;

  // Все условия используют префикс a. — журнал читаем с JOIN к users, чтобы
  // подставить актуальный ник исполнителя (и корректно сортировать по нему).
  const where = [];
  const params = [];

  if (!allUsers) {
    where.push('a.admin_tg_id = ?');
    params.push(targetTgId);
  }

  const category = ACTION_LOG_CATEGORIES[String(req.query.category || '')];
  if (category) {
    if (category.matchType === 'exact') {
      where.push('a.action_type = ?');
      params.push(category.value);
    } else {
      where.push('a.action_type LIKE ?');
      params.push(`${category.value}%`);
    }
  }

  const severitySql = severityWhere(String(req.query.severity || ''));
  if (severitySql) where.push(severitySql);

  const dateFrom = String(req.query.date_from || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) {
    where.push('a.created_at >= ?');
    params.push(`${dateFrom} 00:00:00`);
  }
  const dateTo = String(req.query.date_to || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
    where.push('a.created_at <= ?');
    params.push(`${dateTo} 23:59:59`);
  }

  const q = String(req.query.q || '').trim();
  if (q) {
    where.push("a.description LIKE ? ESCAPE '\\'");
    params.push(`%${q.replace(/[\\%_]/g, ch => '\\' + ch)}%`);
  }

  const whereSql = where.length ? where.join(' AND ') : '1=1';

  // Отображаемый ник исполнителя: сохранённый в записи → актуальный из users →
  // «ID <tg>». По нему же выполняется вторичная сортировка (при равном времени).
  const nickExpr = "COALESCE(NULLIF(a.admin_nickname, ''), u.mc_nickname, 'ID ' || a.admin_tg_id)";

  db.get(`SELECT COUNT(*) AS total FROM admin_actions a WHERE ${whereSql}`, params, (cErr, cRow) => {
    if (cErr) return res.status(500).json({ error: 'Ошибка БД' });
    const total = cRow ? cRow.total : 0;
    db.all(
      `SELECT a.id, a.admin_tg_id, ${nickExpr} AS admin_nickname, a.action_type, a.description, a.created_at
       FROM admin_actions a
       LEFT JOIN users u ON u.tg_id = a.admin_tg_id
       WHERE ${whereSql}
       ORDER BY a.created_at DESC, admin_nickname COLLATE NOCASE ASC, a.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset],
      (err, rows) => {
        if (err) return res.status(500).json({ error: 'Ошибка БД' });
        // Категория важности добавляется на лету — работает и для старых записей.
        const actions = (rows || []).map(r => ({ ...r, severity: classifyActionSeverity(r.action_type) }));
        res.json({ actions, page, total, hasMore: offset + actions.length < total, allUsers });
      }
    );
  });
});


router.get('/resolve-operation', async (req, res) => {
  const requester = String(req.query.requester_tg_id || '');
  if (requester !== '1567618440') return res.status(403).json({ error: 'Нет прав' });
  const type = String(req.query.type || '');
  const id = String(req.query.id || '').trim();
  if (!id) return res.json({ ok: false });
  try {
    let row = null;
    let matchIds = [];
    if (type.indexOf('order_') === 0) {
      row = await dbGet('SELECT tg_id, account_number, order_id, receipt_id, short_ref FROM orders WHERE order_id = ? OR receipt_id = ? OR short_ref = ?', [id, id, id]);
      if (row) matchIds = [row.order_id, row.receipt_id, row.short_ref];
    } else if (type.indexOf('withdrawal_') === 0) {
      row = await dbGet('SELECT tg_id, account_number, request_id, receipt_id FROM withdrawals WHERE request_id = ? OR receipt_id = ?', [id, id]);
      if (row) matchIds = [row.request_id, row.receipt_id];
    } else if (type.indexOf('deposit_') === 0) {
      row = await dbGet('SELECT tg_id, account_number, request_id, receipt_id FROM deposits WHERE request_id = ? OR receipt_id = ?', [id, id]);
      if (row) matchIds = [row.request_id, row.receipt_id];
    } else {
      return res.json({ ok: false });
    }
    if (!row || row.tg_id == null) return res.json({ ok: false });
    let accountId = null;
    if (row.account_number != null) {
      const acc = await dbGet("SELECT id FROM accounts WHERE tg_id = ? AND account_number = ? AND status != 'DELETED' ORDER BY id DESC LIMIT 1", [String(row.tg_id), row.account_number]);
      if (acc) accountId = acc.id;
    }
    matchIds = matchIds.filter(v => v !== null && v !== undefined && String(v).trim() !== '');
    res.json({ ok: true, tg_id: String(row.tg_id), account_number: row.account_number, account_id: accountId, match_ids: matchIds });
  } catch (e) {
    console.error('resolve-operation error:', e);
    res.status(500).json({ error: 'Ошибка' });
  }
});

router.get('/check/:tg_id', (req, res) => {
  const { tg_id } = req.params;
  const filePath = path.join(__dirname, '../admin_ids.txt');
  
  fs.readFile(filePath, 'utf8', (err, data) => {
    if (err) {
      console.error('Ошибка чтения admin_ids.txt', err);
      return res.json({ isAdmin: false, isSuperAdmin: false, roles: [] });
    }
    
    const ids = data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    const isSuperAdmin = String(tg_id) === '1567618440';
    const isAdmin = ids.includes(String(tg_id)) || isSuperAdmin;

    db.get('SELECT roles FROM users WHERE tg_id = ?', [tg_id], (err2, row) => {
      const roles = parseRoles(row ? row.roles : '');
      res.json({ isAdmin, isSuperAdmin, roles });
    });
  });
});

router.get('/players', (req, res) => {
  const filePath = path.join(__dirname, '../admin_ids.txt');
  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    
    const query = `
      SELECT 
        tg_id, mc_nickname, tg_username, postal_address, last_login, created_at, warns, is_banned, ban_reason, banned_by, roles
      FROM users 
      ORDER BY LOWER(mc_nickname) ASC
    `;
    
    db.all(query, [], (err, rows) => {
      if (err) return res.status(500).json({ error: 'Ошибка БД' });

      db.all("SELECT id, tg_id, account_number, account_name, balance, status FROM accounts WHERE status != 'DELETED' ORDER BY id ASC", [], (err2, accRows) => {
        if (err2) return res.status(500).json({ error: 'Ошибка БД' });

        const accByTg = {};
        (accRows || []).forEach(a => {
          if (!accByTg[a.tg_id]) accByTg[a.tg_id] = [];
          accByTg[a.tg_id].push(a);
        });

        const players = rows.map(p => {
          const accs = accByTg[p.tg_id] || [];
          return {
            ...p,
            is_admin: adminIds.includes(String(p.tg_id)),
            is_superadmin: String(p.tg_id) === '1567618440',
            roles: parseRoles(p.roles),
            has_account: accs.length > 0 ? 1 : 0,
            accounts: accs,
            balance: accs.reduce((sum, a) => sum + (a.balance || 0), 0)
          };
        });

        res.json({ players });
      });
    });
  });
});

// Назначение ролей игроку — доступно только Администраторам.
router.post('/roles/set', (req, res) => {
  const { admin_tg_id, target_tg_id, roles } = req.body;

  if (!isAdminId(admin_tg_id)) {
    return res.status(403).json({ error: 'Нет прав' });
  }
  if (!target_tg_id) {
    return res.status(400).json({ error: 'Не указан игрок' });
  }
  if (!Array.isArray(roles)) {
    return res.status(400).json({ error: 'Некорректный список ролей' });
  }

  const invalid = roles.filter(r => !ASSIGNABLE_ROLES.includes(r));
  if (invalid.length > 0) {
    return res.status(400).json({ error: `Неизвестные роли: ${invalid.join(', ')}` });
  }

  const rolesStr = serializeRoles(roles);
  db.run('UPDATE users SET roles = ? WHERE tg_id = ?', [rolesStr, target_tg_id], function(err) {
    if (err) return res.status(500).json({ error: 'Ошибка БД' });
    if (this.changes === 0) return res.status(404).json({ error: 'Игрок не найден' });
    res.json({ success: true, roles: parseRoles(rolesStr) });
  });
});

router.get('/accounts', (req, res) => {
  const query = `
    SELECT 
      a.id as account_id, a.account_number, a.account_name, a.account_color, a.card_image_url, a.balance, a.status as account_status,
      a.blocked_at as account_blocked_at, a.block_reason as account_block_reason, a.blocked_by as account_blocked_by,
      a.deleted_at as account_deleted_at, a.delete_reason as account_delete_reason, a.deleted_by as account_deleted_by,
      a.created_at, a.is_primary,
      u.tg_id, u.mc_nickname,
      (SELECT timestamp FROM transactions WHERE from_account = a.account_number OR to_account = a.account_number ORDER BY timestamp DESC LIMIT 1) as last_used
    FROM accounts a JOIN users u ON u.tg_id = a.tg_id
    ORDER BY a.account_number ASC
  `;
  
  db.all(query, [], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Ошибка БД' });
    db.get("SELECT value FROM settings WHERE key = ?", [TREASURY_SETTING_KEY], (err2, setting) => {
      const raw = setting && setting.value !== null ? String(setting.value).trim() : '';
      const treasuryNum = raw === '' ? null : parseInt(raw, 10);
      const accounts = (rows || []).map(a => ({
        ...a,
        is_treasury: treasuryNum !== null && a.account_number === treasuryNum && a.account_status !== 'DELETED'
      }));
      res.json({ accounts });
    });
  });
});

router.get('/stats', (req, res) => {
  const queries = {
    totalPlayers: 'SELECT COUNT(*) as count FROM users',
    onlineNow: "SELECT COUNT(*) as count FROM users WHERE strftime('%s', 'now') - strftime('%s', last_login) < 300",
    activeAccounts: "SELECT COUNT(*) as count FROM accounts WHERE status = 'ACTIVE'",
    blockedAccounts: "SELECT COUNT(*) as count FROM accounts WHERE status = 'BLOCKED'",
    deletedAccounts: "SELECT COUNT(*) as count FROM accounts WHERE status = 'DELETED'",
    // Счёт казны исключаем: формально он записан на своего создателя, но по сути
    // принадлежит приложению, а не игрокам — в "общих деньгах игроков" его баланс
    // считать не нужно.
    totalMoney: `SELECT SUM(balance) as total FROM accounts WHERE status != 'DELETED' AND account_number != ${TREASURY_NUM_SQL}`,
    // Деньги, списанные с покупателей за заказы, которые ещё не собраны/не отменены —
    // они не лежат ни на одном счету, но всё ещё принадлежат экономике сервера
    frozenOrderFunds: "SELECT SUM(total_price) as total FROM orders WHERE status IN ('PENDING', 'ACCEPTED')"
  };

  let stats = {};
  let completed = 0;
  const keys = Object.keys(queries);

  if (keys.length === 0) return res.json({});

  keys.forEach(key => {
    db.get(queries[key], [], (err, row) => {
      if (err) {
        stats[key] = 0;
      } else {
        stats[key] = row.count !== undefined ? row.count : (row.total || 0);
      }
      completed++;
      if (completed === keys.length) {
        stats.totalMoney = (stats.totalMoney || 0) + (stats.frozenOrderFunds || 0);
        res.json(stats);
      }
    });
  });
});

router.get('/settings', (req, res) => {
  db.all("SELECT key, value FROM settings WHERE key IN ('maintenance', 'allow_unlinked_login', 'notification_chat_id', 'warehouse_chat_id', 'backup_chat_id', 'ad_price', 'ad_card_number', 'promotion_price_per_day', 'promotion_label_price', 'card_design_price', 'treasury_account_number')", [], (err, rows) => {
    let settings = { maintenance: false, allow_unlinked_login: false, notification_chat_id: '-1004333556038', warehouse_chat_id: '-1004428785975', backup_chat_id: '-1004359133705', ad_price: 1, ad_card_number: '', promotion_price_per_day: 5, promotion_label_price: 15, card_design_price: 16, treasury_account_number: '' };
    if (rows) {
      rows.forEach(r => {
        if (r.key === 'maintenance') settings.maintenance = r.value === 'true';
        if (r.key === 'allow_unlinked_login') settings.allow_unlinked_login = r.value === 'true';
        if (r.key === 'notification_chat_id') settings.notification_chat_id = r.value;
        if (r.key === 'warehouse_chat_id') settings.warehouse_chat_id = (r.value && r.value.trim()) ? r.value.trim() : settings.warehouse_chat_id;
        if (r.key === 'backup_chat_id') settings.backup_chat_id = (r.value && r.value.trim()) ? r.value.trim() : settings.backup_chat_id;
        if (r.key === 'ad_price') settings.ad_price = parseInt(r.value, 10) || 1;
        if (r.key === 'ad_card_number') settings.ad_card_number = r.value || '';
        if (r.key === 'promotion_price_per_day') settings.promotion_price_per_day = parseInt(r.value, 10) || 5;
        if (r.key === 'promotion_label_price') settings.promotion_label_price = parseInt(r.value, 10) || 15;
        if (r.key === 'card_design_price') settings.card_design_price = parseInt(r.value, 10) || 16;
        if (r.key === 'treasury_account_number') settings.treasury_account_number = (r.value === null || r.value === undefined) ? '' : String(r.value).trim();
      });
    }
    res.json(settings);
  });
});

router.get('/ads/stats', (req, res) => {
  db.get("SELECT COUNT(*) as active_ads FROM ads WHERE status = 'ACTIVE' AND start_date <= date('now', '+3 hours') AND end_date >= date('now', '+3 hours')", [], (err, row1) => {
    db.get("SELECT SUM(amount) as revenue_today FROM transactions WHERE type IN ('AD_PURCHASE', 'ITEM_PROMOTION') AND date(datetime(timestamp, '+3 hours')) = date('now', '+3 hours')", [], (err, row2) => {
      db.get("SELECT COUNT(*) as active_promotions FROM items WHERE promo_expires_at IS NOT NULL AND promo_expires_at > datetime('now')", [], (err, row3) => {
        res.json({
          active_ads: row1 ? row1.active_ads : 0,
          revenue_today: row2 && row2.revenue_today ? row2.revenue_today : 0,
          active_promotions: row3 ? row3.active_promotions : 0
        });
      });
    });
  });
});

router.post('/settings/ad_price', (req, res) => {
  const { admin_tg_id, price, card_number } = req.body;
  const isSuperAdmin = String(admin_tg_id) === '1567618440';
  const filePath = path.join(__dirname, '../admin_ids.txt');
  
  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    if (!adminIds.includes(String(admin_tg_id)) && !isSuperAdmin) return res.status(403).json({ error: 'Нет прав' });
    
    db.run("UPDATE settings SET value = ? WHERE key = 'ad_price'", [price], (err) => {
      if (err) return res.status(500).json({ error: 'Ошибка БД' });
      if (card_number === undefined) return res.json({ success: true });
      db.run("UPDATE settings SET value = ? WHERE key = 'ad_card_number'", [String(card_number).trim()], (err) => {
        if (err) return res.status(500).json({ error: 'Ошибка БД' });
        res.json({ success: true });
      });
    });
  });
});

router.post('/settings/promotion', (req, res) => {
  const { admin_tg_id, price_per_day, label_price, card_design_price } = req.body;
  const isSuperAdmin = String(admin_tg_id) === '1567618440';
  const filePath = path.join(__dirname, '../admin_ids.txt');

  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    if (!adminIds.includes(String(admin_tg_id)) && !isSuperAdmin) return res.status(403).json({ error: 'Нет прав' });

    db.run("UPDATE settings SET value = ? WHERE key = 'promotion_price_per_day'", [price_per_day], (err) => {
      if (err) return res.status(500).json({ error: 'Ошибка БД' });
      db.run("UPDATE settings SET value = ? WHERE key = 'promotion_label_price'", [label_price], (err) => {
        if (err) return res.status(500).json({ error: 'Ошибка БД' });
        if (card_design_price === undefined) return res.json({ success: true });
        db.run("UPDATE settings SET value = ? WHERE key = 'card_design_price'", [card_design_price], (err) => {
          if (err) return res.status(500).json({ error: 'Ошибка БД' });
          res.json({ success: true });
        });
      });
    });
  });
});

// Назначение (или снятие) счёта казны. Счёт казны виден только администраторам,
// не учитывается в лимите счетов своего создателя, принимает остатки удалённых
// счетов и по умолчанию — оплату за рекламу, продвижение и дизайн карты.
// Прежний счёт казны при смене возвращается владельцу в исходном виде.
router.post('/settings/treasury', async (req, res) => {
  const { admin_tg_id, admin_nickname, account_number } = req.body;

  if (!isAdminId(admin_tg_id)) return res.status(403).json({ error: 'Нет прав' });

  const raw = (account_number === null || account_number === undefined) ? '' : String(account_number).trim();
  const newNum = raw === '' ? null : parseInt(raw, 10);
  if (raw !== '' && (Number.isNaN(newNum) || newNum < 0 || newNum > 9999)) {
    return res.status(400).json({ error: 'Некорректный номер счёта' });
  }

  try {
    const current = await getTreasuryAccountAsync();
    const currentNum = current ? current.account_number : null;
    if (currentNum === newNum) return res.json({ success: true, treasury_account_number: raw });

    // Сначала полностью проверяем новый счёт и только потом что-либо меняем,
    // чтобы неудачная попытка не оставила систему без счёта казны.
    let assigned = null;
    if (newNum !== null) {
      assigned = await dbGet("SELECT * FROM accounts WHERE account_number = ? AND status = 'ACTIVE'", [newNum]);
      if (!assigned) return res.status(400).json({ error: 'Счёт не найден или не активен' });
    }

    // Прежний счёт казны возвращается в личное пользование владельцу — ровно с тем
    // названием, цветом и фото, которые были у него до назначения.
    if (current) {
      let backup = {};
      try { backup = current.treasury_backup ? JSON.parse(current.treasury_backup) : {}; } catch (e) { backup = {}; }
      await dbRun(
        "UPDATE accounts SET account_name = ?, account_color = ?, card_image_url = ?, treasury_backup = '' WHERE id = ?",
        [backup.name || 'Счёт', backup.color || '#169c9c', backup.image || '', current.id]
      );
      await dbRun(
        `INSERT INTO transactions (type, from_tg_id, from_account, comment) VALUES ('UPDATE_ACCOUNT_ADMIN', ?, ?, ?)`,
        [String(current.tg_id), current.account_number, `Счёт больше не является счётом казны и возвращён владельцу (${admin_nickname || 'админ'})`]
      );
    }

    if (assigned) {
      const backup = JSON.stringify({
        name: assigned.account_name,
        color: assigned.account_color,
        image: assigned.card_image_url || ''
      });
      await dbRun(
        'UPDATE accounts SET account_name = ?, account_color = ?, card_image_url = ?, treasury_backup = ? WHERE id = ?',
        [TREASURY_NAME, TREASURY_CARD_COLOR, TREASURY_CARD_IMAGE, backup, assigned.id]
      );
      await dbRun(
        `INSERT INTO transactions (type, from_tg_id, from_account, comment) VALUES ('UPDATE_ACCOUNT_ADMIN', ?, ?, ?)`,
        [String(assigned.tg_id), assigned.account_number, `Счёт назначен счётом казны (${admin_nickname || 'админ'})`]
      );
    }

    await dbRun("INSERT OR IGNORE INTO settings (key, value) VALUES (?, '')", [TREASURY_SETTING_KEY]);
    await dbRun('UPDATE settings SET value = ? WHERE key = ?', [assigned ? String(assigned.account_number) : '', TREASURY_SETTING_KEY]);

    // Если счёт казны был у кого-то выбран активным — сбрасываем выбор, чтобы игрок
    // (или админ) не остался с невидимым/чужим счётом в шапке приложения.
    if (assigned) {
      await dbRun('UPDATE users SET selected_account_number = 0 WHERE selected_account_number = ?', [assigned.account_number]);
      // Оплата за рекламу, указывавшая на прежний счёт казны (теперь личный), сбрасывается
      // на значение по умолчанию — то есть снова на казну.
      if (current) {
        await dbRun("UPDATE settings SET value = '' WHERE key = 'ad_card_number' AND TRIM(value) = ?", [String(current.account_number)]);
      }
    }

    // Пересчитываем основной счёт и счёт выручки с маркетплейса у обоих владельцев:
    // счёт казны больше не может быть ни тем, ни другим.
    const owners = new Set();
    if (current) owners.add(String(current.tg_id));
    if (assigned) owners.add(String(assigned.tg_id));
    for (const ownerTgId of owners) {
      await reassignPrimary(ownerTgId);
      await reassignMarketPayout(ownerTgId);
      await syncSelected(ownerTgId);
    }

    res.json({ success: true, treasury_account_number: assigned ? String(assigned.account_number) : '' });
  } catch (e) {
    console.error('Ошибка назначения счёта казны:', e);
    res.status(500).json({ error: 'Не удалось сохранить счёт казны' });
  }
});

router.post('/settings/maintenance', (req, res) => {
  const { admin_tg_id, maintenance } = req.body;
  const isSuperAdmin = String(admin_tg_id) === '1567618440';
  const filePath = path.join(__dirname, '../admin_ids.txt');
  
  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    if (!adminIds.includes(String(admin_tg_id)) && !isSuperAdmin) {
      return res.status(403).json({ error: 'Нет прав' });
    }
    db.run("UPDATE settings SET value = ? WHERE key = 'maintenance'", [maintenance ? 'true' : 'false'], (err) => {
      res.json({ success: true });
    });
  });
});

router.post('/settings/allow-unlinked-login', (req, res) => {
  const { admin_tg_id, allow_unlinked_login } = req.body;
  const isSuperAdmin = String(admin_tg_id) === '1567618440';
  const filePath = path.join(__dirname, '../admin_ids.txt');

  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    if (!adminIds.includes(String(admin_tg_id)) && !isSuperAdmin) {
      return res.status(403).json({ error: 'Нет прав' });
    }
    db.run("UPDATE settings SET value = ? WHERE key = 'allow_unlinked_login'", [allow_unlinked_login ? 'true' : 'false'], (err) => {
      res.json({ success: true });
    });
  });
});

router.post('/settings/chat', (req, res) => {
  const { admin_tg_id, chat_id } = req.body;
  const isSuperAdmin = String(admin_tg_id) === '1567618440';
  const filePath = path.join(__dirname, '../admin_ids.txt');
  
  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    if (!adminIds.includes(String(admin_tg_id)) && !isSuperAdmin) {
      return res.status(403).json({ error: 'Нет прав' });
    }
    db.run("UPDATE settings SET value = ? WHERE key = 'notification_chat_id'", [chat_id], (err) => {
      res.json({ success: true });
    });
  });
});

router.post('/settings/warehouse-chat', (req, res) => {
  const { admin_tg_id, chat_id } = req.body;
  const isSuperAdmin = String(admin_tg_id) === '1567618440';
  const filePath = path.join(__dirname, '../admin_ids.txt');

  const cleanChatId = String(chat_id || '').trim();
  if (!cleanChatId) return res.status(400).json({ error: 'ID чата не может быть пустым' });

  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    if (!adminIds.includes(String(admin_tg_id)) && !isSuperAdmin) {
      return res.status(403).json({ error: 'Нет прав' });
    }
    db.run("UPDATE settings SET value = ? WHERE key = 'warehouse_chat_id'", [cleanChatId], (err) => {
      if (err) return res.status(500).json({ error: 'Ошибка БД' });
      res.json({ success: true });
    });
  });
});

router.post('/settings/backup-chat', (req, res) => {
  const { admin_tg_id, chat_id } = req.body;
  const isSuperAdmin = String(admin_tg_id) === '1567618440';
  const filePath = path.join(__dirname, '../admin_ids.txt');

  const cleanChatId = String(chat_id || '').trim();
  if (!cleanChatId) return res.status(400).json({ error: 'ID чата не может быть пустым' });

  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    if (!adminIds.includes(String(admin_tg_id)) && !isSuperAdmin) {
      return res.status(403).json({ error: 'Нет прав' });
    }
    db.run("UPDATE settings SET value = ? WHERE key = 'backup_chat_id'", [cleanChatId], (err) => {
      if (err) return res.status(500).json({ error: 'Ошибка БД' });
      res.json({ success: true });
    });
  });
});

// Немедленно делает бэкап текущего состояния БД и отправляет его в чат бэкапов.
router.post('/backup/create', (req, res) => {
  const { admin_tg_id } = req.body;
  const isSuperAdmin = String(admin_tg_id) === '1567618440';
  const filePath = path.join(__dirname, '../admin_ids.txt');

  fs.readFile(filePath, 'utf8', async (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    if (!adminIds.includes(String(admin_tg_id)) && !isSuperAdmin) {
      return res.status(403).json({ error: 'Нет прав' });
    }
    const result = await sendDatabaseBackup('Вручную из админ-панели');
    if (!result.success) return res.status(500).json({ error: result.error || 'Не удалось отправить бэкап' });
    res.json({ success: true });
  });
});

// Заголовок SQLite-файла — первые 16 байт всегда "SQLite format 3\0".
// Проверяем содержимое файла, а не только имя — имя легко подделать.
const SQLITE_MAGIC_HEADER = Buffer.from('SQLite format 3\u0000', 'utf8');

// Заменяет файл БД на сервере загруженным файлом. Тело запроса — сырые
// байты файла (application/octet-stream), а не JSON, поэтому express.raw()
// подключён только к этому одному роуту, а не глобально во всём приложении.
router.post('/backup/restore', express.raw({ type: 'application/octet-stream', limit: '150mb' }), (req, res) => {
  const adminTgId = req.query.admin_tg_id;
  const originalFileName = String(req.query.filename || '').trim();
  const isSuperAdmin = String(adminTgId) === '1567618440';
  const filePath = path.join(__dirname, '../admin_ids.txt');

  fs.readFile(filePath, 'utf8', async (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    if (!adminIds.includes(String(adminTgId)) && !isSuperAdmin) {
      return res.status(403).json({ error: 'Нет прав' });
    }

    const uploaded = req.body;
    if (!Buffer.isBuffer(uploaded) || uploaded.length === 0) {
      return res.status(400).json({ error: 'Файл не получен' });
    }
    if (!/\.db$/i.test(originalFileName)) {
      return res.status(400).json({ error: 'Файл должен иметь расширение .db' });
    }
    if (uploaded.length < 16 || !uploaded.slice(0, 16).equals(SQLITE_MAGIC_HEADER)) {
      return res.status(400).json({ error: 'Это не похоже на файл базы данных SQLite' });
    }

    const dbPath = process.env.DB_PATH;
    if (!dbPath) return res.status(500).json({ error: 'DB_PATH не задан на сервере' });

    try {
      // Сбрасываем WAL и закрываем текущее соединение перед подменой файла —
      // подмена файла БД "на живую" под открытым соединением (тем более в
      // режиме WAL, с активными файловыми дескрипторами) может повредить
      // данные. После закрытия соединения процесс всё равно не сможет
      // продолжать нормально обслуживать запросы к БД, поэтому ниже мы
      // намеренно завершаем процесс — предполагается, что сервер запущен
      // под супервизором (pm2/systemd/Docker restart policy и т.п.),
      // который поднимет его заново уже с новым файлом.
      await new Promise((resolve) => db.run('PRAGMA wal_checkpoint(FULL)', [], () => resolve()));
      await new Promise((resolve) => db.close(() => resolve()));

      fs.writeFileSync(dbPath, uploaded);
      // Соседние -wal и -shm файлы относятся к СТАРОЙ базе — если оставить
      // их рядом с подменённым файлом, SQLite попытается применить их к
      // новому файлу при следующем открытии и повредит его.
      for (const suffix of ['-wal', '-shm']) {
        try { fs.unlinkSync(dbPath + suffix); } catch (e) {}
      }
    } catch (e) {
      console.error('❗ Ошибка при замене файла БД:', e);
      return res.status(500).json({ error: 'Не удалось заменить файл базы данных' });
    }

    const who = isSuperAdmin ? 'суперадмина' : `администратора (ID ${adminTgId})`;
    await notifyBackupChat(`⚠️ <b>База данных заменена вручную</b>\n\nЗагружен новый файл от имени ${who}.\nСервер перезапускается, чтобы изменения вступили в силу.`);

    res.json({ success: true, restart_required: true });

    // Даём ответу уйти клиенту, затем завершаем процесс.
    setTimeout(() => process.exit(0), 500);
  });
});

// ── Рассылка (глобальное объявление) ─────────────────────────────────────────
// Поддерживает текст (с HTML-разметкой Telegram) и до 10 вложений: фото, видео
// и GIF (анимации). Клиент шлёт медиа как data URL в base64.
//
// Как это работает без перегрузки Telegram:
//  1) Загружаем каждое вложение в Telegram ОДИН раз (отправкой в чат первого же
//     получателя) и запоминаем file_id из ответа.
//  2) Всем остальным получателям шлём уже по file_id — Telegram не перезагружает
//     файл, а переиспользует ранее загруженный. Это на порядки быстрее и легче,
//     чем слать байты каждому.
//
// Правила Telegram, которые тут учтены:
//  - GIF (animation) НЕЛЬЗЯ класть в media_group — их шлём отдельными
//    сообщениями (sendAnimation). Фото и видео группируются в один альбом.
//  - Подпись (текст) крепится к первому отправленному сообщению.
//  - В альбоме (sendMediaGroup) подпись ставится на первый элемент.
const ANNOUNCE_MAX_MEDIA = 10;

// Достаёт file_id из ответа Telegram на send*-метод (структура зависит от типа).
function extractFileId(result, kind) {
  if (!result) return null;
  if (kind === 'photo') {
    // У фото приходит массив размеров — берём последний (самый крупный).
    const sizes = result.photo || [];
    return sizes.length ? sizes[sizes.length - 1].file_id : null;
  }
  if (kind === 'video') return result.video ? result.video.file_id : null;
  if (kind === 'animation') return result.animation ? result.animation.file_id : null;
  return null;
}

// Отправляет одиночное вложение (по file_id ИЛИ загрузкой байтов), возвращает
// { ok, result }. buffer передаётся только для ПЕРВОЙ загрузки; дальше — fileId.
async function sendSingleMedia(chatId, item, { fileId, buffer, caption, captionMode }) {
  const method = item.kind === 'video' ? 'sendVideo' : (item.kind === 'animation' ? 'sendAnimation' : 'sendPhoto');
  const field = item.kind === 'video' ? 'video' : (item.kind === 'animation' ? 'animation' : 'photo');

  let resp;
  if (fileId) {
    const body = { chat_id: String(chatId), [field]: fileId };
    if (caption) { body.caption = caption; body.parse_mode = 'HTML'; }
    resp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
  } else {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (caption) { form.append('caption', caption); form.append('parse_mode', 'HTML'); }
    const mime = item.kind === 'video' ? 'video/mp4' : (item.kind === 'animation' ? 'image/gif' : 'image/jpeg');
    const name = item.kind === 'video' ? 'v.mp4' : (item.kind === 'animation' ? 'a.gif' : 'p.jpg');
    form.append(field, new Blob([buffer], { type: mime }), name);
    resp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, { method: 'POST', body: form });
  }
  const data = await resp.json().catch(() => ({}));
  return { ok: !!(data && data.ok), result: data && data.result };
}

// Отправляет альбом (фото+видео) по уже известным file_id. Подпись — на первый.
async function sendAlbumByFileId(chatId, groupItems, caption) {
  const media = groupItems.map((g, i) => {
    const m = { type: g.kind, media: g.fileId };
    if (i === 0 && caption) { m.caption = caption; m.parse_mode = 'HTML'; }
    return m;
  });
  const resp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMediaGroup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: String(chatId), media })
  });
  const data = await resp.json().catch(() => ({}));
  return !!(data && data.ok);
}

// Отправляет альбом ЗАГРУЗКОЙ байтов (первый получатель) и возвращает file_id'ы
// каждого элемента, чтобы переиспользовать их для остальных получателей.
async function sendAlbumUpload(chatId, groupItems, caption) {
  const form = new FormData();
  const media = groupItems.map((g, i) => {
    const attachName = `file${i}`;
    const mime = g.kind === 'video' ? 'video/mp4' : 'image/jpeg';
    const fname = g.kind === 'video' ? `v${i}.mp4` : `p${i}.jpg`;
    form.append(attachName, new Blob([g.buffer], { type: mime }), fname);
    const m = { type: g.kind, media: `attach://${attachName}` };
    if (i === 0 && caption) { m.caption = caption; m.parse_mode = 'HTML'; }
    return m;
  });
  form.append('chat_id', String(chatId));
  form.append('media', JSON.stringify(media));
  const resp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMediaGroup`, { method: 'POST', body: form });
  const data = await resp.json().catch(() => ({}));
  if (!data || !data.ok || !Array.isArray(data.result)) return null;
  // Ответ — массив сообщений в том же порядке, что и media. Достаём file_id.
  return data.result.map((msg, i) => extractFileId(msg, groupItems[i].kind));
}

router.post('/announce', (req, res) => {
  const { admin_tg_id, text, media } = req.body;
  const isSuperAdmin = String(admin_tg_id) === '1567618440';
  const filePath = path.join(__dirname, '../admin_ids.txt');

  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    if (!adminIds.includes(String(admin_tg_id)) && !isSuperAdmin) {
      return res.status(403).json({ error: 'Нет прав' });
    }

    const caption = (text || '').trim();
    const rawMedia = Array.isArray(media) ? media.slice(0, ANNOUNCE_MAX_MEDIA) : [];

    // Разбираем вложения: data URL → Buffer + тип (photo/video/animation).
    const items = [];
    for (const m of rawMedia) {
      if (!m || typeof m.data_base64 !== 'string') continue;
      const kind = (m.kind === 'video' || m.kind === 'animation') ? m.kind : 'photo';
      const base64Data = m.data_base64.includes(',') ? m.data_base64.split(',')[1] : m.data_base64;
      let buffer;
      try { buffer = Buffer.from(base64Data, 'base64'); } catch (e) { continue; }
      if (!buffer.length || buffer.length > 20 * 1024 * 1024) continue; // до 20МБ на файл
      items.push({ kind, buffer, fileId: null });
    }

    if (!caption && items.length === 0) {
      return res.status(400).json({ error: 'Добавьте текст или хотя бы одно вложение' });
    }
    if (!BOT_TOKEN) return res.status(500).json({ error: 'Рассылка недоступна: не задан BOT_TOKEN' });

    db.all('SELECT tg_id FROM users', [], async (err, rows) => {
      if (err) return res.status(500).json({ error: 'Ошибка БД' });
      res.json({ success: true, count: rows.length });

      // Фото и видео идут в альбом; GIF — отдельными сообщениями.
      const groupItems = items.filter(i => i.kind === 'photo' || i.kind === 'video');
      const gifItems = items.filter(i => i.kind === 'animation');

      let firstUploadDone = false; // загрузили ли мы уже байты (у первого получателя)

      // Отправляет весь пакет (медиа + текст) одному получателю. При первом
      // вызове грузит байты и заполняет fileId у items; дальше — только file_id.
      async function deliverTo(chatId) {
        const uploading = !firstUploadDone;

        // Куда прикрепить подпись: к альбому, к одиночному медиа или отдельным
        // текстовым сообщением (если медиа нет вовсе).
        const hasGroup = groupItems.length > 0;
        const hasSingleGroup = groupItems.length === 1;
        const hasGif = gifItems.length > 0;

        // 1) Фото/видео.
        if (hasGroup) {
          if (groupItems.length >= 2) {
            // Альбом.
            if (uploading) {
              const ids = await sendAlbumUpload(chatId, groupItems, caption);
              if (ids) groupItems.forEach((g, i) => { if (ids[i]) g.fileId = ids[i]; });
            } else {
              await sendAlbumByFileId(chatId, groupItems, caption);
            }
          } else if (hasSingleGroup) {
            // Одно фото/видео — обычный send*, подпись прямо на нём.
            const only = groupItems[0];
            const r = await sendSingleMedia(chatId, only, {
              fileId: only.fileId, buffer: uploading ? only.buffer : null, caption
            });
            if (uploading && r.ok) { const fid = extractFileId(r.result, only.kind); if (fid) only.fileId = fid; }
          }
        }

        // 2) GIF — отдельными сообщениями. Если текста ещё нигде не было
        //    (нет фото/видео), прикрепим подпись к первому GIF.
        for (let i = 0; i < gifItems.length; i++) {
          const g = gifItems[i];
          const cap = (!hasGroup && i === 0) ? caption : '';
          const r = await sendSingleMedia(chatId, g, {
            fileId: g.fileId, buffer: uploading ? g.buffer : null, caption: cap
          });
          if (uploading && r.ok) { const fid = extractFileId(r.result, 'animation'); if (fid) g.fileId = fid; }
        }

        // 3) Чистый текст (медиа нет вовсе).
        if (!hasGroup && !hasGif && caption) {
          await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: String(chatId), text: caption, parse_mode: 'HTML' })
          });
        }

        if (uploading) firstUploadDone = true;
      }

      for (const row of rows) {
        try {
          await deliverTo(row.tg_id);
          await new Promise(r => setTimeout(r, 50));
        } catch (e) { console.error('Ошибка рассылки одному получателю:', e); }
      }
    });
  });
});

router.post('/invoice', (req, res) => {
  const { admin_tg_id, admin_nickname, target_tg_id, amount, reason, destination_account } = req.body;

  db.get('SELECT roles FROM users WHERE tg_id = ?', [admin_tg_id], (roleErr, roleRow) => {
    const isModerator = parseRoles(roleRow ? roleRow.roles : '').includes('moderator');
    if (!isAdminId(admin_tg_id) && !isModerator) {
      return res.status(403).json({ error: 'Нет прав' });
    }
    if (!amount || amount <= 0) return res.status(400).json({ error: 'Неверная сумма' });
    if (!destination_account) return res.status(400).json({ error: 'Укажите счет зачисления' });
    if (!reason || reason.trim() === '') return res.status(400).json({ error: 'Причина обязательна' });

    db.get("SELECT id FROM accounts WHERE account_number = ? AND status = 'ACTIVE'", [destination_account], (err, destRow) => {
      if (!destRow) return res.status(400).json({ error: 'Счет зачисления не найден' });

      // Инвойс привязан к игроку целиком (tg_id), а не к конкретному его счёту —
      // оплатить его можно с любого своего счёта.
      db.run("INSERT INTO invoices (tg_id, account_number, amount, reason, status, issued_by, destination_account) VALUES (?, 0, ?, ?, 'PENDING', ?, ?)", [target_tg_id, amount, reason.trim(), admin_nickname, destination_account], function(err) {
        if (err) return res.status(500).json({ error: 'Ошибка БД' });
        
        notif.sendToPlayer(target_tg_id, `${notif.header(notif.E.invoice, 'Вам выставлен инвойс')}\nСумма к оплате: ${amount} сц\nОплатить на счёт: #${destination_account}\nПричина: ${reason.trim()}\n\n${notif.E.pin} Оплатите во вкладке Банк → Инвойсы с любого своего счёта.`);

        res.json({ success: true });
      });
    });
  });
});

router.post('/invoice-by-nick', (req, res) => {
  const { admin_tg_id, admin_nickname, target_nickname, amount, reason, destination_account } = req.body;
  db.get('SELECT roles FROM users WHERE tg_id = ?', [admin_tg_id], (roleErr, roleRow) => {
    const isModerator = parseRoles(roleRow ? roleRow.roles : '').includes('moderator');
    if (!isAdminId(admin_tg_id) && !isModerator) return res.status(403).json({ error: 'Нет прав' });
    if (!amount || amount <= 0) return res.status(400).json({ error: 'Неверная сумма' });
    if (!destination_account) return res.status(400).json({ error: 'Укажите счет зачисления' });
    if (!reason || reason.trim() === '') return res.status(400).json({ error: 'Причина обязательна' });

    db.get('SELECT tg_id, account_number FROM users WHERE mc_nickname = ? COLLATE NOCASE AND has_account = 1 LIMIT 1', [target_nickname.trim()], (err, targetUser) => {
      if (!targetUser) return res.status(404).json({ error: 'Игрок не найден или не имеет активного счета' });

      db.get("SELECT id FROM accounts WHERE account_number = ? AND status = 'ACTIVE'", [destination_account], (err, destRow) => {
        if (!destRow) return res.status(400).json({ error: 'Счет зачисления не найден' });

        db.run("INSERT INTO invoices (tg_id, account_number, amount, reason, status, issued_by, destination_account) VALUES (?, 0, ?, ?, 'PENDING', ?, ?)", [targetUser.tg_id, amount, reason.trim(), admin_nickname, destination_account], function(err) {
          if (err) return res.status(500).json({ error: 'Ошибка БД' });
          
          notif.sendToPlayer(targetUser.tg_id, `${notif.header(notif.E.invoice, 'Вам выставлен инвойс')}\nСумма к оплате: ${amount} сц\nОплатить на счёт: #${destination_account}\nПричина: ${reason.trim()}\n\n${notif.E.pin} Оплатите во вкладке Банк → Инвойсы с любого своего счёта.`);

          res.json({ success: true });
        });
      });
    });
  });
});

router.post('/action', (req, res) => {
  const { admin_tg_id, admin_nickname, target_tg_id, action, reason } = req.body;
  
  const isSuperAdmin = String(admin_tg_id) === '1567618440';

  if (String(admin_tg_id) === String(target_tg_id)) {
    return res.status(400).json({ error: 'Нельзя применить действие к самому себе' });
  }

  const filePath = path.join(__dirname, '../admin_ids.txt');
  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);

    if (!adminIds.includes(String(admin_tg_id)) && !isSuperAdmin) {
      return res.status(403).json({ error: 'Нет прав' });
    }

    const targetIsAdmin = adminIds.includes(String(target_tg_id));

    if (targetIsAdmin && !isSuperAdmin) {
      return res.status(403).json({ error: 'У вас нет прав наказывать других администраторов' });
    }

    db.get('SELECT warns, is_banned FROM users WHERE tg_id = ?', [String(target_tg_id)], (err, user) => {
      if (err || !user) return res.status(500).json({ error: 'Пользователь не найден' });

      let newWarns = user.warns;
      let newBanned = user.is_banned;
      let banReason = '';
      let bannedBy = '';

      if (action === 'warn_add') {
        newWarns += 1;
        if (newWarns >= 3) {
          newBanned = 1;
          banReason = 'Достигнуто 3 предупреждения';
          bannedBy = admin_nickname;
        }
      } else if (action === 'warn_remove') {
        newWarns = Math.max(0, newWarns - 1);
        if (newWarns < 3) newBanned = 0;
      } else if (action === 'ban') {
        if (!reason || reason.trim() === '') return res.status(400).json({ error: 'Причина обязательна' });
        newBanned = 1;
        banReason = reason.trim();
        bannedBy = admin_nickname;
      } else if (action === 'unban') {
        newBanned = 0;
        newWarns = 0;
      }

      db.run('UPDATE users SET warns = ?, is_banned = ?, ban_reason = ?, banned_by = ? WHERE tg_id = ?', 
        [newWarns, newBanned, banReason, bannedBy, String(target_tg_id)], 
        (err) => {
          if (err) return res.status(500).json({ error: 'Ошибка обновления' });
          
          if (newBanned === 1 && user.is_banned === 0) {
            notif.sendToPlayer(target_tg_id, `${notif.header(notif.E.ban, 'Аккаунт заблокирован')}\nПричина: ${banReason}\nЗаблокировал: ${notif.playerLink(admin_tg_id, bannedBy)}`);
          } else if (action === 'unban') {
            notif.sendToPlayer(target_tg_id, `${notif.header(notif.E.check, 'Аккаунт разблокирован')}\nПриложение снова доступно.`);
          }

          res.json({ success: true });
      });
    });
  });
});

router.post('/account-action', (req, res) => {
  const { admin_tg_id, admin_nickname, target_tg_id, account_number, action, reason } = req.body;
  
  const isSuperAdmin = String(admin_tg_id) === '1567618440';
  const filePath = path.join(__dirname, '../admin_ids.txt');
  
  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    if (!adminIds.includes(String(admin_tg_id)) && !isSuperAdmin) {
      return res.status(403).json({ error: 'Нет прав' });
    }

    if ((action === 'block' || action === 'delete') && (!reason || reason.trim() === '')) {
      return res.status(400).json({ error: 'Причина обязательна' });
    }

    db.get("SELECT * FROM accounts WHERE account_number = ? AND tg_id = ? AND status != 'DELETED'", [account_number, String(target_tg_id)], async (err, account) => {
      if (err || !account) return res.status(500).json({ error: 'Счет не найден' });

      // Счёт казны нельзя ни удалить, ни заблокировать — сначала нужно снять с него
      // назначение во вкладке "Система", после чего он снова станет обычным счётом.
      let treasuryNum = null;
      try {
        treasuryNum = await getTreasuryNumberAsync();
      } catch (tErr) {
        console.error('Не удалось прочитать счёт казны:', tErr);
      }
      if (treasuryNum !== null && account.account_number === treasuryNum && (action === 'delete' || action === 'block')) {
        return res.status(403).json({ error: 'Счёт казны нельзя удалить или заблокировать — сначала снимите назначение' });
      }

      const afterChange = () => {
        db.run("INSERT INTO transactions (type, from_tg_id, from_account, comment) VALUES (?, ?, ?, ?)", [
          action === 'block' ? 'BLOCK_ACCOUNT' : (action === 'unblock' ? 'UNBLOCK_ACCOUNT' : 'DELETE_ACCOUNT_ADMIN'),
          String(target_tg_id), account.account_number,
          action === 'block' ? `Заблокирован админом ${admin_nickname}. Причина: ${reason.trim()}` :
          (action === 'unblock' ? 'Разблокирован админом' : `Удален админом ${admin_nickname}. Причина: ${reason.trim()}`)
        ]);

        reassignPrimaryIfNeeded(String(target_tg_id), () => {
          // Если заблокированный/удалённый счёт был (или неявно считался, через 0 = основной)
          // счётом зачисления выручки с маркетплейса — переключаем на другой активный счёт
          // игрока; если активных счетов не осталось вообще, все его товары на маркетплейсе
          // сами перестанут показываться покупателям (это уже проверяется на лету в market.js).
          reassignMarketPayoutIfNeeded(String(target_tg_id), () => {
          syncSelectedToUsers(String(target_tg_id), () => {
            const texts = {
              block: `${notif.header(notif.E.lock, `Счёт #${account.account_number} заблокирован`)}\nПричина: ${reason.trim()}\nЗаблокировал: ${notif.playerLink(admin_tg_id, admin_nickname)}`,
              unblock: `${notif.header(notif.E.check, `Счёт #${account.account_number} разблокирован`)}`,
              delete: `${notif.header(notif.E.trash, `Счёт #${account.account_number} удалён`)}\nПричина: ${reason.trim()}\nУдалил: ${notif.playerLink(admin_tg_id, admin_nickname)}`
            };
            notif.sendToPlayer(target_tg_id, texts[action]);

            res.json({ success: true });
          });
          });
        });
      };

      if (action === 'block') {
        if (account.status === 'DELETED') return res.status(400).json({ error: 'Нельзя заблокировать удаленный счет' });
        db.run("UPDATE accounts SET status = 'BLOCKED', blocked_at = CURRENT_TIMESTAMP, block_reason = ?, blocked_by = ? WHERE id = ?",
          [reason.trim(), admin_nickname, account.id], (err) => {
            if (err) return res.status(500).json({ error: 'Ошибка БД' });
            afterChange();
          });
      } else if (action === 'unblock') {
        db.run("UPDATE accounts SET status = 'ACTIVE', blocked_at = NULL, block_reason = '', blocked_by = '' WHERE id = ?", [account.id], (err) => {
          if (err) return res.status(500).json({ error: 'Ошибка БД' });
          afterChange();
        });
      } else if (action === 'delete') {
        const burnedAmount = account.balance || 0;
        db.run("UPDATE accounts SET status = 'DELETED', balance = 0, deleted_at = CURRENT_TIMESTAMP, delete_reason = ?, deleted_by = ?, is_primary = 0 WHERE id = ?",
          [reason.trim(), admin_nickname, account.id], async (err) => {
            if (err) return res.status(500).json({ error: 'Ошибка БД' });
            // Остаток удалённого счёта не сгорает, а уходит в казну. Запись делается
            // только со стороны казны — в истории игрока остаётся лишь факт удаления счёта.
            try {
              const credited = await creditTreasuryAsync(burnedAmount, `Остаток удалённого счёта #${account.account_number}`, account.id);
              if (credited) await syncSelected(String(credited.tg_id));
            } catch (creditErr) {
              console.error('Не удалось зачислить остаток удалённого счёта в казну:', creditErr);
            }
            afterChange();
          });
      }
    });
  });
});

router.post('/account-update', (req, res) => {
  const { admin_tg_id, admin_nickname, target_tg_id, originalNumber, number, name, balance, color, image, remove_image } = req.body;
  
  const isSuperAdmin = String(admin_tg_id) === '1567618440';
  const filePath = path.join(__dirname, '../admin_ids.txt');
  
  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    if (!adminIds.includes(String(admin_tg_id)) && !isSuperAdmin) {
      return res.status(403).json({ error: 'Нет прав' });
    }

    db.get("SELECT * FROM accounts WHERE account_number = ? AND tg_id = ? AND status != 'DELETED'", [originalNumber, String(target_tg_id)], async (err, row) => {
      if (err || !row) return res.status(500).json({ error: 'Счет не найден' });

      // У счёта казны номер, название, цвет и фото зафиксированы — админ может
      // менять только баланс. Всё остальное молча остаётся прежним.
      let treasuryNum = null;
      try {
        treasuryNum = await getTreasuryNumberAsync();
      } catch (tErr) {
        console.error('Не удалось прочитать счёт казны:', tErr);
      }
      const isTreasuryAcc = treasuryNum !== null && row.account_number === treasuryNum;
      const finalNumber = isTreasuryAcc ? row.account_number : number;
      const finalName = isTreasuryAcc ? row.account_name : name;
      const finalColor = isTreasuryAcc ? row.account_color : color;

      db.get('SELECT id FROM accounts WHERE account_number = ? AND id != ? AND status != "DELETED"', [finalNumber, row.id], (err, existRow) => {
        if (existRow) return res.status(400).json({error: 'Номер счета уже занят другим игроком'});
        
        let changes = [];
        if (row.account_number !== parseInt(finalNumber, 10)) changes.push(`номер (${row.account_number} -> ${finalNumber})`);
        if (row.account_name !== finalName.trim()) changes.push(`название ('${row.account_name}' -> '${finalName.trim()}')`);
        if (row.account_color !== finalColor) changes.push(`цвет`);
        if (row.balance !== parseInt(balance, 10)) changes.push(`баланс (${row.balance} -> ${balance})`);
        const newImage = isTreasuryAcc ? (row.card_image_url || '') : (remove_image ? '' : (image !== undefined ? image : row.card_image_url));
        if ((row.card_image_url || '') !== (newImage || '')) changes.push(remove_image ? 'убрано фото дизайна' : 'изменено фото дизайна');

        if (changes.length === 0) return res.json({success: true});

        db.run('UPDATE accounts SET account_number = ?, account_name = ?, balance = ?, account_color = ?, card_image_url = ? WHERE id = ?', 
          [finalNumber, finalName, balance, finalColor, newImage, row.id], (err) => {
            if (err) return res.status(500).json({ error: 'Ошибка БД' });
            
            db.run(`INSERT INTO transactions (type, from_tg_id, from_account, comment) VALUES ('UPDATE_ACCOUNT_ADMIN', ?, ?, ?)`, 
              [String(target_tg_id), row.account_number, `Изменено админом ${admin_nickname}: ${changes.join(', ')}`]);

            syncSelectedToUsers(String(target_tg_id), () => {
              res.json({success: true});
            });
        });
      });
    });
  });
});

router.get('/withdrawals', (req, res) => {
  db.all('SELECT * FROM withdrawals ORDER BY created_at DESC', [], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Ошибка БД' });
    res.json({ withdrawals: rows || [] });
  });
});

router.get('/invoices', (req, res) => {
  db.all('SELECT * FROM invoices ORDER BY created_at DESC', [], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Ошибка БД' });
    res.json({ invoices: rows || [] });
  });
});

router.post('/withdrawals/action', (req, res) => {
  const { admin_tg_id, admin_nickname, request_id, action, reason } = req.body;

  db.get('SELECT roles FROM users WHERE tg_id = ?', [admin_tg_id], (roleErr, roleRow) => {
    const isBanker = parseRoles(roleRow ? roleRow.roles : '').includes('banker');
    if (!isAdminId(admin_tg_id) && !isBanker) {
      return res.status(403).json({ error: 'Нет прав' });
    }

  db.get('SELECT * FROM withdrawals WHERE request_id = ?', [request_id], (err, row) => {
    if (err || !row) return res.status(404).json({ error: 'Заявка не найдена' });
    if (row.status !== 'PENDING') return res.status(400).json({ error: 'Заявка уже обработана' });

    const receiptToken = encodeReceipt(`W|${row.account_number}|${row.amount}|${row.destination_type === 'MAIL' ? 'M' : 'A'}|${row.destination_value}|${Math.floor(Date.now()/1000).toString(36)}|${action === 'approve' ? 'A' : 'R'}`);

    if (action === 'approve') {
      db.run("UPDATE withdrawals SET status = 'COMPLETED', closed_at = CURRENT_TIMESTAMP, processed_by = ?, receipt_id = ? WHERE request_id = ?", [admin_nickname, receiptToken, request_id], (err) => {
        if (err) return res.status(500).json({ error: 'Ошибка БД' });

        updateAdminNotification(request_id, `✅ <b>Одобрено:</b> ${admin_nickname}\nКвитанция: <code>${receiptToken}</code>`);

        notif.sendToPlayer(row.tg_id, `${notif.header(notif.E.check, 'Вывод выполнен')}\nСумма: ${row.amount} сц\nСпособ: ${row.destination_type === 'MAIL' ? 'Почта' : 'Счёт MP'} (${row.destination_value})${notif.receiptBlock(receiptToken)}`);

        res.json({ success: true });
      });
    } else if (action === 'reject') {
      if (!reason || reason.trim() === '') return res.status(400).json({ error: 'Причина обязательна' });
      
      const refundReceipt = encodeReceipt(`R|${row.account_number}|${row.amount}|${Math.floor(Date.now()/1000).toString(36)}`);

      db.serialize(() => {
        db.run('BEGIN TRANSACTION');
        db.run("UPDATE withdrawals SET status = 'REJECTED', closed_at = CURRENT_TIMESTAMP, processed_by = ?, reject_reason = ?, receipt_id = ? WHERE request_id = ?", [admin_nickname, reason.trim(), receiptToken, request_id]);
        db.run("UPDATE accounts SET balance = balance + ? WHERE account_number = ?", [row.amount, row.account_number]);
        db.run("INSERT INTO transactions (type, to_tg_id, to_account, amount, comment, receipt_id) VALUES ('WITHDRAW_REFUND', ?, ?, ?, ?, ?)", [row.tg_id, row.account_number, row.amount, `Возврат средств за отклоненный вывод`, refundReceipt], (err) => {
          if (err) {
            db.run('ROLLBACK');
            return res.status(500).json({ error: 'Ошибка транзакции' });
          }
          db.run('COMMIT');
          syncSelectedToUsers(String(row.tg_id), () => {});

          updateAdminNotification(request_id, `❌ <b>Отклонено (${admin_nickname}):</b> ${reason.trim()}\nКвитанция: <code>${receiptToken}</code>`);

          notif.sendToPlayer(row.tg_id, `${notif.header(notif.E.income, 'Возврат за отклонённый вывод', row.amount)}\nВывод не прошёл. Причина: ${reason.trim()}\nСумма возвращена на счёт${notif.receiptBlock(receiptToken)}`);

          res.json({ success: true });
        });
      });
    }
  });
  });
});

router.get('/deposits', (req, res) => {
  db.all('SELECT * FROM deposits ORDER BY created_at DESC', [], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Ошибка БД' });
    res.json({ deposits: rows || [] });
  });
});

router.post('/deposits/action', (req, res) => {
  const { admin_tg_id, admin_nickname, request_id, action, amount, reason } = req.body;

  db.get('SELECT roles FROM users WHERE tg_id = ?', [admin_tg_id], (roleErr, roleRow) => {
    const isBanker = parseRoles(roleRow ? roleRow.roles : '').includes('banker');
    if (!isAdminId(admin_tg_id) && !isBanker) {
      return res.status(403).json({ error: 'Нет прав' });
    }

  db.get('SELECT * FROM deposits WHERE request_id = ?', [request_id], (err, row) => {
    if (err || !row) return res.status(404).json({ error: 'Заявка не найдена' });
    if (row.status !== 'PENDING') return res.status(400).json({ error: 'Заявка уже обработана' });

    if (action === 'approve') {
      const finalAmount = parseInt(amount, 10);
      if (isNaN(finalAmount) || finalAmount <= 0) return res.status(400).json({ error: 'Неверная сумма' });

      const receiptToken = encodeReceipt(`D|${row.account_number}|${finalAmount}|${Math.floor(Date.now()/1000).toString(36)}|A`);

      db.serialize(() => {
        db.run('BEGIN TRANSACTION');
        db.run("UPDATE deposits SET status = 'COMPLETED', amount = ?, closed_at = CURRENT_TIMESTAMP, processed_by = ?, receipt_id = ? WHERE request_id = ?", [finalAmount, admin_nickname, receiptToken, request_id]);
        db.run("UPDATE accounts SET balance = balance + ? WHERE account_number = ?", [finalAmount, row.account_number], (err) => {
          if (err) {
            db.run('ROLLBACK');
            return res.status(500).json({ error: 'Ошибка транзакции' });
          }
          db.run('COMMIT');
          syncSelectedToUsers(String(row.tg_id), () => {});

          updateAdminNotification(request_id, `✅ <b>Одобрено:</b> ${admin_nickname} (Зачислено: ${finalAmount} сц)\nКвитанция: <code>${receiptToken}</code>`);

          notif.sendToPlayer(row.tg_id, `${notif.header(notif.E.income, 'Счёт пополнен', finalAmount)}\nЗачислено на счёт #${row.account_number}${notif.receiptBlock(receiptToken)}`);

          res.json({ success: true });
        });
      });
    } else if (action === 'reject') {
      if (!reason || reason.trim() === '') return res.status(400).json({ error: 'Причина обязательна' });
      
      const receiptToken = encodeReceipt(`D|${row.account_number}|${row.amount}|${Math.floor(Date.now()/1000).toString(36)}|R`);

      db.run("UPDATE deposits SET status = 'REJECTED', closed_at = CURRENT_TIMESTAMP, processed_by = ?, reject_reason = ?, receipt_id = ? WHERE request_id = ?", [admin_nickname, reason.trim(), receiptToken, request_id], (err) => {
        if (err) return res.status(500).json({ error: 'Ошибка БД' });

        updateAdminNotification(request_id, `❌ <b>Отклонено (${admin_nickname}):</b> ${reason.trim()}\nКвитанция: <code>${receiptToken}</code>`);

        notif.sendToPlayer(row.tg_id, `${notif.header(notif.E.cross, 'Пополнение отклонено')}\nСумма заявки: ${row.amount} сц\nПричина: ${reason.trim()}${notif.receiptBlock(receiptToken)}`);

        res.json({ success: true });
      });
    }
  });
  });
});

// Список заказов покупателей (со всеми позициями) для вкладки "Заказы"
router.get('/orders', async (req, res) => {
  try {
    const orders = await dbAll('SELECT * FROM orders ORDER BY created_at DESC');
    const itemsRows = await dbAll('SELECT * FROM order_items ORDER BY id ASC');
    const itemsByOrder = {};
    (itemsRows || []).forEach(it => {
      if (!itemsByOrder[it.order_id]) itemsByOrder[it.order_id] = [];
      itemsByOrder[it.order_id].push(it);
    });
    const result = (orders || []).map(o => ({ ...o, items: itemsByOrder[o.order_id] || [] }));
    res.json({ orders: result });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка БД' });
  }
});

// Одобрение заказа (доставлен на почту): списанные средства уходят продавцам, товар вычитается со склада
// Отклонение заказа: полный возврат покупателю, товар на складе не трогаем (он не списывался)
router.post('/orders/action', async (req, res) => {
  const { admin_tg_id, admin_nickname, order_id, action, reason } = req.body;

  try {
    const requester = await dbGet('SELECT roles FROM users WHERE tg_id = ?', [admin_tg_id]);
    const isWarehouse = parseRoles(requester ? requester.roles : '').includes('warehouse');
    if (!isAdminId(admin_tg_id) && !isWarehouse) {
      return res.status(403).json({ error: 'Нет прав' });
    }

    const order = await dbGet('SELECT * FROM orders WHERE order_id = ?', [order_id]);
    if (!order) return res.status(404).json({ error: 'Заказ не найден' });
    if (order.status !== 'PENDING' && order.status !== 'ACCEPTED') return res.status(400).json({ error: 'Заказ уже обработан' });

    const items = await dbAll('SELECT * FROM order_items WHERE order_id = ?', [order_id]);

    if (action === 'approve') {
      const itemsComposition = items.map(it => `${it.item_name}:${it.lots * it.unit_qty}:${it.cell_number || ''}`).join(';');
      const receiptToken = encodeReceipt(`M|O|${order.account_number}|${order.total_price}|${itemsComposition}|${Math.floor(Date.now()/1000).toString(36)}|A`);

      await dbRun('BEGIN TRANSACTION');
      try {
        // Товар уже списан со склада при оформлении заказа (заморозка) — здесь только фиксируем продажу.
        // Группируем по продавцу И счёту зачисления — у одного продавца разные товары
        // могут быть настроены на разные его счета.
        const sellerTotals = {};
        const sellerItems = {};
        const sellerMeta = {};
        for (const it of items) {
          await dbRun('UPDATE items SET purchases_count = purchases_count + ? WHERE id = ?', [it.lots, it.item_id]);
          const key = `${it.seller_tg_id}|${it.seller_account_number || 0}`;
          sellerTotals[key] = (sellerTotals[key] || 0) + it.lots * it.price;
          if (!sellerItems[key]) sellerItems[key] = [];
          sellerItems[key].push(`${it.item_name} ×${it.lots * it.unit_qty} шт.`);
          sellerMeta[key] = { tgId: it.seller_tg_id, accountNumber: it.seller_account_number };
        }

        for (const key of Object.keys(sellerTotals)) {
          const { tgId: sellerTgId, accountNumber } = sellerMeta[key];
          const seller = await dbGet('SELECT tg_id, mc_nickname FROM users WHERE tg_id = ?', [sellerTgId]);
          if (!seller) continue;

          // Платим на счёт, который был закреплён за товаром в момент оформления заказа.
          // Если с тех пор этот счёт удалили — переключаемся на текущий основной счёт продавца.
          let sellerAccount = null;
          if (accountNumber) {
            sellerAccount = await dbGet("SELECT * FROM accounts WHERE account_number = ? AND tg_id = ? AND status != 'DELETED'", [accountNumber, sellerTgId]);
          }
          if (!sellerAccount) {
            sellerAccount = await getPrimary(String(sellerTgId));
          }
          if (!sellerAccount) continue;

          const amount = sellerTotals[key];
          const itemsList = sellerItems[key].join(', ');
          await dbRun('UPDATE accounts SET balance = balance + ? WHERE id = ?', [amount, sellerAccount.id]);
          await dbRun(
            `INSERT INTO transactions (type, to_tg_id, to_account, to_nickname, amount, comment, receipt_id) VALUES ('MARKET_SALE', ?, ?, ?, ?, ?, ?)`,
            [seller.tg_id, sellerAccount.account_number, seller.mc_nickname, amount, `Продажа по заказу: ${itemsList}`, receiptToken]
          );
          await syncSelected(String(sellerTgId));

          // Продавцу сообщаем, КТО именно у него купил: ник покупателя берём из самого
          // заказа (order.mc_nickname), а playerLink делает его кликабельным — тап ведёт
          // на Telegram-аккаунт покупателя, как и в остальных уведомлениях приложения.
          const buyerLine = `\nПокупатель: ${notif.playerLink(order.tg_id, order.mc_nickname)}`;

          notif.sendToPlayer(
            String(sellerTgId),
            `${notif.header(notif.E.store, 'Ваш товар купили', amount)}\nПродано: ${notif.escapeHtml(itemsList)}${buyerLine}\nЗачислено на счёт #${sellerAccount.account_number}${notif.receiptBlock(receiptToken)}`
          );
        }

        for (const it of items) {
          const cur = await dbGet('SELECT name, stock_qty, unit_qty FROM items WHERE id = ?', [it.item_id]);
          if (cur && cur.stock_qty < cur.unit_qty) {
            notif.sendToPlayer(String(it.seller_tg_id), `${notif.header(notif.E.soldout, 'Товар полностью раскуплен')}\n«${notif.escapeHtml(cur.name)}» распродан — остатка на складе не осталось.\nПополните остаток во вкладке Маркет, чтобы товар снова появился в продаже.`);
          }
        }        await dbRun(`UPDATE orders SET status = 'DELIVERED', closed_at = CURRENT_TIMESTAMP, processed_by = ?, receipt_id = ? WHERE order_id = ?`,
          [admin_nickname, receiptToken, order_id]);

        // Обновляем чек покупателя (списание при оформлении), чтобы он отражал финальный статус, а не "В ожидании"
        await dbRun("UPDATE transactions SET receipt_id = ? WHERE type = 'ORDER_PAYMENT' AND receipt_id = ?", [receiptToken, order_id]);
        await dbRun('COMMIT');
      } catch (txErr) {
        await dbRun('ROLLBACK');
        throw txErr;
      }

      updateAdminNotification(order_id, `✅ <b>Заказ собран и отправлен:</b> ${admin_nickname}\nКвитанция: <code>${receiptToken}</code>`);

      notif.sendToPlayer(order.tg_id, `${notif.header(notif.E.order, 'Заказ собран и отправлен')}\nПочта доставки: <b>${notif.escapeHtml(order.postal_address)}</b>\nСумма заказа: ${order.total_price} сц${notif.receiptBlock(receiptToken)}`);

      res.json({ success: true });
    } else if (action === 'reject') {
      if (!reason || !reason.trim()) return res.status(400).json({ error: 'Причина обязательна' });

      const itemsComposition = items.map(it => `${it.item_name}:${it.lots * it.unit_qty}:${it.cell_number || ''}`).join(';');
      const receiptToken = encodeReceipt(`M|O|${order.account_number}|${order.total_price}|${itemsComposition}|${Math.floor(Date.now()/1000).toString(36)}|R`);

      await dbRun('BEGIN TRANSACTION');
      try {
        // Товар был заморожен (списан) при оформлении — при отмене возвращаем его на склад
        for (const it of items) {
          await dbRun('UPDATE items SET stock_qty = stock_qty + ? WHERE id = ?', [it.lots * it.unit_qty, it.item_id]);
          await dbRun("UPDATE items SET out_of_stock_at = NULL WHERE id = ? AND stock_qty >= unit_qty", [it.item_id]);
        }

        if (order.account_number) {
          const itemsList = items.map(it => `${it.item_name} ×${it.lots * it.unit_qty} шт.`).join(', ');
          await dbRun('UPDATE accounts SET balance = balance + ? WHERE account_number = ?', [order.total_price, order.account_number]);
          await dbRun(
            `INSERT INTO transactions (type, to_tg_id, to_account, amount, comment, receipt_id) VALUES ('ORDER_REFUND', ?, ?, ?, ?, ?)`,
            [order.tg_id, order.account_number, order.total_price, `Возврат за отменённый заказ: ${itemsList}`, receiptToken]
          );
          await syncSelected(String(order.tg_id));
        }

        await dbRun(`UPDATE orders SET status = 'CANCELLED', closed_at = CURRENT_TIMESTAMP, processed_by = ?, reject_reason = ?, receipt_id = ? WHERE order_id = ?`,
          [admin_nickname, reason.trim(), receiptToken, order_id]);

        // Обновляем чек покупателя (списание при оформлении), чтобы он отражал финальный статус, а не "В ожидании"
        await dbRun("UPDATE transactions SET receipt_id = ? WHERE type = 'ORDER_PAYMENT' AND receipt_id = ?", [receiptToken, order_id]);
        await dbRun('COMMIT');
      } catch (txErr) {
        await dbRun('ROLLBACK');
        throw txErr;
      }

      updateAdminNotification(order_id, `❌ <b>Заказ отменён (${admin_nickname}):</b> ${reason.trim()}\nКвитанция: <code>${receiptToken}</code>`);

      notif.sendToPlayer(order.tg_id, `${notif.header(notif.E.income, 'Возврат за отменённый заказ', order.total_price)}\nЗаказ отменён. Причина: ${reason.trim()}\nСредства возвращены на счёт${notif.receiptBlock(receiptToken)}`);

      res.json({ success: true });
    } else {
      res.status(400).json({ error: 'Неверное действие' });
    }
  } catch (e) {
    console.error('Ошибка обработки заказа:', e);
    res.status(500).json({ error: 'Ошибка обработки заказа' });
  }
});

router.get('/market-requests', (req, res) => {
  db.all('SELECT * FROM market_requests ORDER BY created_at DESC', [], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Ошибка БД' });
    res.json({ requests: rows || [] });
  });
});

router.post('/market-requests/action', (req, res) => {
  const { admin_tg_id, admin_nickname, request_id, action, total_qty, unit_qty, price, reason } = req.body;

  db.get('SELECT roles FROM users WHERE tg_id = ?', [admin_tg_id], (roleErr, roleRow) => {
    const isWarehouse = parseRoles(roleRow ? roleRow.roles : '').includes('warehouse');
    if (!isAdminId(admin_tg_id) && !isWarehouse) {
      return res.status(403).json({ error: 'Нет прав' });
    }

  db.get('SELECT * FROM market_requests WHERE request_id = ?', [request_id], (err, row) => {
    if (err || !row) return res.status(404).json({ error: 'Заявка не найдена' });
    if (row.status !== 'PENDING') return res.status(400).json({ error: 'Заявка уже обработана' });

    if (action === 'approve') {
      const finalQty = parseInt(total_qty, 10);
      const finalUnitQty = parseInt(unit_qty, 10) || row.unit_qty;
      const finalPrice = parseInt(price, 10) || row.price;
      if (isNaN(finalQty) || finalQty <= 0) return res.status(400).json({ error: 'Укажите корректное принятое количество товара' });

      const receiptToken = encodeReceipt(`M|${row.type === 'LISTING' ? 'L' : 'T'}|${finalQty}|${Math.floor(Date.now()/1000).toString(36)}|A`);

      const finishApprove = (linkedItemId) => {
        db.run(`UPDATE market_requests SET status = 'APPROVED', total_qty = ?, unit_qty = ?, price = ?, item_id = ?, closed_at = CURRENT_TIMESTAMP, processed_by = ?, receipt_id = ? WHERE request_id = ?`,
          [finalQty, finalUnitQty, finalPrice, linkedItemId, admin_nickname, receiptToken, request_id], (err) => {
          if (err) return res.status(500).json({ error: 'Ошибка БД' });

          updateAdminNotification(request_id, `✅ <b>Принято на склад и одобрено:</b> ${admin_nickname} (${finalQty} шт.)\nКвитанция: <code>${receiptToken}</code>`);

          notif.sendToPlayer(row.tg_id, `${notif.header(notif.E.store, `Товар ${row.type === 'LISTING' ? 'выставлен' : 'пополнен'}`)}\n«${notif.escapeHtml(row.item_name)}» — принято ${finalQty} шт.${notif.receiptBlock(receiptToken)}`);

          res.json({ success: true });
        });
      };

      if (row.type === 'LISTING') {
        db.run(`INSERT INTO items (name, price, description, image_url, tg_id, mc_nickname, category, unit_qty, stock_qty, status, cell_number)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
          [row.item_name, finalPrice, row.description, row.image_url, row.tg_id, row.mc_nickname, row.category, finalUnitQty, finalQty, row.cell_number],
          function(err) {
            if (err) return res.status(500).json({ error: 'Ошибка создания товара' });
            finishApprove(this.lastID);
          });
      } else {
        db.get('SELECT * FROM items WHERE id = ?', [row.item_id], (err, item) => {
          if (err || !item) return res.status(404).json({ error: 'Товар для пополнения не найден' });
          db.run('UPDATE items SET stock_qty = stock_qty + ? WHERE id = ?', [finalQty, item.id], (err) => {
            if (err) return res.status(500).json({ error: 'Ошибка БД' });
            db.run("UPDATE items SET out_of_stock_at = NULL WHERE id = ? AND stock_qty >= unit_qty", [item.id], () => {
              finishApprove(item.id);
            });
          });
        });
      }
    } else if (action === 'reject') {
      if (!reason || reason.trim() === '') return res.status(400).json({ error: 'Причина обязательна' });

      const receiptToken = encodeReceipt(`M|${row.type === 'LISTING' ? 'L' : 'T'}|${row.total_qty}|${Math.floor(Date.now()/1000).toString(36)}|R`);

      db.run(`UPDATE market_requests SET status = 'REJECTED', closed_at = CURRENT_TIMESTAMP, processed_by = ?, reject_reason = ?, receipt_id = ? WHERE request_id = ?`,
        [admin_nickname, reason.trim(), receiptToken, request_id], (err) => {
        if (err) return res.status(500).json({ error: 'Ошибка БД' });

        updateAdminNotification(request_id, `❌ <b>Отклонено (${admin_nickname}):</b> ${reason.trim()}\nКвитанция: <code>${receiptToken}</code>`);

        notif.sendToPlayer(row.tg_id, `${notif.header(notif.E.cross, `Заявка на ${row.type === 'LISTING' ? 'выставление' : 'пополнение'} отклонена`)}\nТовар: «${notif.escapeHtml(row.item_name)}»\nПричина: ${reason.trim()}${notif.receiptBlock(receiptToken)}`);

        res.json({ success: true });
      });
    } else {
      res.status(400).json({ error: 'Неверное действие' });
    }
  });
  });
});

router.get('/market-items', (req, res) => {
  const query = `
    SELECT items.*, users.account_number as payout_account, users.account_status as seller_account_status
    FROM items
    LEFT JOIN users ON users.tg_id = items.tg_id
    WHERE items.status != 'HIDDEN'
    ORDER BY items.created_at DESC
  `;
  db.all(query, [], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Ошибка БД' });
    res.json({ items: rows || [] });
  });
});

router.patch('/market-items/:id', (req, res) => {
  const { admin_tg_id, name, price, description, category, unit_qty, stock_qty, status } = req.body;

  if (!isAdminId(admin_tg_id)) {
    return res.status(403).json({ error: 'Нет прав' });
  }

  db.get('SELECT id FROM items WHERE id = ?', [req.params.id], (err, item) => {
    if (err || !item) return res.status(404).json({ error: 'Товар не найден' });

    db.run(`UPDATE items SET name = ?, price = ?, description = ?, category = ?, unit_qty = ?, stock_qty = ?, status = ? WHERE id = ?`,
      [name, price, description, category, unit_qty, stock_qty, status, req.params.id], (err) => {
      if (err) return res.status(500).json({ error: 'Ошибка БД' });
      // Пересчитываем метку "товар закончился" под новый остаток, чтобы автоудаление
      // через 3 дня считало срок от актуального момента, а не от старого исчерпания.
      db.run("UPDATE items SET out_of_stock_at = CASE WHEN stock_qty < unit_qty THEN COALESCE(out_of_stock_at, CURRENT_TIMESTAMP) ELSE NULL END WHERE id = ?", [req.params.id], () => {
        res.json({ success: true });
      });
    });
  });
});

// Администратор (или работник склада) принудительно снимает товар с продажи.
// В отличие от обычного скрытия причина обязательна, а владельцу приходит уведомление.
// Ячейка склада полностью освобождается — cell_number сбрасывается в NULL.
router.post('/market-items/:id/delete', async (req, res) => {
  const { admin_tg_id, admin_nickname, reason } = req.body;

  try {
    const requester = await dbGet('SELECT roles FROM users WHERE tg_id = ?', [admin_tg_id]);
    const isWarehouse = parseRoles(requester ? requester.roles : '').includes('warehouse');
    if (!isAdminId(admin_tg_id) && !isWarehouse) {
      return res.status(403).json({ error: 'Нет прав' });
    }
    if (!reason || !reason.trim()) return res.status(400).json({ error: 'Укажите причину удаления' });

    const item = await dbGet('SELECT * FROM items WHERE id = ?', [req.params.id]);
    if (!item) return res.status(404).json({ error: 'Товар не найден' });

    await dbRun("UPDATE items SET status = 'HIDDEN', cell_number = NULL, out_of_stock_at = NULL WHERE id = ?", [item.id]);

    notif.sendToPlayer(item.tg_id, `${notif.header(notif.E.trash, 'Товар снят с маркетплейса')}\nТовар: «${notif.escapeHtml(item.name)}»\nСнял: ${notif.playerLink(admin_tg_id, admin_nickname)}\nПричина: ${reason.trim()}`);

    res.json({ success: true });
  } catch (e) {
    console.error('Ошибка удаления товара админом:', e);
    res.status(500).json({ error: 'Ошибка БД' });
  }
});

// Дешифратор квитанций. Раньше доступ ограничивался только на клиенте — теперь
// права проверяются и на сервере: расшифровка выдаёт номера чужих счетов, поэтому
// ручка доступна только администраторам и банкирам.
router.post('/decrypt', async (req, res) => {
  const { token, admin_tg_id } = req.body;

  const requester = await dbGet('SELECT roles FROM users WHERE tg_id = ?', [String(admin_tg_id || '')]).catch(() => null);
  const isBanker = parseRoles(requester ? requester.roles : '').includes('banker');
  if (!isAdminId(admin_tg_id) && !isBanker) {
    return res.status(403).json({ error: 'Нет прав' });
  }
  if (!token || typeof token !== 'string') {
    return res.status(400).json({ error: 'Неверный или поврежденный код квитанции' });
  }

  try {
    const text = decodeReceipt(token.trim());
    if (!text) return res.status(400).json({ error: 'Неверный или поврежденный код квитанции' });
    
    const parts = text.split('|');
    if (parts[0] === 'T') {
      res.json({
        operation: {
          type: 'Перевод',
          from_account: parts[1],
          to_account: parts[2],
          amount: parts[3],
          date: new Date(parseInt(parts[4], 36) * 1000).toISOString()
        }
      });
    } else if (parts[0] === 'W') {
      res.json({
        operation: {
          type: 'Вывод средств',
          account: parts[1],
          amount: parts[2],
          dest: parts[3] === 'M' ? 'Почта' : 'Счет MP',
          dest_val: parts[4],
          date: new Date(parseInt(parts[5], 36) * 1000).toISOString(),
          status: parts[6] === 'A' ? 'Одобрено' : (parts[6] === 'R' ? 'Отклонено' : 'В обработке')
        }
      });
    } else if (parts[0] === 'R') {
      res.json({
        operation: {
          type: 'Возврат средств',
          account: parts[1],
          amount: parts[2],
          date: new Date(parseInt(parts[3], 36) * 1000).toISOString(),
          reason: `Отклонен вывод`
        }
      });
    } else if (parts[0] === 'D') {
      res.json({
        operation: {
          type: 'Пополнение',
          account: parts[1],
          amount: parts[2],
          date: new Date(parseInt(parts[3], 36) * 1000).toISOString(),
          status: parts[4] === 'A' ? 'Одобрено' : (parts[4] === 'R' ? 'Отклонено' : 'В обработке')
        }
      });
    } else if (parts[0] === 'F' && parts.length >= 5) {
      res.json({
        operation: {
          type: 'Оплата инвойса',
          account: parts[1],
          to_account: parts[2],
          amount: parts[3],
          date: new Date(parseInt(parts[4], 36) * 1000).toISOString()
        }
      });
    } else if (parts[0] === 'F') {
      // Формат старых квитанций (до добавления счета зачисления)
      res.json({
        operation: {
          type: 'Оплата инвойса',
          account: parts[1],
          amount: parts[2],
          date: new Date(parseInt(parts[3], 36) * 1000).toISOString()
        }
      });
    } else if (parts[0] === 'A' && parts.length >= 5) {
      res.json({
        operation: {
          type: 'Оплата рекламы',
          account: parts[1],
          to_account: parts[2] && parts[2] !== '0' ? parts[2] : null,
          amount: parts[3],
          date: new Date(parseInt(parts[4], 36) * 1000).toISOString()
        }
      });
    } else if (parts[0] === 'A') {
      // Формат старых квитанций (до добавления счета зачисления)
      res.json({
        operation: {
          type: 'Оплата рекламы',
          account: parts[1],
          amount: parts[2],
          date: new Date(parseInt(parts[3], 36) * 1000).toISOString()
        }
      });
    } else if (parts[0] === 'C' && parts.length >= 5) {
      res.json({
        operation: {
          type: 'Дизайн карты',
          account: parts[1],
          to_account: parts[2] && parts[2] !== '0' ? parts[2] : null,
          amount: parts[3],
          date: new Date(parseInt(parts[4], 36) * 1000).toISOString()
        }
      });
    } else if (parts[0] === 'M') {
      const opType = parts[1] === 'L' ? 'Выставление товара' : (parts[1] === 'T' ? 'Пополнение товара' : (parts[1] === 'P' ? 'Продвижение товара' : (parts[1] === 'O' ? 'Заказ на маркетплейсе' : 'Заявка маркетплейса')));
      if (parts[1] === 'O') {
        // Заказ: M|O|счет|сумма|состав(товар:кол-во:ячейка;товар:кол-во:ячейка)|дата|статус
        // Сам код квитанции (token) — это одновременно и order_id, под которым
        // заказ хранится в БД (см. server/routes/market.js, checkout). Поэтому
        // вместо разбора текстового состава подтягиваем актуальные строки
        // заказа из order_items — так у каждой позиции есть настоящий
        // item_id, а номер ячейки показывается отдельным голым числом, без
        // лишних слов и символов, и его можно сделать кликабельным на клиенте.
        let itemsStructured = [];
        try {
          const orderItemRows = await dbAll(
            'SELECT item_id, item_name, lots, unit_qty, cell_number FROM order_items WHERE order_id = ?',
            [token.trim()]
          );
          itemsStructured = (orderItemRows || []).map(r => ({
            item_id: r.item_id,
            name: r.item_name,
            qty: r.lots * r.unit_qty,
            cell: r.cell_number || null
          }));
        } catch (dbErr) {
          console.error('Не удалось получить состав заказа из order_items:', dbErr);
        }

        // Запасной путь на случай, если строк в order_items почему-то нет
        // (например, очень старый заказ) — раскладываем состав из самой
        // квитанции, но без item_id, поэтому такие позиции не кликабельны.
        if (itemsStructured.length === 0) {
          itemsStructured = (parts[4] || '').split(';').filter(Boolean).map(pair => {
            const [name, qty, cell] = pair.split(':');
            return { item_id: null, name, qty: qty || null, cell: cell || null };
          });
        }

        res.json({
          operation: {
            type: opType,
            account: parts[2],
            amount: parts[3],
            items: itemsStructured.length ? itemsStructured : undefined,
            date: new Date(parseInt(parts[5], 36) * 1000).toISOString(),
            status: parts[6] === 'A' ? 'Доставлен' : (parts[6] === 'R' ? 'Отменён' : 'В ожидании')
          }
        });
      } else if (parts.length >= 6) {
        // Заявка в статусе ожидания: M|тип|счет|кол-во|дата|статус[|ячейка]
        // Номер ячейки — необязательное 7-е поле: у квитанций, выпущенных
        // до его добавления, его не будет, и мы просто не покажем это поле.
        const isPromotion = parts[1] === 'P';
        const cellValue = (parts.length >= 7 && parts[6] && parts[6] !== '0') ? parts[6] : undefined;
        res.json({
          operation: {
            type: opType,
            account: parts[2],
            amount: parts[3],
            date: new Date(parseInt(parts[4], 36) * 1000).toISOString(),
            status: parts[5] === 'A' ? (isPromotion ? 'Оплачено' : 'Одобрено') : (parts[5] === 'R' ? 'Отклонено' : 'В обработке'),
            cell: cellValue
          }
        });
      } else {
        // Обработанная заявка: M|тип|кол-во|дата|статус
        res.json({
          operation: {
            type: opType,
            amount: parts[2],
            date: new Date(parseInt(parts[3], 36) * 1000).toISOString(),
            status: parts[4] === 'A' ? 'Одобрено' : (parts[4] === 'R' ? 'Отклонено' : 'В обработке')
          }
        });
      }
    } else {
      res.status(400).json({ error: 'Неизвестный формат кода' });
    }
  } catch (e) {
    res.status(400).json({ error: 'Неверный или поврежденный код квитанции' });
  }
});

router.get('/ads', (req, res) => {
  db.all('SELECT * FROM ads ORDER BY created_at DESC', [], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Ошибка БД' });
    // Дата окончания хранится в МСК-датах (см. /ads/order — start_date/end_date считаются
    // от 'now', '+3 hours'), поэтому и "сегодня" здесь берём с тем же смещением, иначе баннер
    // мог бы показаться неактивным на несколько часов раньше или позже настоящей полуночи МСК.
    // Статус в БД физически не меняется (это read-only перерасчёт для отображения): так
    // не задеваются ни модерация (approve/reject работают по PENDING), ни ручное редактирование.
    const todayMsk = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const ads = (rows || []).map(ad => (
      ad.status === 'ACTIVE' && ad.end_date && ad.end_date < todayMsk
        ? { ...ad, status: 'EXPIRED' }
        : ad
    ));
    res.json({ ads });
  });
});

router.post('/ads/action', (req, res) => {
  const { admin_tg_id, admin_nickname, ad_id, action, reason } = req.body;
  const isSuperAdmin = String(admin_tg_id) === '1567618440';
  const filePath = path.join(__dirname, '../admin_ids.txt');
  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    if (!adminIds.includes(String(admin_tg_id)) && !isSuperAdmin) return res.status(403).json({ error: 'Нет прав' });
    
    db.get('SELECT * FROM ads WHERE id = ?', [ad_id], (err, ad) => {
      if (err || !ad) return res.status(404).json({ error: 'Баннер не найден' });
      if (ad.status !== 'PENDING') return res.status(400).json({ error: 'Заявка уже обработана' });

      if (action === 'approve') {
        db.run("UPDATE ads SET status = 'ACTIVE' WHERE id = ?", [ad_id], (err) => {
          if (err) return res.status(500).json({ error: 'Ошибка БД' });
          fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: ad.tg_id,
              parse_mode: 'HTML',
              text: `✅ Ваша реклама <b>"${ad.title}"</b> одобрена и опубликована!`
            })
          }).catch(e => console.error(e));
          res.json({ success: true });
        });
      } else if (action === 'reject') {
        if (!reason || reason.trim() === '') return res.status(400).json({ error: 'Причина обязательна' });
        
        db.serialize(() => {
          db.run('BEGIN TRANSACTION');
          db.run("UPDATE ads SET status = 'REJECTED' WHERE id = ?", [ad_id]);
          db.get('SELECT id, account_number FROM users WHERE tg_id = ?', [ad.tg_id], (err, user) => {
            if (!user) {
              db.run('ROLLBACK');
              return res.status(500).json({ error: 'Пользователь не найден' });
            }
            const refundReceipt = encodeReceipt(`R|${user.account_number}|${ad.total_price}|${Math.floor(Date.now()/1000).toString(36)}`);
            db.run("UPDATE accounts SET balance = balance + ? WHERE account_number = ?", [ad.total_price, user.account_number]);
            db.run("INSERT INTO transactions (type, to_tg_id, to_account, amount, comment, receipt_id) VALUES ('AD_REFUND', ?, ?, ?, ?, ?)", 
              [ad.tg_id, user.account_number, ad.total_price, `Возврат за отклоненную рекламу: ${ad.title}`, refundReceipt], (err) => {
              if (err) {
                db.run('ROLLBACK');
                return res.status(500).json({ error: 'Ошибка транзакции' });
              }
              db.run('COMMIT');
              syncSelectedToUsers(String(ad.tg_id), () => {});
              fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  chat_id: ad.tg_id,
                  parse_mode: 'HTML',
                  text: `❌ Ваша реклама <b>"${ad.title}"</b> отклонена.\nПричина: ${reason.trim()}\nСумма ${ad.total_price} сц возвращена на ваш счет.\nКвитанция: <code>${refundReceipt}</code>`
                })
              }).catch(e => console.error(e));
              res.json({ success: true });
            });
          });
        });
      }
    });
  });
});

router.delete('/ads/:id', (req, res) => {
  const { admin_tg_id } = req.body;
  const isSuperAdmin = String(admin_tg_id) === '1567618440';
  const filePath = path.join(__dirname, '../admin_ids.txt');
  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    if (!adminIds.includes(String(admin_tg_id)) && !isSuperAdmin) return res.status(403).json({ error: 'Нет прав' });
    
    db.run('DELETE FROM ads WHERE id = ?', [req.params.id], (err) => {
      if (err) return res.status(500).json({ error: 'Ошибка БД' });
      res.json({ success: true });
    });
  });
});

router.patch('/ads/:id', (req, res) => {
  const { admin_tg_id, title, description, button_text, link_url, start_date, end_date, status } = req.body;
  const isSuperAdmin = String(admin_tg_id) === '1567618440';
  const filePath = path.join(__dirname, '../admin_ids.txt');
  fs.readFile(filePath, 'utf8', (err, data) => {
    const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
    if (!adminIds.includes(String(admin_tg_id)) && !isSuperAdmin) return res.status(403).json({ error: 'Нет прав' });
    
    db.run('UPDATE ads SET title = ?, description = ?, button_text = ?, link_url = ?, start_date = ?, end_date = ?, status = ? WHERE id = ?',
      [title, description, button_text, link_url, start_date, end_date, status, req.params.id], (err) => {
      if (err) return res.status(500).json({ error: 'Ошибка БД' });
      res.json({ success: true });
    });
  });
});

module.exports = router;
