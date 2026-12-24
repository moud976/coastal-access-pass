import crypto from 'node:crypto';
import { addAuditLog } from '../db/database.js';

/**
 * Génère un code PIN temporaire via l'API igloohome (ou en mode simulation si IGLOO_MOCK=true).
 */
export async function createTemporaryPin({ startDate, endDate, accessName }) {
  const isMock = process.env.IGLOO_MOCK === 'true';

  if (isMock) {
    const pinCode = String(crypto.randomInt(100000, 999999));
    const pinId = `mock_pin_${crypto.randomBytes(4).toString('hex')}`;
    addAuditLog('IGLOO_MOCK_CREATE_PIN', { pinId, accessName, startDate, endDate });
    return {
      mock: true,
      pinCode,
      pinId,
      startDate,
      endDate,
    };
  }

  const apiKey = process.env.IGLOO_API_KEY;
  const lockId = process.env.IGLOO_LOCK_ID;
  if (!apiKey || !lockId) {
    throw new Error('IGLOO_API_KEY et IGLOO_LOCK_ID sont requis lorsque IGLOO_MOCK=false');
  }

  const response = await fetch(
    `https://api.igloodeveloper.co/igloohome/devices/${encodeURIComponent(lockId)}/algopin/hourly`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-IGLOO-APIKEY': apiKey,
      },
      body: JSON.stringify({
        variance: 1,
        startDate,
        endDate,
        accessName,
      }),
    }
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Erreur API igloohome (${response.status}): ${body}`);
  }

  const data = await response.json();
  addAuditLog('IGLOO_API_CREATE_PIN', { pinId: data.pinId, accessName });
  return {
    mock: false,
    pinCode: data.pin,
    pinId: data.pinId || data.id || null,
    startDate,
    endDate,
  };
}

/**
 * Révoque un code PIN existant.
 */
export async function revokePin(pinId) {
  const isMock = process.env.IGLOO_MOCK === 'true';

  if (isMock) {
    addAuditLog('IGLOO_MOCK_REVOKE_PIN', { pinId });
    return { mock: true, revoked: true };
  }

  const apiKey = process.env.IGLOO_API_KEY;
  const lockId = process.env.IGLOO_LOCK_ID;
  if (!apiKey || !lockId || !pinId) {
    return { mock: false, revoked: false };
  }

  const response = await fetch(
    `https://api.igloodeveloper.co/igloohome/devices/${encodeURIComponent(lockId)}/pins/${encodeURIComponent(pinId)}`,
    {
      method: 'DELETE',
      headers: {
        'X-IGLOO-APIKEY': apiKey,
      },
    }
  );

  addAuditLog('IGLOO_API_REVOKE_PIN', { pinId, status: response.status });
  return { mock: false, revoked: response.ok };
}
