import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from './store.ts';
import type { ReviewRequest } from '../types.ts';

const req = (over: Partial<ReviewRequest> = {}): ReviewRequest => ({ repo: 'ROKT/x', number: 1, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), baseRef: 'main', trigger: 'poll', receivedAt: new Date().toISOString(), ...over });
const limits = { perRepo: 2, global: 4 };

test('a writer waits for a busy database instead of failing', () => {
  const store = new Store(':memory:');
  assert.deepEqual({ ...store.db.prepare('pragma busy_timeout').get() }, { timeout: 15000 });
});

test('enqueue is idempotent per head and supersedes older unpublished heads', () => {
  const store = new Store(':memory:');
  const first = store.enqueue(req());
  const again = store.enqueue(req({ trigger: 'comment', requestedBy: 'bob' }));
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(again.job.id, first.job.id);
  const newer = store.enqueue(req({ headSha: 'c'.repeat(40) }));
  assert.equal(newer.created, true);
  assert.equal(store.job(first.job.id)?.status, 'cancelled');
  assert.equal(store.counts()['queued'], 1);
});

test('claim respects per-repo and global caps and orders by priority then age', () => {
  const store = new Store(':memory:');
  for (let n = 1; n <= 3; n++) store.enqueue(req({ number: n, headSha: String(n).repeat(40) }));
  store.enqueue(req({ repo: 'ROKT/y', number: 9, headSha: '9'.repeat(40) }), 5);
  const a = store.claim('w1', 300, limits)!;
  assert.equal(a.repo, 'ROKT/y', 'higher priority first');
  const b = store.claim('w2', 300, limits)!;
  const c = store.claim('w3', 300, limits)!;
  assert.deepEqual([b.number, c.number], [1, 2]);
  assert.equal(store.claim('w4', 300, limits), null, 'ROKT/x is at its per-repo cap and nothing else is queued');
});

test('an expired lease is recovered by another worker with attempts incremented', () => {
  const store = new Store(':memory:');
  store.enqueue(req());
  const t0 = 1_000_000;
  const first = store.claim('w1', 60, limits, t0)!;
  assert.equal(first.attempts, 1);
  assert.equal(store.claim('w2', 60, limits, t0 + 30), null, 'still leased');
  const recovered = store.claim('w2', 60, limits, t0 + 61)!;
  assert.equal(recovered.id, first.id);
  assert.equal(recovered.attempts, 2);
  assert.equal(recovered.leaseOwner, 'w2');
  assert.equal(store.heartbeat(first.id, 'w1', 60, t0 + 62), false, 'the old owner can no longer extend');
  assert.equal(store.heartbeat(first.id, 'w2', 60, t0 + 62), true);
});

test('finish, requeue and findings round-trip', () => {
  const store = new Store(':memory:');
  const { job } = store.enqueue(req());
  store.requeue(job.id, 90, 'CI pending');
  assert.equal(store.claim('w', 60, limits, Date.now() / 1000), null, 'not ready yet');
  assert.ok(store.claim('w', 60, limits, Date.now() / 1000 + 100));
  store.recordFindings(job, [{ id: 'f1', severity: 'high', blocking: true, path: 'a.ts', line: 3, side: 'RIGHT', title: 'T', scenario: 's', impact: 'i', evidence: 'e', fix: 'f', fingerprint: 'fp1' }]);
  store.setFindingComment('f1', 777);
  assert.equal(store.findingByComment(777)?.title, 'T');
  assert.equal(store.recordOutcome({ findingId: 'f1', signal: 'thumbs_down', actor: 'alice', at: 'now' }), true);
  assert.equal(store.recordOutcome({ findingId: 'f1', signal: 'thumbs_down', actor: 'alice', at: 'later' }), false, 'same signal from same actor recorded once');
  store.finish(job.id, 'published', { result: { ok: true } });
  assert.equal(store.job(job.id)?.status, 'published');
  assert.equal(store.priorFingerprints('ROKT/x', 1, 'z'.repeat(40)).has('fp1'), true);
});

test('lessons are scoped by path prefix and bounded', () => {
  const store = new Store(':memory:');
  store.addLesson({ repo: 'ROKT/x', pathPrefix: 'Orbit', text: 'Orbit uses Aurelia 1.x intentionally.', sourceFindingId: null, confidence: 0.9 });
  store.addLesson({ repo: 'ROKT/x', pathPrefix: '', text: 'Repo-wide lesson.', sourceFindingId: null, confidence: 0.5 });
  store.addLesson({ repo: 'ROKT/other', pathPrefix: '', text: 'Other repo.', sourceFindingId: null, confidence: 0.9 });
  assert.deepEqual(store.lessons('ROKT/x', ['src/a.ts'], 10).map((l) => l.text), ['Repo-wide lesson.']);
  assert.deepEqual(store.lessons('ROKT/x', ['Orbit/x.js'], 1).map((l) => l.text), ['Orbit uses Aurelia 1.x intentionally.']);
});

