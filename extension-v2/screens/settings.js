// Settings: per-wallet management (reveal phrase, rename, remove), change
// password, lock, and full reset.
// (Custom node URL was removed in v1.0 — host_permissions is fixed to
// spw.network so a runtime-changeable URL was misleading.)

import {
  lock, destroyVault, changePassword,
  listWallets, getActiveWalletId,
  revealMnemonicForWallet, renameWallet, removeWallet,
} from '../lib/vault.js';
import { el, clear, toast, copySensitive, confirmModal, passwordPrompt } from '../lib/ui.js';
import { invalidate } from '../lib/chainCache.js';

export function renderSettings(container, router) {
  clear(container);

  function row(label, onclick, opts = {}) {
    return el('div', {
      class: 'setting-row' + (opts.danger ? ' danger' : ''),
      onclick,
    }, [
      el('div', { class: 'label' }, [label]),
      el('div', { class: 'arrow' }, ['›']),
    ]);
  }

  const wallets = listWallets();
  const activeId = getActiveWalletId();

  container.appendChild(el('div', {}, [
    el('div', { style: 'padding:14px 14px 8px' }, [
      el('h2', { style: 'font-size:1rem' }, ['Settings']),
    ]),

    el('div', { class: 'section-label' }, ['WALLETS']),
    ...wallets.map(w => el('div', {
      class: 'wallet-item' + (w.id === activeId ? ' active' : ''),
      onclick: () => walletDetailFlow(container, router, w.id),
    }, [
      el('div', { class: 'wallet-item-main' }, [
        el('div', { class: 'wallet-item-name' }, [
          w.name,
          w.id === activeId ? el('span', { class: 'badge' }, ['ACTIVE']) : document.createTextNode(''),
        ]),
        el('div', { class: 'wallet-item-addr' }, [shortMid(w.address)]),
      ]),
      el('div', { class: 'arrow' }, ['›']),
    ])),
    el('button', {
      class: 'wallet-add-btn',
      onclick: () => router.go('addWallet'),
    }, [
      el('svg', { viewBox: '0 0 24 24', html: '<path d="M12 5v14"/><path d="M5 12h14"/>' }),
      el('span', {}, ['Add wallet']),
    ]),

    el('div', { class: 'section-label' }, ['SECURITY']),
    row('Change password', () => changePasswordView(container, router)),
    row('Lock wallet', async () => {
      await lock();
      invalidate();
      toast('Locked');
      router.reload();
    }),
    row('Erase all wallets (delete from this device)', () => resetAllFlow(router), { danger: true }),

    el('div', { style: 'padding:18px 14px;color:var(--muted);font-size:.72rem;line-height:1.6' }, [
      'Node: ',
      el('span', { style: 'font-family:ui-monospace,monospace;color:var(--text)' }, ['spw.network/api']),
      el('br'),
      'Idle lock: 15 min',
      el('br'),
      el('br'),
      el('a', { href: 'https://spw.network', target: '_blank', rel: 'noopener' }, ['spw.network']),
      ' · ',
      el('a', { href: 'https://spw.network/privacy', target: '_blank', rel: 'noopener' }, ['Privacy']),
    ]),
  ]));
}

function shortMid(s, n = 8) {
  if (!s) return '';
  return s.length <= n * 2 + 1 ? s : `${s.slice(0, n)}…${s.slice(-n)}`;
}

// ── Per-wallet detail screen ────────────────────────────────────────
function walletDetailFlow(container, router, walletId) {
  clear(container);
  const wallets = listWallets();
  const w = wallets.find(x => x.id === walletId);
  if (!w) { router.go('settings'); return; }
  const isOnly = wallets.length === 1;

  function row(label, onclick, opts = {}) {
    return el('div', {
      class: 'setting-row' + (opts.danger ? ' danger' : '') + (opts.disabled ? ' disabled' : ''),
      onclick: opts.disabled ? null : onclick,
    }, [
      el('div', { class: 'label' }, [label]),
      el('div', { class: 'arrow' }, ['›']),
    ]);
  }

  container.appendChild(el('div', {}, [
    el('div', { class: 'screen', style: 'padding-bottom:0' }, [
      el('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:8px' }, [
        el('button', { class: 'back-btn', onclick: () => router.go('settings') }, ['‹']),
        el('h2', { style: 'margin:0' }, [w.name]),
      ]),
      el('div', { style: 'font-family:ui-monospace,monospace;font-size:.72rem;color:var(--muted);' +
                          'word-break:break-all;padding:8px 12px;background:var(--bg3);border:1px solid var(--border);' +
                          'border-radius:10px;margin-bottom:6px' }, [w.address]),
    ]),
    row('Rename', () => renameFlow(container, router, w)),
    row('Show recovery phrase', () => revealPhraseFlow(container, router, w)),
    row(
      isOnly ? 'Remove (only wallet — use Erase all)' : 'Remove wallet',
      () => removeFlow(container, router, w),
      { danger: true, disabled: isOnly },
    ),
  ]));
}

