const express = require('express');
const router = express.Router();
const db = require('../db');
const { parseRoles, isAdminId } = require('../roles');
const { TREASURY_NUM_SQL } = require('../treasury');

// Публичный список игроков — доступен всем авторизованным пользователям.
// Отдаём только безопасные для показа другим игрокам данные:
// никнейм, статус "онлайн"/когда был в сети, номер счёта (без баланса), почту на сервере и роли.
// Забаненные игроки не показываются в общем списке.
router.get('/', (req, res) => {
  const query = `
    SELECT 
      u.tg_id, u.mc_nickname, u.tg_username, u.postal_address, u.last_login, u.roles,
      CASE WHEN strftime('%s', 'now') - strftime('%s', u.last_login) < 300 THEN 1 ELSE 0 END as is_online,
      (SELECT GROUP_CONCAT(a.account_number) FROM accounts a WHERE a.tg_id = u.tg_id AND a.status != 'DELETED' AND a.account_number != ${TREASURY_NUM_SQL}) as account_numbers
    FROM users u
    WHERE u.mc_nickname IS NOT NULL AND u.mc_nickname != '' AND (u.is_banned IS NULL OR u.is_banned = 0)
    ORDER BY is_online DESC, LOWER(u.mc_nickname) ASC
  `;

  db.all(query, [], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Ошибка БД' });
    const players = (rows || []).map(p => ({
      ...p,
      roles: parseRoles(p.roles),
      is_admin: isAdminId(p.tg_id),
      accounts: p.account_numbers ? p.account_numbers.split(',').map(n => parseInt(n, 10)) : []
    }));
    res.json({ players });
  });
});

module.exports = router;


