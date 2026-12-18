import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from '../../../../test/support/cases.mjs';

const require = createRequire(import.meta.url);

test('the Psychoscript menu names the tiers as the server-side menu module does', () => {
  const menu = require('../gui/session-menu.js');
  const policyMenu = require('../../opencode/dist/policy-menu.js');
  assert.deepEqual(menu.TIER_COPY, policyMenu.TIER_COPY);
  assert.equal(menu.languageOf('zh-CN'), policyMenu.menuLanguageOf('zh-CN'));
  assert.equal(menu.languageOf('en-US'), policyMenu.menuLanguageOf('en-US'));
});
