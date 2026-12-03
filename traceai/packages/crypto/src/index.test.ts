import { describe, expect, it, vi } from 'vitest';
import {
  createLocalCredentialKeyring,
  decryptCredential,
  encryptCredential,
  parseMasterKey,
  type CredentialKeyring,
} from './index';

const binding = { workspaceId: 'workspace-1', credentialId: 'credential-1' };
const masterKey = Buffer.alloc(32, 1);
const nextMasterKey = Buffer.alloc(32, 2);
const local = createLocalCredentialKeyring(1, new Map([[1, masterKey]]));

function flipFirstByte(data: Buffer) {
  const modified = Buffer.from(data);
  modified[0] = modified.readUInt8(0) ^ 1;
  return modified;
}

describe('credential envelopes', () => {
  it.each([Buffer.from([0, 128, 255]), Buffer.alloc(0)])(
    'round-trips bytes (%o)',
    async (value) => {
      const encrypted = await encryptCredential(value, binding, local);
      expect(encrypted.keyVersion).toBe(1);
      expect(encrypted.iv).toHaveLength(12);
      expect(encrypted.authTag).toHaveLength(16);
      expect(encrypted.ciphertext).toHaveLength(value.length);
      expect(encrypted.encryptedDek).toHaveLength(60);
      await expect(decryptCredential(encrypted, binding, local)).resolves.toEqual(value);
    },
  );

  it('generates a new data key and nonce on each encryption', async () => {
    const value = Buffer.from('example-token');
    const first = await encryptCredential(value, binding, local);
    const second = await encryptCredential(value, binding, local);
    const context = { ...binding, keyVersion: 1 };
    const firstKey = await local.unwrapKey(first.encryptedDek, context);
    const secondKey = await local.unwrapKey(second.encryptedDek, context);
    try {
      expect(firstKey).toHaveLength(32);
      expect(secondKey).not.toEqual(firstKey);
      expect(first.iv).not.toEqual(second.iv);
    } finally {
      firstKey.fill(0);
      secondKey.fill(0);
    }
  });

  it.each(['ciphertext', 'iv', 'authTag', 'encryptedDek'] as const)(
    'rejects a modified %s',
    async (field) => {
      const envelope = await encryptCredential(Buffer.from('credential'), binding, local);
      const modified = { ...envelope, [field]: flipFirstByte(envelope[field]) };
      await expect(decryptCredential(modified, binding, local)).rejects.toThrow(
        'Unable to decrypt credential.',
      );
    },
  );

  it('rejects truncated fields and a substituted master key version', async () => {
    const localWithVersions = createLocalCredentialKeyring(
      1,
      new Map([
        [1, masterKey],
        [2, masterKey],
      ]),
    );
    const envelope = await encryptCredential(Buffer.from('credential'), binding, localWithVersions);
    for (const modified of [
      { ...envelope, authTag: envelope.authTag.subarray(0, 12) },
      { ...envelope, iv: envelope.iv.subarray(0, 8) },
      { ...envelope, encryptedDek: envelope.encryptedDek.subarray(1) },
      { ...envelope, keyVersion: 2 },
    ]) {
      await expect(decryptCredential(modified, binding, localWithVersions)).rejects.toThrow(
        'Unable to decrypt credential.',
      );
    }
  });

  it('rejects a copied value or wrapped key from another workspace or credential', async () => {
    const value = Buffer.from('credential');
    const envelope = await encryptCredential(value, binding, local);
    for (const otherBinding of [
      { ...binding, workspaceId: 'workspace-2' },
      { ...binding, credentialId: 'credential-2' },
    ]) {
      const other = await encryptCredential(value, otherBinding, local);
      await expect(decryptCredential(envelope, otherBinding, local)).rejects.toThrow(
        'Unable to decrypt credential.',
      );
      await expect(
        decryptCredential({ ...envelope, encryptedDek: other.encryptedDek }, binding, local),
      ).rejects.toThrow('Unable to decrypt credential.');
    }
  });

  it('writes with the active key version and decrypts using the saved version', async () => {
    const value = Buffer.from('credential');
    const older = await encryptCredential(value, binding, local);
    const rotated = createLocalCredentialKeyring(
      2,
      new Map([
        [1, masterKey],
        [2, nextMasterKey],
      ]),
    );
    const newer = await encryptCredential(value, binding, rotated);
    expect(newer.keyVersion).toBe(2);
    await expect(decryptCredential(older, binding, rotated)).resolves.toEqual(value);
    await expect(decryptCredential(newer, binding, rotated)).resolves.toEqual(value);
    await expect(decryptCredential(newer, binding, local)).rejects.toThrow(
      'Unable to decrypt credential.',
    );
  });

  it('authenticates the value binding even when the data key is wrapped for a different record', async () => {
    const envelope = await encryptCredential(Buffer.from('credential'), binding, local);
    const dataKey = await local.unwrapKey(envelope.encryptedDek, { ...binding, keyVersion: 1 });
    try {
      const other = { ...binding, credentialId: 'credential-2' };
      const encryptedDek = await local.wrapKey(dataKey, { ...other, keyVersion: 1 });
      await expect(decryptCredential({ ...envelope, encryptedDek }, other, local)).rejects.toThrow(
        'Unable to decrypt credential.',
      );
    } finally {
      dataKey.fill(0);
    }
  });

  it('awaits a key provider and clears temporary key buffers', async () => {
    const keyBuffers: Buffer[] = [];
    const keyring: CredentialKeyring = {
      activeKeyVersion: 1,
      wrapKey: vi.fn(async (key, context) => {
        keyBuffers.push(key);
        return local.wrapKey(key, context);
      }),
      unwrapKey: vi.fn(async (wrapped, context) => {
        const key = await local.unwrapKey(wrapped, context);
        keyBuffers.push(key);
        return key;
      }),
    };
    const value = Buffer.from('credential');
    const envelope = await encryptCredential(value, binding, keyring);
    await expect(decryptCredential(envelope, binding, keyring)).resolves.toEqual(value);
    await expect(
      decryptCredential(
        { ...envelope, authTag: flipFirstByte(envelope.authTag) },
        binding,
        keyring,
      ),
    ).rejects.toThrow('Unable to decrypt credential.');
    expect(keyBuffers).toEqual([Buffer.alloc(32), Buffer.alloc(32), Buffer.alloc(32)]);
    const context = { ...binding, keyVersion: 1 };
    expect(keyring.wrapKey).toHaveBeenCalledWith(expect.any(Buffer), context);
    expect(keyring.unwrapKey).toHaveBeenCalledWith(envelope.encryptedDek, context);
  });

  it('clears the data key and hides provider details if wrapping fails', async () => {
    const wrap = vi
      .fn<CredentialKeyring['wrapKey']>()
      .mockRejectedValue(new Error('Private provider detail'));
    await expect(
      encryptCredential(Buffer.from('private value'), binding, { ...local, wrapKey: wrap }),
    ).rejects.toThrow(/^Unable to encrypt credential\.$/);
    expect(wrap.mock.calls[0]?.[0]).toEqual(Buffer.alloc(32));
  });
});

describe('local master keys', () => {
  it('accepts a canonical base64 master key', () => {
    expect(parseMasterKey(masterKey.toString('base64'))).toEqual(masterKey);
  });

  it.each([
    undefined,
    '',
    'x'.repeat(44),
    masterKey.toString('hex'),
    masterKey.toString('base64').trimEnd() + '\n',
    masterKey.toString('base64').slice(0, -1),
    Buffer.alloc(31).toString('base64'),
  ])('rejects invalid master key input (%s)', (value) => {
    expect(() => parseMasterKey(value)).toThrow('MASTER_KEY must be a base64-encoded 32-byte key.');
  });

  it('rejects missing versions and wrong key sizes', () => {
    expect(() => createLocalCredentialKeyring(0, new Map())).toThrow('positive 32-bit integer');
    expect(() => createLocalCredentialKeyring(2, new Map([[1, masterKey]]))).toThrow(
      'version is missing',
    );
    expect(() => createLocalCredentialKeyring(1, new Map([[1, Buffer.alloc(31)]]))).toThrow(
      '32 bytes',
    );
  });
});
