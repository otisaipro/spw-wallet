// Storage layer.
//   chrome.storage.local   — encrypted vault, persisted across browser restarts
//   chrome.storage.session — decrypted *signing material* for every wallet
//                            (spendHex/viewHex/address) — never the mnemonics.
//                            Cleared on browser close.
//
// v2 schema (multi-wallet):
//   Encrypted payload = {
//     version: 2,
//     activeId,
//     wallets: [{ id, name, address, spendHex, viewHex, mnemonic, createdAt }]
//   }
//
// v1 (single-wallet) payloads from extension <=1.0.0 are auto-migrated on
// first unlock by wrapping them as wallets[0] under the name "Wallet 1".
//
// Locked state = no decrypted material in session.
// Unlock       = decrypt vault, drop mnemonics, cache signing material.
// Reveal phrase / add wallet / remove wallet = require password re-entry; the
//                                              mnemonic and the master password
//                                              never live outside that synchronous
//                                              call's stack.
// Auto-lock    = expiry timestamp; popup checks on open and periodically.

import { encryptVault, decryptVault } from './crypto.js';

const VAULT_KEY = 'vault';
const SETTINGS_KEY = 'settings';
const SESSION_KEY = 'sess';
const IDLE_MS = 15 * 60 * 1000; // 15 minutes — common browser-wallet default

const DEFAULT_SETTINGS = {
  rpcUrl: 'https://spw.network/api',
  idleMs: IDLE_MS,
};

// ── chrome.storage helpers ──────────────────────────────────────────
function localGet(key) {
  return new Promise(r => chrome.storage.local.get(key, o => r(o[key])));
}
function localSet(obj) {
  return new Promise(r => chrome.storage.local.set(obj, r));
}
function localRemove(keys) {
  return new Promise(r => chrome.storage.local.remove(keys, r));
}
function sessGet(key) {
  return new Promise(r => chrome.storage.session.get(key, o => r(o[key])));
}
function sessSet(obj) {
  return new Promise(r => chrome.storage.session.set(obj, r));
}
function sessClear() {
  return new Promise(r => chrome.storage.session.clear(r));
}

// ── In-memory caches (popup-lifetime only) ──────────────────────────
// The Chrome popup is a single JS context; module-level state dies on close,
// so caching here cannot leak across popup instances.
let _wallets = null;            // null when locked; [{id, name, address, spendHex, viewHex}] when unlocked
let _activeId = null;           // id of currently selected wallet
let _expiry = 0;
let _sessionChecked = false;    // have we read from storage at least once?
let _settingsCache = null;

function newWalletId() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return 'w_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function stripMnemonic({ mnemonic, ...rest }) { return rest; }

function isLegacyPayload(p) {
  return p && typeof p === 'object' && !('version' in p) && typeof p.spendHex === 'string';
}

// Wrap a legacy v1 payload into the v2 shape. Pure — caller writes back.
function migrateLegacy(payload) {
  const id = newWalletId();
  return {
    version: 2,
    activeId: id,
    wallets: [{
      id,
      name: 'Wallet 1',
      address: payload.address,
      spendHex: payload.spendHex,
      viewHex: payload.viewHex,
      mnemonic: payload.mnemonic || '',
      createdAt: Date.now(),
    }],
  };
}

// ── Vault (locked, on disk) ─────────────────────────────────────────
export async function hasVault() {
  return !!(await localGet(VAULT_KEY));
}

// First-run: create the vault with a single wallet. `payload` is what
// keysToAccount() returns: {address, spendHex, viewHex, mnemonic}.
export async function createVault(payload, password) {
  const id = newWalletId();
  const vaultPayload = {
    version: 2,
    activeId: id,
    wallets: [{
      id,
      name: 'Wallet 1',
      address: payload.address,
      spendHex: payload.spendHex,
      viewHex: payload.viewHex,
      mnemonic: payload.mnemonic || '',
      createdAt: Date.now(),
    }],
  };
  const blob = await encryptVault(vaultPayload, password);
  await localSet({ [VAULT_KEY]: blob });
}

export async function destroyVault() {
  await localRemove([VAULT_KEY, 'activeWalletId']);
  _wallets = null;
  _activeId = null;
  _expiry = 0;
  _sessionChecked = true;
  await sessClear();
}

