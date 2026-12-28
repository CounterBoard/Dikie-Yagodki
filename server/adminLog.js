const { promisify } = require('util');
const { ROLE_LABELS } = require('./roles');

// ---------------------------------------------------------------------------
// Журнал действий привилегированных пользователей (админов / модеров / банкиров
// / работников склада / продавцов).
//
// Идея: сюда должны попадать АБСОЛЮТНО ВСЕ действия, которые обычный игрок
// сделать не может, но которые совершил обладатель привилегии. Поэтому вместо
// того чтобы вручную дописывать логирование в каждый из ~25 админ-эндпоинтов
// (и рисковать что-то забыть при добавлении новых), мы вешаем ОДНУ прослойку
// на весь роутер /api/admin. Она срабатывает на любой изменяющий запрос
// (POST/PUT/PATCH/DELETE), но только если он реально завершился успехом
// (HTTP < 400 — то есть проверка прав пройдена и действие выполнено).
//
// GET-запросы (списки, статистика, проверки) — это не «действия», их не пишем.
// describeAction() превращает путь + тело запроса в человекочитаемое
// структурированное описание на русском; неизвестные пути тоже логируются с
// общим описанием, чтобы ни одно новое привилегированное действие не потерялось.
// ---------------------------------------------------------------------------

function fmtRoles(rolesStr) {
  const list = String(rolesStr || '')
    .split(',')
    .map(r => r.trim())
    .filter(Boolean)
    .map(r => ROLE_LABELS[r] || r);
  return list.length ? list.join(', ') : 'без ролей';
}

const ACTION_WORD = {
  approve: 'Одобрил',
  reject: 'Отклонил',
  block: 'Заблокировал',
  unblock: 'Разблокировал',
  delete: 'Удалил',
  ban: 'Забанил',
  unban: 'Разбанил',
  warn_add: 'Выдал предупреждение',
  warn_remove: 'Снял предупреждение'
};

