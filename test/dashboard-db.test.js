const test = require('node:test');
const assert = require('node:assert/strict');
const { pool, initializeDatabase } = require('../src/db');

test('database initializes dashboard panel and moderation guard storage', async () => {
  await initializeDatabase();
  await pool.query(
    `INSERT INTO guild_settings
    (guild_id, ticket_panel_channel_id, application_questions_enabled, application_name, giveaway_manager_role_id)
    VALUES ($1, $2, $3, $4, $5)`,
    ['dashboard-test-guild', 'panel-channel', true, 'Team Application', 'giveaway-role']
  );
  await pool.query(
    'INSERT INTO moderation_history (id, guild_id, user_id, action) VALUES ($1, $2, $3, $4)',
    ['history-test', 'dashboard-test-guild', 'test-user', 'timeout']
  );
  await pool.query(
    'INSERT INTO moderation_guard_events (id, guild_id, actor_id, action_type) VALUES ($1, $2, $3, $4)',
    ['guard-test', 'dashboard-test-guild', 'test-user', 'channel_delete']
  );
  await pool.query(
    'INSERT INTO moderation_role_holds (id, guild_id, actor_id, role_ids) VALUES ($1, $2, $3, $4)',
    ['hold-test', 'dashboard-test-guild', 'test-user', JSON.stringify(['staff-role'])]
  );

  const { rows } = await pool.query(
    `SELECT ticket_panel_channel_id, application_questions_enabled, application_name, giveaway_manager_role_id
    FROM guild_settings WHERE guild_id = $1`,
    ['dashboard-test-guild']
  );
  assert.equal(rows[0].ticket_panel_channel_id, 'panel-channel');
  assert.equal(rows[0].application_questions_enabled, true);
  assert.equal(rows[0].application_name, 'Team Application');
  assert.equal(rows[0].giveaway_manager_role_id, 'giveaway-role');
});
