import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePolicy } from '../policy/load.ts';
import { parseUnifiedDiff } from '../evidence/diff.ts';
import { decideVerdict, markLate, renderReview } from './render.ts';
import type { Finding, PullMeta } from '../types.ts';

const meta: PullMeta = { repo: 'acme/demo', number: 7, title: 'T', body: '', author: 'ann', authorType: 'User', draft: false, state: 'open', merged: false, headSha: 'f'.repeat(40), baseSha: 'e'.repeat(40), baseRef: 'main', defaultBranch: 'main', headRef: 'feat', changedFiles: 1, additions: 1, deletions: 1, labels: [], htmlUrl: 'https://github.com/acme/demo/pull/7', cloneUrl: 'https://github.com/acme/demo.git' };
const anchors = parseUnifiedDiff('diff --git a/h.py b/h.py\n--- a/h.py\n+++ b/h.py\n@@ -1,2 +1,2 @@\n-a\n+b\n c\n');
const f = (over: Partial<Finding>): Finding => ({ id: 'abcdef123456', severity: 'high', blocking: true, path: 'h.py', line: 1, side: 'RIGHT', title: 'Bug', scenario: 's', impact: 'i', evidence: 'b', fix: 'x', fingerprint: 'fp', ...over });

test('verdict follows policy mode; verifier can demote a blocking finding', () => {
  const comment = parsePolicy('version: 1\nname: c\nverdict: { mode: comment }', 'c');
  const approve = parsePolicy('version: 1\nname: a\nverdict: { mode: approve }', 'a');
  const rc = parsePolicy('version: 1\nname: r\nverdict: { mode: request_changes }', 'r');
  assert.equal(decideVerdict(comment, [f({})]).verdict, 'comment');
  assert.equal(decideVerdict(rc, [f({})]).verdict, 'request_changes');
  assert.equal(decideVerdict(approve, []).verdict, 'approve');
  assert.equal(decideVerdict(rc, [f({ verified: { real: false, confidence: 0.9, reason: 'guarded upstream' } })]).verdict, 'comment', 'verifier-rejected blocker does not block');
  assert.equal(decideVerdict(comment, []).verdict, 'comment', 'comment mode never approves');
  assert.equal(decideVerdict(approve, [], 'medium').verdict, 'approve', 'medium confidence approves when nothing blocks or holds');
  assert.equal(decideVerdict(approve, [f({ severity: 'medium', blocking: false })], 'medium').verdict, 'comment', 'a P2 still holds at medium confidence');
  assert.equal(decideVerdict(rc, [f({})], 'medium').verdict, 'comment', 'medium confidence never requests changes');
  assert.equal(decideVerdict(approve, [], 'low').verdict, 'comment', 'an incomplete review never approves');
  assert.equal(decideVerdict(rc, [f({})], 'low').verdict, 'comment', 'an incomplete review never requests changes');
});

test('a medium-confidence review renders as comments only with the non-withdrawal notice', () => {
  const policy = parsePolicy('version: 1\nname: p\nverdict: { mode: request_changes }', 'p');
  const out = renderReview(policy, meta, { summary: 'Unsure about the caller.', confidence: 'medium', findings: [f({})], reviewedFiles: ['h.py'], lenses: ['correctness'], questions: [] }, anchors, new Map());
  assert.equal(out.event, 'COMMENT');
  assert.equal(out.checkConclusion, 'neutral');
  assert.match(out.body, /Comments only \(medium confidence\)/);
  assert.match(out.body, /does not withdraw earlier approvals or change requests/);
});

