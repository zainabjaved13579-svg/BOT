const test = require('node:test');
const assert = require('node:assert/strict');
const { hasManageGuildPermission, createDashboardServer } = require('../src/dashboard');

test('dashboard server lists authorization checks for Manage Server or Administrator', () => {
  assert.equal(hasManageGuildPermission('32'), true);
  assert.equal(hasManageGuildPermission('8'), true);
  assert.equal(hasManageGuildPermission('1'), false);
  assert.equal(hasManageGuildPermission('invalid'), false);
});

test('dashboard API stays disabled unless OAuth settings are configured', () => {
  assert.equal(createDashboardServer({ env: {} }), null);
});

test('dashboard API rejects partial OAuth configuration explicitly', () => {
  assert.throws(
    () => createDashboardServer({
      env: {
        DISCORD_CLIENT_SECRET: 'configured',
        CLIENT_ID: 'client-id'
      }
    }),
    /DASHBOARD_CALLBACK_URL/
  );
});

