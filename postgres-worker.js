const { workerData, parentPort } = require('node:worker_threads');
const { Client } = require('pg');

const bytes = new Uint8Array(workerData.buffer);
const state = new Int32Array(workerData.state);

let client = null;
let connected = null;

const createClient = () => new Client({
  connectionString: workerData.connectionString,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 15000,
  keepAlive: true
});

const resetClient = async () => {
  const previous = client;
  client = null;
  connected = null;
  if (previous) {
    try { await previous.end(); } catch {}
  }
};

const connect = async () => {
  if (!client) {
    client = createClient();
    client.on('error', () => {
      client = null;
      connected = null;
    });
    connected = client.connect();
  }
  try {
    await connected;
  } catch (error) {
    await resetClient();
    throw error;
  }
};

const isRetryableConnectionError = (error) => {
  if (!error) return false;
  const code = String(error.code || '');
  const message = String(error.message || '');
  return ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', '57P01', '57P02', '57P03', '08006', '08003'].includes(code) ||
    /connection terminated|Client has encountered a connection error|terminating connection/i.test(message);
};

const runQuery = async (message) => {
  await connect();
  const result = await client.query({ text: message.text, values: message.values || [] });
  const finalResult = Array.isArray(result) ? result[result.length - 1] : result;
  return { rows: finalResult?.rows || [], rowCount: finalResult?.rowCount || 0 };
};

parentPort.on('message', async (message) => {
  let response;
  try {
    let result;
    try {
      result = await runQuery(message);
    } catch (error) {
      if (!message.inTransaction && isRetryableConnectionError(error)) {
        await resetClient();
        result = await runQuery(message);
      } else {
        throw error;
      }
    }
    response = { ok: true, result };
  } catch (error) {
    response = { ok: false, error: error.message, code: error.code };
  }

  let finalBytes = Buffer.from(JSON.stringify(response), 'utf8');
  if (finalBytes.length > bytes.length) {
    finalBytes = Buffer.from(JSON.stringify({ ok: false, error: 'Postgres response exceeded sync buffer size.' }), 'utf8');
  }
  bytes.set(finalBytes.subarray(0, bytes.length));
  Atomics.store(state, 1, Math.min(finalBytes.length, bytes.length));
  Atomics.store(state, 0, 1);
  Atomics.notify(state, 0);
});