// Возвращает { type, description } или null (если действие логировать не нужно).
async function describeAction(req, dbGet) {
  const routePath = (req.route && req.route.path) || req.path || '';
  const method = req.method;
  const key = `${method} ${routePath}`;
  const body = req.body || {};
  const params = req.params || {};

  // Аккуратная попытка достать ник игрока по tg_id — если не вышло, вернём сам id.
  const nickById = async (tgId) => {
    if (!tgId) return '—';
    try {
      const row = await dbGet('SELECT mc_nickname FROM users WHERE tg_id = ?', [String(tgId)]);
      return (row && row.mc_nickname) ? row.mc_nickname : `ID ${tgId}`;
    } catch (e) {
      return `ID ${tgId}`;
    }
  };
  const reasonPart = (r) => (r && String(r).trim() ? ` Причина: ${String(r).trim()}` : '');

  switch (key) {
    case 'POST /roles/set': {
      const nick = await nickById(body.target_tg_id);
      const roles = Array.isArray(body.roles) ? body.roles.join(',') : body.roles;
      return { type: 'roles_set', description: `Изменил роли игрока ${nick} → ${fmtRoles(roles)}` };
    }
    case 'POST /settings/ad_price':
      return { type: 'settings_ad_price', description: `Изменил цену рекламы: ${body.price} сц/сутки${body.card_number ? `, карта для оплаты: ${body.card_number}` : ''}` };
    case 'POST /settings/promotion':
      return { type: 'settings_promotion', description: `Изменил цены продвижения (за сутки: ${body.price_per_day}, ярлык: ${body.label_price}, дизайн карты: ${body.card_design_price})` };
    case 'POST /settings/treasury':
      return { type: 'settings_treasury', description: body.account_number ? `Назначил счётом казны счёт #${body.account_number}` : 'Снял назначение счёта казны' };
    case 'POST /settings/maintenance':
      return { type: 'settings_maintenance', description: `Технические работы: ${String(body.maintenance) === 'true' || body.maintenance === true ? 'включил' : 'выключил'}` };
    case 'POST /settings/allow-unlinked-login':
      return { type: 'settings_unlinked', description: `Вход без привязки ника: ${String(body.allow_unlinked_login) === 'true' || body.allow_unlinked_login === true ? 'включил' : 'выключил'}` };
    case 'POST /settings/chat':
      return { type: 'settings_chat', description: `Изменил ID чата уведомлений банка: ${body.chat_id}` };
    case 'POST /settings/warehouse-chat':
      return { type: 'settings_wh_chat', description: `Изменил ID чата заявок склада: ${body.chat_id}` };
    case 'POST /settings/backup-chat':
      return { type: 'settings_backup_chat', description: `Изменил ID чата бэкапов: ${body.chat_id}` };
    case 'POST /backup/create':
      return { type: 'backup_create', description: 'Создал бэкап базы данных вручную' };
    case 'POST /backup/restore':
      return { type: 'backup_restore', description: `Восстановил базу данных из файла${req.query && req.query.filename ? ` «${req.query.filename}»` : ''}` };
    case 'POST /announce': {
      const media = Array.isArray(body.media) ? body.media.length : 0;
      const len = body.text ? String(body.text).length : 0;
      return { type: 'announce', description: `Отправил рассылку всем игрокам (текст: ${len} симв.${media ? `, вложений: ${media}` : ''})` };
    }
    case 'POST /invoice': {
      const nick = await nickById(body.target_tg_id);
      return { type: 'invoice', description: `Выписал инвойс игроку ${nick} на ${body.amount} сц (счёт зачисления #${body.destination_account}).${reasonPart(body.reason)}` };
    }
    case 'POST /invoice-by-nick':
      return { type: 'invoice', description: `Выписал инвойс игроку ${body.target_nickname} на ${body.amount} сц (счёт зачисления #${body.destination_account}).${reasonPart(body.reason)}` };
    case 'POST /action': {
      const nick = await nickById(body.target_tg_id);
      const word = ACTION_WORD[body.action] || `Действие «${body.action}»`;
      return { type: `player_${body.action}`, description: `${word} игроку ${nick}.${reasonPart(body.reason)}` };
    }
    case 'POST /account-action': {
      const nick = await nickById(body.target_tg_id);
      const word = ACTION_WORD[body.action] || `Действие «${body.action}»`;
      return { type: `account_${body.action}`, description: `${word} счёт #${body.account_number} игрока ${nick}.${reasonPart(body.reason)}` };
    }
    case 'POST /account-update': {
      const nick = await nickById(body.target_tg_id);
      const changes = [];
      if (body.number !== undefined) changes.push(`№ → #${body.number}`);
      if (body.name !== undefined) changes.push(`имя → «${body.name}»`);
      if (body.balance !== undefined) changes.push(`баланс → ${body.balance} сц`);
      if (body.color !== undefined) changes.push('цвет');
      if (body.remove_image) changes.push('удалено фото');
      else if (body.image) changes.push('новое фото');
      return { type: 'account_update', description: `Отредактировал счёт #${body.originalNumber} игрока ${nick}${changes.length ? ` (${changes.join(', ')})` : ''}` };
    }
    case 'POST /withdrawals/action': {
      let info = '';
      try {
        const w = await dbGet('SELECT mc_nickname, amount FROM withdrawals WHERE id = ? OR request_id = ?', [body.request_id, String(body.request_id)]);
        if (w) info = ` игрока ${w.mc_nickname} на ${w.amount} сц`;
      } catch (e) {}
      const word = ACTION_WORD[body.action] || `Действие «${body.action}»`;
      return { type: `withdrawal_${body.action}`, description: `${word} заявку на вывод #${body.request_id}${info}.${reasonPart(body.reason)}` };
    }
    case 'POST /deposits/action': {
      let info = '';
      try {
        const d = await dbGet('SELECT mc_nickname FROM deposits WHERE id = ? OR request_id = ?', [body.request_id, String(body.request_id)]);
        if (d) info = ` игрока ${d.mc_nickname}`;
      } catch (e) {}
      const word = ACTION_WORD[body.action] || `Действие «${body.action}»`;
      const amt = body.amount ? ` на ${body.amount} сц` : '';
      return { type: `deposit_${body.action}`, description: `${word} заявку на пополнение #${body.request_id}${info}${amt}.${reasonPart(body.reason)}` };
    }
    case 'POST /orders/action': {
      const word = ACTION_WORD[body.action] || `Действие «${body.action}»`;
      return { type: `order_${body.action}`, description: `${word} заказ #${body.order_id}.${reasonPart(body.reason)}` };
    }
    case 'POST /market-requests/action': {
      let info = '';
      try {
        const mr = await dbGet('SELECT mc_nickname, item_name FROM market_requests WHERE id = ? OR request_id = ?', [body.request_id, String(body.request_id)]);
        if (mr) info = ` (${mr.item_name}) игрока ${mr.mc_nickname}`;
      } catch (e) {}
      const word = ACTION_WORD[body.action] || `Действие «${body.action}»`;
      return { type: `market_request_${body.action}`, description: `${word} заявку склада #${body.request_id}${info}.${reasonPart(body.reason)}` };
    }
    case 'POST /market-items/:id/delete': {
      let name = '';
      try {
        const it = await dbGet('SELECT name FROM items WHERE id = ?', [params.id]);
        if (it) name = ` «${it.name}»`;
      } catch (e) {}
      return { type: 'market_item_delete', description: `Удалил товар #${params.id}${name} с маркетплейса.${reasonPart(body.reason)}` };
    }
    case 'POST /decrypt':
      return { type: 'decrypt', description: 'Расшифровал квитанцию через дешифратор' };
    case 'POST /ads/action': {
      const word = ACTION_WORD[body.action] || `Действие «${body.action}»`;
      return { type: `ad_${body.action}`, description: `${word} рекламу #${body.ad_id}.${reasonPart(body.reason)}` };
    }
    case 'DELETE /ads/:id':
      return { type: 'ad_delete', description: `Удалил рекламу #${params.id}` };
    case 'PATCH /ads/:id':
      return { type: 'ad_update', description: `Отредактировал рекламу #${params.id}${body.title ? ` («${body.title}»)` : ''}` };
    default:
      // Неизвестное изменяющее действие под /api/admin — всё равно фиксируем,
      // чтобы ничего не потерялось. Описание общее, но структурированное.
      return { type: 'admin_action', description: `Привилегированное действие: ${method} ${routePath}` };
  }
}

function adminActionLogger(db) {
  const dbGet = promisify(db.get.bind(db));
  const dbRun = promisify(db.run.bind(db));

  return (req, res, next) => {
    // Логируем только изменяющие методы. Списки/статистика (GET) — не действия.
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();

    res.on('finish', async () => {
      try {
        // Пишем только успешные, реально выполненные действия. 4xx (нет прав,
        // валидация) и 5xx (ошибка) действием не считаются.
        if (res.statusCode < 200 || res.statusCode >= 400) return;

        const adminTgId = String((req.body && req.body.admin_tg_id) || (req.query && req.query.admin_tg_id) || '');
        if (!adminTgId) return; // без исполнителя запись бессмысленна

        const info = await describeAction(req, dbGet);
        if (!info) return;

        const adminNick = (req.body && req.body.admin_nickname) || null;
        await dbRun(
          'INSERT INTO admin_actions (admin_tg_id, admin_nickname, action_type, description) VALUES (?, ?, ?, ?)',
          [adminTgId, adminNick, info.type, info.description]
        );
      } catch (e) {
        console.error('Ошибка записи журнала действий администратора:', e);
      }
    });

    next();
  };
}

module.exports = { adminActionLogger, describeAction };
