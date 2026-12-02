import { listWallets as listNovaWallets } from '../analytics/novaWallet.js';
import { listAppWalletRows } from './appWallet.js';
import { WALLET_APPS } from './registry.js';

/**
 * Wallets of the AI apps in one list, each row tagged with its `app`. A company with several apps appears once per app,
 * because each app is paid for from its own balance.
 * @param {string} [app] limit to one app; empty = all
 */
export async function listAllWallets(app = '') {
  const [nova, ...others] = await Promise.all([
    app && app !== 'nova' ? [] : listNovaWallets(),
    ...WALLET_APPS.map((key) => (app && app !== key ? [] : listAppWalletRows(key))),
  ]);
  return [...nova.map((w) => ({ app: 'nova', ...w })), ...others.flat()];
}
