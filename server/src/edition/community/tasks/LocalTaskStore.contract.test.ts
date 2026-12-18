/**
 * LocalTaskStore against the shared TaskStore contract (taskStoreContract.testenv.ts).
 */
import Database from 'better-sqlite3';
import { describeTaskStoreContract } from './taskStoreContract.testenv.js';
import { LocalTaskStore } from './LocalTaskStore.js';
import { LocalNotificationSink } from './LocalNotificationSink.js';

describeTaskStoreContract('LocalTaskStore (SQLite)', () => {
  const sqlite = new Database(':memory:');
  let clock = Date.parse('2026-12-01T09:00:00.000Z');
  const now = () => clock;
  const server = { serverId: 'srv-test', serverName: () => 'Test server' };
  const members = { isMember: (id: string) => id === 'user-ada', memberIds: () => ['user-ada'] };
  const notifications = new LocalNotificationSink({ sqlite, server, members, now });
  return {
    store: new LocalTaskStore({ sqlite, server, members, notifications, now }),
    memberId: 'user-ada',
    tick: (ms: number) => { clock += ms; },
    cleanup: () => { sqlite.close(); },
  };
});
