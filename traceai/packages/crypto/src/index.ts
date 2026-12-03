import {
  createCipheriv,
  createDecipheriv,
  createSecretKey,
  randomBytes,
  type KeyObject,
} from 'node:crypto';

const algorithm = 'aes-256-gcm';
const keyLength = 32;
const ivLength = 12;
const tagLength = 16;

export type CredentialBinding = Readonly<{
  workspaceId: string;
  credentialId: string;
}>;

export type CredentialKeyContext = CredentialBinding & Readonly<{ keyVersion: number }>;

// Implementations can use a local master key or an asynchronous KMS. Use the same key context for wrapping and unwrapping.
export interface CredentialKeyring {
  readonly activeKeyVersion: number;
  // The caller owns the data key. Do not retain it after wrapping.
  wrapKey(dataKey: Buffer, context: CredentialKeyContext): Buffer | Promise<Buffer>;
  // Return a fresh buffer. The caller clears it after decrypting.
  unwrapKey(encryptedDek: Buffer, context: CredentialKeyContext): Buffer | Promise<Buffer>;
}

type EncryptedValue = Readonly<{
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
}>;

export type CredentialEnvelope = EncryptedValue &
  Readonly<{ encryptedDek: Buffer; keyVersion: number }>;

function assertKeyVersion(version: number) {
  if (!Number.isInteger(version) || version < 1 || version > 2_147_483_647) {
    throw new Error('Credential key version must be a positive 32-bit integer.');
  }
}

function keyContext(
  { workspaceId, credentialId }: CredentialBinding,
  keyVersion: number,
): CredentialKeyContext {
  if (
    typeof workspaceId !== 'string' ||
    !workspaceId ||
    typeof credentialId !== 'string' ||
    !credentialId
  ) {
    throw new Error('Workspace and credential IDs are required.');
  }
  assertKeyVersion(keyVersion);
  return { workspaceId, credentialId, keyVersion };
}

function additionalData(purpose: 'value' | 'dek', context: CredentialKeyContext): Buffer {
  const { workspaceId, credentialId, keyVersion } = context;
  return Buffer.from(
    JSON.stringify([
      'traceai:credential:v1',
      purpose,
      workspaceId,
      credentialId,
      // Only the wrapped key depends on its master key version.
      purpose === 'dek' ? keyVersion : null,
    ]),
  );
}

function seal(plaintext: Uint8Array, key: Buffer | KeyObject, aad: Buffer): EncryptedValue {
  const iv = randomBytes(ivLength);
  const cipher = createCipheriv(algorithm, key, iv, { authTagLength: tagLength });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertext, iv, authTag: cipher.getAuthTag() };
}

function open(
  { ciphertext, iv, authTag }: EncryptedValue,
  key: Buffer | KeyObject,
  aad: Buffer,
): Buffer {
  const decipher = createDecipheriv(algorithm, key, iv, { authTagLength: tagLength });
  decipher.setAAD(aad);
  decipher.setAuthTag(authTag);
  const plaintext = decipher.update(ciphertext);
  try {
    // GCM authenticates the plaintext only when final() succeeds.
    decipher.final();
    return Buffer.from(plaintext);
  } finally {
    plaintext.fill(0);
  }
}

export async function encryptCredential(
  plaintext: Uint8Array,
  binding: CredentialBinding,
  keyring: CredentialKeyring,
): Promise<CredentialEnvelope> {
  const context = keyContext(binding, keyring.activeKeyVersion);
  const dataKey = randomBytes(keyLength);
  try {
    const value = seal(plaintext, dataKey, additionalData('value', context));
    const encryptedDek = await keyring.wrapKey(dataKey, context);
    if (!Buffer.isBuffer(encryptedDek) || !encryptedDek.length) {
      throw new Error('The keyring returned an invalid wrapped key.');
    }
    return { ...value, encryptedDek, keyVersion: context.keyVersion };
  } catch {
    throw new Error('Unable to encrypt credential.');
  } finally {
    dataKey.fill(0);
  }
}

export async function decryptCredential(
  envelope: CredentialEnvelope,
  binding: CredentialBinding,
  keyring: CredentialKeyring,
): Promise<Buffer> {
  let dataKey: Buffer | undefined;
  try {
    const context = keyContext(binding, envelope.keyVersion);
    if (
      !Buffer.isBuffer(envelope.ciphertext) ||
      !Buffer.isBuffer(envelope.iv) ||
      envelope.iv.length !== ivLength ||
      !Buffer.isBuffer(envelope.authTag) ||
      envelope.authTag.length !== tagLength ||
      !Buffer.isBuffer(envelope.encryptedDek) ||
      !envelope.encryptedDek.length
    ) {
      throw new Error('Invalid credential envelope.');
    }
    const unwrappedKey = await keyring.unwrapKey(envelope.encryptedDek, context);
    if (!Buffer.isBuffer(unwrappedKey)) throw new Error('Invalid credential data key.');
    dataKey = unwrappedKey;
    if (dataKey.length !== keyLength) throw new Error('Invalid credential data key.');
    return open(envelope, dataKey, additionalData('value', context));
  } catch {
    throw new Error('Unable to decrypt credential.');
  } finally {
    dataKey?.fill(0);
  }
}

export function parseMasterKey(value: string | undefined): Buffer {
  const message = 'MASTER_KEY must be a base64-encoded 32-byte key.';
  if (!value || value.length !== 44) throw new Error(message);
  const key = Buffer.from(value, 'base64');
  if (key.length !== keyLength || key.toString('base64') !== value) {
    key.fill(0);
    throw new Error(message);
  }
  return key;
}

export function createLocalCredentialKeyring(
  activeKeyVersion: number,
  masterKeys: ReadonlyMap<number, Uint8Array>,
): CredentialKeyring {
  assertKeyVersion(activeKeyVersion);
  const keys = new Map<number, KeyObject>();
  for (const [version, key] of masterKeys) {
    assertKeyVersion(version);
    if (key.length !== keyLength) throw new Error('Each master key must be 32 bytes.');
    keys.set(version, createSecretKey(key));
  }
  if (!keys.has(activeKeyVersion)) throw new Error('The active master key version is missing.');

  function masterKey({ keyVersion }: CredentialKeyContext): KeyObject {
    const key = keys.get(keyVersion);
    if (!key) throw new Error('The master key version is unavailable.');
    return key;
  }

  return {
    activeKeyVersion,
    wrapKey(dataKey, context) {
      if (dataKey.length !== keyLength) throw new Error('Invalid credential data key.');
      const { iv, authTag, ciphertext } = seal(
        dataKey,
        masterKey(context),
        additionalData('dek', context),
      );
      return Buffer.concat([iv, authTag, ciphertext]);
    },
    unwrapKey(encryptedDek, context) {
      const ciphertextOffset = ivLength + tagLength;
      if (encryptedDek.length !== ciphertextOffset + keyLength) {
        throw new Error('Invalid wrapped credential key.');
      }
      return open(
        {
          iv: encryptedDek.subarray(0, ivLength),
          authTag: encryptedDek.subarray(ivLength, ciphertextOffset),
          ciphertext: encryptedDek.subarray(ciphertextOffset),
        },
        masterKey(context),
        additionalData('dek', context),
      );
    },
  };
}
