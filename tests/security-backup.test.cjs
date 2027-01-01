'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const backup = require('../apps/api/src/security/backup');

const state = () => ({
  updates: [],
  conversations: { '42': { id: '42', messages: [{ text: 'TEST-PRIVATE-TEXT' }] } },
  sends: { x: { status: 'pending' } },
  jobs: [{ stage: 'queued' }],
  staffSessions: { secret: { userId: 'u' } },
  integrationSettingsCipher: { v: 1, iv: 'synthetic-ciphertext' },
  manualPatients: {},
  manualTasks: {},
  audit: []
});

test('Шифрование копии: аутентичность, неверный ключ и безопасные режимы файла', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-backup-unit-'));
  try {
    const keyFile = path.join(dir, 'test.backup-key');
    backup.keygen(keyFile);
    assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
    assert.throws(() => backup.keygen(keyFile));

    const key = backup.readKey(keyFile);
    const source = state();
    const sealed = backup.seal(source, key);
    assert(!sealed.includes(Buffer.from('TEST-PRIVATE-TEXT')));
    const archive = path.join(dir, 'a.crmbak');
    fs.writeFileSync(archive, sealed, { mode: 0o600 });
    assert.deepEqual(backup.readBackup(archive, key).state, source);
    assert.throws(() => backup.readBackup(archive, crypto.randomBytes(32)));
    sealed[sealed.length - 1] ^= 1;
    fs.writeFileSync(archive, sealed);
    assert.throws(() => backup.readBackup(archive, key));

    fs.chmodSync(keyFile, 0o644);
    assert.throws(() => backup.readKey(keyFile));
    const link = path.join(dir, 'link');
    fs.symlinkSync(keyFile, link);
    assert.throws(() => backup.readKey(link));

    const restored = backup.safeForDrill(source);
    assert.deepEqual(restored.staffSessions, {});
    assert.equal(Object.hasOwn(restored, 'integrationSettingsCipher'), false);
    assert.equal(restored.integrationsDisabledForRestoreDrill, true);
    assert.equal(restored.jobs[0].stage, 'done');
    assert.equal(restored.sends.x.status, 'unknown');
    assert.equal(source.jobs[0].stage, 'queued');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Контрольная сумма тренировочного восстановления стабильна и привязана к ключу', () => {
  const key = crypto.randomBytes(32);
  const source = state();
  const sanitized = backup.safeForDrill(source);
  const digest = backup.checksum(sanitized, key);
  assert.match(digest, /^[a-f0-9]{64}$/);

  const reordered = {
    audit: [],
    manualTasks: {},
    manualPatients: {},
    integrationSettingsCipher: { iv: 'synthetic-ciphertext', v: 1 },
    staffSessions: { secret: { userId: 'u' } },
    jobs: [{ stage: 'queued' }],
    sends: { x: { status: 'pending' } },
    conversations: { '42': { messages: [{ text: 'TEST-PRIVATE-TEXT' }], id: '42' } },
    updates: []
  };
  assert.equal(backup.checksum(backup.safeForDrill(reordered), key), digest);
  assert.notEqual(backup.checksum(sanitized, crypto.randomBytes(32)), digest);
  const changed = structuredClone(sanitized);
  changed.conversations['42'].messages[0].text = 'different synthetic text';
  assert.notEqual(backup.checksum(changed, key), digest);
  assert.throws(() => backup.checksum(sanitized, Buffer.alloc(31)));
});

test('Неизвестные команды и отсутствие ключей не раскрывают их значения', () => {
  const result = spawnSync(process.execPath, [
    'scripts/secure-backup.js', 'verify', '--key-file', '/not/exist', '--file', '/not/exist'
  ], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert(!result.stderr.includes('/not/exist'));
});
