import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ProviderConfig } from './types.js';

const VERSION = 1;
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;

interface Sealed {
  v: number;
  kdf: string;
  salt: string;
  iv: string;
  tag: string;
  data: string;
}

/** Encrypt a provider->key map into a single sealed blob (AES-256-GCM, scrypt-derived key). */
export function sealKeys(keys: Record<string, string>, passphrase: string): string {
  if (passphrase.length < 12) throw new Error('passphrase must be at least 12 characters');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, SCRYPT);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(keys), 'utf8'), cipher.final()]);
  const sealed: Sealed = {
    v: VERSION,
    kdf: 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
  return JSON.stringify(sealed);
}

/** Decrypt a sealed blob. Throws if the passphrase is wrong or the blob was altered. */
export function openKeys(blob: string, passphrase: string): Record<string, string> {
  const sealed = JSON.parse(blob) as Sealed;
  if (sealed.v !== VERSION) throw new Error(`unsupported keystore version ${String(sealed.v)}`);
  const key = scryptSync(passphrase, Buffer.from(sealed.salt, 'base64'), 32, SCRYPT);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  const plain = Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]);
  return JSON.parse(plain.toString('utf8')) as Record<string, string>;
}

export function envVarName(provider: ProviderConfig): string {
  return provider.api_key_env ?? `LLMFUSION_KEY_${provider.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

/**
 * Resolves provider keys, environment first, then the sealed store.
 * Keys are never logged and never returned in status output.
 */
export class KeyStore {
  private sealed: Record<string, string> = {};
  private sealedLoaded = false;

  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly encryptedPath?: string,
    private readonly passphrase?: string,
  ) {
    if (this.encryptedPath && this.passphrase && existsSync(this.encryptedPath)) {
      this.sealed = openKeys(readFileSync(this.encryptedPath, 'utf8'), this.passphrase);
      this.sealedLoaded = true;
    }
  }

  get(provider: ProviderConfig): string | undefined {
    const name = envVarName(provider);
    const fromEnv = this.env[name];
    if (fromEnv && fromEnv.trim() !== '') return fromEnv.trim();
    const byId = this.sealed[provider.id];
    if (byId) return byId;
    const byEnvName = this.sealed[name];
    if (byEnvName) return byEnvName;
    return undefined;
  }

  has(provider: ProviderConfig): boolean {
    return this.get(provider) !== undefined;
  }

  /** True when the sealed store can be written (a master key was supplied). */
  canWrite(): boolean {
    return Boolean(this.encryptedPath && this.passphrase);
  }

  /** Seals one provider key into keys.enc. Never returns or logs the value. */
  setKey(providerId: string, key: string): void {
    if (!this.canWrite()) throw new Error('key storage needs LLMFUSION_MASTER_KEY; set it and restart');
    this.sealed[providerId] = key;
    this.persist();
  }

  removeKey(providerId: string): boolean {
    if (!this.canWrite()) throw new Error('key storage needs LLMFUSION_MASTER_KEY; set it and restart');
    if (!(providerId in this.sealed)) return false;
    delete this.sealed[providerId];
    this.persist();
    return true;
  }

  private persist(): void {
    if (!this.encryptedPath || !this.passphrase) return;
    mkdirSync(dirname(this.encryptedPath), { recursive: true });
    writeFileSync(this.encryptedPath, sealKeys(this.sealed, this.passphrase), { mode: 0o600 });
    chmodSync(this.encryptedPath, 0o600);
    this.sealedLoaded = true;
  }

  source(): 'env' | 'encrypted' | 'none' {
    if (this.sealedLoaded) return 'encrypted';
    return 'env';
  }
}
