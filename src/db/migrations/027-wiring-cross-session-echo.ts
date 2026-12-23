import type { Migration } from './index.js';

/**
 * Per-wiring switch for cross-session context on \`messaging_group_agents\`.
 *
 * 1 (default, and every existing row) = the conversation's sessions echo each
 * other and are backfilled from each other; 0 = its threads stay independent.
 */
export const migration027: Migration = {
  version: 27,
  name: 'wiring-cross-session-echo',
  up: async (db) => {
    await db.exec('ALTER TABLE messaging_group_agents ADD COLUMN cross_session_echo INTEGER NOT NULL DEFAULT 1');
  },
};
