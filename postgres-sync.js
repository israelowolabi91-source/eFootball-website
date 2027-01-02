const { spawnSync } = require('node:child_process');
const path = require('node:path');

// Synchronous facade used by the existing request handlers. The worker keeps one
// Postgres connection alive while the main thread retains the original API.
class PostgresSync {
  constructor(connectionString) {
    if (!connectionString) throw new Error('DATABASE_URL is required. Configure Neon before starting the server.');
    this.connectionString = connectionString;
  }
  request(type, payload = {}) {
    const result = spawnSync(process.execPath, [path.join(__dirname, 'postgres-query.js')], {
      input: JSON.stringify({ connectionString: this.connectionString, text: payload.text, values: payload.values || [] }),
      encoding: 'utf8', timeout: 30000, windowsHide: true
    });
    if (result.error) throw result.error;
    const response = JSON.parse(result.stdout || '{}');
    if (!response.ok) throw Object.assign(new Error(response.error), { code: response.code });
    return response.result;
  }
  checkReady() { this.request('query', { text: 'SELECT 1' }); return true; }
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
      get: (...values) => { const query = this.parameters(normalized, values); return this.request('query', query).rows[0]; },
      all: (...values) => { const query = this.parameters(normalized, values); return this.request('query', query).rows; },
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
      const converted = text.replace(/@([A-Za-z_][A-Za-z0-9_]*)/g, (_, name) => { names.push(name); return `$${names.length}`; });
      return { text: converted, values: names.map((name) => named[name]) };
    }
    let index = 0;
    return { text: text.replace(/\?/g, () => `$${++index}`), values };
  }
  transaction(fn) {
    return (...args) => {
      this.request('query', { text: 'BEGIN' });
      try { const result = fn(...args); this.request('query', { text: 'COMMIT' }); return result; }
      catch (error) { try { this.request('query', { text: 'ROLLBACK' }); } catch {} throw error; }
    };
  }
}

module.exports = PostgresSync;
