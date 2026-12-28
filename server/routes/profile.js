const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const db = require('../db');

function checkMaintenance(tg_id_str, callback) {
  db.get("SELECT value FROM settings WHERE key = 'maintenance'", [], (err, row) => {
    const isMaint = row && row.value === 'true';
    if (!isMaint) return callback(false);

    const filePath = path.join(__dirname, '../admin_ids.txt');
    fs.readFile(filePath, 'utf8', (err, data) => {
      const adminIds = err ? [] : data.split(/\r?\n/).map(id => id.trim()).filter(id => id);
      const isAdmin = adminIds.includes(tg_id_str) || tg_id_str === '1567618440';
      callback(!isAdmin);
    });
  });
}

router.get('/:tg_id', (req, res) => {
  const tg_id_str = String(req.params.tg_id);
  
  checkMaintenance(tg_id_str, (isBlocked) => {
    if (isBlocked) {
      return res.status(403).json({ error: 'Maintenance', isMaintenance: true });
    }
    
    db.get('SELECT mc_nickname, postal_address, warns, is_banned, ban_reason, banned_by FROM users WHERE tg_id = ?', [tg_id_str], (err, row) => {
      if (err) return res.status(500).json({ error: 'Ошибка базы данных' });
      if (!row) return res.status(404).json({ error: 'Пользователь не найден' });
      if (row.is_banned) return res.status(403).json({ error: 'Banned', ban_reason: row.ban_reason, banned_by: row.banned_by });
      res.json(row);
    });
  });
});

router.get('/:tg_id/stats', (req, res) => {
  const tg_id_str = String(req.params.tg_id);

  const query = `
    SELECT
      (SELECT IFNULL(SUM(oi.lots), 0) FROM order_items oi JOIN orders o ON oi.order_id = o.order_id WHERE o.tg_id = ? AND o.status = 'DELIVERED') as lots_bought,
      (SELECT IFNULL(SUM(oi.lots), 0) FROM order_items oi JOIN orders o ON oi.order_id = o.order_id WHERE oi.seller_tg_id = ? AND o.status = 'DELIVERED') as lots_sold,
      (SELECT IFNULL(SUM(amount), 0) FROM transactions WHERE type = 'MARKET_SALE' AND to_tg_id = ?) as earned_total,
      (SELECT IFNULL(SUM(amount), 0) FROM transactions WHERE type = 'MARKET_SALE' AND to_tg_id = ? AND date(datetime(timestamp, '+3 hours')) = date('now', '+3 hours')) as earned_today,
      (SELECT COUNT(*) FROM items WHERE tg_id = ? AND status = 'ACTIVE') as active_listings
  `;

  db.get(query, [tg_id_str, tg_id_str, tg_id_str, tg_id_str, tg_id_str], (err, row) => {
    if (err) return res.status(500).json({ error: 'Ошибка базы данных' });
    res.json(row || { lots_bought: 0, lots_sold: 0, earned_total: 0, earned_today: 0, active_listings: 0 });
  });
});

router.patch('/:tg_id', (req, res) => {
  const tg_id_str = String(req.params.tg_id);
  const { field, value } = req.body;

  if (field === 'mc_nickname') {
    // Никнейм теперь всегда подтягивается из MultiPunk API при входе в приложение,
    // ручное изменение через профиль отключено.
    return res.status(400).json({ error: 'Никнейм привязан к аккаунту MultiPunk и обновляется автоматически' });

  } else if (field === 'postal_address') {
    const trimmedValue = value.trim();
    if (trimmedValue !== '') {
      db.get('SELECT tg_id FROM users WHERE postal_address = ?', [trimmedValue], (err, row) => {
        if (err) return res.status(500).json({ error: 'Ошибка базы данных' });
        if (row && String(row.tg_id) !== tg_id_str) {
          return res.status(400).json({ error: 'Эта почта уже занята другим игроком' });
        }
        updateField('postal_address', trimmedValue, tg_id_str, res);
      });
    } else {
      updateField('postal_address', '', tg_id_str, res);
    }
  } else {
    res.status(400).json({ error: 'Неизвестное поле для обновления' });
  }
});

function updateField(column, value, tg_id_str, res) {
  db.run(`UPDATE users SET ${column} = ? WHERE tg_id = ?`, [value, tg_id_str], function(err) {
    if (err) return res.status(500).json({ error: 'Ошибка при сохранении профиля' });
    res.json({ success: true });
  });
}

module.exports = router;