test('render places anchored findings inline, others in the body, and always carries the marker', () => {
  const policy = parsePolicy('version: 1\nname: p\nverdict: { mode: request_changes }', 'p');
  const out = renderReview(policy, meta, { summary: 'Sum', confidence: 'high', findings: [f({}), f({ id: '222222222222', path: 'other.py', line: 40, blocking: false, severity: 'low', fingerprint: 'fp2' })], reviewedFiles: ['h.py'], lenses: ['correctness'], questions: ['Why?'] }, anchors, new Map([['fp2', f({})]]));
  assert.equal(out.event, 'REQUEST_CHANGES');
  assert.equal(out.comments.length, 1);
  assert.equal(out.comments[0]!.findingId, 'abcdef123456');
  assert.match(out.body, /other\.py:40/);
  assert.match(out.body, /still open from an earlier head/);
  assert.match(out.body, /Questions for the author/);
  assert.ok(out.body.endsWith(`<!-- falcon-review:v2 acme/demo#7@${'f'.repeat(40)} -->`));
  assert.equal(out.checkConclusion, 'action_required');
});

test('an override turns a blocking verdict into a comment', () => {
  const approve = parsePolicy('version: 1\nname: a\nverdict: { mode: approve }', 'a');
  assert.deepEqual(decideVerdict(approve, [f({})], 'high', 'lee'), { verdict: 'comment', blocking: [], overridden: true });
  assert.equal(decideVerdict(approve, [], 'high', 'lee').verdict, 'approve');
});

