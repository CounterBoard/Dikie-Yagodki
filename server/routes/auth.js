const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const db = require('../db');
const { fetchMcNicknameByTelegram } = require('../multipunk');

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

// Заменяет старый ручной ввод ника: тянет актуальный никнейм Minecraft из MultiPunk API
// по Telegram ID и сохраняет/обновляет его в БД. Вызывается один раз при открытии приложения.
router.post('/sync', (req, res) => {
  const { tg_id, tg_username } = req.body;
  if (!tg_id) return res.status(400).json({ error: 'No ID' });
  const tg_id_str = String(tg_id);

  checkMaintenance(tg_id_str, (isBlockedByMaintenance) => {
    if (isBlockedByMaintenance) {
      return res.status(403).json({ error: 'Maintenance', isMaintenance: true });
    }

    db.get('SELECT * FROM users WHERE tg_id = ?', [tg_id_str], async (err, userRow) => {
      if (err) return res.status(500).json({ error: 'Ошибка базы данных' });

      if (userRow && userRow.is_banned) {
        return res.status(403).json({ error: 'Banned', ban_reason: userRow.ban_reason, banned_by: userRow.banned_by });
      }

      const apiResult = await fetchMcNicknameByTelegram(tg_id_str);

      // Записывает/обновляет пользователя с указанным ником (либо реальный ник из
      // MultiPunk API, либо — если включён вход без привязки — Telegram ID игрока).
      // ЕДИНАЯ точка сохранения для обеих веток (linked и not_linked+разрешено),
      // чтобы не дублировать upsert-логику и разруливание конфликтов ников.
      const saveWithNickname = (nickname) => {
        const applyUpsert = () => {
          if (userRow) {
            db.run('UPDATE users SET mc_nickname = ?, tg_username = ?, last_login = CURRENT_TIMESTAMP WHERE tg_id = ?', [nickname, tg_username || '', tg_id_str], (err) => {
              if (err) return res.status(500).json({ error: 'Ошибка обновления' });
              res.json({ success: true, mc_nickname: nickname, isNew: false, cached: false });
            });
          } else {
            db.run('INSERT INTO users (tg_id, mc_nickname, tg_username) VALUES (?, ?, ?)', [tg_id_str, nickname, tg_username || ''], (err) => {
              if (err) return res.status(500).json({ error: 'Ошибка при сохранении пользователя' });
              res.json({ success: true, mc_nickname: nickname, isNew: true, cached: false });
            });
          }
        };

        // Ник мог смениться, а старое значение всё ещё занято в БД другим tg_id
        // (устаревший кэш или старый ручной ввод) — освобождаем его перед записью,
        // иначе упадём на UNIQUE(mc_nickname).
        db.get('SELECT tg_id FROM users WHERE mc_nickname = ?', [nickname], (err, conflictRow) => {
          if (conflictRow && String(conflictRow.tg_id) !== tg_id_str) {
            db.run('UPDATE users SET mc_nickname = NULL WHERE tg_id = ?', [conflictRow.tg_id], () => {
              applyUpsert();
            });
          } else {
            applyUpsert();
          }
        });
      };

      // Явно не привязан на сайте MultiPunk.
      if (apiResult.status === 'not_linked') {
        // Настройку читаем заново при КАЖДОМ входе, а не кэшируем — поэтому если
        // админ выключит "вход без привязки ника", все, кто попал в приложение
        // только благодаря ей (в том числе уже существующие в БД с ником-заглушкой
        // вида tg_id), при следующем же входе снова упрутся в экран привязки,
        // даже если формально уже "зарегистрированы".
        db.get("SELECT value FROM settings WHERE key = 'allow_unlinked_login'", [], (settingsErr, settingRow) => {
          const allowUnlinked = !settingsErr && settingRow && settingRow.value === 'true';
          if (!allowUnlinked) {
            return res.status(404).json({ error: 'NotLinked' });
          }
          // Нику без привязки ставим Telegram ID игрока — гарантированно уникален.
          saveWithNickname(tg_id_str);
        });
        return;
      }

      // API недоступен/ответил с ошибкой. Если ник уже был закэширован ранее —
      // пускаем пользователя с последним известным ником, чтобы не блокировать
      // доступ из-за временного сбоя стороннего сервиса.
      if (apiResult.status === 'error') {
        if (userRow && userRow.mc_nickname) {
          db.run('UPDATE users SET last_login = CURRENT_TIMESTAMP, tg_username = ? WHERE tg_id = ?', [tg_username || '', tg_id_str], () => {
            res.json({ success: true, mc_nickname: userRow.mc_nickname, isNew: false, cached: true });
          });
          return;
        }
        return res.status(502).json({ error: 'ApiError' });
      }

      // apiResult.status === 'linked'
      saveWithNickname(apiResult.nickname);
    });
  });
});

router.post('/ping', (req, res) => {
  const { tg_id, tg_username } = req.body;
  if (!tg_id) return res.status(400).json({ error: 'No ID' });
  const tg_id_str = String(tg_id);
  
  checkMaintenance(tg_id_str, (isBlockedByMaintenance) => {
    if (isBlockedByMaintenance) {
      return res.status(403).json({ error: 'Maintenance', isMaintenance: true });
    }

    db.get('SELECT is_banned, ban_reason, banned_by FROM users WHERE tg_id = ?', [tg_id_str], (err, row) => {
      if (row && row.is_banned) {
        return res.status(403).json({ error: 'Banned', ban_reason: row.ban_reason, banned_by: row.banned_by });
      }
      db.run('UPDATE users SET last_login = CURRENT_TIMESTAMP, tg_username = ? WHERE tg_id = ?', [tg_username || '', tg_id_str], (err) => {
        res.json({ success: true });
      });
    });
  });
});

module.exports = router;