// Decrypt + (on first contact) migrate, returning the v2 payload.
// Used internally by unlock / addWallet / removeWallet / etc.
async function decryptAndMigrate(password) {
  const blob = await localGet(VAULT_KEY);
  if (!blob) throw new Error('No wallet found');
  const raw = await decryptVault(blob, password);
  if (isLegacyPayload(raw)) {
    const migrated = migrateLegacy(raw);
    const next = await encryptVault(migrated, password);
    await localSet({ [VAULT_KEY]: next });
    return migrated;
  }
  return raw;
}

// ── Session (unlocked, in memory) ───────────────────────────────────
function persistSession() {
  if (!_wallets) return Promise.resolve();
  return sessSet({
    [SESSION_KEY]: {
      version: 2,
      activeId: _activeId,
      wallets: _wallets,
      expiry: _expiry,
    },
  });
}

export async function unlock(password) {
  const payload = await decryptAndMigrate(password);
  const settings = await getSettings();
  _wallets = payload.wallets.map(stripMnemonic);
  // Prefer the plaintext pointer written by switchWallet (it tracks the user's
  // most recent selection without needing the password), falling back to the
  // activeId baked into the encrypted payload, then the first wallet.
  const ptr = await localGet('activeWalletId');
  _activeId =
    (ptr && _wallets.some(w => w.id === ptr)) ? ptr :
    (payload.activeId && _wallets.some(w => w.id === payload.activeId))
      ? payload.activeId
      : _wallets[0].id;
  _expiry = Date.now() + settings.idleMs;
  _sessionChecked = true;
  await persistSession();
  return getSessionSync();
}

// Decrypt on demand to retrieve the mnemonic for a specific wallet.
// Resolves to the mnemonic string. Caller is expected to display it briefly
// then drop the reference.
export async function revealMnemonicForWallet(walletId, password) {
  const payload = await decryptAndMigrate(password);
  const w = payload.wallets.find(x => x.id === walletId);
  if (!w) throw new Error('Wallet not found');
  if (!w.mnemonic) throw new Error('This wallet has no recoverable mnemonic');
  return w.mnemonic;
}

// Synchronous: returns the active-wallet projection if unlocked and not expired.
// Shape is intentionally backwards-compatible with v1 callers:
//   { address, spendHex, viewHex, expiry }
export function getSessionSync() {
  if (!_wallets || !_activeId) return null;
  if (Date.now() > _expiry) {
    _wallets = null;
    _activeId = null;
    _expiry = 0;
    sessClear();
    return null;
  }
  const w = _wallets.find(x => x.id === _activeId);
  if (!w) return null;
  return { address: w.address, spendHex: w.spendHex, viewHex: w.viewHex, expiry: _expiry };
}

export async function getSession() {
  if (_sessionChecked) return getSessionSync();
  const s = await sessGet(SESSION_KEY);
  _sessionChecked = true;
  if (!s || s.version !== 2 || !Array.isArray(s.wallets)) {
    // Either no session, or an old-format session left over from <=1.0.0.
    // Clear so the user re-unlocks and the migrated vault populates session
    // with the v2 shape.
    if (s) await sessClear();
    _wallets = null; _activeId = null; _expiry = 0;
    return null;
  }
  if (Date.now() > s.expiry) {
    _wallets = null; _activeId = null; _expiry = 0;
    await sessClear();
    return null;
  }
  _wallets = s.wallets;
  _activeId = s.activeId;
  _expiry = s.expiry;
  return getSessionSync();
}

// Fire-and-forget: caller does not need to await.
export function touchSession() {
  if (!_wallets) return;
  const idle = (_settingsCache && _settingsCache.idleMs) || IDLE_MS;
  _expiry = Date.now() + idle;
  persistSession();
}

export async function lock() {
  _wallets = null;
  _activeId = null;
  _expiry = 0;
  _sessionChecked = true;
  await sessClear();
}

// ── Multi-wallet API ────────────────────────────────────────────────
// Returns the list of unlocked wallets in display order. [] when locked.
export function listWallets() {
  if (!_wallets) return [];
  return _wallets.map(w => ({ id: w.id, name: w.name, address: w.address }));
}

export function getActiveWalletId() { return _activeId; }

