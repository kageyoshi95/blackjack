/*
 * Şifre ve oturum yardımcıları.
 *  - Şifreler düz metin saklanmaz: scrypt ile tuzlanıp hash'lenir.
 *  - Oturum anahtarı (token) rastgele üretilir; veritabanında sadece SHA-256 özeti tutulur,
 *    yani veritabanı sızsa bile çalınan kayıtla oturum açılamaz.
 */
'use strict';

const crypto = require('node:crypto');
const { promisify } = require('node:util');

const scrypt = promisify(crypto.scrypt);
const KEY_LEN = 64;

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, KEY_LEN);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

async function verifyPassword(password, saltHex, hashHex) {
  const hash = await scrypt(password, Buffer.from(saltHex, 'hex'), KEY_LEN);
  const expected = Buffer.from(hashHex, 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}

// Olmayan kullanıcı için de aynı süreyi harcamak adına (kullanıcı adı tahminini zorlaştırır)
const DUMMY = { salt: crypto.randomBytes(16).toString('hex'), hash: crypto.randomBytes(KEY_LEN).toString('hex') };
async function fakeVerify(password) {
  await verifyPassword(password, DUMMY.salt, DUMMY.hash);
  return false;
}

function newToken() {
  return crypto.randomBytes(32).toString('hex');
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    try {
      out[key] = decodeURIComponent(part.slice(i + 1).trim());
    } catch (e) {
      /* bozuk çerez, yoksay */
    }
  }
  return out;
}

const USERNAME_RE = /^[A-Za-z0-9ğüşıöçĞÜŞİÖÇ_.-]{3,16}$/;

function validateUsername(name) {
  if (typeof name !== 'string' || !USERNAME_RE.test(name)) {
    return 'Kullanıcı adı 3-16 karakter olmalı; sadece harf, rakam, _ . - kullanabilirsin.';
  }
  return null;
}

function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 6 || pw.length > 72) {
    return 'Şifre 6-72 karakter olmalı.';
  }
  return null;
}

module.exports = {
  hashPassword,
  verifyPassword,
  fakeVerify,
  newToken,
  sha256,
  parseCookies,
  validateUsername,
  validatePassword,
};
