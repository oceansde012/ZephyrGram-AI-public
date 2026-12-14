import { JsonStore } from './json.js';
import { PgStore } from './pg.js';

export function createStore(config) {
  return config.databaseUrl ? new PgStore(config.databaseUrl) : new JsonStore(config.dataFile);
}
