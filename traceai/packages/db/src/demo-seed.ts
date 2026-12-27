import { randomBytes } from 'node:crypto';
import { createLocalCredentialKeyring, encryptCredential, parseMasterKey } from '@traceai/crypto';
import { workflowTemplates } from '@traceai/nodes';
import { hash } from 'argon2';
import { and, eq, sql } from 'drizzle-orm';
import type { db } from './client';
import {
  credentials,
  datasetItems,
  datasets,
  memberships,
  users,
  workflows,
  workspaces,
} from './schema';

const email = 'demo@traceai.dev';
const workspaceName = 'TraceAI Demo Workspace';
const disabled = 'DISABLED_DEMO_ACCOUNT';
// Stable IDs let a second seed recognize renamed drafts and edited dataset items.
const workflowIds: Record<string, string> = {
  'ticket-triage': '0bd160de-bb58-45b8-a1ad-f18019425d6b',
  'qa-bot': '1e37ae52-c3ab-4ab2-bb65-fb1b546b3c13',
  'daily-report': 'a093fca4-c57f-449f-a49c-5c206c88b210',
};
const credentialId = 'a88644d7-01e2-474f-a12c-930302c447ba';
const datasetId = '2374a6a1-d8e2-4bb4-81ba-43ed5b5b9c88';

export async function seedDemo(
  database: Pick<typeof db, 'transaction'>,
  masterKey: string | undefined,
  password?: string,
) {
  if (password && (password.length < 8 || password.length > 128)) {
    throw new Error('TRACEAI_DEMO_PASSWORD must be 8 to 128 characters.');
  }
  const key = parseMasterKey(masterKey);
  const keyring = createLocalCredentialKeyring(1, new Map([[1, key]]));
  key.fill(0);

  return database.transaction(async (tx) => {
    // Workspace names and memberships are not unique. Serialize concurrent seed commands.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('traceai.demo.seed'))`);
    let [user] = await tx.select().from(users).where(eq(users.email, email)).for('update');
    if (!user) {
      [user] = await tx
        .insert(users)
        .values({
          email,
          name: 'TraceAI Demo User',
          passwordHash: password ? await hash(password) : disabled,
        })
        .returning();
    } else if (password && user.passwordHash === disabled) {
      await tx
        .update(users)
        .set({ passwordHash: await hash(password) })
        .where(eq(users.id, user.id));
    }
    if (!user) throw new Error('Unable to create demo owner.');
    // Reuse the original seed's workspace only through its owner membership.
    let [workspace] = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .innerJoin(memberships, eq(memberships.workspaceId, workspaces.id))
      .where(
        and(
          eq(memberships.userId, user.id),
          eq(memberships.role, 'owner'),
          eq(workspaces.name, workspaceName),
        ),
      )
      .limit(1);
    if (!workspace) {
      [workspace] = await tx.insert(workspaces).values({ name: workspaceName }).returning();
      if (!workspace) throw new Error('Unable to create demo workspace.');
      await tx
        .insert(memberships)
        .values({ userId: user.id, workspaceId: workspace.id, role: 'owner' });
    }
    const workspaceId = workspace.id;
    const [existing] = await tx
      .select({ workspaceId: credentials.workspaceId, type: credentials.type })
      .from(credentials)
      .where(eq(credentials.id, credentialId));
    if (existing && (existing.workspaceId !== workspaceId || existing.type !== 'mock')) {
      throw new Error('Demo credential ID is already in use.');
    }
    if (!existing) {
      const value = Buffer.from(randomBytes(24).toString('base64url'), 'utf8');
      try {
        const envelope = await encryptCredential(value, { workspaceId, credentialId }, keyring);
        await tx.insert(credentials).values({
          id: credentialId,
          workspaceId,
          createdBy: user.id,
          name: 'Demo mock LLM',
          type: 'mock',
          ...envelope,
        });
      } finally {
        value.fill(0);
      }
    }

    for (const template of workflowTemplates) {
      const id = workflowIds[template.slug];
      if (!id) throw new Error('Missing demo workflow ID for ' + template.slug);
      await tx
        .insert(workflows)
        .values({
          id,
          workspaceId,
          name: template.name,
          description: template.description,
          definition: template.graph,
          draftGraph: template.graph,
        })
        .onConflictDoNothing({ target: workflows.id });
      const [saved] = await tx
        .select({ workspace: workflows.workspaceId })
        .from(workflows)
        .where(eq(workflows.id, id));
      if (saved?.workspace !== workspaceId)
        throw new Error('Demo workflow belongs to a different workspace.');
    }

    const qa = workflowTemplates.find((item) => item.slug === 'qa-bot');
    if (!qa) throw new Error('Missing Q&A template.');
    const [created] = await tx
      .insert(datasets)
      .values({
        id: datasetId,
        workspaceId,
        name: 'Q&A guide checks',
        targetWorkflowId: workflowIds['qa-bot'],
        description:
          'Compare mock replies against the local guide, including an unanswered question.',
      })
      .onConflictDoNothing({ target: datasets.id })
      .returning({ id: datasets.id });
    if (!created) {
      const [saved] = await tx
        .select({ workspace: datasets.workspaceId })
        .from(datasets)
        .where(eq(datasets.id, datasetId));
      if (saved?.workspace !== workspaceId)
        throw new Error('Demo dataset belongs to a different workspace.');
    } else {
      await tx.insert(datasetItems).values([
        {
          datasetId,
          input: qa.sampleInput,
          expectedOutput:
            'Mock response: Use safe mode to replay a run with mocked side effects. [Guide §2]',
          tags: ['replay'],
        },
        {
          datasetId,
          input: { question: 'How do I publish a workflow?' },
          expectedOutput:
            'Mock response: Publish the draft to create a fixed workflow version. [Guide §1]',
          tags: ['publish'],
        },
        {
          datasetId,
          input: { question: 'How far is the moon?' },
          expectedOutput: 'Mock response: No matching guide entry. Ask a teammate. [No citation]',
          tags: ['fallback'],
        },
      ]);
    }
    return workspaceId;
  });
}