async function renameFlow(container, router, w) {
  clear(container);
  const inp = el('input', { type: 'text', value: w.name, maxlength: '40' });
  const errEl = el('div', { class: 'error hidden' });
  container.appendChild(el('div', { class: 'screen' }, [
    el('h2', {}, ['Rename wallet']),
    el('div', { class: 'field' }, [el('label', {}, ['Name']), inp]),
    errEl,
    el('div', { class: 'btn-row' }, [
      el('button', { class: 'btn btn-secondary', onclick: () => router.go('settings') }, ['Cancel']),
      el('button', {
        class: 'btn',
        onclick: async () => {
          const newName = (inp.value || '').trim();
          if (!newName) {
            errEl.textContent = 'Name cannot be empty';
            errEl.classList.remove('hidden');
            return;
          }
          if (newName === w.name) { router.go('settings'); return; }
          const password = await passwordPrompt({
            title: 'Confirm with password',
            body: 'Enter your password to re-encrypt the vault with the new name.',
            confirmText: 'Save',
          });
          if (password == null) return;
          try {
            await renameWallet(w.id, newName, password);
            toast('Renamed');
            router.go('settings');
          } catch (e) {
            const msg = e && e.message ? e.message : String(e);
            errEl.textContent = msg.includes('Wrong password') ? 'Wrong password' : 'Failed: ' + msg;
            errEl.classList.remove('hidden');
          }
        },
      }, ['Save']),
    ]),
  ]));
  setTimeout(() => inp.focus(), 30);
}

async function revealPhraseFlow(container, router, w) {
  const password = await passwordPrompt({
    title: 'Show recovery phrase',
    body: `Enter your password to display the recovery phrase for "${w.name}". Anyone with this phrase can take its funds — keep it private.`,
    confirmText: 'Reveal',
  });
  if (password == null) return;
  let mnemonic;
  try {
    mnemonic = await revealMnemonicForWallet(w.id, password);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    toast(msg.includes('Wrong password') ? 'Wrong password' : msg);
    return;
  }
  showPhrase(container, router, w, mnemonic);
}

function showPhrase(container, router, w, mnemonic) {
  clear(container);
  const grid = el('div', { class: 'mnemonic-grid' },
    mnemonic.split(' ').map((word, i) =>
      el('div', { class: 'word' }, [
        el('span', { class: 'num' }, [String(i + 1)]),
        document.createTextNode(word),
      ])
    ));
  container.appendChild(el('div', { class: 'screen' }, [
    el('h2', {}, [`Recovery phrase — ${w.name}`]),
    el('p', {}, ['Write these words down and store them safely. Do not share them.']),
    grid,
    el('div', { class: 'warn-card' }, [
      'Anyone with this phrase can drain this wallet. The clipboard auto-clears 60 seconds after copying.',
    ]),
    el('button', {
      class: 'btn btn-secondary',
      onclick: () => copySensitive(mnemonic, 60_000),
    }, ['Copy phrase (auto-clears in 60s)']),
    el('div', { style: 'height:8px' }),
    el('button', { class: 'btn', onclick: () => router.go('settings') }, ['Done']),
  ]));
}

async function removeFlow(container, router, w) {
  const ok = await confirmModal({
    title: `Remove "${w.name}"?`,
    body: 'This deletes the wallet from this device. Your funds are NOT deleted on the chain — but to access them again you will need its 12-word recovery phrase.',
    confirmText: 'Remove wallet',
    danger: true,
    requireTyping: 'REMOVE',
  });
  if (!ok) return;
  const password = await passwordPrompt({
    title: 'Confirm with password',
    body: 'Enter your password to re-encrypt the vault without this wallet.',
    confirmText: 'Remove',
  });
  if (password == null) return;
  try {
    await removeWallet(w.id, password);
    invalidate(w.address);
    toast(`Removed ${w.name}`);
    router.reload();
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    toast(msg.includes('Wrong password') ? 'Wrong password' : msg);
  }
}

function changePasswordView(container, router) {
  clear(container);
  const cur = el('input', { type: 'password', placeholder: 'Current password' });
  const nw1 = el('input', { type: 'password', placeholder: 'New password' });
  const nw2 = el('input', { type: 'password', placeholder: 'Confirm new password' });
  const errEl = el('div', { class: 'error hidden' });
  container.appendChild(el('div', { class: 'screen' }, [
    el('h2', {}, ['Change password']),
    el('div', { class: 'field' }, [el('label', {}, ['Current']), cur]),
    el('div', { class: 'field' }, [el('label', {}, ['New']), nw1]),
    el('div', { class: 'field' }, [el('label', {}, ['Confirm new']), nw2]),
    errEl,
    el('div', { class: 'btn-row' }, [
      el('button', { class: 'btn btn-secondary', onclick: () => router.go('settings') }, ['Cancel']),
      el('button', {
        class: 'btn',
        onclick: async () => {
          if (nw1.value.length < 8) {
            errEl.textContent = 'New password must be at least 8 chars';
            errEl.classList.remove('hidden'); return;
          }
          if (nw1.value !== nw2.value) {
            errEl.textContent = "Passwords don't match";
            errEl.classList.remove('hidden'); return;
          }
          try {
            await changePassword(cur.value, nw1.value);
            cur.value = ''; nw1.value = ''; nw2.value = '';
            toast('Password changed');
            router.go('settings');
          } catch (e) {
            errEl.textContent = 'Failed: ' + e.message;
            errEl.classList.remove('hidden');
          }
        },
      }, ['Change']),
    ]),
  ]));
}

async function resetAllFlow(router) {
  const ok = await confirmModal({
    title: 'Erase all wallets?',
    body: 'This will erase every wallet from this device. Your funds are NOT deleted on the chain — but to access them again you will need each wallet\'s 12-word recovery phrase. Do you have them all saved?',
    confirmText: 'Erase all',
    danger: true,
    requireTyping: 'RESET',
  });
  if (!ok) return;
  await destroyVault();
  invalidate();
  toast('All wallets wiped');
  router.reload();
}