// Switch the active wallet. Caller is responsible for invalidating any
// address-keyed UI caches and re-rendering. Returns the new active session
// projection (same shape as getSessionSync).
export async function switchWallet(id) {
  if (!_wallets) throw new Error('Locked');
  const w = _wallets.find(x => x.id === id);
  if (!w) throw new Error('Wallet not found');
  _activeId = id;
  await persistSession();
  // Also persist activeId into the encrypted vault so the next unlock keeps
  // the same selection. We don't need the password here — re-encryption is
  // deferred until the next add/remove/changePassword. Instead we just write
  // a small plaintext pointer alongside.
  await localSet({ activeWalletId: id });
  return getSessionSync();
}

// Add a new wallet. `account` is what keysToAccount() returns. Requires the
// master password to re-encrypt the vault.
export async function addWallet(account, name, password) {
  const payload = await decryptAndMigrate(password);
  const trimmed = (name || '').trim() || `Wallet ${payload.wallets.length + 1}`;
  if (payload.wallets.some(w => w.address === account.address)) {
    throw new Error('A wallet with this address already exists');
  }
  const id = newWalletId();
  payload.wallets.push({
    id,
    name: trimmed,
    address: account.address,
    spendHex: account.spendHex,
    viewHex: account.viewHex,
    mnemonic: account.mnemonic || '',
    createdAt: Date.now(),
  });
  payload.activeId = id;
  const blob = await encryptVault(payload, password);
  await localSet({ [VAULT_KEY]: blob, activeWalletId: id });
  _wallets = payload.wallets.map(stripMnemonic);
  _activeId = id;
  const settings = await getSettings();
  _expiry = Date.now() + settings.idleMs;
  await persistSession();
  return { id, address: account.address, name: trimmed };
}

// Remove a wallet by id. Requires master password. Refuses to remove the
// last wallet — caller should use destroyVault() for a full reset.
export async function removeWallet(id, password) {
  const payload = await decryptAndMigrate(password);
  if (payload.wallets.length <= 1) {
    throw new Error('Cannot remove the only wallet. Use "Erase all wallets" instead.');
  }
  const idx = payload.wallets.findIndex(w => w.id === id);
  if (idx < 0) throw new Error('Wallet not found');
  payload.wallets.splice(idx, 1);
  if (payload.activeId === id) payload.activeId = payload.wallets[0].id;
  const blob = await encryptVault(payload, password);
  await localSet({ [VAULT_KEY]: blob, activeWalletId: payload.activeId });
  _wallets = payload.wallets.map(stripMnemonic);
  _activeId = payload.activeId;
  await persistSession();
}

// Rename a wallet. Requires master password (vault is the source of truth).
export async function renameWallet(id, newName, password) {
  const trimmed = (newName || '').trim();
  if (!trimmed) throw new Error('Name cannot be empty');
  const payload = await decryptAndMigrate(password);
  const w = payload.wallets.find(x => x.id === id);
  if (!w) throw new Error('Wallet not found');
  w.name = trimmed;
  const blob = await encryptVault(payload, password);
  await localSet({ [VAULT_KEY]: blob });
  const cached = _wallets && _wallets.find(x => x.id === id);
  if (cached) cached.name = trimmed;
  await persistSession();
}

// ── Settings (plaintext, on disk) ───────────────────────────────────
export function getSettingsSync() {
  return _settingsCache || DEFAULT_SETTINGS;
}

export async function getSettings() {
  if (_settingsCache) return _settingsCache;
  const s = await localGet(SETTINGS_KEY);
  _settingsCache = { ...DEFAULT_SETTINGS, ...(s || {}) };
  return _settingsCache;
}

export async function setSettings(patch) {
  const cur = await getSettings();
  const next = { ...cur, ...patch };
  _settingsCache = next;
  await localSet({ [SETTINGS_KEY]: next });
  return next;
}

// ── Password verification (used by sensitive ops like reveal mnemonic) ──
export async function verifyPassword(password) {
  const blob = await localGet(VAULT_KEY);
  if (!blob) throw new Error('No wallet found');
  try {
    await decryptVault(blob, password);
    return true;
  } catch {
    return false;
  }
}

// ── Re-encrypt with new password ────────────────────────────────────
export async function changePassword(oldPwd, newPwd) {
  const payload = await decryptAndMigrate(oldPwd);
  const next = await encryptVault(payload, newPwd);
  await localSet({ [VAULT_KEY]: next });
}
