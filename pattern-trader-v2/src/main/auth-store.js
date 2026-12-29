'use strict';

const fs = require('fs');
const path = require('path');
const { safeStorage } = require('electron');

/** Хранит сессию Pocket Option зашифрованной средствами Windows (DPAPI через Electron safeStorage). */
class AuthStore {
  constructor(dir) {
    this.file = path.join(dir, 'auth.bin');
  }

  load() {
    try {
      if (!fs.existsSync(this.file) || !safeStorage.isEncryptionAvailable()) return null;
      return JSON.parse(safeStorage.decryptString(fs.readFileSync(this.file)));
    } catch {
      return null;
    }
  }

  save(auth) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Шифрование Windows недоступно — сессия не сохранена');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, safeStorage.encryptString(JSON.stringify(auth)));
  }

  clear() {
    try { fs.unlinkSync(this.file); } catch {}
  }
}

module.exports = { AuthStore };
