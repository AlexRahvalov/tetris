import { formatBotTopSummaryText } from './formatters.js';

export function buildTelegramBotMessageResponse({ text, from, store, publicOrigin }) {
  const cleanText = String(text || '').trim();

  // 1. External app / browser login approval: /start auth_<code>
  const authMatch = cleanText.match(/^\/start\s+auth_([a-f0-9]+)$/i);
  if (authMatch) {
    const code = authMatch[1];
    const ok = store.approveTelegramAuthCode(code, from);
    const replyText = ok
      ? '✅ Вход в «Тетрис» подтверждён! Вернитесь в приложение — профиль уже активен.'
      : '⚠️ Этот код входа устарел или уже был использован. Нажмите «Войти через Telegram» в игре ещё раз.';
    return {
      text: replyText,
      reply_markup: {
        inline_keyboard: [
          [{ text: '🎮 Играть прямо в Telegram', web_app: { url: publicOrigin } }]
        ]
      }
    };
  }

  // 2. Direct 1v1 room invite via bot deep link: /start room_<4digits>
  const roomMatch = cleanText.match(/^\/start\s+(?:room_)?(\d{4})$/i);
  if (roomMatch) {
    const roomCode = roomMatch[1];
    const roomUrl = `${publicOrigin}/?room=${encodeURIComponent(roomCode)}`;
    return {
      text: `⚔️ Приглашение в дуэль 1×1 «Тетрис»!\nКод комнаты: ${roomCode}\n\nНажмите кнопку ниже, чтобы сразу войти в комнату:`,
      reply_markup: {
        inline_keyboard: [
          [{ text: `⚔️ Войти в комнату #${roomCode}`, web_app: { url: roomUrl } }],
          [{ text: '🌐 Открыть в браузере / Android', url: roomUrl }]
        ]
      }
    };
  }

  // 3. /top — Live Top-5 Records & Ranked MMR summary right in chat
  if (/^\/top(?:@\S+)?$/i.test(cleanText)) {
    return {
      text: formatBotTopSummaryText(store),
      reply_markup: {
        inline_keyboard: [
          [{ text: '🎮 Играть в Тетрис', web_app: { url: publicOrigin } }]
        ]
      }
    };
  }

  // 4. Default /start welcome with Mini App launcher
  if (/^\/start(?:@\S+)?(?:\s+.*)?$/i.test(cleanText)) {
    return {
      text:
        'Привет! Это «Тетрис» — классика 10×20, общий рейтинг и онлайн-дуэли 1×1.\n\n' +
        'Нажмите «Играть в Тетрис», чтобы запустить мини-приложение прямо в Telegram:',
      reply_markup: {
        inline_keyboard: [
          [{ text: '🎮 Играть в Тетрис', web_app: { url: publicOrigin } }],
          [{ text: '🌐 Веб-версия / Android', url: publicOrigin }]
        ]
      }
    };
  }

  return null;
}

export async function configureTelegramMiniAppBot({ botToken, publicOrigin }) {
  if (!botToken || !publicOrigin) return;
  const apiBase = `https://api.telegram.org/bot${botToken}`;
  try {
    await fetch(`${apiBase}/setMyCommands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        commands: [
          { command: 'start', description: 'Запустить Тетрис (одиночная и 1×1)' },
          { command: 'top', description: 'Топ-5 рекордов и рейтинга 1×1' }
        ]
      })
    });
    await fetch(`${apiBase}/setChatMenuButton`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        menu_button: {
          type: 'web_app',
          text: 'Играть',
          web_app: { url: publicOrigin }
        }
      })
    });
  } catch (err) {
    console.warn('Telegram Mini App menu configuration warning:', err.message);
  }
}

export async function startTelegramBotPolling({ botToken, botUsername, publicOrigin, store }) {
  if (!botToken) return;
  let offset = 0;
  try {
    await fetch(`https://api.telegram.org/bot${botToken}/deleteWebhook`);
  } catch {
    // ignore transient network issue on startup
  }
  await configureTelegramMiniAppBot({ botToken, publicOrigin });
  console.log(`Telegram bot & Mini App active for @${botUsername || 'bot'} (${publicOrigin})`);

  while (true) {
    try {
      const resp = await fetch(
        `https://api.telegram.org/bot${botToken}/getUpdates?timeout=25&offset=${offset}`
      );
      const data = await resp.json();
      if (!data.ok || !Array.isArray(data.result)) {
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }

      for (const update of data.result) {
        offset = Math.max(offset, update.update_id + 1);
        const msg = update.message;
        if (!msg || !msg.text || !msg.from) continue;

        const reply = buildTelegramBotMessageResponse({
          text: msg.text,
          from: msg.from,
          store,
          publicOrigin
        });
        if (reply) {
          await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: msg.chat.id,
              ...reply
            })
          });
        }
      }
    } catch (err) {
      console.error('Telegram polling error:', err.message);
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
}
