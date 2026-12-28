const db = require('./db');
const { isAdminId } = require('./roles');
const { TREASURY_NUM_SQL } = require('./treasury');

const MAX_ACCOUNTS_PER_PLAYER = 4;

// "Основной" счёт игрока — используется как счёт по умолчанию там, где явно
// не выбирается конкретный счёт (доход с продаж на маркетплейсе, получатель
// перевода по нику, если у него нет конкретно указанного счёта, и т.д.).
// Обычно это первый когда-либо созданный счёт.
function getPrimaryAccount(tgId, callback) {
  db.get(`SELECT * FROM accounts WHERE tg_id = ? AND is_primary = 1 AND status != 'DELETED' AND account_number != ${TREASURY_NUM_SQL}`, [String(tgId)], (err, row) => {
    if (err) return callback(err);
    if (row) return callback(null, row);
    // Основной счёт был удалён и не переназначен — берём любой активный как запасной вариант
    db.get(`SELECT * FROM accounts WHERE tg_id = ? AND status = 'ACTIVE' AND account_number != ${TREASURY_NUM_SQL} ORDER BY id ASC LIMIT 1`, [String(tgId)], callback);
  });
}

// "Выбранный" (активный) счёт игрока — тот, что сейчас пролистан в карусели
// вкладки Банк. Именно с него списываются покупки, оплата инвойсов, реклама
// и продвижение товаров, и его баланс показывается в шапке приложения.
// Если явно ничего не выбрано (или выбранный счёт больше не принадлежит игроку —
// например, был удалён), используется основной счёт.
function getSelectedAccount(tgId, callback) {
  db.get('SELECT selected_account_number FROM users WHERE tg_id = ?', [String(tgId)], (err, userRow) => {
    if (err) return callback(err);
    const selectedNum = userRow ? userRow.selected_account_number : 0;
    if (!selectedNum) return getPrimaryAccount(tgId, callback);

    // Счёт казны записан на своего создателя, но пользоваться им как активным может
    // любой администратор — поэтому для админов он проходит проверку владения.
    const allowTreasury = isAdminId(tgId) ? 1 : 0;
    db.get(
      `SELECT * FROM accounts WHERE account_number = ? AND status != 'DELETED'
       AND (tg_id = ? OR (? = 1 AND account_number = ${TREASURY_NUM_SQL}))`,
      [selectedNum, String(tgId), allowTreasury],
      (err2, row) => {
        if (err2) return callback(err2);
        if (row) return callback(null, row);
        // Выбранный счёт больше не существует у этого игрока (удалён) — используем основной
        getPrimaryAccount(tgId, callback);
      }
    );
  });
}

// Считает счета игрока, которые ещё существуют (не удалены) — именно они учитываются
// в лимите 4 штук. Счёт казны в лимит НЕ входит: он лишь формально записан на своего
// создателя, а по сути принадлежит приложению.
function countActiveAccounts(tgId, callback) {
  db.get(`SELECT COUNT(*) as cnt FROM accounts WHERE tg_id = ? AND status != 'DELETED' AND account_number != ${TREASURY_NUM_SQL}`, [String(tgId)], callback);
}

// После удаления счёта, если он был основным, назначает основным следующий по возрасту оставшийся счёт.
function reassignPrimaryIfNeeded(tgId, callback) {
  db.get(`SELECT id FROM accounts WHERE tg_id = ? AND is_primary = 1 AND status != 'DELETED' AND account_number != ${TREASURY_NUM_SQL}`, [String(tgId)], (err, row) => {
    if (row) return callback && callback();
    db.get(`SELECT id FROM accounts WHERE tg_id = ? AND status != 'DELETED' AND account_number != ${TREASURY_NUM_SQL} ORDER BY id ASC LIMIT 1`, [String(tgId)], (err, next) => {
      if (!next) return callback && callback();
      db.run("UPDATE accounts SET is_primary = 1 WHERE id = ?", [next.id], () => callback && callback());
    });
  });
}

