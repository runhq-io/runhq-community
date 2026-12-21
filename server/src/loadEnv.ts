/**
 * Load .env — in development from each likely place (server/, the project
 * root, the monorepo root). Its own module, importing nothing of the server,
 * so the cloud entry's error monitoring (ee/instrument.ts), which must run
 * before the server's packages load, sees the .env values too.
 */
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function loadEnvFiles(): void {
  if (process.env.NODE_ENV !== 'production') {
    dotenv.config({ path: path.resolve(__dirname, '../.env') });      // server/.env
    dotenv.config({ path: path.resolve(__dirname, '../../.env') });   // project root .env
    dotenv.config({ path: path.resolve(__dirname, '../../../.env') }); // monorepo root .env
  } else {
    dotenv.config();
  }
}
