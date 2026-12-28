require('dotenv').config({ path: '/etc/azon/azon.env' });
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const db = require('./db');const notif = require('./notify');
const { sendDatabaseBackup, scheduleDailyBackup } = require('./backup');

const authRoutes = require('./routes/auth');
const marketRoutes = require('./routes/market');
const bankRoutes = require('./routes/bank');
const profileRoutes = require('./routes/profile');
const botRoutes = require('./routes/bot');
const adminRoutes = require('./routes/admin');
const playersRoutes = require('./routes/players');

const app = express();
app.use(cors());

// Без BOT_TOKEN в переменных окружения бот перестаёт отправлять ВООБЩЕ всё —
// заявки, уведомления, /start — и ошибка при этом видна только в консоли
// сервера при каждой попытке отправки. Проверяем один раз при старте и явно
// пишем в лог, чтобы причина не терялась.
if (!process.env.BOT_TOKEN) {
  console.error('❗ BOT_TOKEN не задан в переменных окружения — бот НЕ сможет отправлять сообщения (заявки, уведомления, /start). Добавьте BOT_TOKEN в /etc/azon/azon.env');
}

// Защита от падения всего сервера из-за одной необработанной ошибки в каком-либо роуте.
// Без этого любая случайная ошибка (например, обращение к необъявленной переменной)
// внутри callback'а базы данных приводит к падению ВСЕГО процесса Node.js и 502 у всех пользователей.
// Мы логируем ошибку, чтобы её можно было найти и исправить, но не даём серверу упасть целиком.
process.on('uncaughtException', (err) => {
  console.error('❗ Необработанное исключение (сервер продолжает работу):', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('❗ Необработанный отклоненный промис (сервер продолжает работу):', reason);
});

// Увеличен лимит для передачи Base64 картинок (скриншотов) и вложений рассылки
// (до 10 фото/видео/GIF одним запросом — см. POST /api/admin/announce).
app.use(express.json({ limit: '60mb' }));
app.use(express.urlencoded({ limit: '60mb', extended: true }));

// Если тело запроса не распарсилось (битый JSON или превышен лимит размера,
// например слишком большая base64-картинка) — Express по умолчанию отдаёт
// HTML-страницу вместо JSON, из-за чего res.json() на клиенте падает и
// пользователь видит общее 'Ошибка соединения' вместо настоящей причины.
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    console.error('Ошибка парсинга тела запроса:', err.message);
    return res.status(400).json({ error: 'Слишком большой файл или повреждённые данные запроса' });
  }
  next(err);
});

