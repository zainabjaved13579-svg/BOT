const test = require('node:test');
const assert = require('node:assert/strict');
const commands = require('../src/commands');

test('/ticket theme-add and theme-remove use names instead of internal keys', () => {
  const ticket = commands.find(command => command.name === 'ticket');
  const themeAdd = ticket.options.find(option => option.name === 'theme-add');
  const themeRemove = ticket.options.find(option => option.name === 'theme-remove');
  const addOptions = themeAdd.options.map(option => option.name);
  const removeOptions = themeRemove.options.map(option => option.name);

  assert.deepEqual(addOptions.slice(0, 3), ['name', 'description', 'emoji']);
  assert.equal(addOptions.includes('key'), false);
  assert.ok(themeAdd.options.slice(0, 3).every(option => option.required));
  assert.deepEqual(removeOptions, ['name']);
});

test('/ticket setup and giveaway start provide native role-based setup options', () => {
  const ticket = commands.find(command => command.name === 'ticket');
  const setup = ticket.options.find(option => option.name === 'setup');
  assert.ok(setup);
  assert.ok(setup.options.some(option => option.name === 'staff_role'));

  const giveaway = commands.find(command => command.name === 'giveaway');
  const start = giveaway.options.find(option => option.name === 'start');
  assert.ok(start.options.some(option => option.name === 'required_role'));

  const application = commands.find(command => command.name === 'application');
  const applicationSetup = application.options.find(option => option.name === 'setup');
  assert.deepEqual(
    applicationSetup.options.filter(option => ['name', 'description', 'emoji', 'questions_enabled'].includes(option.name)).map(option => option.name),
    ['name', 'description', 'emoji', 'questions_enabled']
  );
});

