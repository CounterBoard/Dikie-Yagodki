import React, { useState } from 'react';

function Auth({ tgId, tgUsername, onLogin, onBan }) {
  const [nickname, setNickname] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    
    const regex = /^(?=.*[a-zA-Z])[a-zA-Z0-9_ ]{3,16}$/;
    if (!regex.test(nickname)) {
      setError('Никнейм должен быть от 3 до 16 символов, содержать минимум 1 латинскую букву, а также может включать цифры, _ и пробел.');
      return;
    }

    setLoading(true);
    try {
      const res = await fetch('/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tg_id: tgId, mc_nickname: nickname, tg_username: tgUsername })
      });
      const data = await res.json();
      
      if (res.status === 403) {
        onBan({ reason: data.ban_reason, bannedBy: data.banned_by });
        return;
      }

      if (!res.ok) {
        setError(data.error || 'Ошибка авторизации');
      } else {
        onLogin({ tgId, nickname: data.mc_nickname }, data.isNew);
      }
    } catch (err) {
      setError('Ошибка соединения с сервером');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="auth-screen">
      <div className="auth-logo"><img src={`${process.env.PUBLIC_URL}/logo.png`} alt="Azon" /></div>
      <h2>Добро пожаловать!</h2>
      <p>Введите ваш никнейм Minecraft, чтобы привязать аккаунт к MultiPunk и открыть маркет-банк</p>
      <form onSubmit={handleSubmit} className="card">
        <input 
          type="text" 
          value={nickname} 
          onChange={(e) => setNickname(e.target.value.replace(/\s+$/, ''))} 
          placeholder="Например: Steve_123"
          disabled={loading}
        />
        <button type="submit" className="primary-btn" disabled={loading}>
          {loading ? 'Проверка...' : 'Войти'}
        </button>
      </form>
      {error && <div className="auth-error">{error}</div>}
    </div>
  );
}

export default Auth;