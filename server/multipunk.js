// Интеграция с API сервера MultiPunk: получение привязанного никнейма Minecraft
// по Telegram ID пользователя. Используется вместо ручного ввода ника при входе.

const MULTIPUNK_API_BASE = 'https://multi-punk.ru/api';
const MULTIPUNK_API_KEY = process.env.MULTIPUNK_API_KEY;
const REQUEST_TIMEOUT_MS = 8000;

// Возвращает один из трёх результатов:
//  { status: 'linked', nickname }  — аккаунт привязан, вот актуальный ник
//  { status: 'not_linked' }        — пользователь не привязал tg к майнкрафт-нику на сайте
//  { status: 'error' }             — API недоступен / ответил с ошибкой / прислал не то, что ожидалось
async function fetchMcNicknameByTelegram(tgId) {
  let res;
  try {
    res = await fetch(`${MULTIPUNK_API_BASE}/users/telegram/${encodeURIComponent(tgId)}/xbox`, {
      method: 'GET',
      headers: { 'MULTI-API-KEY': MULTIPUNK_API_KEY },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch (err) {
    console.error(`[MultiPunk] Ошибка запроса для tg_id=${tgId}:`, err.message);
    return { status: 'error' };
  }

  // 404 — самый вероятный код для "у этого tg_id нет привязки". Подстраховываемся
  // и на всякий случай считаем 400/422 (некорректный запрос по этому tg_id) тоже
  // сигналом отсутствия привязки, а не сбоем сервера.
  if (res.status === 404 || res.status === 400 || res.status === 422) {
    return { status: 'not_linked' };
  }

  if (!res.ok) {
    console.error(`[MultiPunk] Неожиданный статус ${res.status} для tg_id=${tgId}`);
    return { status: 'error' };
  }

  let data;
  try {
    data = await res.json();
  } catch (err) {
    console.error(`[MultiPunk] Не удалось распарсить ответ для tg_id=${tgId}:`, err.message);
    return { status: 'error' };
  }

  const nickname = String(data?.modernGamerTag || data?.gamerTag || '').trim();
  if (!nickname) {
    console.error(`[MultiPunk] Пустой никнейм в ответе для tg_id=${tgId}:`, data);
    return { status: 'error' };
  }

  return { status: 'linked', nickname };
}

module.exports = { fetchMcNicknameByTelegram };