test('an overridden review says who overrode it, and only when something was blocking', () => {
  const rc = parsePolicy('version: 1\nname: r\nverdict: { mode: request_changes }', 'r');
  const out = (findings: Finding[]) => ({ summary: 's', findings, reviewedFiles: ['h.py'], questions: [], confidence: 'high' as const, lenses: ['correctness'] });
  const blocked = renderReview(rc, meta, out([f({})]), anchors, new Map(), 'lee');
  assert.match(blocked.body, /### Falcon review: .*\n\nBlocking findings overridden by @lee's approval\./);
  assert.equal(blocked.event, 'COMMENT');
  assert.equal(blocked.checkConclusion, 'neutral');
  assert.doesNotMatch(renderReview(rc, meta, out([]), anchors, new Map(), 'lee').body, /overridden/);
});

test('approve mode never approves past a blocking-severity finding the verifier disputes', () => {
  const approve = parsePolicy('version: 1\nname: a\nverdict: { mode: approve }', 'a');
  const out = (findings: Finding[]) => ({ summary: 's', findings, reviewedFiles: ['h.py'], questions: [], confidence: 'high' as const, lenses: ['correctness'] });
  for (const verified of [{ real: false, confidence: 0.3, reason: 'cannot see callers' }, { real: false, confidence: 0, reason: 'verifier returned no structured result' }]) {
    const critical = f({ severity: 'critical', verified });
    assert.equal(decideVerdict(approve, [critical]).verdict, 'comment');
    const r = renderReview(approve, meta, out([critical]), anchors, new Map());
    assert.equal(r.event, 'COMMENT');
    assert.equal(r.checkConclusion, 'neutral');
    assert.match(r.body, /### Falcon review: Comments only — 1 blocking finding disputed by the verifier/);
  }
  // A nit is the only finding the bot approves over.
  const clean = renderReview(approve, meta, out([f({ severity: 'info', blocking: false })]), anchors, new Map());
  assert.equal(clean.event, 'APPROVE');
  assert.equal(clean.checkConclusion, 'success');
});

test('an overridden block says so in the headline and marks the render as overridden', () => {
  const approve = parsePolicy('version: 1\nname: a\nverdict: { mode: approve }', 'a');
  const r = renderReview(approve, meta, { summary: 's', findings: [f({})], reviewedFiles: ['h.py'], questions: [], confidence: 'high', lenses: ['correctness'] }, anchors, new Map(), 'lee');
  assert.match(r.body, /^### Falcon review: Blocking findings overridden by @lee/);
  assert.doesNotMatch(r.body, /no blocking findings/i);
  assert.equal(r.overridden, true);
  assert.equal(r.event, 'COMMENT');
});

test('approve mode: only a nit lets the bot approve; P2 and P3 hold the approval', () => {
  const approve = parsePolicy('version: 1\nname: a\nverdict: { mode: approve }', 'a');
  const p2 = f({ severity: 'medium', blocking: false });
  const p3 = f({ severity: 'low', blocking: false });
  const nit = f({ severity: 'info', blocking: false });
  assert.equal(decideVerdict(approve, [p2]).verdict, 'comment');
  assert.equal(decideVerdict(approve, [p3]).verdict, 'comment');
  assert.equal(decideVerdict(approve, [nit]).verdict, 'approve');
  assert.equal(decideVerdict(approve, [nit, p3]).verdict, 'comment');
  const out = { summary: 's', confidence: 'high' as const, findings: [p3, nit], reviewedFiles: ['h.py'], lenses: ['correctness'], questions: [] };
  const held = renderReview(approve, meta, out, anchors, new Map());
  assert.equal(held.event, 'COMMENT');
  assert.match(held.body, /Comments only — 1 finding to fix before Falcon approves/);
  assert.match(held.body, /1 P3, 1 Nit/);
  // A pack may choose to approve over P2 and P3 again.
  const loose = parsePolicy('version: 1\nname: a\nverdict: { mode: approve, holdOn: [] }', 'a');
  assert.equal(decideVerdict(loose, [p2]).verdict, 'approve');
});

test('a comment-only review says why Falcon did not approve and what the author does next', () => {
  const approve = parsePolicy('version: 1\nname: a\nverdict: { mode: approve }', 'a');
  const comment = parsePolicy('version: 1\nname: c\nverdict: { mode: comment }', 'c');
  const base = { summary: 's', confidence: 'high' as const, reviewedFiles: ['h.py'], lenses: ['correctness'], questions: [] };
  const p3 = f({ severity: 'low', blocking: false });
  const held = renderReview(approve, meta, { ...base, findings: [p3] }, anchors, new Map());
  assert.equal(held.notApproved?.title, 'Not approved: 1 finding to fix (1 P3)');
  assert.match(held.body, /\*\*Why Falcon did not approve:\*\* 1 finding \(1 P3\) is open\. A P2 or P3 finding holds Falcon's approval in this repository, and acknowledging a finding does not close it\. To merge: fix it and post the PR link again, or ask a Launch Engineering member to approve this commit\./);
  assert.match(held.comments[0]!.body, /\*\*Holds approval · P3\*\*/);
  const unsure = renderReview(approve, meta, { ...base, confidence: 'medium', findings: [f({})] }, anchors, new Map());
  assert.match(unsure.notApproved!.why, /not sure enough.*To merge: ask a Launch Engineering member to approve this commit\./);
  const incomplete = renderReview(approve, meta, { ...base, confidence: 'low', findings: [] }, anchors, new Map());
  assert.equal(incomplete.notApproved?.title, 'Not approved: Falcon did not finish the review');
  assert.match(incomplete.body, /Comments only \(incomplete review\)/);
  assert.equal(renderReview(approve, meta, { ...base, confidence: 'medium', findings: [] }, anchors, new Map()).event, 'APPROVE', 'a question alone does not stop the merge');
  // A PR the pack keeps for a person: fixing findings never gets Falcon's approval, so the next step is a person.
  const person = renderReview(comment, meta, { ...base, findings: [p3] }, anchors, new Map());
  assert.equal(person.notApproved?.title, "Not approved: needs a person's approval");
  assert.doesNotMatch(person.notApproved!.why, /post the PR link again/);
  const unsettled = renderReview(approve, meta, { ...base, findings: [f({ blocking: false })] }, anchors, new Map());
  assert.equal(unsettled.notApproved?.title, 'Not approved: 1 serious finding not confirmed; a person decides');
  assert.equal(renderReview(approve, meta, { ...base, findings: [] }, anchors, new Map()).notApproved, null, 'an approval needs no reason');
});

test('needsPerson is true only when no fix by the author can get Falcon\'s approval', () => {
  const approve = parsePolicy('version: 1\nname: a\nverdict: { mode: approve }', 'a');
  const comment = parsePolicy('version: 1\nname: c\nverdict: { mode: comment }', 'c');
  const base = { summary: 's', confidence: 'high' as const, reviewedFiles: ['h.py'], lenses: ['correctness'], questions: [] };
  assert.equal(renderReview(approve, meta, { ...base, confidence: 'low', findings: [] }, anchors, new Map()).notApproved?.needsPerson, true, 'a low-confidence review');
  assert.equal(renderReview(comment, meta, { ...base, findings: [] }, anchors, new Map()).notApproved?.needsPerson, true, 'a clean review in comment mode');
  assert.equal(renderReview(comment, meta, { ...base, findings: [f({})] }, anchors, new Map()).notApproved?.needsPerson, true, 'a blocker in comment mode');
  assert.equal(renderReview(approve, meta, { ...base, findings: [f({ severity: 'medium', blocking: false })] }, anchors, new Map()).notApproved?.needsPerson, false, 'the author can fix a P2 that holds the approval');
  assert.equal(renderReview(approve, meta, { ...base, findings: [f({})] }, anchors, new Map()).notApproved, null, 'a high-confidence blocker in approve mode is a change request, with no notApproved');
});

test('the Chat brief lists what is open and the next step, and carries none of the reviewer prose', () => {
  const approve = parsePolicy('version: 1\nname: a\nverdict: { mode: approve }', 'a');
  const base = { summary: 'I found one small problem and nothing that blocks the merge.', confidence: 'high' as const, reviewedFiles: ['h.py'], lenses: ['correctness'], questions: [] };
  const p3 = f({ id: 'p3', severity: 'low', blocking: false, title: 'Form keeps the last person', path: 'web/Ask.tsx', line: 57, fingerprint: 'p3' });
  const nit = f({ id: 'nit', severity: 'info', blocking: false, fingerprint: 'nit' });
  const held = renderReview(approve, meta, { ...base, findings: [nit, p3] }, anchors, new Map());
  assert.equal(held.brief, '• P3 · web/Ask.tsx:57 — Form keeps the last person\n\nTo merge: fix it and post the PR link again, or ask a Launch Engineering member to approve this commit.');
  assert.equal(renderReview(approve, meta, { ...base, findings: [] }, anchors, new Map()).brief, 'No findings.');
  assert.equal(renderReview(approve, meta, { ...base, findings: [nit] }, anchors, new Map()).brief, '1 nit in the full review. None needs a fix.');
  const blocked = renderReview(approve, meta, { ...base, findings: [p3, f({})] }, anchors, new Map());
  assert.match(blocked.brief, /^• P1 · .*\n• P3 · web\/Ask\.tsx:57 — Form keeps the last person\n\nTo merge: fix them and post the PR link again\.$/, 'blocking first, then the rest');
  const unsure = renderReview(approve, meta, { ...base, confidence: 'medium', findings: [], questions: ['Does  the caller\nretry?'] }, anchors, new Map());
  assert.equal(unsure.brief, 'No findings.\n\nQuestions for the author:\n• Does the caller retry?', 'an approval still shows the open questions');
  const many = renderReview(approve, meta, { ...base, findings: Array.from({ length: 7 }, (_, i) => f({ id: `m${i}`, severity: 'medium', blocking: false, fingerprint: `m${i}` })) }, anchors, new Map());
  assert.match(many.brief, /(• P2 .*\n){5}• 2 more in the full review\n\nTo merge: fix them/);
});

test('a late finding is a P3 on a line that did not change since the last reviewed commit', () => {
  // The fix since the last review changed line 2 of h.py and nothing else.
  const since = parseUnifiedDiff('diff --git a/h.py b/h.py\n--- a/h.py\n+++ b/h.py\n@@ -2 +2 @@\n-old\n+new\n');
  const p3 = (over: Partial<Finding>) => f({ severity: 'low', blocking: false, line: 9, evidence: 'x = 1', ...over });
  const late = (finding: Finding, prior: Finding[] = []) => { markLate([finding], since, prior); return finding.late; };
  assert.equal(late(p3({})), true, 'the reviewer passed line 9 in the earlier round');
  assert.equal(late(p3({ line: 2 })), false, 'a finding on a line the fix changed holds');
  assert.equal(late(p3({ path: 'other.py' })), true, 'a file the fix did not touch');
  assert.equal(late(p3({ severity: 'medium' })), false, 'a P2 holds whenever it is found');
  assert.equal(late(p3({ severity: 'high', blocking: true })), false);
  assert.equal(late(p3({ side: 'LEFT' })), false, 'a deleted line is part of a change');
  // The last review held on line 2 and the fix changed it: that review is answered.
  assert.equal(late(p3({}), [p3({ line: 2 })]), true);
  // The last review held on line 5 and nobody touched it. The reviewer now cites line 9 for it, in other words.
  assert.equal(late(p3({ title: 'Reworded' }), [p3({ line: 5 })]), false, 'an unanswered review makes nothing late');
  assert.equal(late(p3({}), [p3({ line: 5, severity: 'medium' })]), false);
  assert.equal(late(p3({}), [p3({ line: 5, late: true })]), true, 'a late finding of the last review asks for no answer');
  assert.equal(late(p3({}), [p3({ line: 5, severity: 'info' })]), true, 'nor does a nit');
});

test('a late finding is shown and does not hold the approval; a finding on a changed line still does', () => {
  const approve = parsePolicy('version: 1\nname: a\nverdict: { mode: approve }', 'a');
  const base = { summary: 's', confidence: 'high' as const, reviewedFiles: ['h.py'], lenses: ['correctness'], questions: [] };
  const lateP3 = f({ id: 'late', severity: 'low', blocking: false, late: true, title: 'Bare refusal text', fingerprint: 'late' });
  const only = renderReview(approve, meta, { ...base, findings: [lateP3] }, anchors, new Map());
  assert.equal(only.event, 'APPROVE');
  assert.equal(only.notApproved, null);
  assert.match(only.body, /### Falcon review: Approved — 1 late finding open/);
  assert.match(only.body, /\*\*Late finding:\*\* found after the first review, on a line that has not changed since the last reviewed commit\./);
  assert.match(only.comments[0]!.body, /\*\*Late finding, does not hold approval · P3\*\*/);
  assert.match(only.brief, /^• P3 \(late\) · h\.py:1 — Bare refusal text\n\nLate: found after the first review.*Fix it here or in a follow-up\.$/);
  const mixed = renderReview(approve, meta, { ...base, findings: [lateP3, f({ id: 'new', severity: 'low', blocking: false, fingerprint: 'new' })] }, anchors, new Map());
  assert.equal(mixed.event, 'COMMENT');
  assert.equal(mixed.notApproved?.title, 'Not approved: 1 finding to fix (1 P3)', 'the count is the findings that hold');
  assert.match(mixed.brief, /To merge: fix it and post the PR link again/);
});

test('a finding under an advisory rule is shown but never blocks or holds the approval', () => {
  const policy = parsePolicy('version: 1\nname: p\nverdict: { mode: approve, advisoryRules: [docs] }', 'p');
  const docs = f({ ruleId: 'docs', blocking: false });
  assert.equal(decideVerdict(policy, [docs]).verdict, 'approve', 'a P1 under an advisory rule does not stop the PR');
  assert.equal(decideVerdict(policy, [f({ ruleId: 'docs', severity: 'medium', blocking: false })]).verdict, 'approve', 'nor does a P2');
  assert.equal(decideVerdict(policy, [docs, f({ ruleId: 'other', severity: 'medium', blocking: false })]).verdict, 'comment', 'a P2 under another rule still holds');
  assert.equal(decideVerdict(policy, [docs, f({ ruleId: 'other', blocking: false })]).verdict, 'comment', 'an unconfirmed P1 under another rule still goes to a person');
  const out = renderReview(policy, meta, { summary: 'S', confidence: 'high', findings: [docs], reviewedFiles: ['h.py'], lenses: ['correctness'], questions: [] }, anchors, new Map());
  assert.equal(out.event, 'APPROVE');
  assert.match(out.comments[0]!.body, /Advisory, does not hold approval · P1 · docs/);
  assert.match(out.brief, /P1 \(advisory\)/);
});