// Модульное подключение роутов
app.use('/api/auth', authRoutes);
app.use('/api/market', marketRoutes);
app.use('/api/bank', bankRoutes);
app.use('/api/profile', profileRoutes);
app.use('/api/bot', botRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/players', playersRoutes);

// Временные PNG чеков для инлайн-шаринга в Telegram (см. server/routes/bank.js
// POST /receipt-image и server/routes/bot.js обработку inline_query). Регистрируется
// ДО catch-all роута React ниже, иначе прямые запросы к картинкам будут перехвачены
// и вместо PNG будет отдаваться index.html.
app.use('/receipts', express.static(path.join(__dirname, 'uploads', 'receipts')));

// Обслуживание статических файлов React в production (для хостинга, например Render)
if (process.env.NODE_ENV === 'production') {
  app.use(express.static(path.join(__dirname, '..', 'client', 'build'), {
    index: false,
    setHeaders: (res, filePath) => {
      if (filePath.includes(`${path.sep}static${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    }
  }));
app.get('*', (req, res) => { res.sendFile(path.join(__dirname, '..', 'client', 'build', 'index.html')); });
  
}

// Очистка старых картинок отклоненных заявок (старше 3 дней)
setInterval(() => {
  db.run(`UPDATE ads SET image_url = '' WHERE status = 'REJECTED' AND created_at < datetime('now', '-3 days')`);
}, 1000 * 60 * 60 * 24);

// Очистка временных PNG чеков (см. /receipts выше) — они нужны буквально на
// пару минут, пока игрок не тапнет по инлайн-результату в Telegram, поэтому
// достаточно хранить их максимум час и чистить раз в 15 минут.
setInterval(() => {
  const receiptsDir = path.join(__dirname, 'uploads', 'receipts');
  fs.readdir(receiptsDir, (err, files) => {
    if (err || !files) return;
    const cutoff = Date.now() - 1000 * 60 * 60;
    files.forEach((name) => {
      const filePath = path.join(receiptsDir, name);
      fs.stat(filePath, (statErr, stat) => {
        if (statErr || !stat) return;
        if (stat.mtimeMs < cutoff) fs.unlink(filePath, () => {});
      });
    });
  });
}, 1000 * 60 * 15);

// Автоматическое снятие товара с продажи, если продавец не пополнил закончившийся
// остаток в течение 3 дней — освобождает ячейку склада для другого товара.
setInterval(() => {
  db.all(`SELECT id, tg_id, name FROM items WHERE status = 'ACTIVE' AND out_of_stock_at IS NOT NULL AND out_of_stock_at < datetime('now', '-3 days')`, [], (err, rows) => {
    if (err || !rows || rows.length === 0) return;
    rows.forEach(item => {
      db.run("UPDATE items SET status = 'HIDDEN', cell_number = NULL, out_of_stock_at = NULL WHERE id = ?", [item.id]);
      if (process.env.BOT_TOKEN) {
        notif.sendToPlayer(item.tg_id, `${notif.header(notif.E.warning, 'Товар снят автоматически')}\nТовар: «${notif.escapeHtml(item.name)}»\nОстаток не пополнялся более 3 дней.`);
      }
    });
  });
}, 1000 * 60 * 60);

// Временное уведомление: у игрока закончилось продвижение товара в маркете.
setInterval(() => {
  db.all(`SELECT id, tg_id, name FROM items WHERE promo_expires_at IS NOT NULL AND promo_expires_at < datetime('now') AND COALESCE(promo_notified, 0) = 0`, [], (err, rows) => {
    if (err || !rows || rows.length === 0) return;
    rows.forEach(item => {
      db.run('UPDATE items SET promo_notified = 1 WHERE id = ?', [item.id]);
      notif.sendToPlayer(String(item.tg_id), `${notif.header(notif.E.fire, 'Продвижение завершилось')}\nТовар: «${notif.escapeHtml(item.name)}»\nВыделение и ярлык больше не активны. Продлите продвижение во вкладке Маркет.`);
    });
  });
}, 1000 * 60 * 10);

// Временное уведомление: у игрока закончилась реклама в маркете.
setInterval(() => {
  db.all(`SELECT id, tg_id, title FROM ads WHERE status = 'ACTIVE' AND end_date < date('now', '+3 hours') AND COALESCE(expiry_notified, 0) = 0`, [], (err, rows) => {
    if (err || !rows || rows.length === 0) return;
    rows.forEach(ad => {
      db.run("UPDATE ads SET expiry_notified = 1, status = 'EXPIRED' WHERE id = ?", [ad.id]);
      notif.sendToPlayer(String(ad.tg_id), `${notif.header(notif.E.ad, 'Реклама завершилась')}\nОбъявление: «${notif.escapeHtml(ad.title)}»\nПоказ в маркете закончился. Оформите новую рекламу, чтобы снова быть на виду.`);
    });
  });
}, 1000 * 60 * 10);
// Финальный обработчик ошибок — ставится ПОСЛЕ всех роутов. Если какой-то
// роут всё же выбросит необработанное исключение, Express по умолчанию
// отдаёт HTML-страницу вместо JSON, из-за чего клиентский res.json() падает
// и пользователь видит 'Ошибка соединения' вместо настоящей причины.
app.use((err, req, res, next) => {
  console.error('❗ Необработанная ошибка в роуте:', err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Внутренняя ошибка сервера' });
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
  console.log(`Webhook endpoint ready at /api/bot/webhook`);

  // Бэкап БД при каждом запуске сервера — как страховка на случай, если
  // между перезапусками что-то пошло не так с диском/деплоем.
  sendDatabaseBackup('При запуске сервера').then(result => {
    if (!result.success) console.error('❗ Стартовый бэкап БД не отправлен:', result.error);
  });
  // И ежедневный бэкап в 00:00 по МСК.
  scheduleDailyBackup();
});
// deploy test 1786672640
