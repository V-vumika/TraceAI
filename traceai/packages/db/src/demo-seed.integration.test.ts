import { randomBytes } from 'node:crypto';
import { createLocalCredentialKeyring, decryptCredential } from '@traceai/crypto';
import { workflowTemplates } from '@traceai/nodes';
import { verify } from 'argon2';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { expect, it } from 'vitest';
import { seedDemo } from './demo-seed';
import * as schema from './schema';

const url = process.env.TRACEAI_SEED_TEST_DATABASE_URL;

it.skipIf(!url)(
  'seeds a fresh demo, upgrades a disabled account and preserves user edits',
  async () => {
    const client = postgres(url!, { max: 1 });
    const database = drizzle(client, { schema });
    const key = randomBytes(32);
    const masterKey = key.toString('base64');
    const password = randomBytes(24).toString('hex');
    const rollback = new Error('Roll back the seed test');
    try {
      await expect(
        database.transaction(async (tx) => {
          expect(await tx.select().from(schema.users).limit(1)).toHaveLength(0);
          const [other] = await tx
            .insert(schema.workspaces)
            .values({ name: 'TraceAI Demo Workspace' })
            .returning();
          await expect(seedDemo(tx, 'invalid')).rejects.toThrow(/MASTER_KEY/);
          const workspaceId = await seedDemo(tx, masterKey);
          expect(workspaceId).not.toBe(other!.id);
          const [owner] = await tx.select().from(schema.users);
          expect(owner?.passwordHash).toBe('DISABLED_DEMO_ACCOUNT');
          expect(await tx.select().from(schema.memberships)).toMatchObject([
            { workspaceId, userId: owner!.id, role: 'owner' },
          ]);
          const workflows = await tx.select().from(schema.workflows);
          expect(workflows).toHaveLength(3);
          for (const { name, graph } of workflowTemplates) {
            expect(workflows.find((w) => w.name === name)).toMatchObject({
              workspaceId,
              draftGraph: graph,
            });
          }
          const [credential] = await tx.select().from(schema.credentials);
          expect(credential).toMatchObject({ type: 'mock', workspaceId, createdBy: owner!.id });
          const secret = await decryptCredential(
            credential!,
            { workspaceId, credentialId: credential!.id },
            createLocalCredentialKeyring(1, new Map([[1, key]])),
          );
          expect(secret.length).toBeGreaterThan(0);
          secret.fill(0);
          const [dataset] = await tx.select().from(schema.datasets);
          const qa = workflowTemplates.find((t) => t.slug === 'qa-bot')!;
          expect(dataset).toMatchObject({
            workspaceId,
            targetWorkflowId: workflows.find((w) => w.name === qa.name)!.id,
          });
          const items = await tx.select().from(schema.datasetItems);
          expect(items).toHaveLength(3);
          expect(items).toContainEqual(
            expect.objectContaining({ input: qa.sampleInput, datasetId: dataset!.id }),
          );
          await tx
            .update(schema.workflows)
            .set({ name: 'My changes', draftGraph: { nodes: [], edges: [] } })
            .where(eq(schema.workflows.id, workflows[0]!.id));
          await tx
            .update(schema.datasetItems)
            .set({ expectedOutput: 'Edited' })
            .where(eq(schema.datasetItems.id, items[0]!.id));
          expect(await seedDemo(tx, masterKey, password)).toBe(workspaceId);
          expect(await seedDemo(tx, masterKey, 'different password')).toBe(workspaceId);
          expect(await tx.select().from(schema.workspaces)).toHaveLength(2);
          expect(await tx.select().from(schema.memberships)).toHaveLength(1);
          expect(await tx.select().from(schema.credentials)).toEqual([credential]);
          expect(await tx.select().from(schema.datasets)).toHaveLength(1);
          expect(await tx.select().from(schema.datasetItems)).toHaveLength(3);
          expect(
            await tx
              .select()
              .from(schema.datasetItems)
              .where(eq(schema.datasetItems.id, items[0]!.id)),
          ).toMatchObject([{ expectedOutput: 'Edited' }]);
          expect(await tx.select().from(schema.workflows)).toHaveLength(3);
          expect(
            await tx
              .select()
              .from(schema.workflows)
              .where(eq(schema.workflows.id, workflows[0]!.id)),
          ).toMatchObject([{ name: 'My changes', draftGraph: { nodes: [], edges: [] } }]);
          const [enabled] = await tx.select().from(schema.users);
          expect(await verify(enabled!.passwordHash, password)).toBe(true);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    } finally {
      await client.end();
    }
  },
  60000,
);
