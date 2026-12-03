import {
  createLocalCredentialKeyring,
  decryptCredential,
  parseMasterKey,
  type CredentialKeyring,
} from '@traceai/crypto';
import { credentials, db } from '@traceai/db';
import type { CredentialAccessor } from '@traceai/engine';
import { and, eq } from 'drizzle-orm';
import { NodeExecutionError } from './execution-error';

export function localWorkerKeyring(value: string | undefined): CredentialKeyring | undefined {
  if (!value) return undefined;
  try {
    const key = parseMasterKey(value);
    try {
      return createLocalCredentialKeyring(1, new Map([[1, key]]));
    } finally {
      key.fill(0);
    }
  } catch {
    console.warn('Stored credentials are unavailable. Check MASTER_KEY.');
    return undefined;
  }
}

export function workspaceCredentials(
  workspaceId: string,
  keyring: CredentialKeyring | undefined,
): CredentialAccessor {
  return async (credentialId, type, signal, use) => {
    signal.throwIfAborted();
    if (!keyring)
      throw new NodeExecutionError(
        'invalid-config',
        'Stored credentials are unavailable on this worker.',
      );
    const [row] = await db
      .select({
        id: credentials.id,
        ciphertext: credentials.ciphertext,
        iv: credentials.iv,
        authTag: credentials.authTag,
        encryptedDek: credentials.encryptedDek,
        keyVersion: credentials.keyVersion,
      })
      .from(credentials)
      .where(
        and(
          eq(credentials.workspaceId, workspaceId),
          eq(credentials.id, credentialId),
          eq(credentials.type, type),
        ),
      );
    signal.throwIfAborted();
    if (!row) {
      throw new NodeExecutionError(
        'invalid-config',
        'The selected credential is unavailable for this workspace and provider.',
      );
    }
    const plaintext = await decryptCredential(
      row,
      { workspaceId, credentialId: row.id },
      keyring,
    ).catch(() => {
      throw new NodeExecutionError(
        'invalid-config',
        'The selected credential could not be decrypted.',
      );
    });
    try {
      signal.throwIfAborted();
      return await use(plaintext);
    } finally {
      plaintext.fill(0);
    }
  };
}
