// Централизованные помощники для ВСЕХ автоматических уведомлений игрокам.
// Единый стиль: премиальные кастомные эмодзи Telegram (набор
// https://zulut30.github.io/premium-telegram-emoji/), кликабельные ники
// (тап ведёт на аккаунт владельца) и номер квитанции последней строкой.

const BOT_TOKEN = process.env.BOT_TOKEN;

// Кастомные «премиальные» эмодзи. Тег <tg-emoji> у Premium-пользователей
// показывается кастомной картинкой, у остальных — обычным эмодзи-фолбэком
// внутри тега. А если сам бот не может отправлять кастом-эмодзи, sendToPlayer
// автоматически повторит отправку без тегов (см. ниже) — доставка не сломается.
const E = {
  plus:     '<tg-emoji emoji-id="5397916757333654639">\u2795</tg-emoji>',
  income:   '<tg-emoji emoji-id="5409048419211682843">\ud83d\udcb5</tg-emoji>',
  wallet:   '<tg-emoji emoji-id="5769403330761593044">\ud83d\udc5b</tg-emoji>',
  card:     '<tg-emoji emoji-id="5927169041595634481">\ud83d\udcb3</tg-emoji>',
  store:    '<tg-emoji emoji-id="5983399041197675256">\ud83c\udfea</tg-emoji>',
  order:    '<tg-emoji emoji-id="5924720918826848520">\ud83d\udce6</tg-emoji>',
  soldout:  '<tg-emoji emoji-id="5447183459602669338">\ud83d\udcc9</tg-emoji>',
  check:    '<tg-emoji emoji-id="5206607081334906820">\u2705</tg-emoji>',
  cross:    '<tg-emoji emoji-id="5210952531676504517">\u274c</tg-emoji>',
  ban:      '<tg-emoji emoji-id="5260293700088511294">\ud83d\udeab</tg-emoji>',
  lock:     '<tg-emoji emoji-id="5296369303661067030">\ud83d\udd12</tg-emoji>',
  warning:  '<tg-emoji emoji-id="5447644880824181073">\u26a0\ufe0f</tg-emoji>',
  bell:     '<tg-emoji emoji-id="5458603043203327669">\ud83d\udd14</tg-emoji>',
  receipt:  '<tg-emoji emoji-id="5877301185639091664">\ud83d\udccb</tg-emoji>',
  invoice:  '<tg-emoji emoji-id="5253742260054409879">\u2709\ufe0f</tg-emoji>',
  comment:  '<tg-emoji emoji-id="5460795800101594035">\ud83d\udcac</tg-emoji>',
  clock:    '<tg-emoji emoji-id="5440621591387980068">\u23f3</tg-emoji>',
  fire:     '<tg-emoji emoji-id="5424972470023104089">\ud83d\udd25</tg-emoji>',
  ad:       '<tg-emoji emoji-id="5424818078833715060">\ud83d\udce2</tg-emoji>',
  trash:    '<tg-emoji emoji-id="5879896690210639947">\ud83d\uddd1</tg-emoji>',
  withdraw: '<tg-emoji emoji-id="5386367538735104399">\u2b07\ufe0f</tg-emoji>',
  pin:      '<tg-emoji emoji-id="5397782960512444700">\ud83d\udccc</tg-emoji>',
};

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Кликабельный ник: тап ведёт на аккаунт владельца в Telegram.
// Если tg_id неизвестен — просто жирный текст без ссылки.
function playerLink(tgId, nick) {
  const safe = escapeHtml(nick || 'Игрок');
  return tgId ? `<a href="tg://user?id=${tgId}">${safe}</a>` : `<b>${safe}</b>`;
}

// Блок квитанции — всегда идёт последним, отделён пустой строкой, копируется по тапу.
function receiptBlock(token) {
  return token ? `\n\n<code>${token}</code>` : '';
}

// Заголовок операции. Если баланс вырос (delta > 0) — начинается с +сумма.
// Иначе — просто название операции.
function header(emoji, title, delta) {
  if (typeof delta === 'number' && delta > 0) {
    return `${emoji} <b>+${delta} сц</b> · ${title}`;
  }
  return `${emoji} <b>${title}</b>`;
}

// Убирает теги кастом-эмодзи, оставляя обычный эмодзи-фолбэк внутри них.
function stripCustomEmoji(text) {
  return String(text).replace(/<tg-emoji emoji-id="\d+">([\s\S]*?)<\/tg-emoji>/g, '$1');
}

// Отправка личного уведомления игроку. При отказе Telegram из-за кастом-эмодзи
// (не каждый бот может их слать) повторяет отправку без тегов. Ошибки доставки
// (например, игрок не начинал диалог с ботом) гасятся — уведомления некритичны.
function sendToPlayer(chatId, text) {
  if (!BOT_TOKEN || !chatId) return Promise.resolve();
  const post = (t) => fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, parse_mode: 'HTML', text: t })
  }).then(r => r.json());
  return post(text)
    .then(data => (data && data.ok) ? data : post(stripCustomEmoji(text)))
    .catch(e => console.error('Ошибка отправки уведомления игроку:', e));
}

module.exports = { E, escapeHtml, playerLink, receiptBlock, header, stripCustomEmoji, sendToPlayer };
