import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../../src/lib/server/db/schema';
import { TEST_DATABASE_URL } from './test-db';

// Stands in for #lib/server/db so route and job code runs against the test
// database: vi.mock('#lib/server/db', () => import('./mock-db')).
export const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
export const db = drizzle(pool, { schema });
