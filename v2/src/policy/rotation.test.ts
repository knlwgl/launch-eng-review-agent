import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextReviewer } from './rotation.ts';

const team = ['alice', 'Bob', 'carol', 'dave'];

test('nextReviewer never returns an excluded login, for every author and every last pick', () => {
  for (const author of team) for (const last of [null, ...team, 'gone']) {
    const pick = nextReviewer(team, [author.toUpperCase()], last);
    assert.ok(pick, `${author}/${last}`);
    assert.notEqual(pick.toLowerCase(), author.toLowerCase());
  }
});

test('nextReviewer walks the list in order from the last pick and wraps', () => {
  assert.equal(nextReviewer(team, ['bob'], 'alice'), 'carol');
  assert.equal(nextReviewer(team, ['alice'], 'dave'), 'Bob');
  assert.equal(nextReviewer(team, ['carol'], 'BOB'), 'dave');
  assert.equal(nextReviewer(team, [], null), 'alice');
  assert.equal(nextReviewer(team, [], 'gone'), 'alice');
});

test('nextReviewer returns null when nobody is eligible', () => {
  assert.equal(nextReviewer(['alice'], ['ALICE'], null), null);
  assert.equal(nextReviewer([], [], null), null);
  assert.equal(nextReviewer(team, team, 'alice'), null);
});
