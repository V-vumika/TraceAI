import { config } from 'dotenv';
import { seedDemo } from './demo-seed';

config({ path: '../../.env' });

async function main() {
  const { db, client } = await import('./client');
  try {
    const workspaceId = await seedDemo(
      db,
      process.env.MASTER_KEY,
      process.env.TRACEAI_DEMO_PASSWORD,
    );
    console.log('Demo workspace ready:', workspaceId);
    console.log('Demo user: demo@traceai.dev');
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error('Seed failed:', error instanceof Error ? error.message : 'Unexpected error');
  process.exitCode = 1;
});