test('pending publications and tool-call steps round-trip', () => {
  const store = new Store(':memory:');
  const { job } = store.enqueue(req());
  assert.equal(store.pending(job), null);
  store.savePending(job.id, { headSha: job.headSha, event: 'COMMENT', body: 'b', comments: [], checkConclusion: 'neutral', blockingCount: 0, summary: 's', attempts: 2, renderedAt: 'now' });
  assert.equal(store.pending(store.job(job.id)!)?.attempts, 2);
  assert.equal(store.pending({ ...store.job(job.id)!, headSha: 'z'.repeat(40) }), null, 'a review for another head is never replayed');
  store.recordStep(job.id, { seq: 1, at: 'now', tool: 'read_file', input: 'a.ts:1-', durationMs: 4, outcome: 'ok' });
  store.recordStep(job.id, { seq: 2, at: 'now', tool: 'search', input: 'foo', durationMs: 9, outcome: 'budget' });
  assert.deepEqual(store.steps(job.id).map((s) => [s.seq, s.tool, s.outcome]), [[1, 'read_file', 'ok'], [2, 'search', 'budget']]);
  store.finish(job.id, 'failed', { error: 'x' });
  assert.equal(store.failedSince('1970-01-01T00:00:00Z'), 1);
  assert.equal(store.lastProgressAt(), null, 'failed is not progress');
});

const orbit = { perRepo: 2, global: 2, lanes: [{ name: 'orbit', slots: 2 }] };
const add = (store: Store, number: number, lane: string | null, priority = 0) => store.enqueue(req({ number, headSha: String(number).padStart(40, '0'), lane }), priority).job;

test('a lane adds slots that only its own jobs take, and its jobs also take shared slots', () => {
  const store = new Store(':memory:');
  for (const n of [1, 2, 3]) add(store, n, null);
  for (const n of [4, 5, 6, 7, 8]) add(store, n, 'orbit');
  const claimed = [];
  for (let w = 0; w < 6; w++) claimed.push(store.claim(`w${w}`, 300, orbit)?.number ?? null);
  // Orbit takes its two slots first. The two shared slots go by age: #1 and #2. Nothing is left for #3 or the other Orbit jobs.
  assert.deepEqual(claimed, [4, 5, 1, 2, null, null]);

  // A shared slot frees up: the oldest job in the queue takes it, Orbit or not.
  store.finish(store.enqueue(req({ number: 1, headSha: '1'.padStart(40, '0') })).job.id, 'published');
  assert.equal(store.claim('w6', 300, orbit)?.number, 3);
  store.finish(store.enqueue(req({ number: 2, headSha: '2'.padStart(40, '0') })).job.id, 'published');
  assert.equal(store.claim('w7', 300, orbit)?.number, 6, 'an Orbit job takes a shared slot when its own are full');
  assert.equal(store.claim('w8', 300, orbit), null, 'two Orbit slots and two shared slots are all in use');

  // An Orbit slot frees up: the Orbit job in a shared slot now counts against the lane, so a shared slot is free again.
  store.finish(store.enqueue(req({ number: 4, headSha: '4'.padStart(40, '0') })).job.id, 'published');
  assert.equal(store.claim('w9', 300, orbit)?.number, 7);
  assert.equal(store.claim('w10', 300, orbit), null);
});

test('no other job takes a free lane slot, however long the shared queue', () => {
  const store = new Store(':memory:');
  for (let n = 1; n <= 60; n++) add(store, n, null, 10);
  assert.deepEqual([store.claim('a', 300, orbit)?.number, store.claim('b', 300, orbit)?.number], [1, 2]);
  assert.equal(store.claim('c', 300, orbit), null, 'the lane slots stay empty');
  add(store, 99, 'orbit');
  assert.equal(store.claim('d', 300, orbit)?.number, 99, 'a lane job behind 58 higher-priority jobs still gets its slot');
});

test('with no lanes configured a job that names one is an ordinary job', () => {
  const store = new Store(':memory:');
  add(store, 1, 'orbit'); add(store, 2, 'orbit'); add(store, 3, 'orbit');
  assert.deepEqual([1, 2, 3].map(() => store.claim('w', 300, limits)?.number ?? null), [1, 2, null], 'the per-repo cap of 2 applies');
});

test('a database made before lanes gains the column on open', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'falcon-store-')), 'falcon.sqlite3');
  const old = new DatabaseSync(path);
  old.exec(`create table jobs(id text primary key, repo text not null, number integer not null, head_sha text not null, base_sha text not null,
    base_ref text not null, status text not null, priority integer not null default 0, attempts integer not null default 0,
    trigger text not null, requested_by text, installation_id integer, lease_owner text, lease_until real,
    ready_after real not null default 0, created_at text not null, updated_at text not null, result_json text, error text, unique(repo, number, head_sha));
    insert into jobs(id,repo,number,head_sha,base_sha,base_ref,status,trigger,created_at,updated_at) values('old','ROKT/x',1,'${'a'.repeat(40)}','${'b'.repeat(40)}','main','queued','poll','2026-01-01','2026-01-01');`);
  old.close();
  const store = new Store(path);
  assert.equal(store.job('old')?.lane, null);
  assert.equal(add(store, 2, 'orbit').lane, 'orbit');
  new Store(path).close(); // A second open must not fail on the column that is already there.
  store.close();
});
