import { drizzle } from 'drizzle-orm/netlify-db';
import * as schema from './schema.ts';

let client: ReturnType<typeof drizzle<typeof schema>> | undefined;

export function getDb() {
  return (client ??= drizzle({ schema }));
}
