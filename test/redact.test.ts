import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redact, safePath } from '../src/core/redact.ts';

test('hides well-known token formats', () => {
  const fake = {
    anthropic: 'sk-ant-api03-' + 'a'.repeat(30),
    aws: 'AKIA' + 'ABCDEFGHIJKLMNOP',
    github: 'ghp_' + 'b'.repeat(36),
    slack: 'xoxb-' + '1234567890-abcdef',
    jwt: 'eyJhbGciOi.' + 'eyJzdWIiOiIx' + '.' + 'c'.repeat(20),
  };
  for (const [name, secret] of Object.entries(fake)) {
    const out = redact(`use ${secret} now`);
    assert.ok(!out.includes(secret), `${name} leaked: ${out}`);
    assert.match(out, /\[hidden\]/);
  }
});

test('hides values assigned to secret-looking names, keeps the name', () => {
  assert.equal(redact('export API_KEY=abc123def'), 'export API_KEY=[hidden]');
  assert.equal(redact('{"password": "hunter2"}'), '{"password": "[hidden]"}');
  assert.equal(redact('DB_PASSWORD="p@ss word"').includes('p@ss'), false);
});

test('hides bearer tokens and passwords in URLs', () => {
  assert.equal(redact('Authorization: Bearer abcdefghijklmnop'), 'Authorization: Bearer [hidden]');
  assert.equal(redact('postgres://user:secretpw@db:5432/x'), 'postgres://user:[hidden]@db:5432/x');
});

test('replaces .env paths', () => {
  assert.equal(redact('cat apps/api/.env.local'), 'cat [secret file]');
  assert.equal(safePath('/repo/.env'), '[secret file]');
  assert.equal(safePath('/repo/src/env.ts'), '/repo/src/env.ts');
});

test('leaves ordinary text alone', () => {
  const text = 'npm run verify && git status --short';
  assert.equal(redact(text), text);
});
