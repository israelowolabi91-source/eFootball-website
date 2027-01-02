const { Worker } = require('node:worker_threads');
const path = require('node:path');

const RESPONSE_BUFFER_BYTES = 16 * 1024 * 1024; // 16 MB

// Synchronous facade backed by a single persistent Postgres connection in a worker thread.
class PostgresSync {
  constructor(connectionString) {
    if (!connectionString) throw new Error('DATABASE_URL is required. Configure Neon before starting the server.');
    this.connectionString = connectionString;
    this.buffer = new SharedArrayBuffer(RESPONSE_BUFFER_BYTES);
    this.stateBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
    this.state = new Int32Array(this.stateBuffer);
    this.bytes = new Uint8Array(this.buffer);
    this.inTransaction = false;
    this.worker = new Worker(path.join(__dirname, 'postgres-worker.js'), {
      workerData: {
        connectionString: this.connectionString,
        buffer: this.buffer,
        state: this.stateBuffer
      }
    });
    this.worker.unref();
  }

  request(type, payload = {}) {
    Atomics.store(this.state, 0, 0);
    Atomics.store(this.state, 1, 0);
    this.worker.postMessage({
      type,
      text: payload.text,
      values: payload.values || [],
      inTransaction: this.inTransaction
    });
    const waitResult = Atomics.wait(this.state, 0, 0, 30000);
    if (waitResult === 'timed-out') {
      throw new Error('Postgres query timed out after 30000ms.');
    }
    const length = Atomics.load(this.state, 1);
    const jsonText = Buffer.from(this.bytes.subarray(0, length)).toString('utf8');
    const response = JSON.parse(jsonText || '{}');
    if (!response.ok) throw Object.assign(new Error(response.error || 'Postgres query failed.'), { code: response.code });
    return response.result;
  }

  checkReady() {
    this.request('query', { text: 'SELECT 1' });
    return true;
  }

  exec(text) {
    return this.request('query', { text: String(text) });
  }

  pragma(value) {
    const match = /^table_info\(([^)]+)\)$/i.exec(String(value).trim());
    if (!match) return [];
    return this.prepare(`SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ? ORDER BY ordinal_position`).all(match[1]);
  }

  prepare(text) {
    const normalized = text.replace(/\browid\b/gi, 'ctid');
    return {
      get: (...values) => {
        const query = this.parameters(normalized, values);
        return this.request('query', query).rows[0];
      },
      all: (...values) => {
        const query = this.parameters(normalized, values);
        return this.request('query', query).rows;
      },
      run: (...values) => {
        const result = this.request('query', this.parameters(normalized, values));
        return { changes: result.rowCount, lastInsertRowid: null };
      }
    };
  }

  parameters(text, values) {
    if (values.length === 1 && values[0] && typeof values[0] === 'object' && !Buffer.isBuffer(values[0])) {
      const named = values[0];
      const names = [];
      const converted = text.replace(/@([A-Za-z_][A-Za-z0-9_]*)/g, (_, name) => {
        names.push(name);
        return `$${names.length}`;
      });
      return { text: converted, values: names.map((name) => named[name]) };
    }
    let index = 0;
    return { text: text.replace(/\?/g, () => `$${++index}`), values };
  }

  transaction(fn) {
    return (...args) => {
      this.inTransaction = true;
      this.request('query', { text: 'BEGIN' });
      try {
        const result = fn(...args);
        this.request('query', { text: 'COMMIT' });
        return result;
      } catch (error) {
        try { this.request('query', { text: 'ROLLBACK' }); } catch {}
        throw error;
      } finally {
        this.inTransaction = false;
      }
    };
  }
}

module.exports = PostgresSync;
