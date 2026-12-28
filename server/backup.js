// Модуль резервного копирования базы данных: собирает бэкап текущего файла
// БД и отправляет его документом в чат бэкапов через Telegram Bot API.
// Используется и при старте сервера, и по расписанию (раз в сутки в 00:00
// по МСК), и вручную — по кнопке "Сделать бэкап" в админке.
const fs = require('fs');
const db = require('./db');

const BOT_TOKEN = process.env.BOT_TOKEN;
const DB_PATH = process.env.DB_PATH;

const DEFAULT_BACKUP_CHAT_ID = '-1004359133705';

// Возвращает текущий ID чата для бэкапов из настроек (или значение по
// умолчанию, если в БД ещё ничего не сохранено).
function getBackupChatId() {
  return new Promise((resolve) => {
    db.get("SELECT value FROM settings WHERE key = 'backup_chat_id'", [], (err, row) => {
      const value = (row && row.value && String(row.value).trim()) ? String(row.value).trim() : DEFAULT_BACKUP_CHAT_ID;
      resolve(value);
    });
  });
}

// Делает бэкап текущего файла БД и отправляет его в чат бэкапов.
// reasonLabel — короткая подпись к файлу (например, "При запуске сервера").
async function sendDatabaseBackup(reasonLabel) {
  if (!BOT_TOKEN) {
    console.error('❗ Бэкап БД не отправлен: BOT_TOKEN не задан в переменных окружения');
    return { success: false, error: 'BOT_TOKEN не задан' };
  }
  if (!DB_PATH) {
    console.error('❗ Бэкап БД не отправлен: DB_PATH не задан в переменных окружения');
    return { success: false, error: 'DB_PATH не задан' };
  }

  try {
    // Сбрасываем WAL в основной файл БД перед копированием, чтобы в бэкап
    // попали все последние записанные данные — иначе часть свежих изменений
    // может остаться только в соседнем -wal файле, а не в самом файле,
    // который мы отправляем.
    await new Promise((resolve) => {
      db.run('PRAGMA wal_checkpoint(FULL)', [], () => resolve());
    });

    const fileBuffer = fs.readFileSync(DB_PATH);
    const chatId = await getBackupChatId();

    const now = new Date();
    const stampSource = now.toISOString().replace('T', '_').replace(/:/g, '-');
    const fileName = `backup_${stampSource.slice(0, 16)}.db`;
    const mskLabel = now.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });

    const formData = new FormData();
    formData.append('chat_id', chatId);
    formData.append('caption', `📦 Бэкап базы данных${reasonLabel ? ` — ${reasonLabel}` : ''}\n${mskLabel} (МСК)`);
    formData.append('document', new Blob([fileBuffer]), fileName);

    const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendDocument`, {
      method: 'POST',
      body: formData
    });
    const data = await response.json();
    if (!data.ok) {
      console.error('❗ Telegram отклонил отправку бэкапа БД:', data);
      return { success: false, error: data.description || 'Telegram отклонил файл' };
    }
    return { success: true };
  } catch (e) {
    console.error('❗ Ошибка при создании/отправке бэкапа БД:', e);
    return { success: false, error: e.message || 'Неизвестная ошибка' };
  }
}

// Отправляет обычное текстовое сообщение в чат бэкапов (например, после
// восстановления БД из загруженного файла).
async function notifyBackupChat(text) {
  if (!BOT_TOKEN) return;
  try {
    const chatId = await getBackupChatId();
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, parse_mode: 'HTML', text })
    });
  } catch (e) {
    console.error('❗ Не удалось отправить сообщение в чат бэкапов:', e);
  }
}

// Планирует ежедневный бэкап в 00:00 по московскому времени. Москва с 2014
// года не переходит на летнее/зимнее время и всегда UTC+3, поэтому
// "00:00 МСК" — это всегда "21:00 UTC предыдущего дня", без сложных
// вычислений с часовыми поясами.
function scheduleDailyBackup() {
  const MSK_OFFSET_HOURS = 3;
  const scheduleNext = () => {
    const now = new Date();
    const nextRunUtcHour = 24 - MSK_OFFSET_HOURS; // 21:00 UTC = 00:00 МСК следующих суток
    const nextRun = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), nextRunUtcHour, 0, 0, 0));
    if (nextRun.getTime() <= now.getTime()) {
      nextRun.setUTCDate(nextRun.getUTCDate() + 1);
    }
    const delay = nextRun.getTime() - now.getTime();
    setTimeout(() => {
      sendDatabaseBackup('Ежедневный бэкап (00:00 МСК)');
      // Первый запуск — точно в 00:00 МСК, дальше просто раз в сутки от него.
      setInterval(() => sendDatabaseBackup('Ежедневный бэкап (00:00 МСК)'), 24 * 60 * 60 * 1000);
    }, delay);
  };
  scheduleNext();
}

module.exports = { sendDatabaseBackup, notifyBackupChat, scheduleDailyBackup, getBackupChatId, DEFAULT_BACKUP_CHAT_ID };
