'use strict';

/**
 * e2ee.js — End-to-End Encryption (ECDH P-256 + HKDF-SHA256 + AES-256-GCM)
 * Keys never leave the client unencrypted; MongoDB & FCM only see e2ee:v1:<iv>:<ct>.
 */

(function () {
  const PREFIX = 'e2ee:v1:';
  const IDB_NAME = 'PrivateChatE2EE';
  const IDB_STORE = 'keys';
  const PBKDF2_ITERATIONS = 250000;

  let _myUserId = null;
  let _myPublicKeyStr = null;
  let _myPrivateKey = null;
  let _partnerId = null;
  let _partnerPublicKeyStr = null;
  let _sharedAesKey = null;
  let _sharedKeyBase64 = null;
  let _safetyNumber = '';
  let _hasServerKey = false;

  const decryptCache = new Map();

  function bufToBase64(buf) {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function base64ToBytes(b64) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  function openIdb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
      const req = window.indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IDB open failed'));
    });
  }

  async function idbGet(key) {
    try {
      const db = await openIdb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch (_) {
      return null;
    }
  }

  async function idbSet(key, value) {
    try {
      const db = await openIdb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const req = tx.objectStore(IDB_STORE).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || req.error);
      });
    } catch (_) {}
  }

  async function idbClear() {
    try {
      const db = await openIdb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {}
  }

  async function derivePassphraseKey(passphrase, saltBytes) {
    const enc = new TextEncoder();
    const baseKey = await window.crypto.subtle.importKey(
      'raw',
      enc.encode(passphrase),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    return window.crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations: PBKDF2_ITERATIONS,
        hash: 'SHA-256',
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  function canonicalPubString(pubKeyJsonStr) {
    try {
      const jwk = JSON.parse(pubKeyJsonStr);
      return `${jwk.crv || ''}|${jwk.x || ''}|${jwk.y || ''}`;
    } catch (_) {
      return String(pubKeyJsonStr || '');
    }
  }

  async function computeSafetyNumber(pubKeyA, pubKeyB) {
    if (!pubKeyA || !pubKeyB) return '';
    try {
      const pair = [canonicalPubString(pubKeyA), canonicalPubString(pubKeyB)].sort().join('||');
      const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(pair));
      const bytes = new Uint8Array(digest);
      let digits = '';
      for (let i = 0; i < 30; i += 2) {
        const num = ((bytes[i] << 8) | bytes[i + 1]) % 10000;
        digits += String(num).padStart(4, '0');
      }
      return digits.match(/.{1,4}/g)?.join(' ') || digits;
    } catch (_) {
      return '';
    }
  }

  async function deriveSharedKeyInternal() {
    _sharedAesKey = null;
    _sharedKeyBase64 = null;
    _safetyNumber = '';

    if (!_myPrivateKey || !_myUserId || !_partnerId || !_partnerPublicKeyStr) {
      return false;
    }

    try {
      const partnerJwk = JSON.parse(_partnerPublicKeyStr);
      const partnerPubKey = await window.crypto.subtle.importKey(
        'jwk',
        { kty: partnerJwk.kty, crv: partnerJwk.crv, x: partnerJwk.x, y: partnerJwk.y, ext: true },
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );

      const ecdhBits = await window.crypto.subtle.deriveBits(
        { name: 'ECDH', public: partnerPubKey },
        _myPrivateKey,
        256
      );

      const hkdfKey = await window.crypto.subtle.importKey(
        'raw',
        ecdhBits,
        'HKDF',
        false,
        ['deriveBits']
      );

      const saltStr = [_myUserId.toString(), _partnerId.toString()].sort().join(':');
      const enc = new TextEncoder();
      const aesBits = await window.crypto.subtle.deriveBits(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: enc.encode(saltStr),
          info: enc.encode('private-chat-e2ee-v1'),
        },
        hkdfKey,
        256
      );

      _sharedKeyBase64 = bufToBase64(aesBits);
      _sharedAesKey = await window.crypto.subtle.importKey(
        'raw',
        aesBits,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
      _safetyNumber = await computeSafetyNumber(_myPublicKeyStr, _partnerPublicKeyStr);
      decryptCache.clear();
      return true;
    } catch (err) {
      console.warn('E2EE shared key derivation failed:', err);
      _sharedAesKey = null;
      _sharedKeyBase64 = null;
      return false;
    }
  }

  async function saveLocalKeyPair(userId, publicKeyStr, pkcs8Bytes) {
    await idbSet(`kp_${userId}`, {
      publicKeyStr,
      pkcs8Base64: bufToBase64(pkcs8Bytes),
    });
  }

  async function loadLocalKeyPair(userId, expectedPublicKeyStr) {
    const saved = await idbGet(`kp_${userId}`);
    if (!saved || !saved.pkcs8Base64) return false;
    if (expectedPublicKeyStr && canonicalPubString(saved.publicKeyStr) !== canonicalPubString(expectedPublicKeyStr)) {
      return false;
    }

    try {
      const pkcs8Bytes = base64ToBytes(saved.pkcs8Base64);
      const privKey = await window.crypto.subtle.importKey(
        'pkcs8',
        pkcs8Bytes,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        ['deriveBits']
      );
      _myPrivateKey = privKey;
      _myPublicKeyStr = saved.publicKeyStr || expectedPublicKeyStr;
      return true;
    } catch (_) {
      return false;
    }
  }

  async function initForSession(user, partner) {
    if (!window.crypto || !window.crypto.subtle) {
      return { status: 'unsupported' };
    }
    if (!user || !user._id) {
      return { status: 'no_user' };
    }

    _myUserId = user._id.toString();
    _hasServerKey = Boolean(user.e2eePublicKey && user.e2eeEncryptedPrivateKey);
    if (user.e2eePublicKey) {
      _myPublicKeyStr = user.e2eePublicKey;
    }

    if (partner && partner._id) {
      _partnerId = partner._id.toString();
      if (partner.e2eePublicKey) {
        _partnerPublicKeyStr = partner.e2eePublicKey;
      }
    }

    if (!_hasServerKey) {
      return { status: 'needs_setup' };
    }

    if (!_myPrivateKey) {
      const loaded = await loadLocalKeyPair(_myUserId, user.e2eePublicKey);
      if (!loaded) {
        return { status: 'needs_unlock' };
      }
    }

    const derived = await deriveSharedKeyInternal();
    return {
      status: derived ? 'ready' : 'waiting_partner',
      safetyNumber: _safetyNumber,
    };
  }

  async function setupNewKeys(passphrase, user, partner, authHeadersFn) {
    if (!passphrase || passphrase.length < 4) {
      throw new Error('Passphrase must be at least 4 characters.');
    }
    if (!user || !user._id) throw new Error('User not loaded.');

    _myUserId = user._id.toString();
    if (partner && partner._id) {
      _partnerId = partner._id.toString();
      if (partner.e2eePublicKey) _partnerPublicKeyStr = partner.e2eePublicKey;
    }

    const kp = await window.crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits']
    );

    const pubJwk = await window.crypto.subtle.exportKey('jwk', kp.publicKey);
    const publicKeyStr = JSON.stringify({
      kty: pubJwk.kty,
      crv: pubJwk.crv,
      x: pubJwk.x,
      y: pubJwk.y,
    });

    const pkcs8Buf = await window.crypto.subtle.exportKey('pkcs8', kp.privateKey);
    const salt = window.crypto.getRandomValues(new Uint8Array(16));
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const wrapKey = await derivePassphraseKey(passphrase, salt);
    const wrappedBuf = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      wrapKey,
      pkcs8Buf
    );

    const encryptedPrivateKeyStr = JSON.stringify({
      v: 1,
      salt: bufToBase64(salt),
      iv: bufToBase64(iv),
      ciphertext: bufToBase64(wrappedBuf),
    });

    const headers = typeof authHeadersFn === 'function'
      ? authHeadersFn({ 'Content-Type': 'application/json' })
      : { 'Content-Type': 'application/json' };

    const res = await fetch('/api/auth/e2ee-keys', {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify({
        publicKey: publicKeyStr,
        encryptedPrivateKey: encryptedPrivateKeyStr,
      }),
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || 'Failed to save encryption keys');
    }

    _myPublicKeyStr = publicKeyStr;
    _myPrivateKey = kp.privateKey;
    _hasServerKey = true;

    await saveLocalKeyPair(_myUserId, publicKeyStr, pkcs8Buf);
    const derived = await deriveSharedKeyInternal();
    return {
      status: derived ? 'ready' : 'waiting_partner',
      safetyNumber: _safetyNumber,
    };
  }

  async function unlockExistingKeys(passphrase, user, partner) {
    if (!passphrase) throw new Error('Passphrase is required.');
    if (!user || !user._id || !user.e2eeEncryptedPrivateKey) {
      throw new Error('No encrypted key backup found.');
    }

    let bundle;
    try {
      bundle = JSON.parse(user.e2eeEncryptedPrivateKey);
    } catch (_) {
      throw new Error('Corrupted encryption key backup.');
    }

    const salt = base64ToBytes(bundle.salt);
    const iv = base64ToBytes(bundle.iv);
    const ciphertext = base64ToBytes(bundle.ciphertext);

    let pkcs8Buf;
    try {
      const wrapKey = await derivePassphraseKey(passphrase, salt);
      pkcs8Buf = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv },
        wrapKey,
        ciphertext
      );
    } catch (_) {
      throw new Error('Incorrect encryption passphrase.');
    }

    const privKey = await window.crypto.subtle.importKey(
      'pkcs8',
      pkcs8Buf,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveBits']
    );

    _myUserId = user._id.toString();
    _myPublicKeyStr = user.e2eePublicKey;
    _myPrivateKey = privKey;
    _hasServerKey = true;

    if (partner && partner._id) {
      _partnerId = partner._id.toString();
      if (partner.e2eePublicKey) _partnerPublicKeyStr = partner.e2eePublicKey;
    }

    await saveLocalKeyPair(_myUserId, _myPublicKeyStr, pkcs8Buf);
    const derived = await deriveSharedKeyInternal();
    return {
      status: derived ? 'ready' : 'waiting_partner',
      safetyNumber: _safetyNumber,
    };
  }

  async function updatePartnerPublicKey(partnerId, partnerPublicKeyStr) {
    if (partnerId) _partnerId = partnerId.toString();
    if (partnerPublicKeyStr) _partnerPublicKeyStr = partnerPublicKeyStr;
    const derived = await deriveSharedKeyInternal();
    return {
      ready: derived,
      safetyNumber: _safetyNumber,
    };
  }

  function isEncrypted(value) {
    return typeof value === 'string' && value.startsWith(PREFIX);
  }

  async function encryptText(plainText) {
    if (!plainText || typeof plainText !== 'string') return plainText;
    if (!_sharedAesKey) return plainText;

    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(plainText);
    const ctBuf = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      _sharedAesKey,
      encoded
    );
    return `${PREFIX}${bufToBase64(iv)}:${bufToBase64(ctBuf)}`;
  }

  async function decryptText(value) {
    if (!isEncrypted(value)) {
      return { text: value, status: 'plain' };
    }
    if (decryptCache.has(value)) {
      return { text: decryptCache.get(value), status: 'decrypted' };
    }
    if (!_sharedAesKey) {
      return {
        text: _hasServerKey && !_myPrivateKey
          ? '🔒 Unlock encryption passphrase to read'
          : '🔒 Encrypted message',
        status: 'locked',
      };
    }

    try {
      const rest = value.slice(PREFIX.length);
      const sep = rest.indexOf(':');
      if (sep <= 0) return { text: '🔒 Encrypted message', status: 'error' };
      const iv = base64ToBytes(rest.slice(0, sep));
      const ct = base64ToBytes(rest.slice(sep + 1));

      const plainBuf = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv },
        _sharedAesKey,
        ct
      );
      const decoded = new TextDecoder().decode(plainBuf);
      if (decryptCache.size > 1500) {
        decryptCache.clear();
      }
      decryptCache.set(value, decoded);
      return { text: decoded, status: 'decrypted' };
    } catch (_) {
      return { text: '🔒 Encrypted with another key', status: 'error' };
    }
  }

  async function decryptMessageObject(msg) {
    if (!msg) return msg;
    if (msg.type === 'text') {
      const sourceText = msg._rawEncryptedText || msg.text;
      if (isEncrypted(sourceText)) {
        msg._rawEncryptedText = sourceText;
        const res = await decryptText(sourceText);
        msg.text = res.text;
        msg._e2eeStatus = res.status;
      }
    }
    if (msg.replyTo && !msg.replyTo.deletedForEveryone) {
      const replyRaw = msg.replyTo._rawEncryptedText || msg.replyTo.text;
      if (isEncrypted(replyRaw)) {
        msg.replyTo._rawEncryptedText = replyRaw;
        const res = await decryptText(replyRaw);
        msg.replyTo.text = res.text;
      }
    }
    return msg;
  }

  async function decryptMessageList(list) {
    if (!Array.isArray(list) || list.length === 0) return list;
    await Promise.all(list.map((m) => decryptMessageObject(m)));
    return list;
  }

  async function clearLocalKeys() {
    _myUserId = null;
    _myPublicKeyStr = null;
    _myPrivateKey = null;
    _partnerId = null;
    _partnerPublicKeyStr = null;
    _sharedAesKey = null;
    _sharedKeyBase64 = null;
    _safetyNumber = '';
    _hasServerKey = false;
    decryptCache.clear();
    await idbClear();
  }

  window.E2EE = {
    isEncrypted,
    initForSession,
    setupNewKeys,
    unlockExistingKeys,
    updatePartnerPublicKey,
    encryptText,
    decryptText,
    decryptMessageObject,
    decryptMessageList,
    clearLocalKeys,
    exportSharedKeyBase64: () => _sharedKeyBase64 || '',
    getSafetyNumber: () => _safetyNumber || '',
    isReady: () => Boolean(_sharedAesKey),
    getStatus: () => ({
      hasLocalKey: Boolean(_myPrivateKey),
      hasServerKey: _hasServerKey,
      hasPartnerKey: Boolean(_partnerPublicKeyStr),
      isReady: Boolean(_sharedAesKey),
      safetyNumber: _safetyNumber || '',
    }),
  };
})();