// В таблице users по историческим причинам остались колонки одного счёта
// (account_number, balance, account_name и т.д.) — множество мест в остальном
// приложении (маркетплейс, шапка приложения с балансом, реклама и продвижение
// товаров, оплата инвойсов) по-прежнему читают их напрямую. Эти колонки теперь
// работают как "зеркало" ВЫБРАННОГО (активного) счёта игрока — эта функция
// обновляет зеркало и должна вызываться после любого изменения счетов игрока
// (создание, баланс, блокировка, удаление, смена выбранного счёта).
function syncSelectedToUsers(tgId, callback) {
  getSelectedAccount(tgId, (err, acc) => {
    if (err) return callback && callback(err);
    if (acc) {
      db.run(
        `UPDATE users SET account_number = ?, account_name = ?, account_color = ?, balance = ?, has_account = 1, account_status = ?,
         account_blocked_at = ?, account_block_reason = ?, account_blocked_by = ?, account_deleted_at = NULL, account_delete_reason = '', account_deleted_by = ''
         WHERE tg_id = ?`,
        [acc.account_number, acc.account_name, acc.account_color, acc.balance, acc.status, acc.blocked_at, acc.block_reason, acc.blocked_by, String(tgId)],
        (err2) => { if (callback) callback(err2); }
      );
    } else {
      db.run(`UPDATE users SET has_account = 0, account_status = 'DELETED' WHERE tg_id = ?`, [String(tgId)], (err2) => { if (callback) callback(err2); });
    }
  });
}

// Счёт, на который у продавца зачисляется вся выручка с маркетплейса (market_payout_account_number
// в users). Если он стал недоступен (заблокирован/удалён админом или самим игроком) — либо
// вообще ещё не выбран явно (0, использовался основной счёт по умолчанию, а основной счёт
// как раз и заблокировали/удалили) — переключаем на другой активный счёт игрока: сначала
// пробуем текущий основной счёт, если его тоже нет — берём любой активный по возрасту.
// Если активных счетов не осталось вообще — выставляем 0 (это и есть сигнал "нет доступного
// счёта для зачисления", по которому маркетплейс скрывает все товары этого продавца).
// Дергается после каждого изменения статуса счёта (блокировка/разблокировка/удаление —
// админом или самим игроком).
function reassignMarketPayoutIfNeeded(tgId, callback) {
  db.get('SELECT market_payout_account_number FROM users WHERE tg_id = ?', [String(tgId)], (err, userRow) => {
    if (err) return callback && callback(err);
    const chosen = userRow ? userRow.market_payout_account_number : 0;

    const finish = (accNum) => {
      db.run('UPDATE users SET market_payout_account_number = ? WHERE tg_id = ?', [accNum, String(tgId)], (err2) => callback && callback(err2));
    };

    if (!chosen) {
      return pickReplacement();
    }
    db.get(`SELECT id FROM accounts WHERE account_number = ? AND tg_id = ? AND status = 'ACTIVE' AND account_number != ${TREASURY_NUM_SQL}`, [chosen, String(tgId)], (err2, row) => {
      if (err2) return callback && callback(err2);
      if (row) return callback && callback(); // текущий счёт всё ещё активен — менять нечего
      pickReplacement();
    });

    function pickReplacement() {
      db.get(`SELECT account_number FROM accounts WHERE tg_id = ? AND is_primary = 1 AND status = 'ACTIVE' AND account_number != ${TREASURY_NUM_SQL}`, [String(tgId)], (err3, primaryRow) => {
        if (err3) return callback && callback(err3);
        if (primaryRow) return finish(primaryRow.account_number);
        db.get(`SELECT account_number FROM accounts WHERE tg_id = ? AND status = 'ACTIVE' AND account_number != ${TREASURY_NUM_SQL} ORDER BY id ASC LIMIT 1`, [String(tgId)], (err4, anyRow) => {
          if (err4) return callback && callback(err4);
          finish(anyRow ? anyRow.account_number : 0);
        });
      });
    }
  });
}

module.exports = { getPrimaryAccount, getSelectedAccount, countActiveAccounts, reassignPrimaryIfNeeded, reassignMarketPayoutIfNeeded, syncSelectedToUsers, MAX_ACCOUNTS_PER_PLAYER };


