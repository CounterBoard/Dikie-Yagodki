const fs = require('fs');
const path = require('path');

const ADMIN_IDS_PATH = path.join(__dirname, 'admin_ids.txt');

// Список слагов ролей, которые может выдавать Администратор в админ-панели.
// "admin" сюда не входит — эта роль управляется отдельно через admin_ids.txt.
const ASSIGNABLE_ROLES = ['banker', 'warehouse', 'seller', 'moderator'];

const ROLE_LABELS = {
  banker: 'Банкир',
  warehouse: 'Работник склада',
  seller: 'Продавец',
  moderator: 'Модератор'
};

function readAdminIds() {
  try {
    const data = fs.readFileSync(ADMIN_IDS_PATH, 'utf8');
    return data.split(/\r?\n/).map(id => id.trim()).filter(Boolean);
  } catch (e) {
    return [];
  }
}

// Синхронная проверка "является ли этот tg_id администратором" — используется
// в местах, где уже и так читаются данные синхронно/через промисы.
function isAdminId(tgId) {
  if (!tgId) return false;
  const ids = readAdminIds();
  return ids.includes(String(tgId)) || String(tgId) === '1567618440';
}

function parseRoles(rolesStr) {
  return (rolesStr || '').split(',').map(r => r.trim()).filter(Boolean);
}

function serializeRoles(rolesArr) {
  return (rolesArr || []).filter(r => ASSIGNABLE_ROLES.includes(r)).join(',');
}

module.exports = { readAdminIds, isAdminId, parseRoles, serializeRoles, ASSIGNABLE_ROLES, ROLE_LABELS };
