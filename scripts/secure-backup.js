'use strict';

// CLI for operators. Never logs connection URLs, decrypted state, or keys.
const fs = require('node:fs');
const { Pool } = require('pg');
const { isDeepStrictEqual } = require('node:util');
const backup = require('../apps/api/src/security/backup');
const relational = require('../apps/api/src/storage/relational-state');

function args(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i];
    const value = rest[i + 1];
    if (!['--key-file', '--file'].includes(key) || !value || options[key]) {
      throw Error('arguments');
    }
    options[key] = value;
  }
  if (!['keygen', 'backup', 'verify', 'restore-drill'].includes(command)
      || !options['--key-file']
      || (command !== 'keygen' && !options['--file'])
      || (command === 'keygen' && options['--file'])) {
    throw Error('arguments');
  }
  return { command, keyFile: options['--key-file'], file: options['--file'] };
}

async function snapshot(url) {
  const pool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 10000 });
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const legacy = await client.query('SELECT payload,md5(payload::text) hash FROM clinic_state WHERE id=1');
      const meta = await client.query('SELECT version,legacy_hash FROM crm_v2.migration_meta WHERE id=1');
      if (legacy.rowCount !== 1 || meta.rowCount !== 1 || meta.rows[0].version !== 1) {
        throw Error('schema');
      }
      const state = relational.join(await relational.readMaps(client));
      if (meta.rows[0].legacy_hash !== legacy.rows[0].hash
          || !isDeepStrictEqual(state, legacy.rows[0].payload)) {
        throw Error('mirror');
      }
      backup.validate(state);
      await client.query('COMMIT');
      return state;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

async function restoreDrill(url, sourceState, key) {
  const pool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 10000 });
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(735812760)');
      const name = (await client.query('SELECT current_database() AS name')).rows[0].name;
      if (!/^[a-zA-Z0-9_]+_restore_test$/.test(name)) throw Error('not_drill_database');
      const relations = await client.query(
        "SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace "
        + "WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema' "
        + "AND c.relkind IN ('r','p','v','m','f','S') LIMIT 1"
      );
      const schema = await client.query("SELECT 1 FROM pg_namespace WHERE nspname='crm_v2'");
      if (relations.rowCount || schema.rowCount) throw Error('not_empty');

      const sanitized = backup.safeForDrill(sourceState);
      const expectedChecksum = backup.checksum(sanitized, key);
      await client.query('CREATE TABLE clinic_state (id integer PRIMARY KEY CHECK (id=1), payload jsonb NOT NULL)');
      await client.query('INSERT INTO clinic_state VALUES (1,$1::jsonb)', [JSON.stringify(sanitized)]);
      const result = await client.query('SELECT payload FROM clinic_state WHERE id=1');
      if (!isDeepStrictEqual(result.rows[0].payload, sanitized)) throw Error('mismatch');

      const restoredChecksum = backup.checksum(result.rows[0].payload, key);
      if (restoredChecksum !== expectedChecksum) throw Error('checksum_mismatch');
      await client.query('COMMIT');
      return {
        counts: backup.counts(result.rows[0].payload),
        expectedChecksum,
        restoredChecksum,
        checksumMatch: true
      };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

async function main() {
  const options = args(process.argv.slice(2));
  if (options.command === 'keygen') {
    backup.keygen(options.keyFile);
    console.log('Ключ создан с правами 0600. Храните его отдельно от копий.');
    return;
  }

  const key = backup.readKey(options.keyFile);
  try {
    if (options.command === 'backup') {
      if (!process.env.DATABASE_URL) throw Error('database_required');
      const state = await snapshot(process.env.DATABASE_URL);
      const bytes = backup.seal(state, key);
      fs.writeFileSync(options.file, bytes, { mode: 0o600, flag: 'wx' });
      console.log(JSON.stringify({ status: 'ok', type: 'encrypted_backup', counts: backup.counts(state) }));
      return;
    }

    const data = backup.readBackup(options.file, key);
    if (options.command === 'verify') {
      console.log(JSON.stringify({ status: 'ok', createdAt: data.createdAt, counts: backup.counts(data.state) }));
      return;
    }

    if (!process.env.TEST_RESTORE_DATABASE_URL) throw Error('test_database_required');
    const restoreStartedAt = new Date();
    const started = process.hrtime.bigint();
    const result = await restoreDrill(process.env.TEST_RESTORE_DATABASE_URL, data.state, key);
    const restoreCompletedAt = new Date();
    const restoreDurationMs = Number((process.hrtime.bigint() - started) / 1000000n);
    console.log(JSON.stringify({
      reportVersion: 1,
      status: 'ok',
      type: 'isolated_application_state_restore_drill',
      backupCreatedAt: data.createdAt,
      restoreStartedAt: restoreStartedAt.toISOString(),
      restoreCompletedAt: restoreCompletedAt.toISOString(),
      restoreDurationMs,
      counts: result.counts,
      expectedStateChecksumHmacSha256: result.expectedChecksum,
      restoredStateChecksumHmacSha256: result.restoredChecksum,
      checksumMatch: result.checksumMatch,
      sessionsRevoked: true,
      pendingJobsDisabled: true,
      integrationsDisabled: true
    }));
  } finally {
    key.fill(0);
  }
}

main().catch(() => {
  console.error('Операция не выполнена. Проверьте ключ, файл, права, подключение и требования к отдельной пустой тестовой базе. Существующие данные не перезаписываются.');
  process.exitCode = 1;
});
