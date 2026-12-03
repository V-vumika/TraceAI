import { createHash, randomBytes } from "node:crypto";
import { db, webhookTriggers } from "@traceai/db";
import { and, eq, lt, or, sql } from "drizzle-orm";

export const webhookRoute = "/hooks/:webhookToken";
const webhookTokenPattern = /^[a-f0-9]{32}$/;
const requestsPerMinute = 60;

export function redactWebhookUrl(url: string) {
  return url.startsWith("/hooks/") ? webhookRoute : url;
}

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function issueWebhook(workflowId: string) {
  const token = randomBytes(16).toString("hex");
  const tokenHash = hashToken(token);
  await db.insert(webhookTriggers).values({ workflowId, tokenHash }).onConflictDoUpdate({
    target: webhookTriggers.workflowId,
    set: { tokenHash },
  });
  return "/hooks/" + token;
}

export async function admitWebhook(token: string) {
  if (!webhookTokenPattern.test(token)) return { status: "missing" } as const;

  const tokenMatch = eq(webhookTriggers.tokenHash, hashToken(token));
  const windowExpired = sql`${webhookTriggers.windowStartedAt} <= now() - interval '1 minute'`;
  // PostgreSQL locks the matching row and rechecks the limit on concurrent deliveries.
  const [accepted] = await db
    .update(webhookTriggers)
    .set({
      requestCount: sql`case when ${windowExpired} then 1 else ${webhookTriggers.requestCount} + 1 end`,
      windowStartedAt: sql`case when ${windowExpired} then now() else ${webhookTriggers.windowStartedAt} end`,
    })
    .where(and(tokenMatch, or(windowExpired, lt(webhookTriggers.requestCount, requestsPerMinute))))
    .returning({ workflowId: webhookTriggers.workflowId });
  if (accepted) return { status: "accepted", workflowId: accepted.workflowId } as const;

  const existing = await db.query.webhookTriggers.findFirst({
    columns: { workflowId: true },
    where: tokenMatch,
  });
  return existing ? ({ status: "limited" } as const) : ({ status: "missing" } as const);
}
