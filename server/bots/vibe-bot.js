import { formatBotTopSummaryText } from './formatters.js';

export function buildVibeBotMessageResponse({
  text,
  from,
  store,
  publicOrigin,
  vibeAppShortName = 'tetris'
}) {
  const cleanText = String(text || '').trim();
  const vibeAppUrl = `https://invibe.world/apps/${encodeURIComponent(vibeAppShortName)}`;

  // 1. External app / browser login approval: "/start auth_<code>" or bare "auth_<code>"
  const authMatch = cleanText.match(/^(?:\/start\s+)?auth_([a-f0-9]{6,32})$/i);
  if (authMatch) {
    const code = authMatch[1];
    const ok = store.approveVibeAuthCode(code, from);
    const replyText = ok
      ? '✅ Вход в «Тетрис» через Vibe подтверждён! Вернитесь в игру — профиль уже активен.'
      : '⚠️ Этот код входа устарел или уже был использован. Нажмите «Войти через Vibe» в игре ещё раз.';
    return {
      text: replyText,
      reply_markup: {
        inline_keyboard: [[{ text: '🎮 Мини-приложение в Vibe', url: vibeAppUrl }]]
      }
    };
  }

  // 2. Room invite code
  const roomMatch = cleanText.match(/^(?:\/start\s+)?(?:room_)?(\d{4})$/i);
  if (roomMatch) {
    const roomCode = roomMatch[1];
    return {
      text: `⚔️ Приглашение в дуэль 1×1 «Тетрис»!\nКод комнаты: ${roomCode}`,
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: `⚔️ Открыть комнату #${roomCode} в Vibe`,
              url: `${vibeAppUrl}?startapp=room_${roomCode}`
            }
          ],
          [{ text: '🌐 Открыть в браузере / Android', url: `${publicOrigin}/?room=${roomCode}` }]
        ]
      }
    };
  }

  // 3. /top — Live Top-5 Records & Ranked MMR summary
  if (/^\/top(?:@\S+)?$/i.test(cleanText)) {
    return {
      text: formatBotTopSummaryText(store),
      reply_markup: {
        inline_keyboard: [[{ text: '🎮 Играть в Vibe', url: vibeAppUrl }]]
      }
    };
  }

  // 4. Default /start or greeting
  if (/^\/start(?:@\S+)?(?:\s+.*)?$/i.test(cleanText)) {
    return {
      text:
        'Привет! Это бот игры «Тетрис» в Vibe — классика 10×20, общий рейтинг и онлайн-дуэли 1×1.\n' +
        'Для подтверждения входа из браузера или Android просто отправьте сюда код вида auth_XXXXXXXX.',
      reply_markup: {
        inline_keyboard: [
          [{ text: '🎮 Открыть Тетрис в Vibe', url: vibeAppUrl }],
          [{ text: '🌐 Веб-версия / Android', url: publicOrigin }]
        ]
      }
    };
  }

  return null;
}

export async function configureVibeBot({
  vibeBotToken,
  vibeBotUsername,
  vibeWebhookSecret,
  publicOrigin,
  setVibeAppShortName
}) {
  if (!vibeBotToken || !vibeWebhookSecret || !publicOrigin) return;
  const webhookUrl = `${publicOrigin}/api/webhook/vibe/${vibeWebhookSecret}`;
  try {
    const resp = await fetch(`https://invibe.world/api/bot/tg/bot${vibeBotToken}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: webhookUrl })
    });
    const data = await resp.json().catch(() => ({}));
    console.log(
      `Vibe bot webhook registered for @${vibeBotUsername || 'bot'}: ok=${Boolean(data?.ok)}`
    );
  } catch (err) {
    console.warn('Vibe setWebhook warning:', err.message);
  }

  try {
    const botId = vibeBotToken.split(':')[0];
    const appsResp = await fetch('https://invibe.world/api/apps');
    const appsData = await appsResp.json().catch(() => null);
    if (Array.isArray(appsData?.apps)) {
      const match = appsData.apps.find(
        (a) =>
          a?.bot?.id === botId ||
          a?.bot?.username === vibeBotUsername ||
          String(a?.url || '').includes('tetris.rahvalov.by')
      );
      if (match?.shortName) {
        setVibeAppShortName(match.shortName, true);
        console.log(`Discovered Vibe Mini App shortName: /apps/${match.shortName}`);
      }
    }
  } catch {
    // ignore optional discovery
  }
}
