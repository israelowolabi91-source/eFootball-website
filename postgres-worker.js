const { workerData, parentPort } = require('node:worker_threads');
const { Client } = require('pg');

const bytes = new Uint8Array(workerData.buffer);
const state = new Int32Array(workerData.state);
const client = new Client({ connectionString: workerData.connectionString, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 15000 });
let connected;
const connect = async () => {
  if (!connected) connected = client.connect();
  try { await connected; } catch (error) { connected = undefined; throw error; }
};

parentPort.on('message', async (message) => {
  let response;
  try {
    await connect();
    const result = await client.query({ text: message.text, values: message.values || [] });
    response = { ok: true, result: { rows: result.rows, rowCount: result.rowCount } };
  } catch (error) {
    response = { ok: false, error: error.message, code: error.code };
  }
  const encoded = Buffer.from(JSON.stringify(response));
  if (encoded.length > bytes.length) response = { ok: false, error: 'Postgres response exceeded sync buffer size.' };
  const finalBytes = Buffer.from(JSON.stringify(response));
  bytes.set(finalBytes.subarray(0, bytes.length));
  Atomics.store(state, 1, Math.min(finalBytes.length, bytes.length));
  Atomics.store(state, 0, 1);
  Atomics.notify(state, 0);
});
