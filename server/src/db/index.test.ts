import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { initDb, getDb, closeDb, resetDb, migrateAddDeployedStatus, migrateAddReviewedMergedStatuses } from './index.js';
import { agentGroups, conversations, messages, serverInfo, chatChannels, agentRuntime, chatChannelMessages } from './schema.js';
import { eq, sql } from 'drizzle-orm';

describe('Database', () => {
  beforeEach(() => {
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  describe('initDb', () => {
    it('should create tables on init', () => {
      const db = getDb();

      // Should be able to query all tables without error
      expect(() => db.select().from(agentGroups).all()).not.toThrow();
      expect(() => db.select().from(conversations).all()).not.toThrow();
      expect(() => db.select().from(messages).all()).not.toThrow();
      expect(() => db.select().from(serverInfo).all()).not.toThrow();
      expect(() => db.select().from(chatChannels).all()).not.toThrow();
    });

    it('should drop agents shadow table after migration', () => {
      const db = getDb();
      // agents table should be dropped by removeAgentsShadowTable migration
      const result = db.run(sql`SELECT name FROM sqlite_master WHERE type='table' AND name='agents'`);
      // The table should not exist (migration drops it)
      const tables = db.all(sql`SELECT name FROM sqlite_master WHERE type='table' AND name='agents'`);
      expect(tables).toHaveLength(0);
    });
  });

  describe('getDb', () => {
    it('should return the database instance', () => {
      const db = getDb();
      expect(db).toBeDefined();
    });

    it('should throw if not initialized', () => {
      closeDb();
      expect(() => getDb()).toThrow('Database not initialized');
    });
  });

  describe('Chat Channels', () => {
    it('should insert and retrieve a channel', () => {
      const db = getDb();
      const now = new Date();

      db.insert(chatChannels).values({
        id: 'ch_test123456789a',
        serverId: 'srv_1',
        name: 'Test Channel',
        enabledFeatures: JSON.stringify(['chat', 'agent']),
        createdAt: now,
      }).run();

      const result = db.select().from(chatChannels).where(eq(chatChannels.id, 'ch_test123456789a')).get();

      expect(result).toBeDefined();
      expect(result!.id).toBe('ch_test123456789a');
      expect(result!.serverId).toBe('srv_1');
      expect(result!.name).toBe('Test Channel');
    });
  });

  describe('Agent Groups CRUD', () => {
    it('should insert and retrieve a group', () => {
      const db = getDb();
      const now = new Date();

      db.insert(agentGroups).values({
        id: 'group_1',
        serverId: 'proj_1',
        name: 'Test Group',
        sortOrder: 0,
        createdAt: now,
      }).run();

      const result = db.select().from(agentGroups).where(eq(agentGroups.id, 'group_1')).get();

      expect(result).toBeDefined();
      expect(result!.id).toBe('group_1');
      expect(result!.serverId).toBe('proj_1');
      expect(result!.name).toBe('Test Group');
    });
  });

  describe('Conversations and Messages', () => {
    it('should create conversation with messages (FK to chat_channels)', () => {
      const db = getDb();
      const now = new Date();

      // Create a channel first (conversations now FK to chat_channels)
      db.insert(chatChannels).values({
        id: 'ch_agent1234567xx',
        serverId: 'srv_1',
        name: 'Test Agent',
        enabledFeatures: JSON.stringify(['chat', 'agent']),
        createdAt: now,
      }).run();

      // Create conversation
      db.insert(conversations).values({
        id: 'conv_1',
        agentId: 'ch_agent1234567xx',
        title: 'Test Conversation',
        createdAt: now,
      }).run();

      // Create messages
      db.insert(messages).values([
        {
          id: 'msg_1',
          conversationId: 'conv_1',
          role: 'user',
          content: 'Hello',
          createdAt: now,
        },
        {
          id: 'msg_2',
          conversationId: 'conv_1',
          role: 'assistant',
          content: 'Hi there!',
          createdAt: now,
        },
      ]).run();

      const conv = db.select().from(conversations).where(eq(conversations.id, 'conv_1')).get();
      const msgs = db.select().from(messages).where(eq(messages.conversationId, 'conv_1')).all();

      expect(conv).toBeDefined();
      expect(conv!.agentId).toBe('ch_agent1234567xx');
      expect(msgs).toHaveLength(2);
      expect(msgs[0].role).toBe('user');
      expect(msgs[1].role).toBe('assistant');
    });

    it('should cascade delete messages when conversation is deleted', () => {
      const db = getDb();
      const now = new Date();

      db.insert(conversations).values({
        id: 'conv_1',
        createdAt: now,
      }).run();

      db.insert(messages).values({
        id: 'msg_1',
        conversationId: 'conv_1',
        role: 'user',
        content: 'Hello',
        createdAt: now,
      }).run();

      db.delete(conversations).where(eq(conversations.id, 'conv_1')).run();

      const msgs = db.select().from(messages).where(eq(messages.conversationId, 'conv_1')).all();

      expect(msgs).toHaveLength(0);
    });
  });

  describe('fixDoubleUnderscoreIds', () => {
    it('should fix double-underscore channel IDs and update all references', () => {
      const fs = require('fs');
      const path = require('path');
      const os = require('os');
      const dbPath = path.join(os.tmpdir(), `runhq-test-${Date.now()}.db`);

      try {
        // First init: create tables
        closeDb();
        initDb({ path: dbPath });
        const db1 = getDb();

        // Insert channel with double-underscore ID via raw SQL
        db1.run(sql`INSERT INTO chat_channels (id, server_id, name, enabled_features, created_at, updated_at) VALUES ('ch__badidentifierxx', 'srv_test', 'broken-channel', '["chat","agent"]', datetime('now'), datetime('now'))`);
        db1.run(sql`INSERT INTO agent_runtime (channel_id, status, updated_at) VALUES ('ch__badidentifierxx', 'idle', 0)`);
        db1.run(sql`INSERT INTO chat_channel_messages (id, channel_id, user_id, user_name, content, created_at) VALUES ('cmsg_test1', 'ch__badidentifierxx', 'user-1', 'Test', 'hello', datetime('now'))`);

        // Verify bad data
        let ch = db1.select().from(chatChannels).where(eq(chatChannels.id, 'ch__badidentifierxx')).get();
        expect(ch).toBeDefined();
        expect(ch!.name).toBe('broken-channel');

        // Close and re-init — migration should fix the ID
        closeDb();
        initDb({ path: dbPath });
        const db2 = getDb();

        // Old ID should be gone
        const oldCh = db2.select().from(chatChannels).where(eq(chatChannels.id, 'ch__badidentifierxx')).get();
        expect(oldCh).toBeUndefined();

        // New ID should exist (ch_Xbadidentifierxx — underscore replaced with X)
        const newCh = db2.select().from(chatChannels).where(eq(chatChannels.id, 'ch_Xbadidentifierxx')).get();
        expect(newCh).toBeDefined();
        expect(newCh!.name).toBe('broken-channel');

        // Foreign key references should also be updated
        const rt = db2.select().from(agentRuntime).where(eq(agentRuntime.channelId, 'ch_Xbadidentifierxx')).get();
        expect(rt).toBeDefined();
        expect(rt!.status).toBe('idle');

        const msg = db2.select().from(chatChannelMessages).where(eq(chatChannelMessages.channelId, 'ch_Xbadidentifierxx')).get();
        expect(msg).toBeDefined();
        expect(msg!.content).toBe('hello');

        // Old references should be gone
        const oldRt = db2.select().from(agentRuntime).where(eq(agentRuntime.channelId, 'ch__badidentifierxx')).get();
        expect(oldRt).toBeUndefined();

        closeDb();
      } finally {
        // Cleanup
        try { fs.unlinkSync(dbPath); } catch {}
        try { fs.unlinkSync(dbPath + '-wal'); } catch {}
        try { fs.unlinkSync(dbPath + '-shm'); } catch {}
      }
    });

    it('should also fix IDs starting with dash (base64url "-" char)', () => {
      const fs = require('fs');
      const path = require('path');
      const os = require('os');
      const dbPath = path.join(os.tmpdir(), `runhq-test-dash-${Date.now()}.db`);

      try {
        closeDb();
        initDb({ path: dbPath });
        const db1 = getDb();

        // Insert channel with dash after prefix
        db1.run(sql`INSERT INTO chat_channels (id, server_id, name, enabled_features, created_at, updated_at) VALUES ('ch_-dashidentifier', 'srv_test', 'dash-channel', '["chat"]', datetime('now'), datetime('now'))`);

        closeDb();
        initDb({ path: dbPath });
        const db2 = getDb();

        // Old ID gone
        const oldCh = db2.select().from(chatChannels).where(eq(chatChannels.id, 'ch_-dashidentifier')).get();
        expect(oldCh).toBeUndefined();

        // New ID exists (dash replaced with Y)
        const newCh = db2.select().from(chatChannels).where(eq(chatChannels.id, 'ch_Ydashidentifier')).get();
        expect(newCh).toBeDefined();
        expect(newCh!.name).toBe('dash-channel');

        closeDb();
      } finally {
        try { fs.unlinkSync(dbPath); } catch {}
        try { fs.unlinkSync(dbPath + '-wal'); } catch {}
        try { fs.unlinkSync(dbPath + '-shm'); } catch {}
      }
    });

    it('should be idempotent — running twice does not break fixed IDs', () => {
      const fs = require('fs');
      const path = require('path');
      const os = require('os');
      const dbPath = path.join(os.tmpdir(), `runhq-test-idempotent-${Date.now()}.db`);

      try {
        closeDb();
        initDb({ path: dbPath });
        const db1 = getDb();

        db1.run(sql`INSERT INTO chat_channels (id, server_id, name, enabled_features, created_at, updated_at) VALUES ('ch__idempotentabc', 'srv_test', 'test', '["chat"]', datetime('now'), datetime('now'))`);

        // First re-init: fixes the ID
        closeDb();
        initDb({ path: dbPath });

        // Second re-init: should not break the already-fixed ID
        closeDb();
        initDb({ path: dbPath });
        const db3 = getDb();

        const ch = db3.select().from(chatChannels).where(eq(chatChannels.id, 'ch_Xidempotentabc')).get();
        expect(ch).toBeDefined();
        expect(ch!.name).toBe('test');

        closeDb();
      } finally {
        try { fs.unlinkSync(dbPath); } catch {}
        try { fs.unlinkSync(dbPath + '-wal'); } catch {}
        try { fs.unlinkSync(dbPath + '-shm'); } catch {}
      }
    });

    it('should fix underscores and dashes ANYWHERE in the random part, not just at start', () => {
      const fs = require('fs');
      const path = require('path');
      const os = require('os');
      const dbPath = path.join(os.tmpdir(), `runhq-test-middle-${Date.now()}.db`);

      try {
        closeDb();
        initDb({ path: dbPath });
        const db1 = getDb();

        // IDs with _ or - in the middle of the random part (typical base64url output)
        db1.run(sql`INSERT INTO chat_channels (id, server_id, name, enabled_features, created_at, updated_at) VALUES ('ch_abc_def-ghi_jk', 'srv_test', 'mid-underscore', '["chat"]', datetime('now'), datetime('now'))`);
        db1.run(sql`INSERT INTO chat_channels (id, server_id, name, enabled_features, created_at, updated_at) VALUES ('ch_normal1234abcd', 'srv_test', 'clean-channel', '["chat"]', datetime('now'), datetime('now'))`);
        db1.run(sql`INSERT INTO agent_runtime (channel_id, status, updated_at) VALUES ('ch_abc_def-ghi_jk', 'idle', 0)`);

        closeDb();
        initDb({ path: dbPath });
        const db2 = getDb();

        // The problematic ID should be fixed: _ → X, - → Y
        const oldCh = db2.select().from(chatChannels).where(eq(chatChannels.id, 'ch_abc_def-ghi_jk')).get();
        expect(oldCh).toBeUndefined();

        const newCh = db2.select().from(chatChannels).where(eq(chatChannels.id, 'ch_abcXdefYghiXjk')).get();
        expect(newCh).toBeDefined();
        expect(newCh!.name).toBe('mid-underscore');

        // FK reference also updated
        const rt = db2.select().from(agentRuntime).where(eq(agentRuntime.channelId, 'ch_abcXdefYghiXjk')).get();
        expect(rt).toBeDefined();

        // Clean IDs should be untouched
        const cleanCh = db2.select().from(chatChannels).where(eq(chatChannels.id, 'ch_normal1234abcd')).get();
        expect(cleanCh).toBeDefined();
        expect(cleanCh!.name).toBe('clean-channel');

        closeDb();
      } finally {
        try { fs.unlinkSync(dbPath); } catch {}
        try { fs.unlinkSync(dbPath + '-wal'); } catch {}
        try { fs.unlinkSync(dbPath + '-shm'); } catch {}
      }
    });

    it('should fix IDs across different entity types (categories, channels, etc)', () => {
      const fs = require('fs');
      const path = require('path');
      const os = require('os');
      const dbPath = path.join(os.tmpdir(), `runhq-test-multi-${Date.now()}.db`);

      try {
        closeDb();
        initDb({ path: dbPath });
        const db1 = getDb();

        // Category with base64url chars
        db1.run(sql`INSERT INTO categories (id, server_id, name, sort_order, created_at) VALUES ('cat_x-y_z1234567', 'srv_test', 'bad-cat', 0, datetime('now'))`);
        // Channel with base64url chars
        db1.run(sql`INSERT INTO chat_channels (id, server_id, name, enabled_features, created_at, updated_at) VALUES ('ch_a-b_c12345678', 'srv_test', 'bad-channel', '["chat"]', datetime('now'), datetime('now'))`);

        closeDb();
        initDb({ path: dbPath });
        const db2 = getDb();

        // Channel fixed
        const ch = db2.select().from(chatChannels).where(eq(chatChannels.id, 'ch_aYbXc12345678')).get();
        expect(ch).toBeDefined();
        expect(ch!.name).toBe('bad-channel');

        closeDb();
      } finally {
        try { fs.unlinkSync(dbPath); } catch {}
        try { fs.unlinkSync(dbPath + '-wal'); } catch {}
        try { fs.unlinkSync(dbPath + '-shm'); } catch {}
      }
    });
  });

  describe('private agent channels should not be assigned to projects on restart', () => {
    it('should NOT assign category_id or project_id to private agent channels across restarts', () => {
      const fs = require('fs');
      const path = require('path');
      const os = require('os');
      const dbPath = path.join(os.tmpdir(), `runhq-test-agent-ch-${Date.now()}.db`);

      try {
        // First boot: creates tables, categories, tanks, etc.
        closeDb();
        initDb({ path: dbPath });
        const db1 = getDb();

        // Simulate the state after normal usage:
        // - A category exists (created by auto-migrate)
        // - A tank exists (created by migrateToRedesign or first boot)
        // - A regular chat channel exists in that tank
        const now = new Date();
        const nowTs = Date.now();

        // Ensure a category exists
        db1.run(sql`INSERT OR IGNORE INTO categories (id, server_id, name, sort_order, created_at) VALUES ('cat_general12345', 'srv_test', 'General', 0, ${Math.floor(nowTs / 1000)})`);

        // Ensure a project exists (mapped from the category)
        db1.run(sql`INSERT OR IGNORE INTO projects (id, server_id, name, sort_order, created_at, updated_at) VALUES ('proj_general12345', 'srv_test', 'RunHQ', 0, ${nowTs}, ${nowTs})`);

        // A regular chat channel in the project
        db1.insert(chatChannels).values({
          id: 'ch_regularchat1234',
          serverId: 'srv_test',
          name: 'general',
          enabledFeatures: JSON.stringify(['chat', 'agents']),
          isPrivate: false,
          projectId: 'proj_general12345',
          categoryId: 'cat_general12345',
          createdAt: now,
        }).run();

        // Simulate POST /sessions creating a private agent backing channel
        // (this is what channelService.createFromAgentInput does)
        db1.insert(chatChannels).values({
          id: 'ch_sessionback1234',
          serverId: 'srv_test',
          name: 'dev-runhq',
          enabledFeatures: JSON.stringify(['agent']),
          isPrivate: true,
          categoryId: null,
          projectId: null,
          createdAt: now,
        }).run();
        db1.insert(agentRuntime).values({
          channelId: 'ch_sessionback1234',
          status: 'idle',
          updatedAt: nowTs,
        }).run();

        // Verify initial state: private agent channel has no category/tank
        let sessionCh = db1.select().from(chatChannels).where(eq(chatChannels.id, 'ch_sessionback1234')).get();
        expect(sessionCh).toBeDefined();
        expect(sessionCh!.categoryId).toBeNull();
        expect(sessionCh!.projectId).toBeNull();

        // RESTART: close and re-init (runs all migrations again)
        closeDb();
        initDb({ path: dbPath });
        const db2 = getDb();

        // After restart: the private agent channel should STILL have no category/tank
        sessionCh = db2.select().from(chatChannels).where(eq(chatChannels.id, 'ch_sessionback1234')).get();
        expect(sessionCh).toBeDefined();
        expect(sessionCh!.categoryId).toBeNull();
        expect(sessionCh!.projectId).toBeNull();

        // The regular chat channel should still be in its project
        const regularCh = db2.select().from(chatChannels).where(eq(chatChannels.id, 'ch_regularchat1234')).get();
        expect(regularCh).toBeDefined();
        expect(regularCh!.projectId).toBe('proj_general12345');

        // SECOND RESTART: simulate creating another session channel, then restarting
        db2.insert(chatChannels).values({
          id: 'ch_sessionback5678',
          serverId: 'srv_test',
          name: 'dev-runhq',
          enabledFeatures: JSON.stringify(['agent']),
          isPrivate: true,
          categoryId: null,
          projectId: null,
          createdAt: now,
        }).run();
        db2.insert(agentRuntime).values({
          channelId: 'ch_sessionback5678',
          status: 'idle',
          updatedAt: nowTs,
        }).run();

        closeDb();
        initDb({ path: dbPath });
        const db3 = getDb();

        // Both private agent channels should still have NO category/tank
        const ch1 = db3.select().from(chatChannels).where(eq(chatChannels.id, 'ch_sessionback1234')).get();
        const ch2 = db3.select().from(chatChannels).where(eq(chatChannels.id, 'ch_sessionback5678')).get();
        expect(ch1!.categoryId).toBeNull();
        expect(ch1!.projectId).toBeNull();
        expect(ch2!.categoryId).toBeNull();
        expect(ch2!.projectId).toBeNull();

        closeDb();
      } finally {
        try { fs.unlinkSync(dbPath); } catch {}
        try { fs.unlinkSync(dbPath + '-wal'); } catch {}
        try { fs.unlinkSync(dbPath + '-shm'); } catch {}
      }
    });
  });

  describe('resetDb', () => {
    it('should clear all data', () => {
      const db = getDb();
      const now = new Date();

      // Insert some data
      db.insert(chatChannels).values({
        id: 'ch_test123456789a',
        serverId: 'srv_1',
        name: 'Test Channel',
        enabledFeatures: JSON.stringify(['chat']),
        createdAt: now,
      }).run();

      db.insert(agentGroups).values({
        id: 'group_1',
        serverId: 'proj_1',
        name: 'Test Group',
        sortOrder: 0,
        createdAt: now,
      }).run();

      // Reset
      resetDb();

      // Verify empty
      expect(db.select().from(chatChannels).all()).toHaveLength(0);
      expect(db.select().from(agentGroups).all()).toHaveLength(0);
    });
  });

  describe('migrateAddDeployedStatus', () => {
    // Regression: a server crash-looped on boot.
    // Its todos table predated the addition of the `visibility` column,
    // so the migration's SELECT ... COALESCE(visibility, 'private') ... FROM todos
    // failed with "no such column: visibility" and the server crash-looped.
    function createOldTodos(sqlite: Database.Database, includeVisibility: boolean): void {
      const visibilityCol = includeVisibility
        ? "visibility TEXT NOT NULL DEFAULT 'private',"
        : '';
      sqlite.prepare(`
        CREATE TABLE todos (
          id TEXT PRIMARY KEY,
          server_id TEXT NOT NULL,
          ${visibilityCol}
          project_id TEXT NOT NULL,
          channel_id TEXT,
          title TEXT NOT NULL,
          description TEXT,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'planned', 'in_progress', 'needs_review', 'done', 'cancelled')),
          upvotes INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          assigned_agent_id TEXT,
          job_id TEXT,
          created_by TEXT,
          created_by_name TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          completed_at INTEGER,
          is_archived INTEGER NOT NULL DEFAULT 0,
          is_deleted INTEGER NOT NULL DEFAULT 0,
          attachments TEXT
        )
      `).run();
    }

    it('migrates a todos table that lacks the visibility column', () => {
      closeDb();
      const sqlite = new Database(':memory:');
      createOldTodos(sqlite, false);
      sqlite.prepare(`
        INSERT INTO todos (id, server_id, project_id, title, status, created_at, updated_at)
        VALUES ('t_1', 'ws_test', 'p_1', 'sample', 'done', 1, 2)
      `).run();

      expect(() => migrateAddDeployedStatus(sqlite)).not.toThrow();

      const newSql = sqlite
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='todos'")
        .get() as { sql: string };
      expect(newSql.sql).toContain("'deployed'");

      const cols = (sqlite.pragma('table_info(todos)') as { name: string }[]).map(c => c.name);
      expect(cols).toContain('visibility');

      const row = sqlite
        .prepare(`SELECT id, visibility, status FROM todos WHERE id = 't_1'`)
        .get() as { id: string; visibility: string; status: string };
      expect(row).toEqual({ id: 't_1', visibility: 'private', status: 'done' });

      sqlite.close();
    });

    it('preserves existing visibility values when the column is present', () => {
      closeDb();
      const sqlite = new Database(':memory:');
      createOldTodos(sqlite, true);
      sqlite.prepare(`
        INSERT INTO todos (id, server_id, visibility, project_id, title, status, created_at, updated_at)
        VALUES ('t_1', 'ws_test', 'public', 'p_1', 'sample', 'done', 1, 2)
      `).run();

      migrateAddDeployedStatus(sqlite);

      const row = sqlite
        .prepare(`SELECT visibility FROM todos WHERE id = 't_1'`)
        .get() as { visibility: string };
      expect(row.visibility).toBe('public');

      sqlite.close();
    });
  });

  describe('migrateAddReviewedMergedStatuses', () => {
    // Mirrors the live initial CREATE (incl. columns the older hardcoded
    // rebuilds don't know about) with the PRE-migration constraint.
    function createPreReviewTodos(sqlite: Database.Database): void {
      sqlite.prepare(`
        CREATE TABLE todos (
          id TEXT PRIMARY KEY,
          server_id TEXT NOT NULL,
          canonical_task_id TEXT,
          visibility TEXT NOT NULL DEFAULT 'private',
          project_id TEXT NOT NULL,
          title TEXT NOT NULL,
          description TEXT,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'planned', 'in_progress', 'needs_review', 'done', 'deployed', 'cancelled')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          type TEXT NOT NULL DEFAULT 'regular'
        )
      `).run();
    }

    it('folds needs_review→done, accepts reviewed/merged/deployed:env, rejects needs_review, preserves drift columns', () => {
      closeDb();
      const sqlite = new Database(':memory:');
      createPreReviewTodos(sqlite);
      const ins = (id: string, status: string) => sqlite.prepare(
        `INSERT INTO todos (id, server_id, canonical_task_id, project_id, title, status, created_at, updated_at) VALUES (?, 'ws', 'c_'||?, 'p', 'x', ?, 1, 2)`
      ).run(id, id, status);
      ins('t1', 'needs_review');
      ins('t2', 'done');
      ins('t3', 'deployed');

      expect(() => migrateAddReviewedMergedStatuses(sqlite)).not.toThrow();

      // needs_review folded; done + bare deployed untouched
      expect((sqlite.prepare("SELECT status FROM todos WHERE id='t1'").get() as { status: string }).status).toBe('done');
      expect((sqlite.prepare("SELECT status FROM todos WHERE id='t2'").get() as { status: string }).status).toBe('done');
      expect((sqlite.prepare("SELECT status FROM todos WHERE id='t3'").get() as { status: string }).status).toBe('deployed');

      // drift column preserved (would be dropped by a hardcoded-column rebuild)
      expect((sqlite.prepare("SELECT canonical_task_id FROM todos WHERE id='t1'").get() as { canonical_task_id: string }).canonical_task_id).toBe('c_t1');
      expect((sqlite.pragma('table_info(todos)') as { name: string }[]).map(c => c.name)).toContain('type');

      // new values accepted
      expect(() => ins('t4', 'reviewed')).not.toThrow();
      expect(() => ins('t5', 'merged')).not.toThrow();
      expect(() => ins('t6', 'deployed:abc123')).not.toThrow();
      // removed value rejected
      expect(() => ins('t7', 'needs_review')).toThrow();

      // idempotent second run
      expect(() => migrateAddReviewedMergedStatuses(sqlite)).not.toThrow();
      sqlite.close();
    });

    it('is applied by initDb so a fresh DB accepts the new vocabulary', () => {
      closeDb();
      initDb({ path: ':memory:' });
      const sqlite = (getDb() as unknown as { $client: Database.Database }).$client;
      expect(() => sqlite.prepare(
        `INSERT INTO todos (id, server_id, project_id, title, status, created_at, updated_at) VALUES ('z', 'ws', 'p', 'x', 'deployed:env1', 1, 2)`
      ).run()).not.toThrow();
      expect(() => sqlite.prepare(
        `INSERT INTO todos (id, server_id, project_id, title, status, created_at, updated_at) VALUES ('z2', 'ws', 'p', 'x', 'needs_review', 1, 2)`
      ).run()).toThrow();
    });
  });

  describe('sandbox schema', () => {
    // Helper: open a fresh in-memory DB with all migrations applied,
    // and return the raw better-sqlite3 handle for PRAGMA / DDL inspection.
    function openInMemoryDb(): Database.Database {
      closeDb();
      initDb({ path: ':memory:' });
      const drizzleDb = getDb() as unknown as { $client: Database.Database };
      return drizzleDb.$client;
    }

    it('adds sandbox columns to projects table', () => {
      const sqlite = openInMemoryDb();
      const cols = sqlite.prepare(`PRAGMA table_info(projects)`).all() as Array<{ name: string }>;
      const names = cols.map((c) => c.name);
      expect(names).toContain('sandbox_enabled');
      expect(names).toContain('sandbox_trusted');
    });

    it('creates project_sandbox_allowlist table', () => {
      const sqlite = openInMemoryDb();
      const tables = sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type='table'`)
        .all() as Array<{ name: string }>;
      expect(tables.some((t) => t.name === 'project_sandbox_allowlist')).toBe(true);
    });

    it('enforces unique (project_id, host_path) on allowlist', () => {
      const sqlite = openInMemoryDb();
      sqlite.prepare(`INSERT INTO projects (id, server_id, name, sort_order, created_at, updated_at) VALUES ('p1', 's1', 'P', 0, 0, 0)`).run();
      sqlite.prepare(`INSERT INTO project_sandbox_allowlist (project_id, host_path, sandbox_path, mode, tier, added_by, added_at) VALUES ('p1', '/x', '/x', 'ro', 3, 'system', 0)`).run();
      expect(() =>
        sqlite.prepare(`INSERT INTO project_sandbox_allowlist (project_id, host_path, sandbox_path, mode, tier, added_by, added_at) VALUES ('p1', '/x', '/x', 'ro', 3, 'system', 0)`).run()
      ).toThrow(/UNIQUE/);
    });
  });

  // Migration that repairs the historical channel drift documented in
  // server/src/services/ChannelService.ts:reconcilePreviewFeature — channels
  // that became preview-capable (previewUrl set OR type='browser') but whose
  // enabled_features was never updated to include 'preview'.
  describe('preview-feature repair migration', () => {
    function freshDbPath(label: string): string {
      const path = require('path');
      const os = require('os');
      return path.join(os.tmpdir(), `runhq-test-preview-repair-${label}-${Date.now()}.db`);
    }

    function cleanup(dbPath: string) {
      const fs = require('fs');
      for (const suffix of ['', '-wal', '-shm']) {
        try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ }
      }
    }

    it("adds 'preview' to enabled_features on chat channels that have a previewUrl", () => {
      const dbPath = freshDbPath('chat-with-url');
      try {
        closeDb();
        initDb({ path: dbPath });
        const drizzleDb = getDb() as unknown as { $client: Database.Database };
        const sqlite = drizzleDb.$client;

        // Seed the historical bad state: chat-typed channel with previewUrl
        // set but enabled_features lacking 'preview', as on rows
        // observed in production before the repair.
        sqlite.prepare(
          `INSERT INTO chat_channels (id, server_id, name, type, preview_url, enabled_features, is_private, created_at, updated_at)
           VALUES ('ch_legacypreview1', 'srv_t', 'preview', 'chat', 'http://localhost:5180', '["chat"]', 0, datetime('now'), datetime('now'))`,
        ).run();

        closeDb();
        initDb({ path: dbPath });
        const sqlite2 = (getDb() as unknown as { $client: Database.Database }).$client;
        const row = sqlite2.prepare(`SELECT enabled_features FROM chat_channels WHERE id = 'ch_legacypreview1'`).get() as { enabled_features: string };
        const features = JSON.parse(row.enabled_features);
        expect(features).toContain('chat');
        expect(features).toContain('preview');

        closeDb();
      } finally {
        cleanup(dbPath);
      }
    });

    it("adds 'preview' to enabled_features on browser-typed channels missing it", () => {
      const dbPath = freshDbPath('browser-no-feature');
      try {
        closeDb();
        initDb({ path: dbPath });
        const sqlite = (getDb() as unknown as { $client: Database.Database }).$client;

        // Browser channels created via the old modal that wrote
        // CHANNEL_TYPE_FEATURES.browser = ['chat']. Matches the staging row.
        sqlite.prepare(
          `INSERT INTO chat_channels (id, server_id, name, type, preview_url, enabled_features, is_private, created_at, updated_at)
           VALUES ('ch_oldBrowser1', 'srv_t', 'preview', 'browser', 'http://localhost:3000', '["chat"]', 0, datetime('now'), datetime('now'))`,
        ).run();

        closeDb();
        initDb({ path: dbPath });
        const sqlite2 = (getDb() as unknown as { $client: Database.Database }).$client;
        const row = sqlite2.prepare(`SELECT enabled_features FROM chat_channels WHERE id = 'ch_oldBrowser1'`).get() as { enabled_features: string };
        const features = JSON.parse(row.enabled_features);
        expect(features).toContain('preview');

        closeDb();
      } finally {
        cleanup(dbPath);
      }
    });

    it('leaves plain chat channels alone', () => {
      const dbPath = freshDbPath('plain-chat');
      try {
        closeDb();
        initDb({ path: dbPath });
        const sqlite = (getDb() as unknown as { $client: Database.Database }).$client;

        sqlite.prepare(
          `INSERT INTO chat_channels (id, server_id, name, type, preview_url, enabled_features, is_private, created_at, updated_at)
           VALUES ('ch_plainChat1', 'srv_t', 'general', 'chat', NULL, '["chat"]', 0, datetime('now'), datetime('now'))`,
        ).run();

        closeDb();
        initDb({ path: dbPath });
        const sqlite2 = (getDb() as unknown as { $client: Database.Database }).$client;
        const row = sqlite2.prepare(`SELECT enabled_features FROM chat_channels WHERE id = 'ch_plainChat1'`).get() as { enabled_features: string };
        const features = JSON.parse(row.enabled_features);
        expect(features).not.toContain('preview');

        closeDb();
      } finally {
        cleanup(dbPath);
      }
    });

    it('is idempotent (no double-add on second startup)', () => {
      const dbPath = freshDbPath('idempotent');
      try {
        closeDb();
        initDb({ path: dbPath });
        const sqlite = (getDb() as unknown as { $client: Database.Database }).$client;

        sqlite.prepare(
          `INSERT INTO chat_channels (id, server_id, name, type, preview_url, enabled_features, is_private, created_at, updated_at)
           VALUES ('ch_idem1', 'srv_t', 'preview', 'browser', 'http://localhost:9000', '["chat"]', 0, datetime('now'), datetime('now'))`,
        ).run();

        closeDb();
        initDb({ path: dbPath });
        closeDb();
        initDb({ path: dbPath });
        const sqlite2 = (getDb() as unknown as { $client: Database.Database }).$client;
        const row = sqlite2.prepare(`SELECT enabled_features FROM chat_channels WHERE id = 'ch_idem1'`).get() as { enabled_features: string };
        const features = JSON.parse(row.enabled_features);
        expect(features.filter((f: string) => f === 'preview')).toHaveLength(1);

        closeDb();
      } finally {
        cleanup(dbPath);
      }
    });
  });
});
