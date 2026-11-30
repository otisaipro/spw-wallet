// Add-wallet flow used post-unlock. Same create / import sub-flows as
// onboarding, but with two differences:
//   1. No password setup — the master password is already set; the user is
//      prompted for it at the final step to re-encrypt the vault.
//   2. Asks for a wallet name, defaulting to "Wallet N+1".

import { generateMnemonic, validateMnemonic, mnemonicToKeys, keysToAccount, bip39Wordlist } from '../lib/spw.js';
import { addWallet, listWallets } from '../lib/vault.js';
import { prefetchAll, invalidate } from '../lib/chainCache.js';
import { el, clear, toast, copySensitive, passwordPrompt } from '../lib/ui.js';

export function renderAddWallet(container, router) {
  function go(view) { clear(container); view(); }

  function defaultName() { return `Wallet ${listWallets().length + 1}`; }

  // ── Entry: create or import ──
  function chooser() {
    container.appendChild(el('div', { class: 'screen' }, [
      el('h2', {}, ['Add a wallet']),
      el('p', {}, ['Generate a brand-new wallet, or restore one you already have using its recovery phrase. Each wallet keeps its own keys; they all share your existing password.']),
      el('button', { class: 'btn', onclick: () => go(createIntro) }, ['Create a new wallet']),
      el('div', { style: 'height:10px' }),
      el('button', { class: 'btn btn-secondary', onclick: () => go(importIntro) }, ['Import existing wallet']),
      el('div', { style: 'height:10px' }),
      el('button', { class: 'btn btn-secondary', onclick: () => router.go('home') }, ['Cancel']),
    ]));
  }

  // ── Create flow ──
  let pendingMnemonic = null;
  let pendingAccount = null;
  let pendingName = '';

  function createIntro() {
    pendingMnemonic = generateMnemonic(bip39Wordlist, 128);
    const grid = el('div', { class: 'mnemonic-grid' },
      pendingMnemonic.split(' ').map((w, i) =>
        el('div', { class: 'word' }, [
          el('span', { class: 'num' }, [String(i + 1)]),
          document.createTextNode(w),
        ])
      ));
    container.appendChild(el('div', { class: 'screen' }, [
      el('h2', {}, ['Save your recovery phrase']),
      el('p', {}, ['These 12 words are the only way to restore this wallet. Anyone with them can access its funds. Write them down and store them somewhere safe.']),
      grid,
      el('div', { class: 'warn-card' }, ['⚠ Never share this phrase. SPW staff will never ask for it. Clipboard auto-clears 60 s after copying.']),
      el('button', {
        class: 'btn btn-secondary',
        style: 'margin-bottom:10px',
        onclick: () => copySensitive(pendingMnemonic, 60_000),
      }, ['Copy phrase (auto-clears in 60s)']),
      el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn btn-secondary', onclick: () => go(chooser) }, ['Back']),
        el('button', { class: 'btn', onclick: () => go(confirmMnemonic) }, ['I saved it']),
      ]),
    ]));
  }

  function confirmMnemonic() {
    const words = pendingMnemonic.split(' ');
    const positions = pickThreeUniqueIndices(words.length);
    const challenges = positions.map(idx => ({
      idx,
      correct: words[idx],
      options: shuffle([
        words[idx],
        randomDifferentWord(bip39Wordlist, words[idx]),
        randomDifferentWord(bip39Wordlist, words[idx]),
      ]),
      picked: null,
    }));

    function render() {
      container.replaceChildren();
      container.appendChild(el('div', { class: 'screen' }, [
        el('h2', {}, ['Confirm your phrase']),
        el('p', {}, ['Click the correct word for each position. This proves you actually wrote the phrase down — copy-paste won\'t help here.']),
        ...challenges.map((c) => el('div', { class: 'field' }, [
          el('label', {}, [`Word #${c.idx + 1}`]),
          el('div', { style: 'display:grid;grid-template-columns:repeat(3,1fr);gap:8px' },
            c.options.map(opt => el('button', {
              class: 'btn ' + (c.picked === opt ? '' : 'btn-secondary'),
              style: 'padding:10px 8px;font-size:.84rem;font-weight:600',
              onclick: () => { c.picked = opt; render(); },
            }, [opt]))
          ),
        ])),
        el('div', { class: 'btn-row', style: 'margin-top:6px' }, [
          el('button', { class: 'btn btn-secondary', onclick: () => go(createIntro) }, ['Back']),
          el('button', {
            class: 'btn',
            disabled: challenges.every(c => c.picked) ? false : 'true',
            onclick: async () => {
              const allRight = challenges.every(c => c.picked === c.correct);
              if (!allRight) {
                toast('At least one word is wrong. Check your phrase and try again.');
                challenges.forEach(c => c.picked = null);
                render();
                return;
              }
              await deriveAndNameWallet(pendingMnemonic);
            },
          }, ['Continue']),
        ]),
      ]));
    }
    render();
  }

  function pickThreeUniqueIndices(n) {
    const set = new Set();
    while (set.size < 3) set.add(Math.floor(Math.random() * n));
    return [...set].sort((a, b) => a - b);
  }
  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  function randomDifferentWord(list, exclude) {
    while (true) {
      const w = list[Math.floor(Math.random() * list.length)];
      if (w !== exclude) return w;
    }
  }

  // ── Import flow ──
  function importIntro() {
    const inp = el('textarea', { placeholder: '12 or 24 words separated by spaces' });
    const errEl = el('div', { class: 'error hidden' });
    container.appendChild(el('div', { class: 'screen' }, [
      el('h2', {}, ['Import wallet']),
      el('p', {}, ['Enter the recovery phrase for the wallet you want to add. It must be BIP-39 (same wordlist used by most SPW-compatible tools).']),
      el('div', { class: 'field' }, [inp]),
      errEl,
      el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn btn-secondary', onclick: () => go(chooser) }, ['Back']),
        el('button', {
          class: 'btn',
          onclick: async () => {
            const phrase = inp.value.trim().toLowerCase().replace(/\s+/g, ' ');
            if (!validateMnemonic(phrase, bip39Wordlist)) {
              errEl.textContent = 'Phrase is not valid BIP-39. Check spelling and word count (12 or 24).';
              errEl.classList.remove('hidden');
              return;
            }
            await deriveAndNameWallet(phrase);
          }
        }, ['Continue']),
      ]),
    ]));
  }

  async function deriveAndNameWallet(phrase) {
    container.appendChild(
      el('div', { class: 'screen', style: 'text-align:center;padding-top:60px' },
        [el('div', { class: 'spinner', style: 'transform:scale(2)' }), el('p', { style: 'margin-top:24px' }, ['Deriving keys…'])])
    );
    try {
      const { spendKey, viewKey } = await mnemonicToKeys(phrase);
      pendingAccount = keysToAccount(spendKey, viewKey, phrase);
    } catch (e) {
      go(chooser);
      toast('Key derivation failed: ' + e.message);
      return;
    }
    go(nameWallet);
  }

  function nameWallet() {
    const nameInp = el('input', { type: 'text', placeholder: defaultName(), maxlength: '40' });
    const errEl = el('div', { class: 'error hidden' });
    container.appendChild(el('div', { class: 'screen' }, [
      el('h2', {}, ['Name this wallet']),
      el('p', {}, ['Pick a label so you can tell your wallets apart in the switcher.']),
      el('div', { class: 'field' }, [el('label', {}, ['Name']), nameInp]),
      errEl,
      el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn btn-secondary', onclick: () => go(chooser) }, ['Back']),
        el('button', {
          class: 'btn',
          onclick: async () => {
            pendingName = (nameInp.value || '').trim() || defaultName();
            const password = await passwordPrompt({
              title: 'Confirm with password',
              body: 'Enter your password so we can re-encrypt the vault with the new wallet inside.',
              confirmText: 'Add wallet',
            });
            if (password == null) return;
            try {
              await addWallet(pendingAccount, pendingName, password);
              prefetchAll(pendingAccount.address);
              invalidate();
              toast(`Added ${pendingName}`);
              router.reload();
            } catch (e) {
              const msg = e && e.message ? e.message : String(e);
              errEl.textContent = msg.includes('Wrong password')
                ? 'Wrong password'
                : 'Failed: ' + msg;
              errEl.classList.remove('hidden');
            }
          },
        }, ['Continue']),
      ]),
    ]));
    setTimeout(() => nameInp.focus(), 30);
  }

  go(chooser);
}
