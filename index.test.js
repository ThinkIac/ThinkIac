import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('uses the Shell homepage when the profile includes Shell', () => {
  const source = readFileSync(new URL('./launcher/runtime.js', import.meta.url), 'utf8');

  assert.match(source, /index:\s*shell\s*\?\s*'\/view\/shell\/Index'/);
  assert.doesNotMatch(source, /index:\s*'\/redirect\/home'/);
});
