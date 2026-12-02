const test = require('node:test');
const assert = require('node:assert/strict');
const { createApprovedMatchEmail } = require('../match-approval-email');

const createEmail = (overrides = {}) => createApprovedMatchEmail({
  baseUrl: 'https://league.example',
  recipientName: 'Alex',
  recipientEmail: 'challenger@example.com',
  challengerEmail: 'challenger@example.com',
  challengerTag: 'Alex FC',
  opponentTag: 'Jordan FC',
  challengerScore: 2,
  opponentScore: 1,
  ranked: true,
  ratingChanges: { challenger: 12, opponent: -12 },
  approvedAt: '2026-12-02T10:00:00.000Z',
  link: 'https://league.example/matches.html?access=private-token',
  ...overrides
});

test('approved result email includes the brand, score, recipient rating and private match action', () => {
  const email = createEmail();

  assert.match(email.subject, /Alex FC 2–1 Jordan FC/);
  assert.match(email.html, /src="https:\/\/league\.example\/favicon\.png"/);
  assert.match(email.html, /Alex FC/);
  assert.match(email.html, /2–1/);
  assert.match(email.html, /Your XP \+12/);
  assert.match(email.html, /View your match/);
  assert.match(email.text, /https:\/\/league\.example\/matches\.html\?access=private-token/);
});

test('approved email is personalized for the opponent and escapes untrusted HTML', () => {
  const email = createEmail({
    recipientEmail: 'opponent@example.com',
    challengerTag: '<img src=x onerror=alert(1)>',
    opponentTag: 'Jordan & Co',
    link: 'https://league.example/matches.html?access=a&next=<script>'
  });

  assert.match(email.html, /Your XP -12/);
  assert.match(email.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(email.html, /Jordan &amp; Co/);
  assert.match(email.html, /access=a&amp;next=&lt;script&gt;/);
  assert.doesNotMatch(email.html, /<img src=x onerror=/);
});

test('friendly results clearly state that XP did not change', () => {
  const email = createEmail({ ranked: false, ratingChanges: null });

  assert.match(email.html, /FRIENDLY MATCH/);
  assert.match(email.html, /Friendly result · no XP change/);
});
