require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const SQLite = require('better-sqlite3');

const root = path.join(__dirname, '..');
const source = path.join(root, 'data', 'efootball.sqlite');
const backup = process.env.MIGRATION_BACKUP_PATH;
const databaseUrl = String(process.env.DATABASE_URL || '').trim();
if (!databaseUrl) throw new Error('DATABASE_URL is required.');
if (!backup || !fs.existsSync(backup)) throw new Error('Set MIGRATION_BACKUP_PATH to a verified backup copy before migrating.');
if (!fs.existsSync(source)) throw new Error(`SQLite source not found: ${source}`);

const serverSource = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const schemaMatch = serverSource.match(/database\.exec\(`([\s\S]*?)`\);/);
if (!schemaMatch) throw new Error('Could not find the application schema.');
const schema = schemaMatch[1].replace(/COLLATE NOCASE/gi, '').replace(/\browid\b/gi, 'ctid').replace(/\bINTEGER\b/gi, 'BIGINT');

const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
const client = new Client({ connectionString: databaseUrl, ssl: { rejectUnauthorized: false } });
const sqlite = new SQLite(source, { readonly: true });

(async () => {
  await client.connect();
  await client.query(schema);
  await client.query('ALTER TABLE users ALTER COLUMN verification_expires TYPE BIGINT');
  await client.query('ALTER TABLE users ALTER COLUMN session_expires TYPE BIGINT');
  await client.query('BEGIN');
  try {
    const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((row) => row.name).filter((name) => name !== 'app_migrations');
    for (const table of tables) {
      const columns = sqlite.prepare(`PRAGMA table_info(${quote(table)})`).all().map((row) => row.name);
      if (!columns.length) continue;
      const rows = sqlite.prepare(`SELECT * FROM ${quote(table)}`).all();
      for (const row of rows) {
        const fields = columns.map(quote).join(', ');
        const placeholders = columns.map((_, index) => `$${index + 1}`).join(', ');
        await client.query(`INSERT INTO ${quote(table)} (${fields}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`, columns.map((column) => row[column]));
      }
      console.log(`${table}: ${rows.length} rows copied`);
    }
    const usersPath = path.join(root, 'data', 'users.json');
    if (fs.existsSync(usersPath)) {
      const users = JSON.parse(fs.readFileSync(usersPath, 'utf8'));
      for (const [email, profile] of Object.entries(users)) {
        const p = { ...profile, email: profile.email || email };
        await client.query(`INSERT INTO users (email, name, gamer_name, verified, wins, draws, losses, password_hash, verification_token_hash, verification_expires, session_token_hash, session_expires, profile_json) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(email) DO NOTHING`, [p.email, p.firstName || p.name || '', p.gamerTag || p.gamerName || '', p.verified ? 1 : 0, Number(p.wins) || 0, Number(p.draws) || 0, Number(p.losses) || 0, p.passwordHash || null, p.verificationTokenHash || null, p.verificationExpires || null, p.sessionTokenHash || null, p.sessionExpires || null, JSON.stringify(p)]);
      }
      console.log(`users.json: ${Object.keys(users).length} profiles checked`);
    }
    const challengesPath = path.join(root, 'data', 'challenges.json');
    if (fs.existsSync(challengesPath)) {
      const matches = JSON.parse(fs.readFileSync(challengesPath, 'utf8'));
      for (const [id, match] of Object.entries(matches)) await client.query('INSERT INTO match_records (id, data_json, updated_at) VALUES ($1, $2, $3) ON CONFLICT(id) DO NOTHING', [id, JSON.stringify(match), new Date().toISOString()]);
      console.log(`challenges.json: ${Object.keys(matches).length} match records checked`);
    }
    await client.query(`INSERT INTO app_migrations (name, completed_at) VALUES ('neon-migration-v1', $1) ON CONFLICT(name) DO NOTHING`, [new Date().toISOString()]);
    await client.query('COMMIT');
    console.log('Migration completed. Source files were not modified or deleted.');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    sqlite.close();
    await client.end();
  }
})().catch((error) => { console.error(error.message); process.exitCode = 1; });
