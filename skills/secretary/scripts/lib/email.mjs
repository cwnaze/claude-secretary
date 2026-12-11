// Email backends that `sec email` talks to directly (as opposed to `connector`, where
// Claude uses an email MCP tool and the guard hook gates sends). Each backend gives a
// client with send(payload) / listReceived(opts) / getReceived(id), plus a status that
// never includes a secret. To add a provider, add an entry here and its option to
// validateSettings() and the wizard.

import { createResend, resendKey, redactKey } from './resend.mjs';

export const API_BACKENDS = {
  resend: {
    from: (s) => s.resend_from,
    status: (cfg) => {
      const { key, source } = resendKey(cfg.pointer);
      return { from: cfg.settings.resend_from || '', key: key ? redactKey(key) : '', key_source: source };
    },
    client: (cfg, opts = {}) => createResend({ key: resendKey(cfg.pointer).key, ...opts }),
    key: (cfg) => resendKey(cfg.pointer).key,
  },
};

export function apiBackend(settings) {
  const b = API_BACKENDS[settings.email_backend];
  if (!b) {
    throw new Error(settings.email_backend === 'connector'
      ? 'email_backend is "connector": use the connected email tool (Gmail, Outlook…) instead of `sec email`.'
      : `email_backend is "${settings.email_backend}": no email backend that \`sec email\` can use. Options: ${Object.keys(API_BACKENDS).join(', ')} (set with /secretary:setup).`);
  }
  return b;
}
