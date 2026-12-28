const sqlite3 = require('sqlite3').verbose();

const dbPath = process.env.DB_PATH;
if (!dbPath) throw new Error('❌ DB_PATH не указан в .env!');
const db = new sqlite3.Database(dbPath);

// Без этого при двух одновременных запросах на запись (заказ + одобрение заказа + перевод и т.д.)
// один из них мгновенно падает с ошибкой "database is locked" вместо того, чтобы чуть подождать.
// busy_timeout заставляет SQLite ждать освобождения блокировки до 10 секунд перед тем как сдаться.
// WAL позволяет читать базу, пока идёт запись, и заметно снижает саму частоту блокировок.
db.run('PRAGMA journal_mode = WAL');
db.run('PRAGMA busy_timeout = 10000');
// Дополнительные PRAGMA для ускорения работы БД:
// synchronous = NORMAL безопасен в паре с WAL и заметно ускоряет запись
// (одобрение заявок, переводы, оформление заказов). cache_size/mmap_size/
// temp_store держат больше данных и промежуточные сортировки (история —
// UNION + ORDER BY) в памяти вместо диска, ускоряя частые опросы.
db.run('PRAGMA synchronous = NORMAL');
db.run('PRAGMA cache_size = -16000');
db.run('PRAGMA temp_store = MEMORY');
db.run('PRAGMA mmap_size = 268435456');

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tg_id TEXT UNIQUE,
    mc_nickname TEXT UNIQUE,
    balance INTEGER DEFAULT 0,
    postal_address TEXT DEFAULT '',
    account_number INTEGER DEFAULT 0,
    account_name TEXT DEFAULT 'Основной счет',
    account_color TEXT DEFAULT '#169c9c',
    bank_policy_accepted INTEGER DEFAULT 0,
    has_account INTEGER DEFAULT 0,
    tg_username TEXT DEFAULT '',
    last_login DATETIME DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    account_status TEXT DEFAULT 'ACTIVE',
    warns INTEGER DEFAULT 0,
    is_banned INTEGER DEFAULT 0,
    account_deleted_at DATETIME,
    ban_reason TEXT DEFAULT '',
    banned_by TEXT DEFAULT '',
    account_blocked_at DATETIME,
    account_block_reason TEXT DEFAULT '',
    account_blocked_by TEXT DEFAULT '',
    account_delete_reason TEXT DEFAULT '',
    account_deleted_by TEXT DEFAULT ''
  )`);

  db.run(`ALTER TABLE users ADD COLUMN postal_address TEXT DEFAULT ''`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN account_number INTEGER DEFAULT 0`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN account_name TEXT DEFAULT 'Основной счет'`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN account_color TEXT DEFAULT '#169c9c'`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN bank_policy_accepted INTEGER DEFAULT 0`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN has_account INTEGER DEFAULT 0`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN tg_username TEXT DEFAULT ''`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN last_login DATETIME DEFAULT CURRENT_TIMESTAMP`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN created_at DATETIME DEFAULT CURRENT_TIMESTAMP`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN account_status TEXT DEFAULT 'ACTIVE'`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN warns INTEGER DEFAULT 0`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN is_banned INTEGER DEFAULT 0`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN account_deleted_at DATETIME`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN ban_reason TEXT DEFAULT ''`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN banned_by TEXT DEFAULT ''`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN account_blocked_at DATETIME`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN account_block_reason TEXT DEFAULT ''`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN account_blocked_by TEXT DEFAULT ''`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN account_delete_reason TEXT DEFAULT ''`, () => {});
  db.run(`ALTER TABLE users ADD COLUMN account_deleted_by TEXT DEFAULT ''`, () => {});
  // Роли игрока (кроме Администратора — тот управляется отдельно, через admin_ids.txt).
  // Хранятся строкой через запятую: "banker,warehouse". У игрока может быть несколько ролей сразу.
  db.run(`ALTER TABLE users ADD COLUMN roles TEXT DEFAULT ''`, () => {});

  db.run(`CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    price INTEGER,
    description TEXT,
    image_url TEXT
  )`);

  db.run(`ALTER TABLE items ADD COLUMN tg_id TEXT DEFAULT ''`, () => {});
  db.run(`ALTER TABLE items ADD COLUMN mc_nickname TEXT DEFAULT ''`, () => {});
  db.run(`ALTER TABLE items ADD COLUMN category TEXT DEFAULT ''`, () => {});
  db.run(`ALTER TABLE items ADD COLUMN unit_qty INTEGER DEFAULT 1`, () => {});
  db.run(`ALTER TABLE items ADD COLUMN stock_qty INTEGER DEFAULT 0`, () => {});
  db.run(`ALTER TABLE items ADD COLUMN purchases_count INTEGER DEFAULT 0`, () => {});
  db.run(`ALTER TABLE items ADD COLUMN status TEXT DEFAULT 'ACTIVE'`, () => {});
  db.run(`ALTER TABLE items ADD COLUMN created_at DATETIME DEFAULT CURRENT_TIMESTAMP`, () => {});
  db.run(`ALTER TABLE items ADD COLUMN promo_color TEXT DEFAULT ''`, () => {});
  db.run(`ALTER TABLE items ADD COLUMN promo_label TEXT DEFAULT ''`, () => {});
  db.run(`ALTER TABLE items ADD COLUMN promo_expires_at DATETIME`, () => {});
  db.run(`ALTER TABLE items ADD COLUMN cell_number INTEGER`, () => {});
  // Момент, с которого товар распродан подчистую (stock_qty < unit_qty). Если продавец
  // не пополнит остаток в течение 3 суток — товар автоматически снимается с продажи
  // и ячейка склада освобождается (см. setInterval в server/index.js).
  db.run(`ALTER TABLE items ADD COLUMN out_of_stock_at DATETIME`, () => {});  db.run(`ALTER TABLE items ADD COLUMN promo_notified INTEGER DEFAULT 0`, () => {});
  // Счёт (из своих счетов продавца), на который будет зачисляться оплата за этот товар.
  // 0 — счёт ещё не выбран явно, тогда используется основной счёт продавца.
  db.run(`ALTER TABLE items ADD COLUMN payout_account_number INTEGER DEFAULT 0`, () => {});
  // Единая настройка продавца: на какой из своих счетов зачислять всю выручку с
  // маркетплейса (по всем товарам сразу). 0 — не выбрано явно, тогда используется
  // основной счёт продавца.
  db.run(`ALTER TABLE users ADD COLUMN market_payout_account_number INTEGER DEFAULT 0`, () => {});
  // "Активный" счёт игрока — тот, что сейчас пролистан в карусели вкладки Банк.
  // Именно с него списываются покупки, оплата инвойсов, реклама/продвижение, и его
  // баланс показывается в шапке приложения. 0 — не выбран явно, тогда используется
  // основной счёт.
  db.run(`ALTER TABLE users ADD COLUMN selected_account_number INTEGER DEFAULT 0`, () => {});

  db.run(`CREATE TABLE IF NOT EXISTS cart_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tg_id TEXT,
    item_id INTEGER,
    lots INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(tg_id, item_id)
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_cart_items_tg_id ON cart_items(tg_id)`, () => {});

  db.run(`CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT UNIQUE,
    tg_id TEXT,
    mc_nickname TEXT,
    account_number INTEGER,
    postal_address TEXT,
    total_price INTEGER,
    status TEXT DEFAULT 'PENDING',
    reject_reason TEXT DEFAULT '',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    closed_at DATETIME,
    processed_by TEXT,
    receipt_id TEXT DEFAULT '',
    short_ref TEXT
  )`);
  db.run(`ALTER TABLE orders ADD COLUMN account_number INTEGER`, () => {});
  db.run(`ALTER TABLE orders ADD COLUMN short_ref TEXT`, () => {});
  db.run(`CREATE INDEX IF NOT EXISTS idx_orders_short_ref ON orders(short_ref)`, () => {});
  db.run(`CREATE INDEX IF NOT EXISTS idx_orders_tg_id ON orders(tg_id)`, () => {});

  db.run(`CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER,
    item_id INTEGER,
    item_name TEXT,
    image_url TEXT,
    lots INTEGER,
    unit_qty INTEGER,
    price INTEGER,
    seller_tg_id TEXT,
    seller_nickname TEXT,
    seller_account_number INTEGER,
    cell_number INTEGER
  )`);
  db.run(`ALTER TABLE order_items ADD COLUMN cell_number INTEGER`, () => {});
  db.run(`CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items(order_id)`, () => {});

  db.run(`CREATE TABLE IF NOT EXISTS market_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT UNIQUE,
    tg_id TEXT,
    mc_nickname TEXT,
    type TEXT,
    item_id INTEGER,
    item_name TEXT,
    category TEXT,
    image_url TEXT,
    total_qty INTEGER,
    unit_qty INTEGER,
    price INTEGER,
    description TEXT DEFAULT '',
    status TEXT DEFAULT 'PENDING',
    reject_reason TEXT DEFAULT '',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    closed_at DATETIME,
    processed_by TEXT,
    receipt_id TEXT DEFAULT '',
    cell_number INTEGER
  )`);
  db.run(`ALTER TABLE market_requests ADD COLUMN cell_number INTEGER`, () => {});
  db.run(`CREATE INDEX IF NOT EXISTS idx_market_requests_tg_id ON market_requests(tg_id)`, () => {});
  db.run(`CREATE INDEX IF NOT EXISTS idx_items_tg_id ON items(tg_id)`, () => {});

  db.run(`CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT,
    from_tg_id TEXT,
    from_account INTEGER,
    from_nickname TEXT,
    to_tg_id TEXT,
    to_account INTEGER,
    to_nickname TEXT,
    amount INTEGER,
    comment TEXT DEFAULT '',
    receipt_id TEXT DEFAULT '',
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`ALTER TABLE transactions ADD COLUMN from_nickname TEXT DEFAULT ''`, () => {});
  db.run(`ALTER TABLE transactions ADD COLUMN comment TEXT DEFAULT ''`, () => {});
  db.run(`ALTER TABLE transactions ADD COLUMN receipt_id TEXT DEFAULT ''`, () => {});

  db.run(`CREATE TABLE IF NOT EXISTS withdrawals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT UNIQUE,
    tg_id TEXT,
    account_number INTEGER,
    mc_nickname TEXT,
    amount INTEGER,
    destination_type TEXT,
    destination_value TEXT,
    status TEXT DEFAULT 'PENDING',
    reject_reason TEXT DEFAULT '',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    closed_at DATETIME,
    processed_by TEXT,
    receipt_id TEXT DEFAULT ''
  )`);

  db.run(`ALTER TABLE withdrawals ADD COLUMN reject_reason TEXT DEFAULT ''`, () => {});
  db.run(`ALTER TABLE withdrawals ADD COLUMN receipt_id TEXT DEFAULT ''`, () => {});

  db.run(`CREATE TABLE IF NOT EXISTS deposits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT UNIQUE,
    tg_id TEXT,
    account_number INTEGER,
    mc_nickname TEXT,
    amount INTEGER,
    source_type TEXT,
    source_value TEXT,
    proof_image TEXT,
    status TEXT DEFAULT 'PENDING',
    reject_reason TEXT DEFAULT '',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    closed_at DATETIME,
    processed_by TEXT,
    receipt_id TEXT DEFAULT ''
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS admin_notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT,
    admin_tg_id TEXT,
    message_id INTEGER
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  )`);
  db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('maintenance', 'false')`);
  db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('allow_unlinked_login', 'false')`);
  db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('ad_price', '1')`);
  db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('ad_card_number', '')`);
  // Номер счёта казны. Пусто — казна не назначена. Счёт казны виден только
  // администраторам, не учитывается в лимите счетов владельца и по умолчанию
  // принимает оплату за рекламу/продвижение и остатки удалённых счетов.
  db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('treasury_account_number', '')`);

  db.run(`CREATE TABLE IF NOT EXISTS ads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tg_id TEXT,
    title TEXT,
    description TEXT,
    button_text TEXT,
    link_url TEXT DEFAULT '',
    image_url TEXT,
    bg_position TEXT DEFAULT '50% 50%',
    bg_size TEXT DEFAULT '100%',
    start_date DATE,
    end_date DATE,
    status TEXT DEFAULT 'ACTIVE',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  db.run(`ALTER TABLE ads ADD COLUMN link_url TEXT DEFAULT ''`, () => {});  db.run(`ALTER TABLE ads ADD COLUMN expiry_notified INTEGER DEFAULT 0`, () => {});
  db.run(`ALTER TABLE ads ADD COLUMN bg_size TEXT DEFAULT '100%'`, () => {});  db.run(`ALTER TABLE ads ADD COLUMN author_nickname TEXT DEFAULT ''`, () => {});  db.run(`ALTER TABLE ads ADD COLUMN total_price INTEGER DEFAULT 0`, () => {});

  db.run(`CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tg_id TEXT,
    amount INTEGER,
    reason TEXT,
    status TEXT DEFAULT 'PENDING',
    issued_by TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    paid_at DATETIME
  )`);
  db.run(`ALTER TABLE invoices ADD COLUMN account_number INTEGER DEFAULT 0`, () => {});
  db.run(`ALTER TABLE invoices ADD COLUMN destination_account INTEGER DEFAULT 0`, () => {});
  db.run(`ALTER TABLE admin_notifications ADD COLUMN original_text TEXT DEFAULT ''`, () => {});
  db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('notification_chat_id', '-1004333556038')`);
  db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('warehouse_chat_id', '-1004428785975')`);
  db.run(`UPDATE settings SET value = '-1004428785975' WHERE key = 'warehouse_chat_id' AND (value IS NULL OR TRIM(value) = '')`);
  db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('promotion_price_per_day', '5')`);
  db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('promotion_label_price', '15')`);
  db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('card_design_price', '16')`);
  db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('backup_chat_id', '-1004359133705')`);

  // Журнал действий привилегированных пользователей (см. server/adminLog.js).
  // Сюда пишутся ВСЕ действия, которые обычный игрок сделать не может, но которые
  // совершил обладатель привилегии (админ/модер/банкир/склад/продавец).
  db.run(`CREATE TABLE IF NOT EXISTS admin_actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    admin_tg_id TEXT,
    admin_nickname TEXT,
    action_type TEXT,
    description TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_admin_actions_admin ON admin_actions(admin_tg_id, id)`, () => {});

  // Мультисчета: у игрока теперь может быть до 4 банковских счетов.
  // ВАЖНО: account_number НЕ уникален на уровне колонки — иначе номер удалённого
  // счёта нельзя было бы использовать снова. Уникальность обеспечивается ниже
  // частичным индексом только среди ещё существующих (не удалённых) счетов.
  db.run(`CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tg_id TEXT,
    account_number INTEGER,
    account_name TEXT DEFAULT 'Счёт',
    account_color TEXT DEFAULT '#169c9c',
    balance INTEGER DEFAULT 0,
    status TEXT DEFAULT 'ACTIVE',
    is_primary INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    blocked_at DATETIME,
    block_reason TEXT DEFAULT '',
    blocked_by TEXT DEFAULT '',
    deleted_at DATETIME,
    delete_reason TEXT DEFAULT '',
    deleted_by TEXT DEFAULT ''
  )`);

  // Миграция для баз, где accounts.account_number уже был создан со старым UNIQUE
  // прямо на колонке (до этого фикса) — он физически блокировал повторное
  // использование номера удалённого счёта, даже несмотря на проверки в коде.
  // Пересоздаём таблицу без него, если старая версия ещё активна.
  db.get(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'accounts'`, [], (err, row) => {
    if (!err && row && row.sql && /account_number\s+INTEGER\s+UNIQUE/i.test(row.sql)) {
      db.serialize(() => {
        db.run(`ALTER TABLE accounts RENAME TO accounts_old_unique`);
        db.run(`CREATE TABLE accounts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          tg_id TEXT,
          account_number INTEGER,
          account_name TEXT DEFAULT 'Счёт',
          account_color TEXT DEFAULT '#169c9c',
          balance INTEGER DEFAULT 0,
          status TEXT DEFAULT 'ACTIVE',
          is_primary INTEGER DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          blocked_at DATETIME,
          block_reason TEXT DEFAULT '',
          blocked_by TEXT DEFAULT '',
          deleted_at DATETIME,
          delete_reason TEXT DEFAULT '',
          deleted_by TEXT DEFAULT ''
        )`);
        db.run(`INSERT INTO accounts SELECT * FROM accounts_old_unique`);
        db.run(`DROP TABLE accounts_old_unique`);
      });
    }
  });

  // Одноразовая (но безопасная для повторного запуска) миграция старой модели
  // "один счёт на игрока прямо в users" в новую таблицу accounts.
  db.run(`
    INSERT INTO accounts (tg_id, account_number, account_name, account_color, balance, status, is_primary, blocked_at, block_reason, blocked_by, deleted_at, delete_reason, deleted_by)
    SELECT tg_id, account_number, account_name, account_color, balance, account_status, 1, account_blocked_at, account_block_reason, account_blocked_by, account_deleted_at, account_delete_reason, account_deleted_by
    FROM users
    WHERE account_number > 0
    AND NOT EXISTS (SELECT 1 FROM accounts WHERE accounts.account_number = users.account_number)
  `, () => {});

  // Номер счёта уникален только среди ещё существующих счетов — после удаления
  // счёта его номер снова становится свободным для использования (своего или чужого).
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_number_active ON accounts(account_number) WHERE status != 'DELETED'`);

  // Кастомный дизайн карты (платная фотография на фон вместо однотонного цвета)
  db.run(`ALTER TABLE accounts ADD COLUMN card_image_url TEXT DEFAULT ''`, () => {});

  // JSON с прежними названием/цветом/фото счёта на момент назначения его казной —
  // нужен, чтобы при смене счёта казны вернуть старый счёт владельцу ровно в том
  // виде, в каком он был до назначения.
  db.run(`ALTER TABLE accounts ADD COLUMN treasury_backup TEXT DEFAULT ''`, () => {});

  // Индексы для ускорения работы БД
  db.run(`CREATE INDEX IF NOT EXISTS idx_users_tg_id ON users(tg_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_users_mc_nickname ON users(mc_nickname)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_users_account_number ON users(account_number)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_transactions_from_tg_id ON transactions(from_tg_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_transactions_to_tg_id ON transactions(to_tg_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_withdrawals_tg_id ON withdrawals(tg_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_deposits_tg_id ON deposits(tg_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_invoices_tg_id ON invoices(tg_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_accounts_tg_id ON accounts(tg_id)`);
  // Индексы для частых опросов: счётчики заявок по статусу и лента истории
  // (фильтр по счёту + сортировка по времени).
  db.run(`CREATE INDEX IF NOT EXISTS idx_transactions_from_account ON transactions(from_account)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_transactions_to_account ON transactions(to_account)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_transactions_timestamp ON transactions(timestamp)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_deposits_status ON deposits(status)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_market_requests_status ON market_requests(status)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_items_status ON items(status)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_items_category ON items(category)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_ads_status ON ads(status)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status)`);
});

module.exports = db;
