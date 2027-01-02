const fs = require('node:fs');
const { Client } = require('pg');

const request = JSON.parse(fs.readFileSync(0, 'utf8'));
const client = new Client({ connectionString: request.connectionString, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 15000 });
(async () => {
  try {
    await client.connect();
    const result = await client.query({ text: request.text, values: request.values || [] });
    const finalResult = Array.isArray(result) ? result[result.length - 1] : result;
    process.stdout.write(JSON.stringify({ ok: true, result: { rows: finalResult.rows || [], rowCount: finalResult.rowCount || 0 } }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: error.message, code: error.code }));
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => {});
  }
})().catch((error) => { process.stdout.write(JSON.stringify({ ok: false, error: error.message })); process.exitCode = 1; });
