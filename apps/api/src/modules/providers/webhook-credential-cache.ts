export interface DecryptedWebhookCredentials {
  secretKey: string;
  webhookSecret?: string;
}

export interface WebhookCredentialCache {
  get(key: string): DecryptedWebhookCredentials | undefined;
  set(key: string, value: DecryptedWebhookCredentials): void;
}

export interface WebhookCredentialCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

function copyCredentials(value: DecryptedWebhookCredentials): DecryptedWebhookCredentials {
  return {
    secretKey: value.secretKey,
    ...(value.webhookSecret ? { webhookSecret: value.webhookSecret } : {}),
  };
}

/**
 * Bounded, private cache of decrypted webhook credentials. The credential row is
 * still read on every request; only KMS decrypt results are reused. Failures are
 * never cached, and no cache method logs or serializes credential values.
 */
export function createWebhookCredentialCache(
  options: WebhookCredentialCacheOptions = {},
): WebhookCredentialCache {
  const ttlMs = options.ttlMs ?? 300_000;
  const maxEntries = Math.max(1, options.maxEntries ?? 128);
  const now = options.now ?? Date.now;
  const entries = new Map<string, { value: DecryptedWebhookCredentials; expiresAt: number }>();

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        entries.delete(key);
        return undefined;
      }
      // Refresh insertion order so the bounded cache behaves as an LRU.
      entries.delete(key);
      entries.set(key, entry);
      return copyCredentials(entry.value);
    },
    set(key, value) {
      entries.delete(key);
      entries.set(key, { value: copyCredentials(value), expiresAt: now() + ttlMs });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
  };
}

export const defaultWebhookCredentialCache = createWebhookCredentialCache();
