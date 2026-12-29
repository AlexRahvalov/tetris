import crypto from 'node:crypto';

/**
 * Verifies Telegram Login Widget payload signature:
 * secret_key = SHA256(bot_token), hash = HMAC_SHA256(secret_key, data_check_string)
 */
export function verifyTelegramLoginWidget(payload, botToken, maxAgeSec = 86400) {
  if (!payload || typeof payload !== 'object' || !botToken) return null;
  const { hash, ...rest } = payload;
  if (!hash || !rest.id || !rest.auth_date) return null;

  const authDate = Number(rest.auth_date);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authDate) || Math.abs(nowSec - authDate) > maxAgeSec) {
    return null;
  }

  const dataCheckString = Object.keys(rest)
    .filter((k) => rest[k] !== undefined && rest[k] !== null && rest[k] !== '')
    .sort()
    .map((k) => `${k}=${rest[k]}`)
    .join('\n');

  const secretKey = crypto.createHash('sha256').update(botToken).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  if (computed.length !== String(hash).length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(String(hash)))) {
    return null;
  }

  return {
    id: String(rest.id),
    username: rest.username ? String(rest.username) : null,
    first_name: rest.first_name ? String(rest.first_name) : '',
    last_name: rest.last_name ? String(rest.last_name) : '',
    photo_url: rest.photo_url ? String(rest.photo_url) : null
  };
}

/**
 * Verifies Telegram Mini App WebApp.initData signature:
 * secret_key = HMAC_SHA256("WebAppData", bot_token)
 */
export function verifyTelegramWebAppInitData(initData, botToken, maxAgeSec = 86400) {
  if (!initData || typeof initData !== 'string' || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;

  const rawAuthDate = params.get('auth_date');
  if (rawAuthDate !== null) {
    const authDate = Number(rawAuthDate);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(authDate) || Math.abs(nowSec - authDate) > maxAgeSec) {
      return null;
    }
  }

  params.delete('hash');

  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  if (computed.length !== hash.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(hash))) {
    return null;
  }

  const userRaw = params.get('user');
  if (!userRaw) return null;
  try {
    return JSON.parse(userRaw);
  } catch {
    return null;
  }
}
