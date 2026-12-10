'use strict';

/**
 * Firebase Cloud Messaging (FCM HTTP v1) helper using built-in Node crypto & fetch.
 * Reads FIREBASE_SERVICE_ACCOUNT_JSON (plain JSON or base64-encoded JSON) from env.
 */

const crypto = require('crypto');
const User = require('../models/User');

let cachedServiceAccount = undefined;
let cachedAccessToken = null;
let cachedTokenExpiryMs = 0;
let loggedMissingConfig = false;

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function getServiceAccount() {
  if (cachedServiceAccount !== undefined) return cachedServiceAccount;

  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw) {
    cachedServiceAccount = null;
    return null;
  }

  try {
    const jsonStr = raw.startsWith('{')
      ? raw
      : Buffer.from(raw, 'base64').toString('utf8');
    const parsed = JSON.parse(jsonStr);
    if (!parsed.project_id || !parsed.client_email || !parsed.private_key) {
      console.warn('⚠️ FIREBASE_SERVICE_ACCOUNT_JSON missing required fields (project_id, client_email, private_key).');
      cachedServiceAccount = null;
      return null;
    }
    cachedServiceAccount = parsed;
    return parsed;
  } catch (err) {
    console.warn('⚠️ Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON:', err.message);
    cachedServiceAccount = null;
    return null;
  }
}

async function getAccessToken(sa) {
  const now = Date.now();
  if (cachedAccessToken && now < cachedTokenExpiryMs - 60000) {
    return cachedAccessToken;
  }

  const iat = Math.floor(now / 1000);
  const exp = iat + 3600;

  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimSet = base64UrlEncode(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat,
    exp,
  }));

  const unsignedJwt = `${header}.${claimSet}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsignedJwt);
  const signature = signer.sign(sa.private_key, 'base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const assertion = `${unsignedJwt}.${signature}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Google OAuth token failed (${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  cachedAccessToken = data.access_token;
  cachedTokenExpiryMs = now + (Number(data.expires_in) || 3600) * 1000;
  return cachedAccessToken;
}

function buildMessagePushPayload(messageDoc, senderName) {
  if (!messageDoc) return null;
  let body = '';
  const type = messageDoc.type || 'text';
  if (type === 'text') {
    body = String(messageDoc.text || '').trim();
  } else if (type === 'image') {
    body = '📷 Photo';
  } else if (type === 'audio') {
    body = '🎤 Voice message';
  } else if (type === 'video') {
    body = '🎬 Video';
  } else {
    body = String(messageDoc.text || 'New message').trim();
  }

  if (!body) body = 'New message';

  const senderId = messageDoc.senderId?._id
    ? messageDoc.senderId._id.toString()
    : (messageDoc.senderId ? messageDoc.senderId.toString() : '');

  return {
    type: 'message',
    messageId: messageDoc._id ? messageDoc._id.toString() : '',
    senderId,
    senderName: senderName || 'Partner',
    body: body.slice(0, 500),
    messageType: type,
    timestamp: String(
      messageDoc.createdAt ? new Date(messageDoc.createdAt).getTime() : Date.now()
    ),
  };
}

/**
 * Send a high-priority data-only FCM push to all tokens registered on userId.
 * Safe no-op if FIREBASE_SERVICE_ACCOUNT_JSON is not configured.
 */
async function sendFcmToUser(userId, dataPayload, options = {}) {
  try {
    const sa = getServiceAccount();
    if (!sa) {
      if (!loggedMissingConfig) {
        loggedMissingConfig = true;
        console.log('ℹ️ FCM push skipped: FIREBASE_SERVICE_ACCOUNT_JSON env var is not configured.');
      }
      return { sent: 0 };
    }

    if (!userId || !dataPayload) return { sent: 0 };

    const user = await User.findById(userId).select('+fcmTokens').lean();
    const tokens = Array.isArray(user?.fcmTokens) ? user.fcmTokens.filter(Boolean) : [];
    if (tokens.length === 0) return { sent: 0 };

    const accessToken = await getAccessToken(sa);
    const endpoint = `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`;

    const stringData = {};
    for (const [k, v] of Object.entries(dataPayload)) {
      if (v !== undefined && v !== null) {
        stringData[k] = String(v);
      }
    }

    const ttl = options.ttl || '60s';
    const invalidTokens = [];
    let sent = 0;

    await Promise.all(tokens.map(async (token) => {
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            message: {
              token,
              data: stringData,
              android: {
                priority: 'HIGH',
                ttl,
                direct_boot_ok: true,
              },
            },
          }),
        });

        if (res.ok) {
          sent += 1;
          return;
        }

        const errBody = await res.json().catch(() => ({}));
        const errCode = errBody?.error?.details?.[0]?.errorCode || errBody?.error?.status || '';
        const errMsg = errBody?.error?.message || '';
        if (
          errCode === 'UNREGISTERED' ||
          errCode === 'NOT_FOUND' ||
          (errCode === 'INVALID_ARGUMENT' && errMsg.toLowerCase().includes('registration token'))
        ) {
          invalidTokens.push(token);
        } else {
          console.warn(`FCM send warning (${res.status}):`, errMsg || errCode);
        }
      } catch (sendErr) {
        console.warn('FCM send request error:', sendErr.message);
      }
    }));

    if (invalidTokens.length > 0) {
      await User.findByIdAndUpdate(userId, {
        $pullAll: { fcmTokens: invalidTokens },
      }).catch(() => {});
    }

    return { sent };
  } catch (err) {
    console.warn('sendFcmToUser error:', err.message);
    return { sent: 0 };
  }
}

module.exports = {
  sendFcmToUser,
  buildMessagePushPayload,
};
