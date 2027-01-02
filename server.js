require('dotenv').config();

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const express = require('express');
const compression = require('compression');
const Database = require('./postgres-sync');
const bcrypt = require('bcryptjs');
const { rateLimit } = require('express-rate-limit');
const nodemailer = require('nodemailer');
const { OAuth2Client } = require('google-auth-library');
const LEAGUE_CONFIG = require('./site-config');
const { createApprovedMatchEmail } = require('./match-approval-email');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(compression());
const PORT = Number(process.env.PORT || 3000);
const configuredBaseUrl = String(process.env.BASE_URL || `http://localhost:${PORT}`).trim().replace(/\/+$/, '');
let parsedBaseUrl;
try { parsedBaseUrl = new URL(configuredBaseUrl); }
catch { throw new Error('BASE_URL must be a valid absolute URL for public site and email links.'); }
const localBaseHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
if (process.env.NODE_ENV === 'production' && parsedBaseUrl.protocol !== 'https:' && !localBaseHosts.has(parsedBaseUrl.hostname)) {
  throw new Error('BASE_URL must use HTTPS in production so email and match links use a trusted secure origin.');
}
const BASE_URL = parsedBaseUrl.origin;
const requestBaseUrl = (req) => {
  // A local BASE_URL is useful during development, but it must not be placed
  // in links sent to a real inbox. On the deployed host, use the forwarded
  // public host so verification and reset links open the running website.
  if (!localBaseHosts.has(parsedBaseUrl.hostname)) return BASE_URL;
  const forwardedHost = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  if (!forwardedHost || !/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(forwardedHost)) return BASE_URL;
  const forwardedProtocol = String(req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim().toLowerCase();
  const protocol = forwardedProtocol === 'https' ? 'https' : 'http';
  return `${protocol}://${forwardedHost}`;
};
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const USERS_FILE = process.env.USERS_FILE || path.join(DATA_DIR, 'users.json');
const DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
const MATCHES_FILE = process.env.MATCHES_FILE || path.join(DATA_DIR, 'challenges.json');
const EVIDENCE_DIR = process.env.MATCH_EVIDENCE_DIR || path.join(DATA_DIR, 'match-evidence');
const PROFILE_PHOTO_DIR = process.env.PROFILE_PHOTO_DIR || path.join(DATA_DIR, 'player-photos');
const COMMUNITY_MEDIA_DIR = process.env.COMMUNITY_MEDIA_DIR || path.join(DATA_DIR, 'community-media');
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const OWNER_EMAIL = String(process.env.OWNER_EMAIL || '').trim().toLowerCase();
const OWNER_REVIEW_TOKEN = String(process.env.OWNER_REVIEW_TOKEN || '');
const ADMIN_KEY = String(process.env.ADMIN_KEY || '').trim();
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || '').trim();
const ADMIN_CONSOLE_PASSWORD = String(process.env.ADMIN_CONSOLE_PASSWORD || '');
const ADMIN_SESSION_COOKIE = 'tim_admin_console';
const adminConsoleSessions = new Map();
const SESSION_COOKIE = 'tim_league_session';
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;
const playerPresence = new Map();
const PLAYER_PRESENCE_TTL = 2 * 60 * 1000;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
const LOGIN_FAILURE_LIMIT = 5;
const scrypt = promisify(crypto.scrypt);
const googleClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;
const loginFailures = new Map();
const challengeRequestsByIp = new Map();
const challengeRequestsByUser = new Map();
const resendRequestsByMatch = new Map();
const cloudinaryConfigured = Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);
const cloudinaryImageDelivery = (url) => {
  if (typeof url !== 'string' || !/^https:\/\/res\.cloudinary\.com\//i.test(url)) return url;
  return url.replace('/upload/', '/upload/f_jpg,q_auto/');
};

const detectUploadType = (contents) => {
  if (!Buffer.isBuffer(contents) || contents.length < 4) return null;
  if (contents.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { kind: 'image', contentType: 'image/png' };
  if (contents[0] === 0xff && contents[1] === 0xd8 && contents[2] === 0xff) return { kind: 'image', contentType: 'image/jpeg' };
  if (contents.toString('ascii', 0, 3) === 'GIF') return { kind: 'image', contentType: 'image/gif' };
  if (contents.toString('ascii', 0, 2) === 'BM') return { kind: 'image', contentType: 'image/bmp' };
  if (contents.toString('ascii', 0, 4) === 'RIFF' && contents.toString('ascii', 8, 12) === 'WEBP') return { kind: 'image', contentType: 'image/webp' };
  if ((contents[0] === 0x49 && contents[1] === 0x49 && contents[2] === 0x2a && contents[3] === 0x00)
    || (contents[0] === 0x4d && contents[1] === 0x4d && contents[2] === 0x00 && contents[3] === 0x2a)) return { kind: 'image', contentType: 'image/tiff' };
  if (contents.length >= 12 && contents.toString('ascii', 4, 8) === 'ftyp') {
    const brand = contents.toString('ascii', 8, 12).toLowerCase();
    if (['avif', 'avis'].includes(brand)) return { kind: 'image', contentType: 'image/avif' };
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) return { kind: 'image', contentType: 'image/heic' };
    if (['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'dash'].includes(brand)) return { kind: 'video', contentType: 'video/mp4' };
    if (['qt  '].includes(brand)) return { kind: 'video', contentType: 'video/quicktime' };
  }
  if (contents.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return { kind: 'video', contentType: 'video/webm' };
  return null;
};

const uploadToCloudinary = async (contents, contentType, resourceType = 'image') => {
  if (!cloudinaryConfigured) throw new Error('Cloudinary is not configured. Add CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.');
  const timestamp = Math.floor(Date.now() / 1000);
  const folder = 'tim-efootball-league';
  const signature = crypto.createHash('sha1').update(`folder=${folder}&timestamp=${timestamp}${process.env.CLOUDINARY_API_SECRET}`).digest('hex');
  const form = new FormData();
  form.append('file', new Blob([contents], { type: contentType }), `upload.${contentType.split('/')[1] || 'bin'}`);
  form.append('api_key', process.env.CLOUDINARY_API_KEY);
  form.append('timestamp', String(timestamp));
  form.append('folder', folder);
  form.append('signature', signature);
  const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(process.env.CLOUDINARY_CLOUD_NAME)}/${resourceType}/upload`, { method: 'POST', body: form, signal: AbortSignal.timeout(120000) });
  const result = await response.json();
  if (!response.ok || !result.secure_url) throw new Error('Cloudinary upload failed.');
  return { url: result.secure_url, deliveryUrl: resourceType === 'image' ? cloudinaryImageDelivery(result.secure_url) : result.secure_url };
};

fs.mkdirSync(path.dirname(USERS_FILE), { recursive: true });
if (!fs.existsSync(MATCHES_FILE)) {
  fs.writeFileSync(MATCHES_FILE, '{}', { mode: 0o600 });
}
fs.mkdirSync(EVIDENCE_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(PROFILE_PHOTO_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(COMMUNITY_MEDIA_DIR, { recursive: true, mode: 0o700 });

const database = new Database(DATABASE_URL);
database.exec(`
  CREATE TABLE IF NOT EXISTS site_content (
    key TEXT PRIMARY KEY,
    content_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS member_tournaments (
    id TEXT PRIMARY KEY,
    owner_email TEXT NOT NULL,
    owner_name TEXT NOT NULL,
    title TEXT NOT NULL,
    format TEXT NOT NULL,
    player_limit INTEGER NOT NULL,
    starts_at TEXT NOT NULL DEFAULT '',
    details TEXT NOT NULL DEFAULT '',
    event_kind TEXT NOT NULL DEFAULT 'tournament',
    platform TEXT NOT NULL DEFAULT 'Any platform',
    registration_deadline TEXT NOT NULL DEFAULT '',
    prize TEXT NOT NULL DEFAULT '',
    rules TEXT NOT NULL DEFAULT '',
    settings_json TEXT NOT NULL DEFAULT '{}',
    review_status TEXT NOT NULL DEFAULT 'pending',
    admin_note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_member_tournaments_created ON member_tournaments(created_at DESC);
  CREATE TABLE IF NOT EXISTS member_tournament_entries (
    tournament_id TEXT NOT NULL REFERENCES member_tournaments(id) ON DELETE CASCADE,
    user_email TEXT NOT NULL,
    player_name TEXT NOT NULL,
    joined_at TEXT NOT NULL,
    PRIMARY KEY (tournament_id, user_email)
  );
  CREATE TABLE IF NOT EXISTS clans (
    id TEXT PRIMARY KEY,
    owner_email TEXT NOT NULL,
    name TEXT NOT NULL,
    tag TEXT NOT NULL UNIQUE,
    about TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT 'Any platform',
    review_status TEXT NOT NULL DEFAULT 'pending',
    admin_note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS clan_members (
    clan_id TEXT NOT NULL REFERENCES clans(id) ON DELETE CASCADE,
    user_email TEXT NOT NULL,
    member_role TEXT NOT NULL DEFAULT 'member',
    joined_at TEXT NOT NULL,
    PRIMARY KEY (clan_id, user_email)
  );
  CREATE TABLE IF NOT EXISTS clan_statuses (
    id TEXT PRIMARY KEY,
    clan_id TEXT NOT NULL REFERENCES clans(id) ON DELETE CASCADE,
    author_email TEXT NOT NULL,
    message TEXT NOT NULL CHECK(length(message) BETWEEN 1 AND 500),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS player_follows (
    follower_email TEXT NOT NULL,
    following_email TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (follower_email, following_email)
  );
  CREATE TABLE IF NOT EXISTS player_statuses (
    id TEXT PRIMARY KEY,
    author_email TEXT NOT NULL,
    caption TEXT NOT NULL DEFAULT '',
    media_url TEXT,
    media_type TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_player_statuses_expiry ON player_statuses(expires_at DESC);
  CREATE INDEX IF NOT EXISTS idx_clan_statuses_expiry ON clan_statuses(expires_at DESC);
  CREATE TABLE IF NOT EXISTS users (
    email TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    gamer_name TEXT NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0,
    wins INTEGER NOT NULL DEFAULT 0,
    draws INTEGER NOT NULL DEFAULT 0,
    losses INTEGER NOT NULL DEFAULT 0,
    password_hash TEXT,
    verification_token_hash TEXT,
    verification_expires INTEGER,
    session_token_hash TEXT,
    session_expires INTEGER,
    profile_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_migrations (
    name TEXT PRIMARY KEY,
    completed_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS match_records (
    id TEXT PRIMARY KEY,
    data_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS admin_activity (
    id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_id TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS player_reports (
    id TEXT PRIMARY KEY,
    match_id TEXT NOT NULL,
    reporter_email TEXT NOT NULL,
    reported_email TEXT NOT NULL,
    reason TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL,
    reviewed_at TEXT,
    UNIQUE (match_id, reporter_email)
  );
  CREATE TABLE IF NOT EXISTS match_chat_messages (
    id TEXT PRIMARY KEY,
    match_id TEXT NOT NULL,
    sender_email TEXT NOT NULL,
    message TEXT NOT NULL CHECK(length(message) BETWEEN 1 AND 500),
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_match_chat_match_created
    ON match_chat_messages (match_id, created_at);
  CREATE TABLE IF NOT EXISTS community_posts (
    id TEXT PRIMARY KEY,
    author_email TEXT NOT NULL,
    post_type TEXT NOT NULL CHECK (post_type IN ('news', 'discussion', 'looking-friendly', 'looking-ranked')),
    message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 1200),
    image_file TEXT,
    image_content_type TEXT,
    created_at TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '',
    is_pinned INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_community_posts_created
    ON community_posts (created_at DESC);
  CREATE TABLE IF NOT EXISTS community_post_reactions (
    post_id TEXT NOT NULL REFERENCES community_posts(id) ON DELETE CASCADE,
    user_email TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (post_id, user_email)
  );
  CREATE TABLE IF NOT EXISTS community_post_comments (
    id TEXT PRIMARY KEY,
    post_id TEXT NOT NULL REFERENCES community_posts(id) ON DELETE CASCADE,
    parent_id TEXT REFERENCES community_post_comments(id) ON DELETE CASCADE,
    author_email TEXT NOT NULL,
    message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
    created_at TEXT NOT NULL,
    updated_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_community_post_comments_post_created
    ON community_post_comments (post_id, created_at);
  CREATE TABLE IF NOT EXISTS community_post_reports (
    id TEXT PRIMARY KEY,
    post_id TEXT NOT NULL REFERENCES community_posts(id) ON DELETE CASCADE,
    reporter_email TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL,
    UNIQUE (post_id, reporter_email)
  );
  CREATE TABLE IF NOT EXISTS community_chat_messages (
    id TEXT PRIMARY KEY,
    sender_email TEXT NOT NULL,
    message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_community_chat_created
    ON community_chat_messages (created_at DESC);
  CREATE TABLE IF NOT EXISTS community_match_clips (
    id TEXT PRIMARY KEY,
    match_id TEXT NOT NULL,
    uploader_email TEXT NOT NULL,
    file_name TEXT,
    content_type TEXT,
    external_url TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (match_id, uploader_email),
    CHECK (
      (file_name IS NOT NULL AND content_type IS NOT NULL AND external_url IS NULL) OR
      (file_name IS NULL AND content_type IS NULL AND external_url IS NOT NULL)
    )
  );
  CREATE INDEX IF NOT EXISTS idx_community_match_clips_created
    ON community_match_clips (created_at DESC);
  CREATE TABLE IF NOT EXISTS profile_feedback (
    id TEXT PRIMARY KEY,
    sender_email TEXT NOT NULL,
    category TEXT NOT NULL CHECK (category IN ('suggestion', 'bug', 'general')),
    title TEXT NOT NULL CHECK (length(title) BETWEEN 3 AND 100),
    message TEXT NOT NULL CHECK (length(message) BETWEEN 10 AND 1200),
    status TEXT NOT NULL DEFAULT 'received'
      CHECK (status IN ('received', 'reviewing', 'planned', 'implemented', 'not-planned')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_profile_feedback_sender_created
    ON profile_feedback (sender_email, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_profile_feedback_created
    ON profile_feedback (created_at DESC);
  CREATE TABLE IF NOT EXISTS user_notifications (
    id TEXT PRIMARY KEY,
    user_email TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'message',
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    link TEXT NOT NULL DEFAULT '',
    sender_name TEXT NOT NULL DEFAULT 'League System',
    is_read INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_user_notifications_user_created
    ON user_notifications (user_email, created_at DESC);
  ALTER TABLE member_tournaments ADD COLUMN IF NOT EXISTS event_kind TEXT NOT NULL DEFAULT 'tournament';
  ALTER TABLE member_tournaments ADD COLUMN IF NOT EXISTS platform TEXT NOT NULL DEFAULT 'Any platform';
  ALTER TABLE member_tournaments ADD COLUMN IF NOT EXISTS registration_deadline TEXT NOT NULL DEFAULT '';
  ALTER TABLE member_tournaments ADD COLUMN IF NOT EXISTS prize TEXT NOT NULL DEFAULT '';
  ALTER TABLE member_tournaments ADD COLUMN IF NOT EXISTS rules TEXT NOT NULL DEFAULT '';
  ALTER TABLE member_tournaments ADD COLUMN IF NOT EXISTS settings_json TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE member_tournaments ADD COLUMN IF NOT EXISTS review_status TEXT NOT NULL DEFAULT 'pending';
  ALTER TABLE member_tournaments ADD COLUMN IF NOT EXISTS admin_note TEXT NOT NULL DEFAULT '';
  ALTER TABLE community_posts ADD COLUMN IF NOT EXISTS tags TEXT NOT NULL DEFAULT '';
  ALTER TABLE community_posts ADD COLUMN IF NOT EXISTS is_pinned INTEGER NOT NULL DEFAULT 0;
`);
const isUniqueViolation = (error) => error?.code === '23505' || String(error?.code || '').startsWith('SQLITE_CONSTRAINT_UNIQUE') || String(error?.code || '').startsWith('SQLITE_CONSTRAINT_PRIMARYKEY');
const isConstraintViolation = (error) => ['23505', '23503', '23502', '23514'].includes(error?.code) || String(error?.code || '').startsWith('SQLITE_CONSTRAINT');
const insertUserNotification = database.prepare(`
  INSERT INTO user_notifications (id, user_email, kind, title, body, link, sender_name, is_read, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
`);
const createUserNotification = (userEmail, { kind = 'message', title = 'Notification', body = '', link = '', senderName = 'League System' } = {}) => {
  const email = String(userEmail || '').trim().toLowerCase();
  if (!email) return;
  try {
    insertUserNotification.run(
      `notif-${crypto.randomUUID()}`,
      email,
      String(kind || 'message').slice(0, 32),
      String(title || 'Notification').slice(0, 140),
      String(body || '').slice(0, 600),
      String(link || '').slice(0, 300),
      String(senderName || 'League System').slice(0, 80),
      new Date().toISOString()
    );
  } catch (error) {
    console.error('Could not create user notification:', error.message);
  }
};
const selectSiteContent = database.prepare('SELECT content_json FROM site_content WHERE key = ?');
const upsertSiteContent = database.prepare(`
  INSERT INTO site_content (key, content_json, updated_at)
  VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET
    content_json = excluded.content_json,
    updated_at = excluded.updated_at
`);
const getSiteContent = (key, fallback = null) => {
  try {
    const row = selectSiteContent.get(key);
    return row ? JSON.parse(row.content_json) : fallback;
  } catch {
    return fallback;
  }
};
const setSiteContent = (key, value) => {
  upsertSiteContent.run(key, JSON.stringify(value), new Date().toISOString());
};
const selectUsers = database.prepare('SELECT email, password_hash, profile_json FROM users');
const selectSessionUser = database.prepare('SELECT profile_json FROM users WHERE session_token_hash = ? LIMIT 1');
const selectPlayerReport = database.prepare('SELECT 1 FROM player_reports WHERE match_id = ? AND reporter_email = ?');
const selectMatchChatMessages = database.prepare(`
  SELECT id, sender_email, message, created_at
  FROM match_chat_messages
  WHERE match_id = ?
    ORDER BY created_at DESC, ctid DESC
  LIMIT 100
`);
const insertMatchChatMessage = database.prepare(`
  INSERT INTO match_chat_messages (id, match_id, sender_email, message, created_at)
  VALUES (@id, @matchId, @senderEmail, @message, @createdAt)
`);
const trimMatchChatMessages = database.prepare(`
  DELETE FROM match_chat_messages
  WHERE match_id = ?
    AND id NOT IN (
      SELECT id FROM match_chat_messages
      WHERE match_id = ?
      ORDER BY created_at DESC, ctid DESC
      LIMIT 100
    )
`);
const deleteMatchChatMessages = database.prepare('DELETE FROM match_chat_messages WHERE match_id = ?');
const insertPlayerReport = database.prepare(`
  INSERT INTO player_reports (id, match_id, reporter_email, reported_email, reason, details, status, created_at)
  VALUES (@id, @matchId, @reporterEmail, @reportedEmail, @reason, @details, 'open', @createdAt)
`);
const userParameters = (email, user) => {
  const profile = { ...user, email: user.email || email };
  return {
    email: profile.email,
    name: profile.firstName || profile.name || '',
    gamerName: profile.gamerTag || profile.gamerName || '',
    verified: profile.verified ? 1 : 0,
    wins: Number.isSafeInteger(profile.wins) ? profile.wins : 0,
    draws: Number.isSafeInteger(profile.draws) ? profile.draws : 0,
    losses: Number.isSafeInteger(profile.losses) ? profile.losses : 0,
    passwordHash: profile.passwordHash || null,
    verificationTokenHash: profile.verificationTokenHash || null,
    verificationExpires: profile.verificationExpires || null,
    sessionTokenHash: profile.sessionTokenHash || null,
    sessionExpires: profile.sessionExpires || null,
    profileJson: JSON.stringify(profile)
  };
};
const userInsertSql = `
    INSERT INTO users (
      email, name, gamer_name, verified, wins, draws, losses,
      password_hash, verification_token_hash, verification_expires,
      session_token_hash, session_expires, profile_json
    ) VALUES (
      @email, @name, @gamerName, @verified, @wins, @draws, @losses,
      @passwordHash, @verificationTokenHash, @verificationExpires,
      @sessionTokenHash, @sessionExpires, @profileJson
    )
  `;
const insertUser = database.prepare(userInsertSql);
const upsertUser = database.prepare(`${userInsertSql} ON CONFLICT(email) DO UPDATE SET
  name = excluded.name,
  gamer_name = excluded.gamer_name,
  verified = excluded.verified,
  wins = excluded.wins,
  draws = excluded.draws,
  losses = excluded.losses,
  password_hash = excluded.password_hash,
  verification_token_hash = excluded.verification_token_hash,
  verification_expires = excluded.verification_expires,
  session_token_hash = excluded.session_token_hash,
  session_expires = excluded.session_expires,
  profile_json = excluded.profile_json`);
const deleteUser = database.prepare('DELETE FROM users WHERE email = ?');
const DATA_CACHE_TTL_MS = 5000;
let cachedMatches = null;
let cachedMatchesAt = 0;
let cachedUsers = null;
let cachedUsersAt = 0;
const invalidateUsersCache = () => { cachedUsers = null; cachedUsersAt = 0; };
const invalidateMatchesCache = () => { cachedMatches = null; cachedMatchesAt = 0; };

const saveUsers = database.transaction((users) => {
  for (const [email, user] of Object.entries(users)) {
    upsertUser.run(userParameters(email, user));
  }
  invalidateUsersCache();
});
const readStoredMatches = () => {
  if (cachedMatches && Date.now() - cachedMatchesAt < DATA_CACHE_TTL_MS) {
    return structuredClone(cachedMatches);
  }
  const fresh = Object.fromEntries(database.prepare('SELECT id, data_json FROM match_records').all().map(({ id, data_json }) => [id, JSON.parse(data_json)]));
  cachedMatches = fresh;
  cachedMatchesAt = Date.now();
  return structuredClone(fresh);
};
const writeStoredMatches = (matches) => {
  const upsert = database.prepare(`INSERT INTO match_records (id, data_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`);
  const save = database.transaction((records) => { for (const [id, match] of Object.entries(records)) upsert.run(id, JSON.stringify(match), new Date().toISOString()); });
  save(matches);
  invalidateMatchesCache();
};

const rescheduleMatch = async (req, res) => {
  const matches = readMatches();
  const match = matches[req.params.id];
  if (!match) return res.status(404).json({ message: 'Match not found.' });
  const users = readUsers();
  const email = matchParticipantEmailForRequest(req, match, users);
  if (!email) return res.status(401).json({ message: 'Only the players in this match can propose or confirm a new time.' });
  const action = String(req.body?.action || '');
  const otherEmail = email === match.challengerEmail ? match.opponentEmail : match.challengerEmail;
  const other = users[otherEmail];
  const player = users[email];
  const pendingProposalAuthor = match.rescheduleProposal?.proposedBy;
  if (!other || !player) return res.status(404).json({ message: 'Both player profiles must be available to update this match.' });

  if (action === 'propose') {
    if (!['pending', 'accepted'].includes(match.status) || Date.parse(match.scheduledAt) <= Date.now()) {
      return res.status(409).json({ message: 'Only an upcoming invitation or scheduled match can be rescheduled.' });
    }
    if (match.status === 'pending' && email !== match.opponentEmail) {
      return res.status(403).json({ message: 'Only the invited player can propose a different time before accepting.' });
    }
    if (match.rescheduleProposal) return res.status(409).json({ message: 'A new-time proposal is already waiting for a response.' });
    const scheduledTime = Date.parse(String(req.body?.scheduledAt || ''));
    const timeZone = normalizedTimeZone(req.body?.timeZone);
    if (!Number.isFinite(scheduledTime) || scheduledTime < Date.now() + 5 * 60 * 1000 || scheduledTime > Date.now() + 60 * 24 * 60 * 60 * 1000) {
      return res.status(400).json({ message: 'Choose a new time at least 5 minutes from now and within the next 60 days.' });
    }
    if (!timeZone) return res.status(400).json({ message: 'A valid local time zone is required.' });
    match.rescheduleProposal = {
      scheduledAt: new Date(scheduledTime).toISOString(),
      timeZone,
      proposedBy: email,
      proposedAt: new Date().toISOString()
    };
  } else if (action === 'accept' || action === 'decline' || action === 'withdraw') {
    const proposal = match.rescheduleProposal;
    if (!proposal) return res.status(409).json({ message: 'There is no new-time proposal waiting for a response.' });
    if (!['pending', 'accepted'].includes(match.status) || Date.parse(proposal.scheduledAt) <= Date.now()) {
      return res.status(409).json({ message: 'This new-time proposal is no longer available.' });
    }
    if (action === 'withdraw' && proposal.proposedBy !== email) {
      return res.status(403).json({ message: 'Only the player who proposed the new time can withdraw it.' });
    }
    if (action !== 'withdraw' && proposal.proposedBy === email) {
      return res.status(403).json({ message: 'The other player must respond to your new-time proposal.' });
    }
    if (action === 'accept') {
      match.scheduledAt = proposal.scheduledAt;
      match.timeZone = proposal.timeZone;
      match.reminderSentTo = {};
      match.confirmations = {};
    }
    match.rescheduleProposal = null;
  } else {
    return res.status(400).json({ message: 'Choose propose, accept, decline, or withdraw.' });
  }

  writeMatches(matches);
  const notificationRecipient = action === 'propose' ? other : users[pendingProposalAuthor];
  if (!notificationRecipient) return res.status(404).json({ message: 'The other player profile is unavailable.' });
  let emailSent = true;
  try {
    const token = createToken();
    const recipientRole = notificationRecipient.email === match.challengerEmail ? 'challenger' : 'opponent';
    await sendEmail({
      to: notificationRecipient.email,
      subject: action === 'propose'
        ? `${player.gamerTag} proposed a new match time`
        : action === 'withdraw'
          ? `${player.gamerTag} withdrew a new-time proposal`
          : `${player.gamerTag} responded to the new match time`,
      html: emailLayout(
        action === 'propose' ? 'New match time proposed' : action === 'withdraw' ? 'New-time proposal withdrawn' : `New time ${action === 'accept' ? 'confirmed' : 'declined'}`,
        action === 'propose'
          ? `${player.gamerTag} proposed ${formatMatchTime(match.rescheduleProposal.scheduledAt, match.rescheduleProposal.timeZone)} (${match.rescheduleProposal.timeZone}).`
          : action === 'accept'
            ? `${player.gamerTag} confirmed the new match time: ${formatMatchTime(match.scheduledAt, match.timeZone)} (${match.timeZone}).`
            : action === 'withdraw'
              ? `${player.gamerTag} withdrew the proposed match time.`
              : `${player.gamerTag} declined the proposed match time.`,
        privateMatchUrl(match.id, token),
        'Open private match',
        notificationRecipient.firstName,
        'This private link expires in 180 days. Do not forward it; it grants access to this match only.'
      )
    });
    match.accessTokens ||= {};
    match.accessTokens[notificationRecipient.email] = { tokenHash: hashToken(token), expiresAt: Date.now() + 180 * 24 * 60 * 60 * 1000 };
    match.emailStatus ||= {};
    match.emailStatus[recipientRole] = 'sent';
  } catch (error) {
    console.error(`Match time update email failed for match ${match.id}:`, error);
    emailSent = false;
    match.emailStatus ||= {};
    match.emailStatus[notificationRecipient.email === match.challengerEmail ? 'challenger' : 'opponent'] = 'failed';
  }
  writeMatches(matches);
  res.json({
    ok: true,
    emailSent,
    message: action === 'propose'
      ? 'New time proposed.'
      : action === 'accept'
        ? 'New match time confirmed.'
        : action === 'decline'
          ? 'New-time proposal declined.'
          : 'New-time proposal withdrawn.',
    match: publicMatch(match, email, users, findSessionUser(req, users)?.email === email)
  });
};

const updateMatchReminder = (req, res) => {
  const matches = readMatches();
  const match = matches[req.params.id];
  if (!match) return res.status(404).json({ message: 'Match not found.' });
  const users = readUsers();
  const email = matchParticipantEmailForRequest(req, match, users);
  if (!email) return res.status(401).json({ message: 'Only a player in this match can update their reminder.' });
  if (match.status !== 'accepted' || Date.parse(match.scheduledAt) <= Date.now()) {
    return res.status(409).json({ message: 'Reminders can only be changed for upcoming scheduled matches.' });
  }
  if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ message: 'Choose whether your reminder is enabled.' });
  match.reminderEnabledByEmail ||= {};
  match.reminderEnabledByEmail[email] = req.body.enabled;
  match.reminderSentTo ||= {};
  if (req.body.enabled) delete match.reminderSentTo[email];
  writeMatches(matches);
  res.json({ ok: true, reminderEnabled: req.body.enabled });
};

const updateMatchConfirmations = (req, res) => {
  const matches = readMatches();
  const match = matches[req.params.id];
  if (!match) return res.status(404).json({ message: 'Match not found.' });
  const users = readUsers();
  const email = matchParticipantEmailForRequest(req, match, users);
  if (!email) return res.status(401).json({ message: 'Only a player in this match can confirm its details.' });
  if (match.status !== 'accepted' || match.rescheduleProposal) {
    return res.status(409).json({ message: 'Confirmations are available after both players agree on the match time.' });
  }
  const key = String(req.body?.key || '');
  if (!['rulesReviewed', 'settingsAgreed'].includes(key) || typeof req.body?.checked !== 'boolean') {
    return res.status(400).json({ message: 'Choose a valid match confirmation.' });
  }
  match.confirmations ||= {};
  match.confirmations[email] ||= {};
  match.confirmations[email][key] = req.body.checked;
  writeMatches(matches);
  res.json({ ok: true });
};
const readUsers = () => {
  if (cachedUsers && Date.now() - cachedUsersAt < DATA_CACHE_TTL_MS) {
    return structuredClone(cachedUsers);
  }
  const users = Object.fromEntries(selectUsers.all().map(({ email, password_hash, profile_json }) => {
    const user = JSON.parse(profile_json);
    // Keep authentication working for profiles created before password_hash
    // was mirrored into profile_json.
    if (!user.passwordHash && password_hash) user.passwordHash = password_hash;
    return [email, user];
  }));
  const usersByEmail = new Map(Object.entries(users).map(([email, user]) => {
    const normalizedEmail = String(user.email || email).trim().toLowerCase();
    user.email = normalizedEmail;
    return [normalizedEmail, user];
  }));
  const normalizedUsers = Object.fromEntries(usersByEmail);
  const records = new Map([...usersByEmail.keys()].map((email) => [email, { wins: 0, draws: 0, losses: 0, rankedMatches: 0 }]));
  const matches = readStoredMatches();

  for (const match of Object.values(matches)) {
    const result = match.result;
    if (match.status !== 'approved' || match.ranked !== true ||
        !Number.isSafeInteger(result?.challengerScore) || !Number.isSafeInteger(result?.opponentScore)) continue;
    const challengerEmail = String(match.challengerEmail || '').trim().toLowerCase();
    const opponentEmail = String(match.opponentEmail || '').trim().toLowerCase();
    const challengerRecord = records.get(challengerEmail);
    const opponentRecord = records.get(opponentEmail);
    if (!challengerRecord || !opponentRecord) continue;

    challengerRecord.rankedMatches += 1;
    opponentRecord.rankedMatches += 1;
    if (result.challengerScore > result.opponentScore) {
      challengerRecord.wins += 1;
      opponentRecord.losses += 1;
    } else if (result.challengerScore < result.opponentScore) {
      challengerRecord.losses += 1;
      opponentRecord.wins += 1;
    } else {
      challengerRecord.draws += 1;
      opponentRecord.draws += 1;
    }
  }

  let changed = false;
  for (const [email, user] of usersByEmail) {
    const record = records.get(email);
    for (const field of ['wins', 'draws', 'losses', 'rankedMatches']) {
      if (user[field] !== record[field]) {
        user[field] = record[field];
        changed = true;
      }
    }
  }
  if (changed) saveUsers(normalizedUsers);
  cachedUsers = normalizedUsers;
  cachedUsersAt = Date.now();
  return structuredClone(normalizedUsers);
};
const writeUsers = (users) => {
  saveUsers(users);
};
const completedMigrations = new Set(database.prepare('SELECT name FROM app_migrations').all().map((row) => row.name));
const existingSiteKeys = new Set(database.prepare('SELECT key FROM site_content').all().map((row) => row.key));

if (!completedMigrations.has('users-json-import')) {
  if (fs.existsSync(USERS_FILE)) {
    const legacyUsers = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    if (Object.keys(legacyUsers).length) writeUsers(legacyUsers);
  }
  database.prepare("INSERT INTO app_migrations (name, completed_at) VALUES ('users-json-import', ?) ON CONFLICT(name) DO NOTHING").run(new Date().toISOString());
}

// Start with an empty public site until an administrator publishes real content.
if (!existingSiteKeys.has('announcement')) {
  setSiteContent('announcement', {
    active: false,
    text: '',
    linkText: '',
    linkUrl: '',
    type: 'gold'
  });
}
if (!existingSiteKeys.has('tournaments')) setSiteContent('tournaments', []);
if (!existingSiteKeys.has('clubs')) setSiteContent('clubs', []);
if (!existingSiteKeys.has('bracket')) setSiteContent('bracket', null);

if (!completedMigrations.has('remove-seeded-demo-content-v1')) {
  const announcement = getSiteContent('announcement');
  if (announcement?.text === 'Season 04 League Cup registrations are live! Enter the 32-player knockout bracket.') {
    setSiteContent('announcement', { active: false, text: '', linkText: '', linkUrl: '', type: 'gold' });
  }
  const demoTournamentIds = new Set(['tourn-open-04', 'tourn-cup-04', 'tourn-rookie-04']);
  const tournaments = getSiteContent('tournaments', []);
  if (Array.isArray(tournaments) && tournaments.some((event) => demoTournamentIds.has(event.id))) {
    setSiteContent('tournaments', tournaments.filter((event) => !demoTournamentIds.has(event.id)));
  }
  const demoClubIds = new Set(['nova-fc', 'orbit-xi', 'falcon-city', 'tim-united', 'atlas-united', 'rovers-fc']);
  const clubs = getSiteContent('clubs', []);
  if (Array.isArray(clubs) && clubs.some((club) => demoClubIds.has(club.id))) {
    setSiteContent('clubs', clubs.filter((club) => !demoClubIds.has(club.id)));
  }
  const bracket = getSiteContent('bracket');
  if (bracket?.round1?.some((match) => ['NovaBlade (1)', 'Rex Orion (2)', 'BlueStrike (3)'].includes(match.p1))) {
    setSiteContent('bracket', null);
  }
  database.prepare("INSERT INTO app_migrations (name, completed_at) VALUES ('remove-seeded-demo-content-v1', ?) ON CONFLICT(name) DO NOTHING").run(new Date().toISOString());
}

if (!completedMigrations.has('normalize-featured-cup-title-v1')) {
  const tournaments = getSiteContent('tournaments', []);
  let changed = false;
  if (Array.isArray(tournaments)) {
    for (const event of tournaments) {
      if (event.featuredCup && event.title !== 'Tim League Cup 2026') {
        event.title = 'Tim League Cup 2026';
        changed = true;
      }
    }
  }
  if (changed) setSiteContent('tournaments', tournaments);
  database.prepare("INSERT INTO app_migrations (name, completed_at) VALUES ('normalize-featured-cup-title-v1', ?) ON CONFLICT(name) DO NOTHING").run(new Date().toISOString());
}

if (!completedMigrations.has('seed-community-events-v1')) {
  const existingTournaments = getSiteContent('tournaments', []);
  const starterEvents = [
      {
        id: 'community-cup-2026', title: 'Tim League Cup 2026', kicker: 'One bracket. One champion.', badge: 'CUP',
        format: '32-player single elimination', slots: '32 players', status: 'Registration Open',
        eventType: 'Knockout Cup', platform: 'Mobile, Console & PC', dates: 'Registration closes Dec 6 · Matches Dec 7–20, 2026',
        desc: 'The season showpiece is back. Win your way through the bracket and claim the League Cup champion feature on your profile.',
        rules: 'Register with a verified account. Play each round by the published deadline. Both players submit the final score and a match screenshot. Admins review disputed reports.',
        registrationOpen: true, featuredCup: true, published: true, prizePool: 'Champion profile feature',
        prizeDetails: 'The winner is featured on the League Cup page and in the season recap.', minXP: null, maxXP: null, entryLink: ''
      },
      {
        id: 'neon-night-blitz-2026', title: 'Neon Night Blitz', kicker: 'Fast fixtures. Bright lights.', badge: 'BLITZ',
        format: 'Four-round Swiss · one match per round', slots: '16 players', status: 'Registration Open',
        eventType: 'Swiss Sprint', platform: 'All platforms', dates: 'Dec 4–5, 2026',
        desc: 'A quick-fire evening tournament for players who want a full mini-season in one weekend. Pairings keep close records facing each other.',
        rules: 'Four scheduled rounds. Report every result with a screenshot in Match Centre. Standings use wins, then goal difference, then goals scored.',
        registrationOpen: true, featuredCup: false, published: true, prizePool: 'Neon Night winner feature',
        prizeDetails: 'Top finishers receive a public tournament recap mention.', minXP: null, maxXP: null, entryLink: ''
      },
      {
        id: 'underdog-uprising-2026', title: 'Underdog Uprising', kicker: 'The next name on the leaderboard.', badge: 'RISING',
        format: '16-player knockout', slots: '16 players', status: 'Coming Soon',
        eventType: 'Rising Players Cup', platform: 'All platforms', dates: 'Dec 12–19, 2026',
        desc: 'A level playing field for developing competitors. Build a run, upset a seed, and earn your first big tournament story.',
        rules: 'Open to players rated 1,399 XP or below when registration closes. Verified profile and screenshot-backed result reports are required.',
        registrationOpen: false, featuredCup: false, published: true, prizePool: 'Breakthrough player feature',
        prizeDetails: 'The finalist with the biggest rating rise receives a season recap feature.', minXP: null, maxXP: 1399, entryLink: ''
      },
      {
        id: 'derby-day-ladder-2026', title: 'Derby Day: Rivalry Ladder', kicker: 'Choose a rival. Settle it on the pitch.', badge: 'DERBY',
        format: 'Open challenge ladder · 3 fixtures', slots: '24 players', status: 'Coming Soon',
        eventType: 'Rivalry Ladder', platform: 'All platforms', dates: 'Dec 19–27, 2026',
        desc: 'A social ladder built around head-to-head rivalries. Play three different opponents and climb the event table with every verified result.',
        rules: 'Each player receives up to three fixtures. Both opponents report the same score and submit a screenshot. Standings are settled by wins and goal difference.',
        registrationOpen: false, featuredCup: false, published: true, prizePool: 'Rivalry Week spotlight',
        prizeDetails: 'The ladder leader and closest rivalry are highlighted in the event recap.', minXP: null, maxXP: null, entryLink: ''
      },
      {
        id: 'golden-boot-gauntlet-2026', title: 'Golden Boot Gauntlet', kicker: 'Attack first. Keep the receipts.', badge: 'GOALS',
        format: 'Five-match scoring challenge', slots: 'Open entry', status: 'Coming Soon',
        eventType: 'Community Challenge', platform: 'All platforms', dates: 'Jan 2–10, 2027',
        desc: 'A friendly scoring race focused on goals, not XP. Bring your sharpest attack and submit verified match results for the event board.',
        rules: 'Play up to five event fixtures. Only approved match reports count. Ties are broken by goals scored, then goal difference.',
        registrationOpen: false, featuredCup: false, published: true, prizePool: 'Golden Boot profile badge',
        prizeDetails: 'The top scorer is featured in the community recap.', minXP: null, maxXP: null, entryLink: ''
      }
    ];
  const mergedTournaments = Array.isArray(existingTournaments) ? [...existingTournaments] : [];
  starterEvents.forEach((event) => {
    if (event.featuredCup && mergedTournaments.some((existing) => existing.featuredCup)) return;
    if (!mergedTournaments.some((existing) => existing.id === event.id)) mergedTournaments.push(event);
  });
  setSiteContent('tournaments', mergedTournaments);
  database.prepare("INSERT INTO app_migrations (name, completed_at) VALUES ('seed-community-events-v1', ?)").run(new Date().toISOString());
}

// Auto-verify and promote OWNER_EMAIL if registered
if (OWNER_EMAIL) {
  const users = readUsers();
  const ownerUser = users[OWNER_EMAIL];
  if (ownerUser) {
    let modified = false;
    if (!ownerUser.verified) { ownerUser.verified = true; modified = true; }
    if (ownerUser.role !== 'admin') { ownerUser.role = 'admin'; modified = true; }
    if (modified) writeUsers(users);
  }
}

const readMatches = () => readStoredMatches();
const writeMatches = (matches) => writeStoredMatches(matches);
const ensureMatchProfile = (user) => {
  let changed = false;
  if (!user.id) {
    user.id = crypto.randomUUID();
    changed = true;
  }
  if (!Number.isFinite(user.rating)) {
    user.rating = LEAGUE_CONFIG.elo.initialRating;
    changed = true;
  }
  for (const field of ['wins', 'losses', 'draws', 'rankedMatches']) {
    if (!Number.isSafeInteger(user[field]) || user[field] < 0) {
      user[field] = 0;
      changed = true;
    }
  }
  return changed;
};
const createToken = () => crypto.randomBytes(32).toString('hex');
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (character) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
})[character]);
const readCookie = (req, name) => {
  const cookieHeader = req.headers.cookie || '';
  const cookie = cookieHeader.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return cookie ? decodeURIComponent(cookie.slice(name.length + 1)) : '';
};
const setSessionCookie = (req, res, user) => {
  const token = createToken();
  const expiresIn = SESSION_TTL;
  user.sessionTokenHash = hashToken(token);
  user.sessionExpires = Date.now() + expiresIn;
  const secure = process.env.NODE_ENV === 'production' || req.secure;
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(expiresIn / 1000)}${secure ? '; Secure' : ''}`);
};
const clearSessionCookie = (req, res) => {
  const secure = process.env.NODE_ENV === 'production' || req.secure;
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`);
};
const hasValidSession = (req) => {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return false;
  const row = selectSessionUser.get(hashToken(token));
  if (!row) return false;
  try {
    const user = JSON.parse(row.profile_json);
    return Boolean(user && !isDemoAccount(user) && user.verified && user.sessionExpires && user.sessionExpires > Date.now());
  } catch {
    return false;
  }
};
const findSessionUser = (req, users) => {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return null;
  const tokenHash = hashToken(token);
  const user = Object.values(users).find((candidate) => candidate.sessionTokenHash === tokenHash);
  if (!user || isDemoAccount(user) || !user.verified || !user.sessionExpires || user.sessionExpires <= Date.now()) return null;
  return user;
};
const publicAwards = (user) => (Array.isArray(user.awards) ? user.awards : []).slice(0, 20).map((award) => ({
  id: String(award.id || ''),
  type: ['badge', 'cup', 'medal', 'champion', 'runner-up', 'golden-boot', 'playmaker', 'clean-sheet', 'mvp', 'hat-trick', 'unbeaten', 'centurion', 'iron-wall', 'comeback'].includes(award.type) ? award.type : 'medal',
  title: String(award.title || '').slice(0, 32),
  theme: ['gold', 'ice', 'violet', 'crimson', 'emerald', 'royal', 'neon', 'carbon'].includes(award.theme) ? award.theme : 'gold',
  effect: ['shine', 'pulse', 'sparkle', 'reveal'].includes(award.effect) ? award.effect : 'shine',
  awardedAt: award.awardedAt || null
})).filter((award) => award.title);
const publicProfile = (user) => {
  const isOwner = Boolean(OWNER_EMAIL && user.email.toLowerCase() === OWNER_EMAIL.toLowerCase());
  const isAdmin = Boolean(user.role === 'admin' || isOwner);
  return {
    verified: Boolean(user.verified),
    id: user.id,
    name: user.firstName || user.name,
    firstName: user.firstName,
    gamerName: user.gamerTag || user.gamerName,
    gamerTag: user.gamerTag,
    platform: user.platform || null,
    country: user.country || null,
    timeZone: user.timeZone || null,
    clubName: user.clubName || null,
    avatarUrl: user.avatar?.file ? `/api/players/${encodeURIComponent(user.id)}/avatar?v=${encodeURIComponent(user.avatar.updatedAt || '')}` : null,
    rating: user.rating,
    wins: user.wins,
    losses: user.losses,
    draws: user.draws,
    rankedMatches: user.rankedMatches,
    awards: publicAwards(user),
    role: user.role || (isAdmin ? 'admin' : 'user'),
    isAdmin,
    isOwner
  };
};
const findUserEntry = (users, identifier) => {
  const value = String(identifier || '').trim();
  const normalizedEmail = value.toLowerCase();
  if (users[normalizedEmail]) return [normalizedEmail, users[normalizedEmail]];
  return Object.entries(users).find(([, user]) => user.id === value) || null;
};
const publicMatchProfile = (user) => ({
  id: user.id,
  gamerTag: user.gamerTag,
  platform: user.platform || null,
  country: user.country || null,
  clubName: user.clubName || null,
  avatarUrl: user.avatar?.file ? `/api/players/${encodeURIComponent(user.id)}/avatar?v=${encodeURIComponent(user.avatar.updatedAt || '')}` : null,
  rating: user.rating,
  wins: user.wins,
  losses: user.losses,
  draws: user.draws,
  rankedMatches: user.rankedMatches,
  awards: publicAwards(user),
  isLive: Boolean(playerPresence.get(String(user.email || '').toLowerCase()) && playerPresence.get(String(user.email || '').toLowerCase()) > Date.now() - PLAYER_PRESENCE_TTL)
});
const authenticatedUser = (req) => {
  const users = readUsers();
  const user = findSessionUser(req, users);
  if (!user) return null;
  if (ensureMatchProfile(user)) writeUsers(users);
  return user;
};
const touchPlayerPresence = (req, users) => {
  const user = findSessionUser(req, users);
  if (!user) return null;
  const now = Date.now();
  playerPresence.set(user.email.toLowerCase(), now);
  for (const [email, seenAt] of playerPresence) if (seenAt <= now - PLAYER_PRESENCE_TTL) playerPresence.delete(email);
  return user;
};
const matchParticipants = (match, users) => ({
  challenger: users[match.challengerEmail],
  opponent: users[match.opponentEmail]
});
const isPublicPlayedMatch = (match) => Boolean(
  match?.status === 'approved' &&
  Number.isSafeInteger(match.result?.challengerScore) &&
  Number.isSafeInteger(match.result?.opponentScore) &&
  !match.result?.walkoverWinner &&
  match.result?.approvedBy !== 'system:walkover'
);
const authorizeApprovedMatchClip = (req, res, next) => {
  const users = readUsers();
  const user = findSessionUser(req, users);
  if (!user) return res.status(401).json({ authenticated: false, message: 'Sign in with a verified account to share a clip.' });
  const match = readMatches()[req.params.id];
  if (!match) return res.status(404).json({ message: 'Match not found.' });
  if (!isPublicPlayedMatch(match)) return res.status(409).json({ message: 'Clips can only be shared for played matches with approved results.' });
  if (![match.challengerEmail, match.opponentEmail].some((email) => String(email || '').toLowerCase() === user.email.toLowerCase())) {
    return res.status(403).json({ message: 'Only a player in this approved match can share its clip.' });
  }
  req.communityClipUser = user;
  req.communityClipMatch = match;
  next();
};
const isCommunityModerator = (user) => Boolean(
  user && (user.role === 'admin' || (OWNER_EMAIL && user.email.toLowerCase() === OWNER_EMAIL))
);
const publicMatch = (match, currentEmail, users, canReport = false) => {
  const { challenger, opponent } = matchParticipants(match, users);
  if (!challenger || !opponent) return null;
  const isChallenger = currentEmail === match.challengerEmail;
  return {
    id: match.id,
    challenger: publicMatchProfile(challenger),
    opponent: publicMatchProfile(opponent),
    isChallenger,
    role: isChallenger ? 'challenger' : 'opponent',
    canReport,
    ranked: match.ranked,
    scheduledAt: match.scheduledAt,
    timeZone: match.timeZone || 'UTC',
    streamUrl: match.streamUrl || null,
    reminderMinutes: match.reminderMinutes,
    reminderEnabled: match.reminderEnabledByEmail?.[currentEmail] !== false,
    rescheduleProposal: match.rescheduleProposal ? {
      scheduledAt: match.rescheduleProposal.scheduledAt,
      timeZone: match.rescheduleProposal.timeZone,
      proposedAt: match.rescheduleProposal.proposedAt,
      proposedByYou: match.rescheduleProposal.proposedBy === currentEmail
    } : null,
    confirmations: {
      timeConfirmed: match.status === 'accepted' && !match.rescheduleProposal,
      rulesReviewedByYou: Boolean(match.confirmations?.[currentEmail]?.rulesReviewed),
      rulesReviewedByOpponent: Boolean(match.confirmations?.[isChallenger ? match.opponentEmail : match.challengerEmail]?.rulesReviewed),
      settingsAgreedByYou: Boolean(match.confirmations?.[currentEmail]?.settingsAgreed),
      settingsAgreedByOpponent: Boolean(match.confirmations?.[isChallenger ? match.opponentEmail : match.challengerEmail]?.settingsAgreed)
    },
    status: match.status,
    createdAt: match.createdAt,
    acceptedAt: match.acceptedAt || null,
    result: match.result ? {
      challengerScore: match.result.challengerScore,
      opponentScore: match.result.opponentScore,
      submittedAt: match.result.submittedAt,
      confirmations: match.result.confirmations,
      youReported: Boolean(match.result.reports?.[currentEmail]),
      disputeReason: match.result.disputeReason || null,
      reviewNote: match.result.reviewNote || null,
      ratingChanges: match.result.ratingChanges || null,
      approvedAt: match.result.approvedAt || null,
      farmCapApplied: Boolean(match.result.farmCapApplied)
    } : null,
    reminderSent: Boolean(match.reminderSent),
    emailStatus: match.emailStatus || {},
    playerReportSubmitted: Boolean(currentEmail && selectPlayerReport.get(match.id, currentEmail)),
    canViewEvidence: Boolean(OWNER_EMAIL && currentEmail === OWNER_EMAIL)
  };
};
const safeTokenEqual = (expectedHash, providedToken) => {
  if (typeof providedToken !== 'string' || !providedToken || !expectedHash) return false;
  const providedHash = Buffer.from(hashToken(providedToken), 'hex');
  const storedHash = Buffer.from(expectedHash, 'hex');
  return providedHash.length === storedHash.length && crypto.timingSafeEqual(providedHash, storedHash);
};
const safeSecretEqual = (expectedSecret, providedSecret) => {
  if (typeof expectedSecret !== 'string' || typeof providedSecret !== 'string' || !expectedSecret || !providedSecret) return false;
  const expected = Buffer.from(expectedSecret, 'utf8');
  const provided = Buffer.from(providedSecret, 'utf8');
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
};
const matchParticipantEmail = (req, match) => {
  const token = req.get('x-match-token');
  if (!match?.accessTokens || !token) return null;
  const now = Date.now();
  return Object.entries(match.accessTokens).find(([email, record]) => (
    record?.expiresAt > now && safeTokenEqual(record.tokenHash, token) &&
    [match.challengerEmail, match.opponentEmail].includes(email)
  ))?.[0] || null;
};
const matchParticipantEmailForRequest = (req, match, users) => {
  const sessionUser = findSessionUser(req, users);
  if (sessionUser && [match?.challengerEmail, match?.opponentEmail].includes(sessionUser.email)) {
    return sessionUser.email;
  }
  return matchParticipantEmail(req, match);
};
const publicStreamHosts = [
  'youtube.com', 'youtu.be', 'twitch.tv', 'kick.com',
  'tiktok.com', 'instagram.com', 'facebook.com', 'x.com', 'twitter.com'
];
const normalizePublicStreamUrl = (value) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new Error('Enter a public HTTPS stream link.');
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 500) throw new Error('Stream links must be 500 characters or fewer.');
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('Enter a valid stream link.');
  }
  const hostname = url.hostname.toLowerCase();
  const allowedHost = publicStreamHosts.some((host) => hostname === host || hostname.endsWith(`.${host}`));
  if (url.protocol !== 'https:' || url.username || url.password || !allowedHost) {
    throw new Error('Use an HTTPS link from YouTube, Twitch, Kick, TikTok, Instagram, Facebook, or X.');
  }
  return url.toString();
};
const isAdminRequest = (req) => {
  const adminSessionToken = readCookie(req, ADMIN_SESSION_COOKIE);
  const adminSessionExpiry = adminSessionToken && adminConsoleSessions.get(hashToken(adminSessionToken));
  if (adminSessionExpiry && adminSessionExpiry > Date.now()) return true;
  // 1. Header Admin Key
  const headerKey = req.get('x-admin-key') || req.get('x-owner-review-token');
  if (headerKey) {
    if (ADMIN_KEY && (headerKey === ADMIN_KEY || safeTokenEqual(ADMIN_KEY, headerKey))) {
      return true;
    }
    if (ADMIN_PASSWORD && (headerKey === ADMIN_PASSWORD || safeTokenEqual(ADMIN_PASSWORD, headerKey))) {
      return true;
    }
    if (OWNER_REVIEW_TOKEN.length >= 16 && (headerKey === OWNER_REVIEW_TOKEN || safeTokenEqual(hashToken(OWNER_REVIEW_TOKEN), headerKey) || safeTokenEqual(hashToken(OWNER_REVIEW_TOKEN), hashToken(headerKey)))) {
      return true;
    }
  }
  // 2. Bearer Token
  const authHeader = req.get('authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) {
      if (ADMIN_KEY && (bearer === ADMIN_KEY || safeTokenEqual(ADMIN_KEY, bearer))) {
        return true;
      }
      if (ADMIN_PASSWORD && (bearer === ADMIN_PASSWORD || safeTokenEqual(ADMIN_PASSWORD, bearer))) {
        return true;
      }
      if (OWNER_REVIEW_TOKEN.length >= 16 && (bearer === OWNER_REVIEW_TOKEN || safeTokenEqual(hashToken(OWNER_REVIEW_TOKEN), bearer) || safeTokenEqual(hashToken(OWNER_REVIEW_TOKEN), hashToken(bearer)))) {
        return true;
      }
    }
  }
  // 3. Session User
  const users = readUsers();
  const sessionUser = findSessionUser(req, users);
  if (sessionUser) {
    if (sessionUser.role === 'admin') return true;
    if (OWNER_EMAIL && sessionUser.email.toLowerCase() === OWNER_EMAIL.toLowerCase()) return true;
  }
  return false;
};

const requireAdmin = (req, res, next) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ message: 'Admin authentication required. Please sign in with an admin account or provide an admin key.' });
  }
  next();
};
const recordAdminActivity = (req, action, entity, entityId, summary) => {
  const actor = findSessionUser(req, readUsers())?.email || 'Admin key';
  database.prepare(`INSERT INTO admin_activity (id, actor, action, entity, entity_id, summary, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), actor, action, entity, String(entityId || ''), String(summary || '').slice(0, 240), new Date().toISOString());
  database.exec(`DELETE FROM admin_activity WHERE id NOT IN (SELECT id FROM admin_activity ORDER BY created_at DESC LIMIT 500)`);
};

const ownerReviewAuthorized = (req) => isAdminRequest(req);
const safeEmail = (value) => /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(value);
const isDemoAccount = (user) => {
  const role = String(user.role || '').trim().toLowerCase();
  const accountType = String(user.accountType || '').trim().toLowerCase();
  const email = String(user.email || '').trim().toLowerCase();
  return user.demo === true || user.isDemo === true || user.testAccount === true || user.isTestAccount === true ||
    ['demo', 'sample', 'test'].includes(role) || ['demo', 'sample', 'test'].includes(accountType) ||
    /^(test-|smoke-|copilotflowtest|.*\+browser\d*@)/i.test(email) ||
    ['testplayer', 'smoketest', 'timtester', 'browsertester2', 'flowbot'].includes(String(user.gamerTag || '').trim().toLowerCase());
};
const isPublicRankingPlayer = (user) => {
  const role = String(user.role || '').trim().toLowerCase();
  const accountType = String(user.accountType || '').trim().toLowerCase();
  const isDemoProfile = isDemoAccount(user);
  const email = String(user.email || '').trim().toLowerCase();
  const configuredOwnerEmail = String(OWNER_EMAIL || '').trim().toLowerCase();
  return user.verified && safeEmail(email) && user.gamerTag &&
    (!configuredOwnerEmail || email !== configuredOwnerEmail) &&
    role !== 'admin' && !isDemoProfile;
};
const validScore = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 99;
const normalizedTimeZone = (value) => {
  if (typeof value !== 'string' || value.length > 100) return null;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return value;
  } catch {
    return null;
  }
};
const getPublicClubs = (users) => {
  const groupedClubs = new Map();
  for (const user of Object.values(users)) {
    const name = String(user.clubName || '').trim().slice(0, 60);
    if (!user.verified || !user.gamerTag || !name) continue;
    const key = name.toLocaleLowerCase();
    const club = groupedClubs.get(key) || {
      id: crypto.createHash('sha256').update(key).digest('hex').slice(0, 12),
      name,
      members: 0,
      totalRating: 0,
      wins: 0,
      draws: 0,
      losses: 0,
      players: []
    };
    club.members += 1;
    club.totalRating += Number(user.rating) || 1000;
    club.wins += Number(user.wins) || 0;
    club.draws += Number(user.draws) || 0;
    club.losses += Number(user.losses) || 0;
    club.players.push(user.gamerTag);
    groupedClubs.set(key, club);
  }
  return [...groupedClubs.values()]
    .map((club) => ({
      id: club.id || 'club',
      name: club.name,
      members: club.members,
      averageRating: Math.round(club.totalRating / club.members),
      wins: club.wins,
      draws: club.draws,
      losses: club.losses,
      record: `${club.wins}–${club.draws}–${club.losses}`,
      players: club.players.sort((a, b) => a.localeCompare(b))
    }))
    .sort((a, b) => b.averageRating - a.averageRating || a.name.localeCompare(b.name))
    .map((club, index) => ({ rank: index + 1, ...club }));
};
const formatMatchTime = (value, timeZone) => new Date(value).toLocaleString('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: normalizedTimeZone(timeZone) || 'UTC'
});
const privateMatchUrl = (matchId, token) =>
  `${BASE_URL}/match-access.html#match=${encodeURIComponent(matchId)}&access=${encodeURIComponent(token)}`;
const privateOwnerReviewUrl = (token) =>
  `${BASE_URL}/match-access.html#owner=${encodeURIComponent(token)}`;
const notifyMatchParticipant = async (match, recipient, { subject, title, message, renderEmail }) => {
  const token = createToken();
  const link = privateMatchUrl(match.id, token);
  const email = renderEmail
    ? renderEmail(link)
    : {
        subject,
        html: emailLayout(title, message, link, 'Open private match link', recipient.firstName, 'This private link expires in 180 days. Do not forward it; it grants access to this match only.')
      };
  const emailRole = recipient.email === match.challengerEmail ? 'challenger' : 'opponent';
  match.emailStatus ||= {};
  try {
    await sendEmail({ to: recipient.email, ...email });
    match.accessTokens ||= {};
    match.accessTokens[recipient.email] = { tokenHash: hashToken(token), expiresAt: Date.now() + 180 * 24 * 60 * 60 * 1000 };
    match.emailStatus[emailRole] = 'sent';
    return true;
  } catch (error) {
    match.emailStatus[emailRole] = 'failed';
    throw error;
  }
};
const notifyApprovedMatchParticipants = async (match, users) => {
  const challenger = users[match.challengerEmail];
  const opponent = users[match.opponentEmail];
  if (!challenger || !opponent) return false;

  const winner = match.result?.walkoverWinner ? users[match.result.walkoverWinner] : null;
  const outcomeNote = winner ? `A walkover was recorded for ${winner.gamerTag}.` : '';
  const notifications = await Promise.all([challenger, opponent].map(async (recipient) => {
    try {
      return await notifyMatchParticipant(match, recipient, {
        renderEmail: (link) => createApprovedMatchEmail({
          baseUrl: BASE_URL,
          recipientName: recipient.firstName,
          recipientEmail: recipient.email,
          challengerEmail: match.challengerEmail,
          challengerTag: challenger.gamerTag,
          opponentTag: opponent.gamerTag,
          challengerScore: match.result.challengerScore,
          opponentScore: match.result.opponentScore,
          ranked: match.ranked === true,
          ratingChanges: match.result.ratingChanges,
          farmCapApplied: Boolean(match.result.farmCapApplied),
          approvedAt: match.result.approvedAt,
          outcomeNote,
          link
        })
      });
    } catch (error) {
      console.error(`Approved match email failed for match ${match.id} to ${recipient.email}:`, error);
      return false;
    }
  }));
  return notifications.every(Boolean);
};
const requireUser = (req, res) => {
  const user = authenticatedUser(req);
  if (!user) {
    res.status(401).json({ message: 'This legacy profile endpoint is unavailable. Use your private match link instead.' });
    return null;
  }
  return user;
};

const hashPassword = async (password) => {
  return bcrypt.hash(password, 12);
};

const verifyPassword = async (password, storedHash) => {
  if (typeof storedHash !== 'string') return false;
  if (/^\$2[aby]\$/.test(storedHash)) return bcrypt.compare(password, storedHash);
  const [salt, key] = storedHash.split(':');
  if (!salt || !key || !/^[a-f0-9]{32}$/i.test(salt) || !/^[a-f0-9]{128}$/i.test(key)) return false;
  const derivedKey = await scrypt(password, salt, 64);
  return crypto.timingSafeEqual(Buffer.from(key, 'hex'), derivedKey);
};

const brevoMailer = process.env.BREVO_API_KEY
  ? {
      sendMail: async ({ from, to, subject, html, text }) => {
        const senderEmail =
          process.env.BREVO_SENDER_EMAIL ||
          String(from || '').replace(/^.*<|>.*$/g, '').trim();
        const recipients = (Array.isArray(to) ? to : [to]).map((email) => ({ email }));
        const response = await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: {
            'api-key': process.env.BREVO_API_KEY,
            'content-type': 'application/json',
            accept: 'application/json'
          },
          body: JSON.stringify({
            sender: { name: 'Tim eFootball League', email: senderEmail },
            to: recipients,
            subject,
            htmlContent: html,
            ...(text ? { textContent: text } : {})
          }),
          signal: AbortSignal.timeout(15000)
        });
        if (!response.ok) {
          throw new Error(`Brevo error ${response.status}: ${await response.text()}`);
        }
        return response.json();
      }
    }
  : null;
const smtpUser = String(process.env.SMTP_USER || '').trim();
// Google displays app passwords with spaces; SMTP expects the 16 characters
// without spaces. Removing whitespace also prevents an easy-to-miss auth error.
const smtpPass = String(process.env.SMTP_PASS || '').replace(/\s+/g, '');
const smtpHost = String(process.env.SMTP_HOST || (smtpUser.toLowerCase().endsWith('@gmail.com') ? 'smtp.gmail.com' : '')).trim();
const smtpPort = Number(process.env.SMTP_PORT || 465);
const smtpSecure = process.env.SMTP_SECURE
  ? String(process.env.SMTP_SECURE).toLowerCase() === 'true'
  : smtpPort === 465;
const smtpMailer = smtpHost && smtpUser && smtpPass && Number.isInteger(smtpPort) && smtpPort > 0 && smtpPort <= 65535
  ? nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpSecure,
      auth: { user: smtpUser, pass: smtpPass }
    })
  : null;
const mailer = brevoMailer || smtpMailer;

const sendEmail = async ({ to, subject, html, text }) => {
  if (!mailer) {
    throw new Error('Email delivery is not configured. Set BREVO_API_KEY or SMTP_HOST, SMTP_USER, and SMTP_PASS.');
  }

  await mailer.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to,
    subject,
    html,
    text
  });
};
const adminNotificationEmail = String(process.env.ADMIN_NOTIFICATION_EMAIL || OWNER_EMAIL || '').trim().toLowerCase();
const notifyAdminReview = async ({ subject, title, message, path = '/admin.html' }) => {
  if (!mailer || !adminNotificationEmail) return false;
  try {
    await sendEmail({
      to: adminNotificationEmail,
      subject: `[Tim eFootball League] ${subject}`,
      html: emailLayout(title, message, `${BASE_URL}${path}`, 'Open admin page', '', 'This notification was sent because a new item is waiting in the administrator review queue.'),
      text: `${title}\n\n${message}\n\nOpen the admin page: ${BASE_URL}${path}`
    });
    return true;
  } catch (error) {
    console.error(`Admin notification failed for ${subject}:`, error);
    return false;
  }
};

const emailLogoUrl = `${BASE_URL.replace(/\/+$/, '')}/favicon.png`;
const emailLayout = (title, message, link, actionLabel, firstName = '', linkNote = 'This link expires in 30 minutes. If you did not request this, you can ignore this email.') => `
  <div style="margin:0;padding:28px 12px;background:#eef2f7;font-family:Arial,Helvetica,sans-serif;color:#15243b">
    <div style="max-width:600px;margin:0 auto;background:#fff;border:1px solid #dce4ee;border-radius:16px;overflow:hidden">
      <div style="padding:24px 28px;background:#071a31;color:#fff;border-bottom:4px solid #f4b72f">
        <img src="${escapeHtml(emailLogoUrl)}" width="48" height="48" alt="Tim eFootball League logo" style="display:block;width:48px;height:48px;margin:0 0 14px;border:2px solid #f4b72f;border-radius:13px;background:#10294b">
        <p style="margin:0;color:#f4c85e;font-size:11px;font-weight:bold;letter-spacing:2px">TIM EFOOTBALL LEAGUE</p>
        <h1 style="margin:12px 0 0;font-size:25px;line-height:1.25;color:#fff">${escapeHtml(title)}</h1>
      </div>
      <div style="padding:28px">
        <p style="margin:0 0 18px;font-size:16px;line-height:1.7">${firstName ? `Hi ${escapeHtml(firstName)}, ` : ''}${escapeHtml(message)}</p>
        <div style="margin:22px 0;padding:17px 18px;background:#f5f8fc;border:1px solid #e2e9f2;border-radius:10px">
          <p style="margin:0;color:#52647c;font-size:13px;line-height:1.6"><strong style="color:#15243b">Next step</strong><br>Use the button below to continue securely.</p>
        </div>
        <p style="margin:25px 0;text-align:center"><a href="${escapeHtml(link)}" style="display:inline-block;padding:15px 24px;background:#f4b72f;color:#07152d;text-decoration:none;font-weight:bold;font-size:15px;border-radius:8px">${escapeHtml(actionLabel)}</a></p>
        <p style="margin:0;color:#66758a;font-size:12px;line-height:1.65">${escapeHtml(linkNote)}</p>
      </div>
      <div style="padding:16px 28px;background:#f8fafc;border-top:1px solid #e5ebf2;color:#8290a2;font-size:11px;line-height:1.5">Tim eFootball League · Match updates and invitations</div>
    </div>
  </div>
`;

const validateAccountInput = ({ firstName, gamerTag, email, password }) => {
  if (!firstName || firstName.length < 2) return 'Enter a valid first name.';
  if (!gamerTag || gamerTag.length < 3) return 'Enter a gamer tag with at least 3 characters.';
  if (firstName.length > 60 || gamerTag.length > 32) return 'Name or gamer tag is too long.';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'Enter a valid email address.';
  if (!password || password.length < 8) return 'Password must contain at least 8 characters.';
  if (Buffer.byteLength(password, 'utf8') > 72) return 'Password must be 72 bytes or fewer.';
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) return 'Password must include at least one letter and one number.';
  return null;
};

const loginRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many sign-in requests from this network. Please try again in 15 minutes.' }
});
const passwordResetRateLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: "If that email has an account, we've sent a link." }
});
const verificationResendRateLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { ok: true, message: 'If that email needs verification, a link has been sent.' }
});
const signupRateLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many account creation attempts. Please try again in an hour.' }
});
const playerReportRateLimit = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'You have reached the daily limit for player reports. Contact an administrator if this is urgent.' }
});
const profileFeedbackRateLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'You have reached the feedback submission limit. Please try again later.' }
});
const matchChatRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 50,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'You are sending messages too quickly. Try again in a few minutes.' }
});
const communityPostRateLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'You have reached the community posting limit. Try again later.' }
});
const communityInteractionRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'You are interacting too quickly. Try again in a few minutes.' }
});
const communityReportRateLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'You have reached the community report limit. Try again later.' }
});
const communityChatRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 50,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'You are sending messages too quickly. Try again in a few minutes.' }
});
const communityClipRateLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 6,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'You have reached the clip sharing limit. Try again later.' }
});
const clanStatusRateLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 12,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'You have posted a lot of clan updates today. Try again later.' }
});
const adminLoginRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many administrator sign-in attempts. Try again in 15 minutes.' }
});
const authTokenRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many authentication attempts. Wait 15 minutes before trying again.' }
});
const ALLOWED_NEXT_PATHS = new Set([
  '/index.html',
  '/tournaments.html',
  '/rankings.html',
  '/play.html',
  '/matches.html',
  '/community.html',
  '/cup.html',
  '/profile.html',
  '/records.html',
  '/match-access.html',
  '/about.html',
  '/contact.html',
  '/privacy.html',
  '/terms.html'
]);
const sanitizeNextPath = (value) => {
  const raw = String(value || '').trim();
  if (!raw || !raw.startsWith('/') || raw.startsWith('//')) return '';
  if (raw.includes('\\') || /http/i.test(raw) || /%2f|%5c|%25/i.test(raw)) return '';
  try {
    const parsed = new URL(raw, 'https://example.invalid');
    if (parsed.origin !== 'https://example.invalid') return '';
    const pathname = parsed.pathname === '/' ? '/index.html' : parsed.pathname;
    if (!ALLOWED_NEXT_PATHS.has(pathname)) return '';
    return `${pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return '';
  }
};

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');

  const sendJson = res.json.bind(res);
  res.json = (value) => {
    if (!req.path.startsWith('/api/')) return sendJson(value);
    const redact = (item) => {
      if (typeof item === 'string') {
        return item.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted]');
      }
      if (Array.isArray(item)) return item.map(redact);
      if (!item || typeof item !== 'object') return item;
      return Object.fromEntries(Object.entries(item)
        .filter(([key]) => {
          const normalizedKey = key.toLowerCase();
          return normalizedKey !== 'email' && normalizedKey.endsWith('email') === false &&
            normalizedKey !== 'emailaddress' && normalizedKey !== 'emails';
        })
        .map(([key, child]) => [key, redact(child)]));
    };
    return sendJson(redact(value));
  };

  const isUnsafeApiRequest = req.path.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (isUnsafeApiRequest) {
    const origin = req.get('origin');
    if (origin) {
      try {
        if (new URL(origin).host.toLowerCase() !== String(req.get('host') || '').toLowerCase()) {
          return res.status(403).json({ message: 'Cross-origin requests are not allowed.' });
        }
      } catch {
        return res.status(403).json({ message: 'A valid same-origin request is required.' });
      }
    } else if (readCookie(req, SESSION_COOKIE)) {
      return res.status(403).json({ message: 'A same-origin request is required for signed-in actions.' });
    }
    if (req.get('sec-fetch-site') === 'cross-site') {
      return res.status(403).json({ message: 'Cross-origin requests are not allowed.' });
    }
  }
  next();
});
const matchResultJsonParser = express.json({ limit: '22mb' });
app.use((req, res, next) => {
  if (req.method === 'POST' && /^\/api\/matches\/[^/]+\/result$/.test(req.path)) {
    return matchResultJsonParser(req, res, next);
  }
  next();
});
app.use(express.json({ limit: '12mb' }));
app.use((error, req, res, next) => {
  if (error?.type === 'entity.too.large') return res.status(413).json({ message: 'That upload is too large. Choose a smaller image or video and retry.' });
  if (error instanceof SyntaxError && error.status === 400 && 'body' in error) return res.status(400).json({ message: 'The upload request was not valid JSON.' });
  return next(error);
});
app.use((req, res, next) => {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) req.body = {};
  next();
});
app.use((req, res, next) => {
  let requestedPath;
  try {
    requestedPath = decodeURIComponent(req.path);
  } catch {
    return res.sendStatus(400);
  }
  const normalizedPath = path.posix.normalize(requestedPath);
  if (normalizedPath === '/data' || normalizedPath.startsWith('/data/')) return res.sendStatus(404);
  next();
});
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://accounts.google.com https://apis.google.com https://cdn.jsdelivr.net",
    "style-src 'self' 'unsafe-inline' https://accounts.google.com",
    "img-src 'self' data: blob: https://res.cloudinary.com https://*.googleusercontent.com",
    "media-src 'self' blob: https://res.cloudinary.com",
    "connect-src 'self' https://accounts.google.com https://api.cloudinary.com https://cdn.jsdelivr.net",
    "frame-src 'self' https://accounts.google.com",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'"
  ].join('; '));
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  next();
});
app.get('/', (req, res) => {
	res.redirect(302, hasValidSession(req) ? '/index.html' : '/login.html');
});
app.get(['/login.html', '/auth.html'], (req, res) => {
  res.sendFile(path.join(ROOT, 'login.html'));
});
app.get('/reset-password.html', (req, res) => {
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.sendFile(path.join(ROOT, 'login.html'));
});
app.get(['/register.html', '/signup.html'], (req, res) => {
  res.sendFile(path.join(ROOT, 'signup.html'));
});
app.get('/verify-email.html', (req, res) => {
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.sendFile(path.join(ROOT, 'login.html'));
});
app.get(['/admin', '/admin.html'], (req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(ROOT, 'admin.html'), (error) => {
    if (error) next(error);
  });
});
app.use((req, res, next) => {
  const normalized = path.posix.normalize(req.path);
  const publicHtml = new Set([
    '/index.html', '/tournaments.html', '/rankings.html', '/play.html',
    '/matches.html', '/community.html', '/cup.html', '/login.html', '/signup.html',
    '/profile.html', '/about.html', '/contact.html', '/privacy.html', '/terms.html', '/records.html', '/offline.html', '/match-access.html', '/google90e7b72972b6ad19.html'
  ]);
  const publicAssets = new Set([
    '/style.css', '/script.js', '/community.js', '/community.css', '/site-config.js', '/admin.js', '/admin.css', '/member-experience.css', '/cinematic.css', '/cinematic.js', '/match-access.js',
    '/sw.js', '/favicon.png', '/kicki.svg', '/manifest.webmanifest', '/robots.txt', '/sitemap.xml'
  ]);
  const publicFile = publicHtml.has(normalized) ||
    publicAssets.has(normalized) ||
    /^\/images\/[\w./-]+\.(?:png|jpg|jpeg|webp|svg|ico)$/.test(normalized);
  if (!['GET', 'HEAD'].includes(req.method)) return next();
  const authLandingPages = new Set(['/login.html', '/signup.html', '/about.html', '/contact.html', '/privacy.html', '/terms.html', '/offline.html', '/match-access.html', '/google90e7b72972b6ad19.html']);
  if (publicHtml.has(normalized) && !authLandingPages.has(normalized) && !hasValidSession(req)) {
    const safeNext = sanitizeNextPath(req.originalUrl);
    return res.redirect(302, safeNext ? `/login.html?next=${encodeURIComponent(safeNext)}` : '/login.html');
  }
  if (publicFile) return next();
  if (normalized.startsWith('/api/')) return next();
  return res.sendStatus(404);
});
app.use(express.static(ROOT, {
  dotfiles: 'deny',
  index: false,
  maxAge: '1h',
  setHeaders: (res, filePath) => {
    if (/\.(html|json|webmanifest)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
  }
}));

app.post('/api/matches/:id/reschedule', rescheduleMatch);
app.put('/api/matches/:id/reminder', updateMatchReminder);
app.put('/api/matches/:id/confirmations', updateMatchConfirmations);

const HEALTH_TABLES = [
  'site_content', 'member_tournaments', 'member_tournament_entries', 'clans',
  'clan_members', 'clan_statuses', 'player_follows', 'player_statuses', 'users',
  'app_migrations', 'match_records', 'admin_activity', 'player_reports',
  'match_chat_messages', 'community_posts', 'community_post_reactions',
  'community_post_comments', 'community_post_reports', 'community_chat_messages',
  'community_match_clips', 'profile_feedback', 'user_notifications'
];
let emailHealthCache = { checkedAt: 0, connectionVerified: null };
const checkEmailProvider = async () => {
  const now = Date.now();
  if (now - emailHealthCache.checkedAt < 60_000) return emailHealthCache.connectionVerified;
  if (!mailer) {
    emailHealthCache = { checkedAt: now, connectionVerified: false };
    return false;
  }
  // Brevo is an HTTP API; the configured key is the available check here.
  if (brevoMailer && !smtpMailer) {
    emailHealthCache = { checkedAt: now, connectionVerified: true };
    return true;
  }
  try {
    await smtpMailer.verify();
    emailHealthCache = { checkedAt: now, connectionVerified: true };
  } catch (error) {
    console.error('Email provider health check failed:', error.code || error.responseCode || error.message);
    emailHealthCache = { checkedAt: now, connectionVerified: false };
  }
  return emailHealthCache.connectionVerified;
};

app.get('/api/health', async (req, res) => {
  const env = {
    DATABASE_URL: Boolean(DATABASE_URL),
    BASE_URL: Boolean(process.env.BASE_URL && parsedBaseUrl),
    SMTP_HOST: Boolean(smtpHost),
    SMTP_PORT: Number.isInteger(smtpPort) && smtpPort > 0,
    SMTP_SECURE: Boolean(process.env.SMTP_SECURE),
    SMTP_USER: Boolean(smtpUser),
    SMTP_PASS: Boolean(smtpPass),
    SMTP_FROM: Boolean(process.env.SMTP_FROM),
    BREVO_API_KEY: Boolean(process.env.BREVO_API_KEY),
    OWNER_EMAIL: Boolean(OWNER_EMAIL),
    OWNER_REVIEW_TOKEN: OWNER_REVIEW_TOKEN.length >= 32
  };
  let databaseOk = false;
  let schemaOk = false;
  let migrationOk = false;
  let userCount = 0;
  let matchCount = 0;
  let missingTables = HEALTH_TABLES.slice();
  try {
    database.checkReady();
    const tables = new Set(database.prepare("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'").all().map((row) => row.table_name));
    missingTables = HEALTH_TABLES.filter((table) => !tables.has(table));
    schemaOk = missingTables.length === 0;
    databaseOk = true;
    userCount = Number(database.prepare('SELECT COUNT(*) AS count FROM users').get().count);
    matchCount = Number(database.prepare('SELECT COUNT(*) AS count FROM match_records').get().count);
    migrationOk = Boolean(database.prepare("SELECT completed_at FROM app_migrations WHERE name = 'neon-migration-v1'").get());
  } catch (error) {
    console.error('Database health check failed:', error.code || error.message);
  }
  const connectionVerified = await checkEmailProvider();
  const emailConfigured = Boolean(brevoMailer || smtpMailer);
  const ok = databaseOk && schemaOk && env.DATABASE_URL && env.BASE_URL && emailConfigured && connectionVerified;
  res.status(ok ? 200 : 503).json({
    ok,
    database: databaseOk,
    schema: schemaOk,
    missingTables,
    neonMigration: migrationOk,
    userCount,
    matchCount,
    environment: env,
    emailProvider: {
      configured: emailConfigured,
      provider: brevoMailer ? 'brevo' : smtpMailer ? 'smtp' : 'none',
      connectionVerified
    }
  });
});

app.post('/api/auth/register', signupRateLimit, async (req, res) => {
  try {
    const firstName = String(req.body.firstName || '').trim();
    const gamerTag = String(req.body.gamerTag || '').trim();
    const email = String(req.body.email || '');
    const password = String(req.body.password || '');
    const normalizedEmail = email.trim().toLowerCase();
    const validationError = validateAccountInput({ firstName, gamerTag, email: normalizedEmail, password });
    if (validationError) return res.status(400).json({ message: validationError });
    const platform = String(req.body.platform || '');
    const country = String(req.body.country || '').trim();
    const timeZone = normalizedTimeZone(req.body.timeZone);
    if (!/^[\p{L}\p{N}_. -]{3,32}$/u.test(gamerTag)) return res.status(400).json({ message: 'Use letters, numbers, spaces, dots, underscores, or hyphens for your gamer tag.' });
    if (!['Mobile', 'Console', 'PC'].includes(platform)) return res.status(400).json({ message: 'Choose a supported eFootball platform.' });
    if (country.length < 2 || country.length > 60) return res.status(400).json({ message: 'Enter your country.' });
    if (!timeZone) return res.status(400).json({ message: 'Enter a valid time zone.' });
    if (req.body.termsAccepted !== true) return res.status(400).json({ message: 'Accept the Terms and Privacy Policy to create an account.' });
    const users = readUsers();
    if (users[normalizedEmail]) return res.status(409).json({ message: 'An account already exists for that email.' });
    if (Object.values(users).some((candidate) => String(candidate.gamerTag || '').toLocaleLowerCase() === gamerTag.toLocaleLowerCase())) {
      return res.status(409).json({ message: 'That gamer tag is already in use.' });
    }

    const token = createToken();
    const user = {
      name: firstName,
      firstName,
      gamerTag,
      gamerName: gamerTag,
      platform,
      country,
      timeZone,
      termsAcceptedAt: new Date().toISOString(),
      email: normalizedEmail,
      id: crypto.randomUUID(),
      rating: LEAGUE_CONFIG.elo.initialRating,
      wins: 0,
      losses: 0,
      draws: 0,
      rankedMatches: 0,
      passwordHash: await hashPassword(password),
      verified: false,
      verificationTokenHash: hashToken(token),
      verificationExpires: Date.now() + 24 * 60 * 60 * 1000,
      resetTokenHash: null,
      resetExpires: null,
      sessionTokenHash: null,
      sessionExpires: null
    };
    try {
      insertUser.run(userParameters(normalizedEmail, user));
      invalidateUsersCache();
    } catch (error) {
      if (isConstraintViolation(error)) {
        return res.status(409).json({ message: 'An account already exists for that email.' });
      }
      throw error;
    }

    const verificationUrl = `${requestBaseUrl(req)}/verify-email.html?token=${token}`;
    try {
      await sendEmail({
        to: normalizedEmail,
        subject: 'Verify your Tim eFootball League account',
        html: emailLayout('Verify your email', 'Click below to verify your eFootball League account before signing in.', verificationUrl, 'Verify my email', firstName, 'This verification link expires in 24 hours.')
      });
    } catch (error) {
      console.error('Verification email error:', error.message);
      // Do not leave an unusable, unverified account behind when delivery fails.
      deleteUser.run(normalizedEmail);
      invalidateUsersCache();
      return res.status(503).json({ message: 'We could not send a verification email. Try again later.' });
    }

    res.status(201).json({
      ok: true,
      requiresVerification: true,
      verified: false,
      message: 'Account created. Check your email and click the verification link before signing in.'
    });
  } catch (error) {
    console.error(error);
    res.status(400).json({ message: error.message || 'Account registration failed.' });
  }
});

app.post('/api/auth/login', loginRateLimit, async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (email.length > 254 || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
      return res.status(400).json({ message: 'Enter a valid email address.' });
    }
    const accountKey = hashToken(email);
    const attempt = loginFailures.get(accountKey);
    if (attempt?.lockedUntil > Date.now()) {
      return res.status(401).json({ message: 'Email or password is incorrect.' });
    }
    if (attempt?.lockedUntil && attempt.lockedUntil <= Date.now()) loginFailures.delete(accountKey);
    if (password.length > 256) return res.status(401).json({ message: 'Email or password is incorrect.' });
    const users = readUsers();
    const user = users[email] || Object.values(users).find((candidate) => String(candidate.email || '').trim().toLowerCase() === email);

    if (!user || isDemoAccount(user) || !user.passwordHash || !(await verifyPassword(password, user.passwordHash))) {
      const failures = (loginFailures.get(accountKey)?.failures || 0) + 1;
      loginFailures.set(accountKey, {
        failures,
        lockedUntil: failures >= LOGIN_FAILURE_LIMIT ? Date.now() + LOGIN_LOCKOUT_MS : 0
      });
      return res.status(401).json({ message: 'Email or password is incorrect.' });
    }
    loginFailures.delete(accountKey);

    // Require email verification for new accounts (owner/admin accounts stay pre-verified)
    const isOwner = Boolean(OWNER_EMAIL && user.email.toLowerCase() === OWNER_EMAIL.toLowerCase());
    if (!user.verified && !isOwner && user.role !== 'admin') {
      return res.status(403).json({
        ok: false,
        verified: false,
        message: 'Please verify your email address before signing in. Check your inbox or request a new verification link.'
      });
    }

    if (!/^\$2[aby]\$/.test(user.passwordHash)) user.passwordHash = await hashPassword(password);
    ensureMatchProfile(user);
    setSessionCookie(req, res, user);
    const currentUsers = readUsers();
    currentUsers[email] = user;
    writeUsers(currentUsers);
    res.json({ ok: true, redirectTo: sanitizeNextPath(req.body?.next) || '/index.html', ...publicProfile(user) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Sign-in failed.' });
  }
});

app.get('/api/auth/session', (req, res) => {
  const users = readUsers();
  const user = findSessionUser(req, users);
  if (!user) {
    clearSessionCookie(req, res);
    return res.json({ authenticated: false });
  }
  res.json({ authenticated: true, ...publicProfile(user) });
});

app.get('/api/me', (req, res) => {
  const user = authenticatedUser(req);
  if (!user) return res.status(401).json({ authenticated: false, message: 'Sign in to view your account.' });
  const isOwner = Boolean(OWNER_EMAIL && user.email.toLowerCase() === OWNER_EMAIL.toLowerCase());
  const isAdmin = Boolean(user.role === 'admin' || isOwner);
  res.json({
    authenticated: true,
    id: user.id,
    name: user.firstName || user.name,
    firstName: user.firstName || user.name,
    gamerName: user.gamerTag || user.gamerName,
    gamerTag: user.gamerTag || user.gamerName,
    avatarUrl: publicProfile(user).avatarUrl,
    platform: user.platform || null,
    country: user.country || null,
    timeZone: user.timeZone || null,
    wins: user.wins,
    draws: user.draws,
    losses: user.losses,
    rankedMatches: user.rankedMatches,
    rating: user.rating,
    awards: publicAwards(user),
    role: user.role || (isAdmin ? 'admin' : 'user'),
    isAdmin,
    isOwner
  });
});

// Per-user match history — returns all matches the signed-in user has participated in
app.get('/api/me/matches', (req, res) => {
  const users = readUsers();
  const user = findSessionUser(req, users);
  if (!user) return res.status(401).json({ authenticated: false, message: 'Sign in to view your match history.' });
  const allMatches = readMatches();
  const myEmail = user.email;
  const myMatches = Object.values(allMatches)
    .filter((m) => m.challengerEmail === myEmail || m.opponentEmail === myEmail)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 50)
    .map((m) => {
      const isChallenger = m.challengerEmail === myEmail;
      const opponentEmail = isChallenger ? m.opponentEmail : m.challengerEmail;
      const opponent = users[opponentEmail];
      let outcome = null;
      let myScore = null;
      let oppScore = null;
      if (m.result && m.result.ratingChanges) {
        const rc = m.result.ratingChanges;
        const myChallengerScore = Number(m.result.challengerScore);
        const myOpponentScore = Number(m.result.opponentScore);
        myScore = isChallenger ? myChallengerScore : myOpponentScore;
        oppScore = isChallenger ? myOpponentScore : myChallengerScore;
        if (myScore > oppScore) outcome = 'win';
        else if (myScore < oppScore) outcome = 'loss';
        else outcome = 'draw';
      } else if (m.result && m.result.challengerScore != null) {
        const myChallengerScore = Number(m.result.challengerScore);
        const myOpponentScore = Number(m.result.opponentScore);
        myScore = isChallenger ? myChallengerScore : myOpponentScore;
        oppScore = isChallenger ? myOpponentScore : myChallengerScore;
        if (myScore > oppScore) outcome = 'win';
        else if (myScore < oppScore) outcome = 'loss';
        else outcome = 'draw';
      }
      return {
        id: m.id,
        status: m.status,
        ranked: m.ranked,
        scheduledAt: m.scheduledAt,
        createdAt: m.createdAt,
        approvedAt: m.result?.approvedAt || null,
        role: isChallenger ? 'challenger' : 'opponent',
        opponent: opponent ? { gamerTag: opponent.gamerTag, rating: opponent.rating, avatarUrl: publicMatchProfile(opponent).avatarUrl } : { gamerTag: 'Unknown', rating: null, avatarUrl: null },
        outcome,
        myScore,
        oppScore,
        ratingChange: m.result?.ratingChanges ? (isChallenger ? m.result.ratingChanges.challenger : m.result.ratingChanges.opponent) : null
      };
    });
  res.json({ ok: true, matches: myMatches });
});

app.get('/api/me/community/matches', (req, res) => {
  const users = readUsers();
  const user = findSessionUser(req, users);
  if (!user) return res.status(401).json({ authenticated: false, message: 'Sign in to share a match clip.' });
  const clipsForUser = database.prepare('SELECT id, match_id, file_name, external_url FROM community_match_clips WHERE uploader_email = ?');
  const clipsByMatch = new Map(clipsForUser.all(user.email).map((clip) => [clip.match_id, clip]));
  const matches = Object.values(readMatches())
    .filter((match) => isPublicPlayedMatch(match) && [match.challengerEmail, match.opponentEmail].some((email) => String(email || '').toLowerCase() === user.email.toLowerCase()))
    .sort((a, b) => Date.parse(b.result.approvedAt || b.createdAt) - Date.parse(a.result.approvedAt || a.createdAt))
    .slice(0, 100)
    .map((match) => {
      const { challenger, opponent } = matchParticipants(match, users);
      if (!challenger || !opponent) return null;
      const isChallenger = match.challengerEmail === user.email;
      const existingClip = clipsByMatch.get(match.id);
      return {
        id: match.id,
        ranked: Boolean(match.ranked),
        challenger: challenger.gamerTag,
        opponent: opponent.gamerTag,
        challengerScore: match.result.challengerScore,
        opponentScore: match.result.opponentScore,
        approvedAt: match.result.approvedAt || match.createdAt,
        clipId: existingClip?.id || null,
        clipType: existingClip ? (existingClip.external_url ? 'link' : 'upload') : null,
        myScore: isChallenger ? match.result.challengerScore : match.result.opponentScore,
        opponentScoreForMe: isChallenger ? match.result.opponentScore : match.result.challengerScore
      };
    })
    .filter(Boolean);
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ ok: true, matches });
});

// Per-user global rank lookup
app.get('/api/me/rank', (req, res) => {
  const users = readUsers();
  const user = findSessionUser(req, users);
  if (!user) return res.status(401).json({ authenticated: false });
  ensureMatchProfile(user);
  const allPlayers = Object.values(users).filter(isPublicRankingPlayer);
  allPlayers.sort((a, b) => (b.rating || 1000) - (a.rating || 1000));
  const rank = allPlayers.findIndex((u) => u.email === user.email) + 1;
  const total = allPlayers.length;
  res.json({ ok: true, rank, total, rating: user.rating || 1000, percentile: total > 1 ? Math.round((1 - (rank - 1) / (total - 1)) * 100) : 100 });
});

app.post('/api/records', (req, res) => {
  res.setHeader('Allow', 'GET');
  res.status(410).json({ message: 'Player records are calculated from approved match results and can no longer be edited.' });
});

app.post('/api/auth/logout', (req, res) => {
  const users = readUsers();
  const user = findSessionUser(req, users);
  if (user) {
    user.sessionTokenHash = null;
    user.sessionExpires = null;
    writeUsers(users);
  }
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.post('/api/auth/verify-email', authTokenRateLimit, (req, res) => {
  const token = String(req.query.token || req.body?.token || '').trim();
  if (!/^[a-f0-9]{64}$/i.test(token)) return res.status(400).json({ message: 'This confirmation link is invalid or expired.' });
  const users = readUsers();
  const user = Object.values(users).find((candidate) => candidate.verificationTokenHash === hashToken(token));

  if (!user || !user.verificationExpires || user.verificationExpires <= Date.now()) return res.status(400).json({ message: 'This confirmation link is invalid or expired.' });

  user.verified = true;
  ensureMatchProfile(user);
  user.verificationTokenHash = null;
  user.verificationExpires = null;
  writeUsers(users);
  res.json({ ok: true });
});

app.post('/api/auth/resend-verification', verificationResendRateLimit, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const users = readUsers();
  const user = users[email];
  if (!user || user.verified) return res.json({ ok: true });

  const token = createToken();
  user.verificationTokenHash = hashToken(token);
  user.verificationExpires = Date.now() + 24 * 60 * 60 * 1000;
  try {
    await sendEmail({
      to: email,
      subject: 'Verify your Tim eFootball League account',
        html: emailLayout('Verify your email', 'Use this new link to finish setting up your league account.', `${requestBaseUrl(req)}/verify-email.html?token=${token}`, 'Verify my email', user.firstName, 'This verification link expires in 24 hours.')
    });
  } catch (error) {
    console.error('Verification email delivery failed:', error);
    return res.status(503).json({ message: 'We could not send the verification email right now. Please try again in a few minutes.' });
  }
  writeUsers(users);
  res.json({ ok: true });
});

app.post('/api/auth/password-reset', passwordResetRateLimit, async (req, res) => {
  const genericResponse = { ok: true, message: "If that email has an account, we've sent a link." };
  const email = String(req.body.email || '').trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.json(genericResponse);
  const users = readUsers();
  const user = users[email];
  if (!user || !user.verified) return res.json(genericResponse);

  const token = createToken();
  user.resetTokenHash = hashToken(token);
  user.resetExpires = Date.now() + 30 * 60 * 1000;
  try {
    await sendEmail({
      to: email,
      subject: 'Reset your Tim eFootball League password',
        html: emailLayout('Reset your password', 'Use this secure link to choose a new league password.', `${requestBaseUrl(req)}/reset-password.html?token=${token}`, 'Reset password', user.firstName)
    });
  } catch (error) {
    console.error('Password reset email delivery failed:', error);
    // Keep unknown-email responses generic, but tell a real account owner when
    // the configured mail provider is unavailable so they can retry later.
    return res.status(503).json({ message: 'We could not send the reset email right now. Please try again in a few minutes.' });
  }
  writeUsers(users);
  res.json(genericResponse);
});

app.post('/api/auth/password-reset/complete', authTokenRateLimit, async (req, res) => {
  const token = String(req.body.token || req.query.token || '').trim();
  const password = String(req.body.password || '');
  if (password.length < 8) return res.status(400).json({ message: 'Password must contain at least 8 characters.' });
  if (password.length > 256) return res.status(400).json({ message: 'Password must contain no more than 256 characters.' });

  const users = readUsers();
  if (!/^[a-f0-9]{64}$/i.test(token)) return res.status(400).json({ message: 'This reset link is invalid or expired.' });
  const user = Object.values(users).find((candidate) => candidate.resetTokenHash === hashToken(token));
  if (!user || !user.resetExpires || user.resetExpires <= Date.now()) return res.status(400).json({ message: 'This reset link is invalid or expired.' });

  user.passwordHash = await hashPassword(password);
  user.resetTokenHash = null;
  user.resetExpires = null;
  user.sessionTokenHash = null;
  user.sessionExpires = null;
  writeUsers(users);
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.post('/api/auth/google', authTokenRateLimit, async (req, res) => {
  try {
    const idToken = String(req.body.token || '').trim();
    if (!googleClient || !idToken) return res.status(503).json({ message: 'Verified Google sign-in is not configured.' });
    const ticket = await googleClient.verifyIdToken({ idToken, audience: GOOGLE_CLIENT_ID });
    const payload = ticket.getPayload();
    if (!payload?.email || payload.email_verified !== true || !payload.sub) {
      return res.status(401).json({ message: 'Google account details could not be verified.' });
    }
    const email = payload.email.trim().toLowerCase();
    const firstName = payload.given_name || payload.name?.split(' ')[0] || 'Player';
    const gamerTag = payload.name || email.split('@')[0] || 'GooglePlayer';
    const googleSub = payload.sub;

    const users = readUsers();
    if (!users[email]) {
      users[email] = {
        id: crypto.randomUUID(),
        firstName,
        name: firstName,
        gamerTag,
        gamerName: gamerTag,
        email,
        rating: LEAGUE_CONFIG.elo.initialRating,
        wins: 0,
        draws: 0,
        losses: 0,
        rankedMatches: 0,
        passwordHash: null,
        verified: true,
        verificationTokenHash: null,
        verificationExpires: null,
        resetTokenHash: null,
        resetExpires: null,
        googleSub,
        sessionTokenHash: null,
        sessionExpires: null
      };
    } else {
      users[email].firstName = users[email].firstName || firstName;
      users[email].gamerTag = users[email].gamerTag || gamerTag;
      users[email].email = email;
      users[email].verified = true;
      if (googleSub) users[email].googleSub = googleSub;
    }

    ensureMatchProfile(users[email]);
    setSessionCookie(req, res, users[email], true);
    writeUsers(users);

    res.json({ ok: true, redirectTo: sanitizeNextPath(req.body?.next) || '/index.html', ...publicProfile(users[email]) });
  } catch (error) {
    console.error('Google auth error:', error);
    res.status(401).json({ message: 'Google sign-in failed. Please try again.' });
  }
});

app.get('/api/profile', (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  res.json({ profile: publicProfile(user), ownerConfigured: Boolean(OWNER_EMAIL), emailDelivery: Boolean(mailer) });
});

app.get('/api/profile/feedback', (req, res) => {
  const user = findSessionUser(req, readUsers());
  if (!user) return res.status(401).json({ message: 'Sign in to view your feedback submissions.' });
  try {
    const feedback = database.prepare(`
      SELECT id, category, title, message, status, created_at, updated_at
      FROM profile_feedback
      WHERE sender_email = ?
      ORDER BY created_at DESC
      LIMIT 50
    `).all(user.email).map((entry) => ({
      id: entry.id,
      category: entry.category,
      title: entry.title,
      message: entry.message,
      status: entry.status,
      createdAt: entry.created_at,
      updatedAt: entry.updated_at
    }));
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ ok: true, feedback });
  } catch (error) {
    console.error('Profile feedback could not be loaded:', error);
    res.status(500).json({ message: 'Your feedback submissions could not be loaded. Please try again.' });
  }
});

app.post('/api/profile/feedback', profileFeedbackRateLimit, (req, res) => {
  const user = findSessionUser(req, readUsers());
  if (!user) return res.status(401).json({ message: 'Sign in to send feedback to the administrators.' });

  const category = typeof req.body.category === 'string' ? req.body.category.trim() : '';
  const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
  const message = typeof req.body.message === 'string' ? req.body.message.trim() : '';
  if (!['suggestion', 'bug', 'general'].includes(category)) {
    return res.status(400).json({ message: 'Choose a feedback category.' });
  }
  if (title.length < 3 || title.length > 100) {
    return res.status(400).json({ message: 'The title must be between 3 and 100 characters.' });
  }
  if (message.length < 10 || message.length > 1200) {
    return res.status(400).json({ message: 'Your message must be between 10 and 1200 characters.' });
  }

  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  try {
    database.prepare(`
      INSERT INTO profile_feedback (id, sender_email, category, title, message, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'received', ?, ?)
    `).run(id, user.email, category, title, message, createdAt, createdAt);
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(201).json({
      ok: true,
      message: 'Your feedback was sent to the administrators.',
      feedback: { id, category, title, message, status: 'received', createdAt, updatedAt: createdAt }
    });
  } catch (error) {
    console.error('Profile feedback could not be saved:', error);
    res.status(500).json({ message: 'Your feedback could not be saved. Please try again.' });
  }
});

app.get('/api/admin/profile-feedback', requireAdmin, (req, res) => {
  try {
    const usersByEmail = new Map(Object.values(readUsers()).map((user) => [
      String(user.email || '').toLowerCase(),
      user
    ]));
    const feedback = database.prepare(`
      SELECT id, sender_email, category, title, message, status, created_at, updated_at
      FROM profile_feedback
      ORDER BY created_at DESC
      LIMIT 200
    `).all().map((entry) => {
      const sender = usersByEmail.get(String(entry.sender_email).toLowerCase());
      return {
        id: entry.id,
        category: entry.category,
        title: entry.title,
        message: entry.message,
        status: entry.status,
        createdAt: entry.created_at,
        updatedAt: entry.updated_at,
        sender: {
          gamerTag: sender?.gamerTag || sender?.gamerName || 'Deleted player',
          email: sender?.email || entry.sender_email
        }
      };
    });
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ ok: true, feedback });
  } catch (error) {
    console.error('Administrator profile feedback could not be loaded:', error);
    res.status(500).json({ message: 'Player feedback could not be loaded. Please try again.' });
  }
});

app.put('/api/admin/profile-feedback/:id', requireAdmin, (req, res) => {
  const status = typeof req.body.status === 'string' ? req.body.status.trim() : '';
  const statuses = ['received', 'reviewing', 'planned', 'implemented', 'not-planned'];
  if (!statuses.includes(status)) {
    return res.status(400).json({ message: 'Choose a valid feedback status.' });
  }
  const updatedAt = new Date().toISOString();
  try {
    const result = database.prepare(`
      UPDATE profile_feedback SET status = ?, updated_at = ? WHERE id = ?
    `).run(status, updatedAt, req.params.id);
    if (!result.changes) return res.status(404).json({ message: 'Player feedback was not found.' });
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ ok: true, status, updatedAt, message: 'Player feedback status updated.' });
  } catch (error) {
    console.error(`Player feedback status could not be updated for ${req.params.id}:`, error);
    res.status(500).json({ message: 'The feedback status could not be updated. Please try again.' });
  }
});

const saveProfilePhoto = async (user, dataUrl) => {
  if (typeof dataUrl !== 'string') throw new Error('Choose an image file for your profile photo.');
  const trimmed = dataUrl.trim().replace(/\s+/g, '');
  const match = /^data:[^;,]+;base64,([A-Za-z0-9+/=]+)$/i.exec(trimmed);
  if (!match) throw new Error('Choose a real image file.');
  const contents = Buffer.from(match[1], 'base64');
  const detected = detectUploadType(contents);
  if (!detected || detected.kind !== 'image') throw new Error('The selected file is not a supported image.');
  if (!contents.length || contents.length > 10 * 1024 * 1024) throw new Error('Profile photos must be 10 MB or smaller.');
  const uploaded = await uploadToCloudinary(contents, detected.contentType);
  return { file: uploaded.url, url: uploaded.deliveryUrl, contentType: detected.contentType, updatedAt: new Date().toISOString() };
};

app.get('/api/players/:id/avatar', (req, res) => {
  const user = Object.values(readUsers()).find((candidate) => candidate.id === req.params.id && candidate.verified);
  const avatar = user?.avatar;
  if (!avatar?.file) {
    return res.sendStatus(404);
  }
  if (/^https?:\/\//i.test(avatar.file)) return res.redirect(302, cloudinaryImageDelivery(avatar.file));
  const ext = path.extname(avatar.file).slice(1).toLowerCase();
  res.setHeader('Content-Type', avatar.contentType || (ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`));
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  return res.sendFile(path.join(PROFILE_PHOTO_DIR, avatar.file));
});

app.patch('/api/profile', async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const firstName = String(req.body.firstName || '').trim();
  const gamerTag = String(req.body.gamerTag || '').trim();
  if (firstName.length < 2 || firstName.length > 60) return res.status(400).json({ message: 'Name must be between 2 and 60 characters.' });
  if (gamerTag.length < 3 || gamerTag.length > 32) return res.status(400).json({ message: 'Gamer tag must be between 3 and 32 characters.' });
  const users = readUsers();
  const duplicate = Object.values(users).some((candidate) => candidate.verified
    && candidate.email !== user.email
    && String(candidate.gamerTag || candidate.gamerName || '').toLowerCase() === gamerTag.toLowerCase());
  if (duplicate) return res.status(409).json({ message: 'That gamer tag is already in use.' });
  user.firstName = firstName;
  user.gamerTag = gamerTag;
  if (Object.hasOwn(req.body, 'platform')) {
    const platform = String(req.body.platform || '').trim();
    if (platform && !['Mobile', 'Console', 'PC'].includes(platform)) return res.status(400).json({ message: 'Choose Mobile, Console, or PC as your platform.' });
    user.platform = platform || null;
  }
  if (Object.hasOwn(req.body, 'country')) {
    const country = String(req.body.country || '').trim();
    if (country.length > 60) return res.status(400).json({ message: 'Country must be 60 characters or fewer.' });
    user.country = country || null;
  }
  if (Object.hasOwn(req.body, 'timeZone')) {
    const timeZone = String(req.body.timeZone || '').trim();
    if (timeZone && !normalizedTimeZone(timeZone)) return res.status(400).json({ message: 'Enter a valid time zone, such as Africa/Lagos.' });
    user.timeZone = timeZone || null;
  }
  if (Object.hasOwn(req.body, 'avatarData')) {
    if (req.body.avatarData === null) {
      if (user.avatar?.file && /^photo-[\w-]+\.(png|jpe?g|webp|gif|avif)$/i.test(user.avatar.file)) {
        fs.rmSync(path.join(PROFILE_PHOTO_DIR, path.basename(user.avatar.file)), { force: true });
      }
      delete user.avatar;
    } else {
      try {
        user.avatar = await saveProfilePhoto(user, req.body.avatarData);
      } catch (error) {
        return res.status(400).json({ message: error.message });
      }
    }
  }
  users[user.email] = user;
  writeUsers(users);
  res.json({ profile: publicProfile(user) });
});

app.post('/api/presence', (req, res) => {
  const user = authenticatedUser(req);
  if (!user) return res.status(401).json({ authenticated: false });
  const now = Date.now();
  playerPresence.set(user.email.toLowerCase(), now);
  for (const [email, seenAt] of playerPresence) if (seenAt <= now - PLAYER_PRESENCE_TTL) playerPresence.delete(email);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, expiresIn: PLAYER_PRESENCE_TTL });
});

app.get('/api/players', (req, res) => {
  const query = String(req.query.search || '').trim().toLocaleLowerCase();
  if (query.length > 50) return res.status(400).json({ message: 'Search text is too long.' });
  const users = readUsers();
  touchPlayerPresence(req, users);
  const players = Object.values(users)
    .filter((candidate) => isPublicRankingPlayer(candidate) && String(candidate.gamerTag || '').toLocaleLowerCase().includes(query))
    .sort((a, b) => a.gamerTag.localeCompare(b.gamerTag))
    .map((candidate) => {
      ensureMatchProfile(candidate);
      return publicMatchProfile(candidate);
    });
  writeUsers(users);
  res.json({ players });
});

app.get('/api/rankings/live', (req, res) => {
  const users = readUsers();
  touchPlayerPresence(req, users);
  const players = Object.values(users).filter(isPublicRankingPlayer);
  let changed = false;
  for (const player of players) changed = ensureMatchProfile(player) || changed;
  if (changed) writeUsers(users);
  players.sort((a, b) => b.rating - a.rating || a.gamerTag.localeCompare(b.gamerTag));
  res.json({
    players: players.map((player, index) => ({ rank: index + 1, ...publicMatchProfile(player) })),
    updatedAt: new Date().toISOString(),
    ratingSystem: `XP, K=${LEAGUE_CONFIG.elo.rankedKFactor}; new profiles start at ${LEAGUE_CONFIG.elo.initialRating}.`
  });
});

app.get('/api/site/dashboard', (req, res) => {
  const users = readUsers();
  touchPlayerPresence(req, users);
  const signedInUser = findSessionUser(req, users);
  let userRecordsChanged = false;
  const publicPlayers = Object.values(users)
    .filter(isPublicRankingPlayer)
    .map((user) => {
      userRecordsChanged = ensureMatchProfile(user) || userRecordsChanged;
      return user;
    })
    .sort((a, b) => b.rating - a.rating || a.gamerTag.localeCompare(b.gamerTag));
  const matches = Object.values(readMatches());
  const approvedMatches = matches
    .filter((match) => match.status === 'approved' && match.result && Number.isSafeInteger(match.result.challengerScore) && Number.isSafeInteger(match.result.opponentScore))
    .sort((a, b) => Date.parse(b.result.approvedAt || b.createdAt) - Date.parse(a.result.approvedAt || a.createdAt));
  const tournaments = getSiteContent('tournaments', []);
  const events = Array.isArray(tournaments) ? tournaments : [];
  const activeEvents = events.filter((event) => {
    const status = String(event.status || '');
    return event.published !== false && !/closed|completed|cancelled/i.test(status) &&
      (event.registrationOpen === true || /open|active|progress/i.test(status));
  });
  const recentResults = approvedMatches.slice(0, 50).map((match) => {
    const challenger = users[match.challengerEmail];
    const opponent = users[match.opponentEmail];
    if (!challenger || !opponent) return null;
    return {
      id: match.id,
      challenger: challenger.gamerTag,
      opponent: opponent.gamerTag,
      challengerAvatarUrl: publicMatchProfile(challenger).avatarUrl,
      opponentAvatarUrl: publicMatchProfile(opponent).avatarUrl,
      challengerScore: match.result.challengerScore,
      opponentScore: match.result.opponentScore,
      approvedAt: match.result.approvedAt || match.createdAt,
      competition: match.competition || 'open',
      ranked: Boolean(match.ranked),
      ratingChanges: match.result.ratingChanges || null
    };
  }).filter(Boolean);

  let personal = null;
  if (signedInUser) {
    const userMatches = matches
      .filter((match) => match.challengerEmail === signedInUser.email || match.opponentEmail === signedInUser.email)
      .sort((a, b) => Date.parse(b.scheduledAt || b.createdAt) - Date.parse(a.scheduledAt || a.createdAt));
    const rank = publicPlayers.findIndex((player) => player.email === signedInUser.email) + 1;
    const recentPersonalResults = userMatches
      .filter((match) => match.status === 'approved' && match.ranked && match.result)
      .slice(0, 10)
      .map((match) => {
        const isChallenger = match.challengerEmail === signedInUser.email;
        const opponent = users[isChallenger ? match.opponentEmail : match.challengerEmail];
        const myScore = isChallenger ? match.result.challengerScore : match.result.opponentScore;
        const opponentScore = isChallenger ? match.result.opponentScore : match.result.challengerScore;
        return {
          id: match.id,
          opponent: opponent?.gamerTag || 'Opponent',
          myScore,
          opponentScore,
          approvedAt: match.result.approvedAt || match.createdAt,
          ratingChange: match.result.ratingChanges
            ? match.result.ratingChanges[isChallenger ? 'challenger' : 'opponent']
            : null,
          outcome: myScore > opponentScore ? 'win' : myScore < opponentScore ? 'loss' : 'draw'
        };
      });
    const matchUpdates = userMatches.flatMap((match) => {
      let kind = '';
      if (match.status === 'pending' && match.opponentEmail === signedInUser.email) kind = 'invitation';
      else if (match.rescheduleProposal && match.rescheduleProposal.proposedBy !== signedInUser.email) kind = 'reschedule';
      else if (match.status === 'awaiting-opponent' && !match.result?.reports?.[signedInUser.email]) kind = 'score-confirmation';
      if (!kind) return [];
      const opponent = users[match.challengerEmail === signedInUser.email ? match.opponentEmail : match.challengerEmail];
      return [{
        id: match.id,
        kind,
        opponent: opponent?.gamerTag || 'Opponent',
        scheduledAt: match.rescheduleProposal?.scheduledAt || match.scheduledAt,
        competition: match.competition || 'open'
      }];
    }).slice(0, 5);
    const streakResult = recentPersonalResults[0]?.outcome;
    const streak = streakResult
      ? recentPersonalResults.filter((result) => result.outcome === streakResult).length
      : 0;
    const nextMatch = userMatches.find((match) => (
      ['accepted', 'pending', 'awaiting-opponent'].includes(match.status) &&
      Date.parse(match.scheduledAt || '') >= Date.now()
    ));
    const nextOpponent = nextMatch && users[
      nextMatch.challengerEmail === signedInUser.email ? nextMatch.opponentEmail : nextMatch.challengerEmail
    ];
    personal = {
      gamerTag: signedInUser.gamerTag,
      rating: signedInUser.rating,
      wins: signedInUser.wins,
      draws: signedInUser.draws,
      losses: signedInUser.losses,
      rank: rank || null,
      rankedPlayers: publicPlayers.length,
      streak: streak ? { outcome: streakResult, count: streak } : null,
      nextMatch: nextMatch ? {
        id: nextMatch.id,
        opponent: nextOpponent?.gamerTag || 'Opponent',
        opponentAvatarUrl: nextOpponent ? publicMatchProfile(nextOpponent).avatarUrl : null,
        playerAvatarUrl: publicMatchProfile(signedInUser).avatarUrl,
        scheduledAt: nextMatch.scheduledAt,
        competition: nextMatch.competition || 'open',
        status: nextMatch.status
      } : null,
      matchUpdates,
      recentResults: recentPersonalResults.slice(0, 5)
    };
  }
  if (userRecordsChanged) writeUsers(users);

  res.setHeader('Cache-Control', 'private, no-store');
  res.json({
    ok: true,
    stats: {
      players: publicPlayers.length,
      approvedMatches: approvedMatches.length,
      activeEvents: activeEvents.length,
      clubs: getPublicClubs(users).length
    },
    clubs: getPublicClubs(users),
    topPlayers: publicPlayers.slice(0, 4).map((player, index) => ({
      rank: index + 1,
      ...publicMatchProfile(player)
    })),
    recentResults,
    events: activeEvents.slice(0, 3).map((event) => ({
      id: event.id,
      title: event.title,
      format: event.format,
      status: event.status,
      eventType: event.eventType || '',
      platform: event.platform || '',
      dates: event.dates,
      desc: event.desc,
      slots: event.slots,
      prizePool: event.prizePool || '',
      prizeDetails: event.prizeDetails || '',
      registrationOpen: Boolean(event.registrationOpen)
    })),
    announcement: getSiteContent('announcement', { active: false }),
    personal
  });
});

// Get all active matches for the logged-in session user
app.get('/api/matches/active', (req, res) => {
  const users = readUsers();
  const user = findSessionUser(req, users);
  if (!user) return res.status(401).json({ authenticated: false, matches: [] });

  res.setHeader('Cache-Control', 'private, no-store');
  const allMatches = readMatches();
  const myMatches = Object.values(allMatches)
    .filter((m) => (m.challengerEmail === user.email || m.opponentEmail === user.email) && m.status !== 'cancelled')
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 30)
    .map((m) => publicMatch(m, user.email, users, true))
    .filter(Boolean);

  res.json({ ok: true, matches: myMatches });
});

app.get('/api/matches/:id', (req, res) => {
  const match = readMatches()[req.params.id];
  const users = readUsers();
  const sessionUser = findSessionUser(req, users);
  const email = matchParticipantEmailForRequest(req, match, users);

  if (!match || !email) return res.status(401).json({ message: 'Open the private match link sent to your profile email or sign in to view this match.' });
  res.setHeader('Cache-Control', 'private, no-store');
  const serialized = publicMatch(match, email, users, Boolean(sessionUser && sessionUser.email === email));
  if (!serialized) return res.status(404).json({ message: 'Match players could not be found.' });
  res.json({ match: serialized });
});

app.get('/api/matches/:id/chat', (req, res) => {
  const match = readMatches()[req.params.id];
  if (!match) return res.status(404).json({ message: 'Match not found.' });
  const users = readUsers();
  const email = matchParticipantEmailForRequest(req, match, users);
  if (!email) return res.status(401).json({ message: 'Only the players in this match can view its private chat.' });

  res.setHeader('Cache-Control', 'private, no-store');
  const messages = selectMatchChatMessages.all(match.id).reverse().map((entry) => ({
    id: entry.id,
    senderGamerTag: users[entry.sender_email]?.gamerTag || 'Player',
    isYou: entry.sender_email.toLowerCase() === email.toLowerCase(),
    message: entry.message,
    createdAt: entry.created_at
  }));
  res.json({ ok: true, messages });
});

app.post('/api/matches/:id/chat', matchChatRateLimit, (req, res) => {
  const match = readMatches()[req.params.id];
  if (!match) return res.status(404).json({ message: 'Match not found.' });
  const users = readUsers();
  const email = matchParticipantEmailForRequest(req, match, users);
  if (!email) return res.status(401).json({ message: 'Only the players in this match can send private chat messages.' });
  if (['approved', 'declined', 'cancelled'].includes(match.status)) {
    return res.status(409).json({ message: 'Chat is closed for this match.' });
  }
  if (typeof req.body?.message !== 'string') return res.status(400).json({ message: 'Enter a chat message.' });
  const message = req.body.message.trim();
  if (!message || message.length > 500) {
    return res.status(400).json({ message: 'Messages must contain 1 to 500 characters.' });
  }
  if (!users[email]) return res.status(404).json({ message: 'Your player profile is unavailable.' });

  const createdAt = new Date().toISOString();
  const id = crypto.randomUUID();
  insertMatchChatMessage.run({ id, matchId: match.id, senderEmail: email, message, createdAt });
  trimMatchChatMessages.run(match.id, match.id);
  const recipientEmail = email === match.challengerEmail ? match.opponentEmail : match.challengerEmail;
  createUserNotification(recipientEmail, {
    kind: 'message',
    title: `Match message from ${users[email].gamerTag || 'Player'}`,
    body: message.slice(0, 140),
    link: 'matches.html',
    senderName: users[email].gamerTag || 'Player'
  });
  res.status(201).json({
    ok: true,
    message: {
      id,
      senderGamerTag: users[email].gamerTag || 'Player',
      isYou: true,
      message,
      createdAt
    }
  });
});

app.put('/api/matches/:id/stream', (req, res) => {
  const matches = readMatches();
  const match = matches[req.params.id];
  if (!match) return res.status(404).json({ message: 'Match not found.' });
  const users = readUsers();
  const email = matchParticipantEmailForRequest(req, match, users);
  if (!email) return res.status(401).json({ message: 'Only the players in this match can update its public stream link.' });
  if (['declined', 'cancelled'].includes(match.status)) {
    return res.status(409).json({ message: 'A stream link cannot be added to a declined or cancelled match.' });
  }

  let streamUrl;
  try {
    streamUrl = normalizePublicStreamUrl(req.body?.streamUrl);
  } catch (error) {
    return res.status(400).json({ message: error.message });
  }
  match.streamUrl = streamUrl;
  match.streamUpdatedAt = streamUrl ? new Date().toISOString() : null;
  writeMatches(matches);
  res.json({
    ok: true,
    streamUrl,
    message: streamUrl ? 'Public stream link saved.' : 'Public stream link removed.'
  });
});

app.post('/api/matches/:id/community-clips', communityClipRateLimit, authorizeApprovedMatchClip, express.raw({ type: 'video/*', limit: '100mb' }), async (req, res) => {
  const contentType = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!Buffer.isBuffer(req.body)) return res.status(415).json({ message: 'Upload an MP4, M4V, MOV, or WebM video file.' });
  if (!['video/mp4', 'video/webm'].includes(contentType)) return res.status(415).json({ message: 'Use an MP4, M4V, MOV, or WebM video.' });
  const contents = req.body;
  if (!contents.length || contents.length > 100 * 1024 * 1024) return res.status(413).json({ message: 'Match clips must be 100 MB or smaller.' });
  const isMp4 = contentType === 'video/mp4' && contents.length >= 12 && contents.toString('ascii', 4, 8) === 'ftyp';
  const isWebm = contentType === 'video/webm' && contents.length >= 4 && contents.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  if (!isMp4 && !isWebm) return res.status(400).json({ message: 'The video contents do not match the selected file type.' });

  const user = req.communityClipUser;
  const match = req.communityClipMatch;
  const existingClip = database.prepare('SELECT id FROM community_match_clips WHERE match_id = ? AND uploader_email = ?').get(match.id, user.email);
  if (existingClip) return res.status(409).json({ message: 'You already shared a clip for this match. Remove it before adding another.' });

  const id = crypto.randomUUID();
  const fileName = `${id}.${isMp4 ? 'mp4' : 'webm'}`;
  const now = new Date().toISOString();
  try {
    const mediaUrl = (await uploadToCloudinary(contents, contentType, 'video')).url;
    database.prepare(`
      INSERT INTO community_match_clips (id, match_id, uploader_email, file_name, content_type, external_url, created_at)
      VALUES (?, ?, ?, ?, ?, NULL, ?)
    `).run(id, match.id, user.email, mediaUrl, contentType, now);
  } catch (error) {
    removeCommunityMedia(fileName);
    if (isUniqueViolation(error)) return res.status(409).json({ message: 'You already shared a clip for this match.' });
    console.error('Community match clip could not be saved:', error);
    return res.status(500).json({ message: 'The match clip could not be saved. Try again later.' });
  }
  res.status(201).json({ ok: true, id, message: 'Your match clip is now available in the Community.' });
}, (error, req, res, next) => {
  if (error.type === 'entity.too.large') return res.status(413).json({ message: 'Match clips must be 100 MB or smaller.' });
  next(error);
});

app.post('/api/matches/:id/community-clips/link', communityClipRateLimit, authorizeApprovedMatchClip, (req, res) => {
  const user = req.communityClipUser;
  const match = req.communityClipMatch;

  let externalUrl;
  try {
    externalUrl = normalizePublicStreamUrl(req.body?.url);
  } catch (error) {
    return res.status(400).json({ message: error.message });
  }
  if (!externalUrl) return res.status(400).json({ message: 'Enter a YouTube, Twitch, Kick, TikTok, Instagram, Facebook, or X video link.' });
  const id = crypto.randomUUID();
  try {
    database.prepare(`
      INSERT INTO community_match_clips (id, match_id, uploader_email, file_name, content_type, external_url, created_at)
      VALUES (?, ?, ?, NULL, NULL, ?, ?)
    `).run(id, match.id, user.email, externalUrl, new Date().toISOString());
  } catch (error) {
    if (isUniqueViolation(error)) return res.status(409).json({ message: 'You can share one clip per approved match.' });
    console.error('Community match clip link could not be saved:', error);
    return res.status(500).json({ message: 'The match clip link could not be saved. Try again later.' });
  }
  res.status(201).json({ ok: true, id, message: 'Your match clip is now available in the Community.' });
});

app.post('/api/matches', async (req, res) => {
  const users = readUsers();
  const sessionUser = findSessionUser(req, users);
  if (!sessionUser) {
    return res.status(401).json({ message: 'You must sign in to create a match challenge.' });
  }
  if (!sessionUser.verified) {
    return res.status(403).json({ message: 'Please verify your email address before creating challenges.' });
  }

  // Enforce server-side identity: challenger is always the authenticated user
  const challenger = sessionUser;
  const opponentId = String(req.body.opponentId || '');
  const scheduledAt = String(req.body.scheduledAt || '');
  const timeZone = normalizedTimeZone(req.body.timeZone);
  const ranked = req.body.ranked === true;
  const reminderMinutes = Number(req.body.reminderMinutes);
  const scheduledTime = Date.parse(scheduledAt);
  let streamUrl;
  try {
    streamUrl = normalizePublicStreamUrl(req.body?.streamUrl);
  } catch (error) {
    return res.status(400).json({ message: error.message });
  }
  const allowedReminders = new Set([15, 30, 60, 1440]);
  if (!timeZone) return res.status(400).json({ message: 'A valid local time zone is required to schedule the match.' });
  if (!opponentId || !Number.isFinite(scheduledTime) || scheduledTime < Date.now() + 5 * 60 * 1000 || scheduledTime > Date.now() + 60 * 24 * 60 * 60 * 1000) {
    return res.status(400).json({ message: 'Choose a match time at least 5 minutes from now and within the next 60 days.' });
  }
  if (!allowedReminders.has(reminderMinutes)) return res.status(400).json({ message: 'Choose a reminder between 15 minutes and 24 hours before kick-off.' });

  const opponent = Object.values(users).find((candidate) => candidate.id === opponentId && candidate.verified && safeEmail(String(candidate.email || '')));
  if (!opponent) return res.status(404).json({ message: 'That player profile with a linked email address could not be found.' });
  if (opponent.email.toLowerCase() === challenger.email.toLowerCase() || opponent.id === challenger.id) {
    return res.status(400).json({ message: 'You cannot challenge your own profile.' });
  }

  const now = Date.now();
  // 1. IP rate limiting (max 5 invitations per hour)
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const recentIpRequests = (challengeRequestsByIp.get(ip) || []).filter((timestamp) => timestamp > now - 60 * 60 * 1000);
  if (recentIpRequests.length >= 5) return res.status(429).json({ message: 'Too many invitations were sent from this connection. Try again later.' });

  // 2. User account rate limiting (max 5 invitations per hour per account)
  const userKey = challenger.email.toLowerCase();
  const recentUserRequests = (challengeRequestsByUser.get(userKey) || []).filter((timestamp) => timestamp > now - 60 * 60 * 1000);
  if (recentUserRequests.length >= 5) return res.status(429).json({ message: 'You have reached the limit of 5 match challenges per hour. Please wait a bit before sending more.' });

  recentIpRequests.push(now);
  challengeRequestsByIp.set(ip, recentIpRequests);
  recentUserRequests.push(now);
  challengeRequestsByUser.set(userKey, recentUserRequests);

  const matches = readMatches();
  const duplicate = Object.values(matches).some((match) => (
    match.status === 'pending' &&
    ((match.challengerEmail === challenger.email && match.opponentEmail === opponent.email) ||
      (match.challengerEmail === opponent.email && match.opponentEmail === challenger.email))
  ));
  if (duplicate) return res.status(409).json({ message: 'There is already a pending invitation between you and this player.' });
  const id = crypto.randomUUID();
  const challengerToken = createToken();
  const opponentToken = createToken();
  const tokenExpiry = now + 180 * 24 * 60 * 60 * 1000;
  const match = {
    id,
    challengerEmail: challenger.email,
    opponentEmail: opponent.email,
    ranked,
    scheduledAt: new Date(scheduledTime).toISOString(),
    timeZone,
    streamUrl,
    streamUpdatedAt: streamUrl ? new Date().toISOString() : null,
    reminderMinutes,
    reminderEnabledByEmail: {
      [challenger.email]: true,
      [opponent.email]: true
    },
    confirmations: {},
    status: 'pending',
    createdAt: new Date().toISOString(),
    acceptedAt: null,
    reminderSentTo: {},
    accessTokens: {
      [challenger.email]: { tokenHash: hashToken(challengerToken), expiresAt: tokenExpiry },
      [opponent.email]: { tokenHash: hashToken(opponentToken), expiresAt: tokenExpiry }
    },
    emailStatus: { challenger: 'pending', opponent: 'pending' },
    result: null
  };
  matches[id] = match;
  writeMatches(matches);
  createUserNotification(opponent.email, {
    kind: 'match',
    title: `Match invitation from ${challenger.gamerTag}`,
    body: `${challenger.gamerTag} challenged you to a ${ranked ? 'ranked' : 'friendly'} match (${formatMatchTime(scheduledTime, timeZone)}).`,
    link: 'matches.html',
    senderName: challenger.gamerTag
  });
  const participantEmails = [
    {
      role: 'challenger',
      user: challenger,
      token: challengerToken,
      subject: `Your ${ranked ? 'ranked' : 'friendly'} eFootball challenge was created`,
      title: 'Your challenge is ready',
      message: `You selected ${opponent.gamerTag} for a ${ranked ? 'ranked' : 'friendly'} match at ${formatMatchTime(scheduledTime, timeZone)} (${timeZone}). Use this private link to view the invitation and manage the match.`
    },
    {
      role: 'opponent',
      user: opponent,
      token: opponentToken,
      subject: `${challenger.gamerTag} challenged you to an eFootball match`,
      title: 'You have a match invitation',
      message: `${challenger.gamerTag} invited you to a ${ranked ? 'ranked' : 'friendly'} match at ${formatMatchTime(scheduledTime, timeZone)} (${timeZone}). Open your private link to accept or decline.`
    }
  ];
  await Promise.all(participantEmails.map(async ({ role, user: recipient, token, subject, title, message }) => {
    try {
      await sendEmail({
        to: recipient.email,
        subject,
        html: emailLayout(title, message, privateMatchUrl(id, token), 'Open private match link', recipient.firstName, 'This private link expires in 180 days. Do not forward it; it grants access to this match only.')
      });
      match.emailStatus[role] = 'sent';
    } catch (error) {
      console.error(`${role} match invitation email failed for match ${id}:`, error);
      match.emailStatus[role] = 'failed';
    }
  }));
  if (match.emailStatus.challenger !== 'sent' && match.emailStatus.opponent !== 'sent') {
    delete matches[id];
    writeMatches(matches);
    return res.status(503).json({ message: 'Neither player received a private match link, so the invitation was not saved. Check email delivery and try again.' });
  }
  matches[id] = match;
  writeMatches(matches);
  createUserNotification(opponent.email, {
    kind: 'match',
    title: `Match invitation from ${challenger.gamerTag}`,
    body: `${challenger.gamerTag} challenged you to a ${ranked ? 'ranked' : 'friendly'} match (${formatMatchTime(scheduledTime, timeZone)}).`,
    link: 'matches.html',
    senderName: challenger.gamerTag
  });
  res.status(201).json({
    ok: true,
    match: publicMatch(match, challenger.email, users, true),
    emailSent: match.emailStatus.challenger === 'sent' && match.emailStatus.opponent === 'sent',
    message: match.emailStatus.challenger === 'sent' && match.emailStatus.opponent === 'sent'
      ? 'Private match links sent to both players’ profile emails.'
      : 'The match was saved, but one or both emails could not be delivered. Check server email settings before trying again.'
  });
});

app.post('/api/matches/:id/respond', async (req, res) => {
  const matches = readMatches();
  const match = matches[req.params.id];
  const users = readUsers();
  const sessionUser = findSessionUser(req, users);
  const email = sessionUser?.email;
  if (!match || !email) return res.status(401).json({ message: 'Sign in with your verified account to respond to this invitation.' });
  if (email !== match.opponentEmail) return res.status(403).json({ message: 'Only the invited opponent can respond to this invitation.' });
  const action = String(req.body.action || '');
  if (!['accept', 'decline'].includes(action)) return res.status(400).json({ message: 'Choose accept or decline.' });
  if (match.status !== 'pending') return res.status(409).json({ message: 'This invitation is no longer awaiting a response.' });
  const challenger = users[match.challengerEmail];
  const opponent = users[match.opponentEmail];
  match.status = action === 'accept' ? 'accepted' : 'declined';
  if (action === 'accept') {
    match.acceptedAt = new Date().toISOString();
    match.confirmations = {};
  }
  writeMatches(matches);
  const challengerToken = createToken();
  let emailSent = true;
  try {
    await sendEmail({
      to: challenger.email,
      subject: `${opponent.gamerTag} ${action === 'accept' ? 'accepted' : 'declined'} your match invitation`,
      html: emailLayout(`Invitation ${action === 'accept' ? 'accepted' : 'declined'}`, `${opponent.gamerTag} ${action === 'accept' ? 'accepted your match invitation.' : 'declined your match invitation.'}${action === 'accept' ? ` The match is scheduled for ${formatMatchTime(match.scheduledAt, match.timeZone)} (${match.timeZone || 'UTC'}).` : ''}`, privateMatchUrl(match.id, challengerToken), 'Open private match link', challenger.firstName, 'This private link expires in 180 days. Do not forward it; it grants access to this match only.')
    });
    match.accessTokens[challenger.email] = { tokenHash: hashToken(challengerToken), expiresAt: Date.now() + 180 * 24 * 60 * 60 * 1000 };
    match.emailStatus.challenger = 'sent';
    writeMatches(matches);
  } catch (error) {
    console.error('Match response email failed:', error);
    emailSent = false;
  }
  res.json({ ok: true, status: match.status, emailSent, match: publicMatch(match, email, users, true) });
});

app.post('/api/matches/:id/resend-invitation', async (req, res) => {
  const matches = readMatches();
  const match = matches[req.params.id];
  const users = readUsers();
  const sessionUser = findSessionUser(req, users);
  const email = sessionUser?.email;
  if (!match || !email) return res.status(401).json({ message: 'Sign in with your verified account to resend an invitation.' });
  if (match.challengerEmail !== email || match.status !== 'pending') return res.status(404).json({ message: 'Pending invitation not found.' });

  // Anti-spam protection: max 1 resend every 5 minutes per match
  const lastResend = resendRequestsByMatch.get(match.id) || 0;
  if (Date.now() - lastResend < 5 * 60 * 1000) {
    const waitMins = Math.ceil((5 * 60 * 1000 - (Date.now() - lastResend)) / 60000);
    return res.status(429).json({ message: `Please wait ${waitMins} minute(s) before resending another invitation reminder.` });
  }
  resendRequestsByMatch.set(match.id, Date.now());

  const challenger = users[match.challengerEmail];
  const opponent = users[match.opponentEmail];
  const opponentToken = createToken();
  try {
    await sendEmail({
      to: opponent.email,
      subject: `${challenger.gamerTag} sent you an eFootball match invitation`,
      html: emailLayout('Match invitation reminder', `${challenger.gamerTag} is waiting for your response to a ${match.ranked ? 'ranked' : 'friendly'} match invitation.`, privateMatchUrl(match.id, opponentToken), 'View private invitation', opponent.firstName, 'This private link expires in 180 days. Do not forward it; it grants access to this match only.')
    });
    match.accessTokens[opponent.email] = { tokenHash: hashToken(opponentToken), expiresAt: Date.now() + 180 * 24 * 60 * 60 * 1000 };
    match.emailStatus.opponent = 'sent';
    writeMatches(matches);
    res.json({ ok: true });
  } catch (error) {
    console.error('Invitation resend failed:', error);
    match.emailStatus.opponent = 'failed';
    writeMatches(matches);
    res.status(503).json({ message: 'The invitation email could not be sent. Check email delivery and try again.' });
  }
});

// Helper to count ranked matches between two players in the last 24 hours (anti-farming protection)
const countRecentRankedMatches = (allMatches, emailA, emailB, excludeMatchId = null, windowMs = 24 * 60 * 60 * 1000) => {
  const cutoff = Date.now() - windowMs;
  return Object.values(allMatches).filter((m) => {
    if (m.id === excludeMatchId) return false;
    if (m.status !== 'approved' || !m.ranked || !m.result?.approvedAt) return false;
    const matchTime = Date.parse(m.result.approvedAt);
    if (!matchTime || matchTime < cutoff) return false;
    return (
      (m.challengerEmail === emailA && m.opponentEmail === emailB) ||
      (m.challengerEmail === emailB && m.opponentEmail === emailA)
    );
  }).length;
};

// Helper to compute and apply match outcome to player ratings & records
const applyMatchOutcome = (challenger, opponent, challengerScore, opponentScore, isRanked = true) => {
  ensureMatchProfile(challenger);
  ensureMatchProfile(opponent);

  let ratingChanges = null;
  if (isRanked) {
    const actualChallenger = challengerScore > opponentScore ? 1 : challengerScore < opponentScore ? 0 : 0.5;
    const challengerChange = LEAGUE_CONFIG.calculateEloChange(challenger.rating, opponent.rating, actualChallenger, LEAGUE_CONFIG.elo.rankedKFactor);
    const opponentChange = -challengerChange;
    challenger.rating = Math.max(100, challenger.rating + challengerChange);
    opponent.rating = Math.max(100, opponent.rating + opponentChange);
    challenger.rankedMatches = (challenger.rankedMatches || 0) + 1;
    opponent.rankedMatches = (opponent.rankedMatches || 0) + 1;
    ratingChanges = { challenger: challengerChange, opponent: opponentChange, system: `XP K=${LEAGUE_CONFIG.elo.rankedKFactor}` };
  }

  if (!isRanked) return ratingChanges;
  if (challengerScore > opponentScore) {
    challenger.wins += 1;
    opponent.losses += 1;
  } else if (challengerScore < opponentScore) {
    challenger.losses += 1;
    opponent.wins += 1;
  } else {
    challenger.draws += 1;
    opponent.draws += 1;
  }

  return ratingChanges;
};

const saveScoreEvidence = async (matchId, userId, evidence) => {
  if (typeof evidence !== 'string') throw new Error('Add a screenshot of the in-game scoreline.');
  const parsed = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/i.exec(evidence.trim());
  if (!parsed) throw new Error('Upload a real image file.');
  const contents = Buffer.from(parsed[2], 'base64');
  const detected = detectUploadType(contents);
  if (!detected || detected.kind !== 'image') throw new Error('The selected file is not a supported image.');
  if (!contents.length || contents.length > 15 * 1024 * 1024) throw new Error('Images must be 15 MB or smaller.');
  const uploaded = await uploadToCloudinary(contents, detected.contentType);
  return { file: uploaded.url, url: uploaded.deliveryUrl, contentType: detected.contentType, uploadedAt: new Date().toISOString() };
};

const saveCommunityImage = async (dataUrl) => {
  if (typeof dataUrl !== 'string') throw new Error('Choose an image file.');
  const parsed = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl.trim());
  if (!parsed) throw new Error('The selected file is not a real image.');
  const contents = Buffer.from(parsed[2], 'base64');
  const detected = detectUploadType(contents);
  if (!detected || detected.kind !== 'image') throw new Error('The selected file is not a supported image.');
  if (!contents.length || contents.length > 10 * 1024 * 1024) throw new Error('Community images must be 10 MB or smaller.');
  const uploaded = await uploadToCloudinary(contents, detected.contentType);
  return { file: uploaded.url, url: uploaded.deliveryUrl, contentType: detected.contentType };
};
const removeCommunityMedia = (file) => {
  if (!file || /^https?:\/\//i.test(file) || path.basename(file) !== file) return;
  fs.rmSync(path.join(COMMUNITY_MEDIA_DIR, file), { force: true });
};

app.post('/api/matches/:id/result', async (req, res) => {
  console.info(`[match-result] received match=${req.params.id}`);
  const matches = readMatches();
  const match = matches[req.params.id];
  const users = readUsers();
  const sessionUser = findSessionUser(req, users);
  const email = sessionUser?.email;
  if (!match || !email) return res.status(401).json({ message: 'Sign in with your verified account to report this match score.' });
  if (![match.challengerEmail, match.opponentEmail].includes(email)) return res.status(403).json({ message: 'Only players in this match can submit a result.' });
  if (!sessionUser.verified) return res.status(403).json({ message: 'Verify your email address before reporting a match result.' });
  if (!['accepted', 'awaiting-opponent', 'disputed', 'rejected'].includes(match.status)) return res.status(409).json({ message: 'This match is not ready for a result report.' });
  if (Date.now() < Date.parse(match.scheduledAt)) return res.status(400).json({ message: 'You can report the score after the scheduled kick-off time.' });
  if (!validScore(req.body.yourScore) || !validScore(req.body.opponentScore)) return res.status(400).json({ message: 'Enter whole-number scores from 0 to 99.' });
  const user = readUsers()[email];
  if (!user) return res.status(404).json({ message: 'The player profile for this match is unavailable.' });
  let evidence;
  try {
    evidence = await saveScoreEvidence(match.id, user.id, req.body.evidence);
  } catch (error) {
    console.warn(`[match-result] evidence rejected match=${match.id}: ${error.message}`);
    return res.status(400).json({ message: error.message });
  }
  console.info(`[match-result] evidence uploaded match=${match.id}`);
  const isChallenger = user.email === match.challengerEmail;
  const report = {
    challengerScore: isChallenger ? req.body.yourScore : req.body.opponentScore,
    opponentScore: isChallenger ? req.body.opponentScore : req.body.yourScore,
    evidence,
    submittedAt: new Date().toISOString()
  };
  if (!match.result) match.result = { reports: {}, confirmations: {} };
  if (!match.result.reports) match.result.reports = {};
  if (match.status === 'rejected') delete match.result.reviewNote;
  match.result.reports[user.email] = report;
  const otherEmail = isChallenger ? match.opponentEmail : match.challengerEmail;
  const otherReport = match.result.reports[otherEmail];
  match.result.confirmations[user.email] = true;

  let autoApproved = false;
  let opponentNotified = null;
  let ownerNotified = null;

  if (!otherReport) {
    match.status = 'pending-owner';
    match.result.reviewNote = 'One player report received. Awaiting the opponent report or administrator review.';
  } else {
    const scoresMatch = report.challengerScore === otherReport.challengerScore && report.opponentScore === otherReport.opponentScore;
    const bothHaveEvidence = Boolean(report.evidence?.file && otherReport.evidence?.file);

    if (scoresMatch && bothHaveEvidence) {
      match.status = 'pending-owner';
      match.result.challengerScore = report.challengerScore;
      match.result.opponentScore = report.opponentScore;
      match.result.reviewNote = 'Both player reports and screenshots matched. Awaiting administrator verification.';
    } else {
      match.status = 'disputed';
    }
  }

  writeMatches(matches);
  console.info(`[match-result] saved match=${match.id} status=${match.status} reports=${Object.keys(match.result.reports).length}`);

  if (!otherReport && users[otherEmail]) {
    const opponent = users[otherEmail];
    const opponentToken = createToken();
    try {
      await sendEmail({
        to: opponent.email,
        subject: `${user.gamerTag} submitted a match score`,
        html: emailLayout('Your opponent reported the score', `${user.gamerTag} submitted ${report.challengerScore} – ${report.opponentScore}. Open your private link to report your score and upload your own screenshot.`, privateMatchUrl(match.id, opponentToken), 'Review private match', opponent.firstName, 'This private link expires in 180 days. Do not forward it; it grants access to this match only.')
      });
      match.accessTokens[otherEmail] = { tokenHash: hashToken(opponentToken), expiresAt: Date.now() + 180 * 24 * 60 * 60 * 1000 };
      writeMatches(matches);
      opponentNotified = true;
    } catch (error) {
      console.error(`Opponent score notification failed for match ${match.id}:`, error);
      opponentNotified = false;
    }
  }

  let approvalEmailsSent = null;
  if (autoApproved) {
    const challenger = users[match.challengerEmail];
    const opponent = users[match.opponentEmail];
    if (challenger && opponent) {
      approvalEmailsSent = await notifyApprovedMatchParticipants(match, users);
      writeMatches(matches);
    }
  } else if (['disputed', 'pending-owner'].includes(match.status) && OWNER_EMAIL && OWNER_REVIEW_TOKEN.length >= 32) {
    try {
      await sendEmail({
        to: OWNER_EMAIL,
        subject: `Disputed match result needs review: ${users[match.challengerEmail]?.gamerTag || 'Player'} vs ${users[match.opponentEmail]?.gamerTag || 'Player'}`,
        html: emailLayout(match.status === 'disputed' ? 'Disputed match result awaiting review' : 'Player result awaiting verification', `Review both player screenshots and verify the final score in the owner panel. ${match.status === 'disputed' ? 'The submitted score reports differ.' : 'Both submitted score reports match.'}`, privateOwnerReviewUrl(OWNER_REVIEW_TOKEN), 'Review result', '', 'This private owner link grants access to match review. Keep it secret; change OWNER_REVIEW_TOKEN to revoke old links.')
      });
      ownerNotified = true;
    } catch (error) {
      console.error(`Owner result notification failed for match ${match.id}:`, error);
      ownerNotified = false;
    }
  }

  const ownerReviewConfigured = Boolean(OWNER_EMAIL && OWNER_REVIEW_TOKEN.length >= 32);
  res.json({
    ok: true,
    status: match.status,
    autoApproved,
    approvalEmailsSent,
    opponentNotified,
    ownerNotified,
    ratingChanges: match.result?.ratingChanges || null,
    message: autoApproved
      ? `Both reports and screenshots matched! Match result auto-approved.${approvalEmailsSent === false ? ' One or more player emails could not be sent.' : ''}`
      : match.status === 'disputed'
        ? `The reports differ.${ownerNotified ? ' The owner has been notified to review both screenshots.' : ' Pending owner review of screenshots.'}`
        : match.status === 'pending-owner'
          ? `${otherReport ? 'Both reports and screenshots match.' : 'One player report was received.'}${ownerNotified ? ' The administrator will verify the result before it is approved.' : ' The result is awaiting administrator verification.'}`
        : `Score submitted.${opponentNotified === false ? ' Opponent email delivery failed.' : ' Waiting for your opponent to confirm with their own report.'}`,
    ownerReviewConfigured
  });
});

app.post('/api/matches/:id/walkover', async (req, res) => {
  const matches = readMatches();
  const match = matches[req.params.id];
  const users = readUsers();
  const sessionUser = findSessionUser(req, users);
  const email = sessionUser?.email;
  if (!match || !email) return res.status(401).json({ message: 'Sign in with your verified account to claim a walkover.' });
  if (![match.challengerEmail, match.opponentEmail].includes(email)) return res.status(403).json({ message: 'Only players in this match can claim a walkover.' });
  if (!sessionUser.verified) return res.status(403).json({ message: 'Verify your email address before claiming a walkover.' });
  if (!['accepted', 'awaiting-opponent'].includes(match.status)) {
    return res.status(409).json({ message: 'Walkovers can only be claimed for scheduled, accepted matches.' });
  }

  const kickOff = Date.parse(match.scheduledAt);
  const deadline = kickOff + 20 * 60 * 1000;
  const now = Date.now();
  if (now < deadline) {
    const minsLeft = Math.ceil((deadline - now) / 60000);
    return res.status(400).json({ message: `Walkover can only be claimed if your opponent fails to appear within 20 minutes past kick-off (${minsLeft} minute(s) remaining).` });
  }

  const isChallenger = email === match.challengerEmail;
  const challengerScore = isChallenger ? 3 : 0;
  const opponentScore = isChallenger ? 0 : 3;
  const challenger = users[match.challengerEmail];
  const opponent = users[match.opponentEmail];
  if (!challenger || !opponent) return res.status(409).json({ message: 'A player account for this match could not be found.' });

  if (!match.result) match.result = { reports: {}, confirmations: {} };
  match.status = 'approved';
  match.result.challengerScore = challengerScore;
  match.result.opponentScore = opponentScore;
  match.result.approvedAt = new Date().toISOString();
  match.result.approvedBy = 'system:walkover';
  match.result.walkoverWinner = email;
  match.result.reviewNote = `Walkover awarded to ${users[email]?.gamerTag || 'claimant'}: opponent did not appear within 20 minutes past kick-off.`;

  const recentMatches = countRecentRankedMatches(matches, match.challengerEmail, match.opponentEmail, match.id);
  const isRankedEligible = match.ranked && recentMatches < 2;
  const ratingChanges = applyMatchOutcome(challenger, opponent, challengerScore, opponentScore, isRankedEligible);
  if (ratingChanges) {
    match.result.ratingChanges = ratingChanges;
  } else if (match.ranked && !isRankedEligible) {
    match.result.ratingChanges = null;
    match.result.farmCapApplied = true;
  }
  writeUsers(users);

  writeMatches(matches);
  const emailsSent = await notifyApprovedMatchParticipants(match, users);
  writeMatches(matches);

  res.json({ ok: true, status: 'approved', walkover: true, challengerScore, opponentScore, emailsSent });
});

app.post('/api/matches/:id/report-player', playerReportRateLimit, (req, res) => {
  const users = readUsers();
  const reporter = findSessionUser(req, users);
  if (!reporter) return res.status(401).json({ message: 'Sign in with your verified account to report a player.' });
  if (!reporter.verified) return res.status(403).json({ message: 'Verify your email address before reporting a player.' });
  const match = readMatches()[req.params.id];
  if (!match || ![match.challengerEmail, match.opponentEmail].includes(reporter.email)) {
    return res.status(404).json({ message: 'Only a player in this match can submit a report.' });
  }
  if (match.status === 'cancelled') return res.status(409).json({ message: 'A cancelled invitation cannot be reported as a played match.' });
  const reason = String(req.body.reason || '');
  const allowedReasons = new Set(['no-show', 'inappropriate', 'score-pressure', 'other']);
  if (!allowedReasons.has(reason)) return res.status(400).json({ message: 'Choose a valid reason for the player report.' });
  const details = String(req.body.details || '').trim();
  if (details.length > 1000) return res.status(400).json({ message: 'Report details must be 1,000 characters or fewer.' });
  const reportedEmail = reporter.email === match.challengerEmail ? match.opponentEmail : match.challengerEmail;
  try {
    insertPlayerReport.run({
      id: crypto.randomUUID(),
      matchId: match.id,
      reporterEmail: reporter.email,
      reportedEmail,
      reason,
      details,
      createdAt: new Date().toISOString()
    });
  } catch (error) {
    if (isConstraintViolation(error)) {
      return res.status(409).json({ message: 'You have already submitted a report for this match.' });
    }
    throw error;
  }
  res.status(201).json({ ok: true, message: 'Your report was sent privately to league administrators.' });
});

app.post('/api/matches/:id/cancel', (req, res) => {
  const matches = readMatches();
  const match = matches[req.params.id];
  const users = readUsers();
  const sessionUser = findSessionUser(req, users);
  const email = sessionUser?.email;
  if (!match || !email) return res.status(401).json({ message: 'Sign in with your verified account to cancel this invitation.' });
  if (match.challengerEmail !== email || match.status !== 'pending') return res.status(404).json({ message: 'Pending invitation not found.' });
  match.status = 'cancelled';
  writeMatches(matches);
  res.json({ ok: true });
});

app.get('/api/admin/player-reports', requireAdmin, (req, res) => {
  const users = readUsers();
  const reports = database.prepare(`
    SELECT id, match_id, reporter_email, reported_email, reason, details, status, created_at, reviewed_at
    FROM player_reports ORDER BY created_at DESC LIMIT 200
  `).all().map((report) => ({
    id: report.id,
    matchId: report.match_id,
    reporter: users[report.reporter_email]?.gamerTag || 'Deleted player',
    reported: users[report.reported_email]?.gamerTag || 'Deleted player',
    reason: report.reason,
    details: report.details,
    status: report.status,
    createdAt: report.created_at,
    reviewedAt: report.reviewed_at
  }));
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ ok: true, reports });
});

app.put('/api/admin/player-reports/:id', requireAdmin, (req, res) => {
  const status = String(req.body.status || '');
  if (!['reviewed', 'dismissed'].includes(status)) return res.status(400).json({ message: 'Choose reviewed or dismissed.' });
  const update = database.prepare('UPDATE player_reports SET status = ?, reviewed_at = ? WHERE id = ?');
  const result = update.run(status, new Date().toISOString(), req.params.id);
  if (!result.changes) return res.status(404).json({ message: 'Player report not found.' });
  res.json({ ok: true, status, message: `Player report marked ${status}.` });
});

app.get('/api/admin/matches', (req, res) => {
  if (!OWNER_EMAIL || !ownerReviewAuthorized(req)) return res.status(403).json({ message: 'Owner review requires the private link from the owner review email.' });
  res.setHeader('Cache-Control', 'private, no-store');
  const users = readUsers();
  const matches = Object.values(readMatches())
    .filter((match) => ['pending-owner', 'disputed'].includes(match.status))
    .map((match) => ({
      ...publicMatch(match, OWNER_EMAIL, users),
      reports: Object.entries(match.result?.reports || {}).map(([email, report]) => ({
        player: users[email] ? publicMatchProfile(users[email]) : null,
        challengerScore: report.challengerScore,
        opponentScore: report.opponentScore,
        submittedAt: report.submittedAt,
        evidenceAvailable: Boolean(report.evidence?.file)
      }))
    }))
    .filter((match) => match.challenger && match.opponent);
  res.json({ matches });
});

app.get('/api/admin/matches/:id/evidence/:playerId', (req, res) => {
  if (!OWNER_EMAIL || !ownerReviewAuthorized(req)) return res.sendStatus(403);
  res.setHeader('Cache-Control', 'private, no-store');
  const match = readMatches()[req.params.id];
  if (!match) return res.sendStatus(404);
  const player = Object.values(readUsers()).find((candidate) => candidate.id === req.params.playerId);
  const report = player && match.result?.reports?.[player.email];
  if (!report?.evidence?.file) return res.sendStatus(404);
  if (/^https?:\/\//i.test(report.evidence.file)) return res.redirect(302, cloudinaryImageDelivery(report.evidence.file));
  const file = path.join(EVIDENCE_DIR, path.basename(report.evidence.file));
  if (!fs.existsSync(file)) return res.status(404).json({ message: 'The evidence file is unavailable.' });
  res.setHeader('Content-Type', /^image\/(png|jpeg|webp|gif)$/i.test(String(report.evidence.contentType || '')) ? report.evidence.contentType : 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.sendFile(file);
});

app.post('/api/admin/matches/:id/decision', async (req, res) => {
  if (!OWNER_EMAIL || !ownerReviewAuthorized(req)) return res.status(403).json({ message: 'Owner review requires the private link from the owner review email.' });
  const decision = String(req.body.decision || '');
  if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ message: 'Choose approve or reject.' });
  const matches = readMatches();
  const match = matches[req.params.id];
  if (!match || !['pending-owner', 'disputed'].includes(match.status) || !match.result?.reports) return res.status(404).json({ message: 'This result is no longer awaiting review.' });
  const reports = [match.result.reports[match.challengerEmail], match.result.reports[match.opponentEmail]].filter(Boolean);
  if (reports.length < 2) return res.status(409).json({ message: 'Both players must submit a score and screenshot before owner review.' });
  const reportsAgree = reports[0].challengerScore === reports[1].challengerScore && reports[0].opponentScore === reports[1].opponentScore;
  if (match.status === 'pending-owner' && !reportsAgree) return res.status(409).json({ message: 'The player reports do not match. Review this as a disputed result before approval.' });
  if (decision === 'reject') {
    const reason = String(req.body.reason || '').trim();
    if (reason.length < 5 || reason.length > 500) return res.status(400).json({ message: 'Provide a review note between 5 and 500 characters.' });
    match.result.previousReports ||= [];
    match.result.previousReports.push({ reports: match.result.reports, rejectedAt: new Date().toISOString(), note: reason });
    match.result.reports = {};
    match.result.confirmations = {};
    match.status = 'rejected';
    match.result.reviewNote = reason;
    match.result.reviewedAt = new Date().toISOString();
    writeMatches(matches);
    const users = readUsers();
    const notifications = await Promise.all([match.challengerEmail, match.opponentEmail].map(async (email) => {
      const recipient = users[email];
      if (!recipient) return false;
      try {
        return await notifyMatchParticipant(match, recipient, {
          subject: 'The owner requested a match result clarification',
          title: 'Please review your match result',
          message: `The owner could not approve this result: ${reason} Both players can open their private match links and submit fresh scores and screenshots.`
        });
      } catch (error) {
        console.error(`Result rejection email failed for match ${match.id}:`, error);
        return false;
      }
    }));
    writeMatches(matches);
    createUserNotification(match.challengerEmail, {
      kind: 'match',
      title: 'Match result needs resubmission',
      body: reason,
      link: 'matches.html',
      senderName: 'League Admin'
    });
    createUserNotification(match.opponentEmail, {
      kind: 'match',
      title: 'Match result needs resubmission',
      body: reason,
      link: 'matches.html',
      senderName: 'League Admin'
    });
    return res.json({ ok: true, status: match.status, emailsSent: notifications.every(Boolean) });
  }
  const challengerScore = Number(req.body.challengerScore);
  const opponentScore = Number(req.body.opponentScore);
  if (!validScore(challengerScore) || !validScore(opponentScore)) return res.status(400).json({ message: 'Enter the verified final score from 0 to 99.' });
  if (reports.some((report) => !report.evidence?.file || (!/^https?:\/\//i.test(report.evidence.file) && !fs.existsSync(path.join(EVIDENCE_DIR, path.basename(report.evidence.file)))))) {
    return res.status(409).json({ message: 'Both player screenshots must be available before approving this result. Ask players to submit their evidence again.' });
  }
  match.result.challengerScore = challengerScore;
  match.result.opponentScore = opponentScore;
  match.result.approvedAt = new Date().toISOString();
  match.result.approvedBy = OWNER_EMAIL;
  match.result.reviewNote = String(req.body.note || '').trim().slice(0, 500);

  const users = readUsers();
  const challenger = users[match.challengerEmail];
  const opponent = users[match.opponentEmail];
  if (!challenger || !opponent) return res.status(409).json({ message: 'A player account for this match could not be found.' });
  if (match.ranked) {
    ensureMatchProfile(challenger);
    ensureMatchProfile(opponent);
    const actualChallenger = challengerScore > opponentScore ? 1 : challengerScore < opponentScore ? 0 : 0.5;
    const challengerChange = LEAGUE_CONFIG.calculateEloChange(challenger.rating, opponent.rating, actualChallenger, LEAGUE_CONFIG.elo.rankedKFactor);
    const opponentChange = -challengerChange;
    challenger.rating += challengerChange;
    opponent.rating += opponentChange;
    challenger.rankedMatches += 1;
    opponent.rankedMatches += 1;
    match.result.ratingChanges = { challenger: challengerChange, opponent: opponentChange, system: `XP K=${LEAGUE_CONFIG.elo.rankedKFactor}` };
    if (challengerScore > opponentScore) {
      challenger.wins += 1;
      opponent.losses += 1;
    } else if (challengerScore < opponentScore) {
      challenger.losses += 1;
      opponent.wins += 1;
    } else {
      challenger.draws += 1;
      opponent.draws += 1;
    }
    writeUsers(users);
  }
  match.status = 'approved';
  writeMatches(matches);
  const emailsSent = await notifyApprovedMatchParticipants(match, users);
  writeMatches(matches);
  res.json({ ok: true, status: match.status, ranked: match.ranked, ratingChanges: match.result.ratingChanges || null, emailsSent });
});

/* ==========================================================================
   ADMIN OPERATIONS & LIVE CONTENT MANAGEMENT API
   ========================================================================== */

// 1. Admin Login (Key or Email+Password)
app.post('/api/admin/login', adminLoginRateLimit, async (req, res) => {
  const { key, email, password } = req.body || {};

  if (password && ADMIN_CONSOLE_PASSWORD && safeSecretEqual(ADMIN_CONSOLE_PASSWORD, String(password))) {
    const token = createToken();
    const ttl = 8 * 60 * 60 * 1000;
    adminConsoleSessions.set(hashToken(token), Date.now() + ttl);
    const secure = process.env.NODE_ENV === 'production' || req.secure;
    res.setHeader('Set-Cookie', `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(ttl / 1000)}${secure ? '; Secure' : ''}`);
    return res.json({ ok: true, admin: true, user: { gamerTag: 'Administrator', role: 'admin' } });
  }

  // Check Master Token / Secret Admin Password
  const enteredKey = String(key || '').trim();
  if (enteredKey) {
    const isMasterMatch = Boolean(
      (ADMIN_KEY && (enteredKey === ADMIN_KEY || safeTokenEqual(ADMIN_KEY, enteredKey))) ||
      (ADMIN_PASSWORD && (enteredKey === ADMIN_PASSWORD || safeTokenEqual(ADMIN_PASSWORD, enteredKey))) ||
      (OWNER_REVIEW_TOKEN.length >= 16 && (enteredKey === OWNER_REVIEW_TOKEN || safeTokenEqual(hashToken(OWNER_REVIEW_TOKEN), enteredKey) || safeTokenEqual(hashToken(OWNER_REVIEW_TOKEN), hashToken(enteredKey))))
    );

    if (isMasterMatch) {
      const users = readUsers();
      const defaultEmail = OWNER_EMAIL || 'admin@timleague.com';
      let adminUser = users[defaultEmail] || Object.values(users).find(u => u.role === 'admin');
      if (!adminUser) {
        adminUser = {
          id: crypto.randomUUID(),
          email: defaultEmail,
          firstName: 'System',
          name: 'Owner Admin',
          gamerTag: 'TimAdmin',
          gamerName: 'TimAdmin',
          verified: true,
          role: 'admin',
          rating: 1500,
          wins: 0, draws: 0, losses: 0, rankedMatches: 0
        };
        users[defaultEmail] = adminUser;
      }
      adminUser.verified = true;
      adminUser.role = 'admin';
      setSessionCookie(req, res, adminUser);
      const adminToken = createToken();
      const adminTtl = 8 * 60 * 60 * 1000;
      adminConsoleSessions.set(hashToken(adminToken), Date.now() + adminTtl);
      const secure = process.env.NODE_ENV === 'production' || req.secure;
      res.append('Set-Cookie', `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(adminToken)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(adminTtl / 1000)}${secure ? '; Secure' : ''}`);
      writeUsers(users);
      return res.json({ ok: true, admin: true, user: publicProfile(adminUser) });
    }
  }

  // Check Email & Password
  if (email && password) {
    const users = readUsers();
    const cleanEmail = String(email).trim().toLowerCase();
    const isOwner = Boolean(OWNER_EMAIL && cleanEmail === OWNER_EMAIL);

    // If owner email signs in with ADMIN_KEY or ADMIN_PASSWORD master secret
    if (isOwner && (password === ADMIN_KEY || password === ADMIN_PASSWORD)) {
      let adminUser = users[cleanEmail] || {
        id: crypto.randomUUID(),
        email: cleanEmail,
        firstName: 'Owner',
        name: 'Owner Admin',
        gamerTag: 'TimOwner',
        gamerName: 'TimOwner',
        rating: 1500,
        wins: 0, draws: 0, losses: 0, rankedMatches: 0
      };
      adminUser.verified = true;
      adminUser.role = 'admin';
      users[cleanEmail] = adminUser;
      setSessionCookie(req, res, adminUser);
      writeUsers(users);
      return res.json({ ok: true, admin: true, user: publicProfile(adminUser) });
    }

    const user = users[cleanEmail];
    if (!user || !user.passwordHash) {
      return res.status(401).json({ message: 'Invalid admin credentials.' });
    }
    const isMatch = await verifyPassword(password, user.passwordHash);
    const isOwnerOrAdmin = Boolean(user.role === 'admin' || isOwner);
    if (!isMatch || !isOwnerOrAdmin) {
      return res.status(401).json({ message: 'Invalid admin credentials or insufficient privileges.' });
    }
    user.verified = true;
    user.role = 'admin';
    setSessionCookie(req, res, user);
    writeUsers(users);
    return res.json({ ok: true, admin: true, user: publicProfile(user) });
  }

  return res.status(400).json({ message: 'Invalid master secret password or admin credentials.' });
});

app.post('/api/admin/logout', (req, res) => {
  const token = readCookie(req, ADMIN_SESSION_COOKIE);
  if (token) adminConsoleSessions.delete(hashToken(token));
  const secure = process.env.NODE_ENV === 'production' || req.secure;
  res.setHeader('Set-Cookie', `${ADMIN_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`);
  res.json({ ok: true });
});

// 2. Admin Session Check
app.get('/api/admin/session', requireAdmin, (req, res) => {
  const adminToken = readCookie(req, ADMIN_SESSION_COOKIE);
  const expiry = adminToken && adminConsoleSessions.get(hashToken(adminToken));
  if (!expiry || expiry <= Date.now()) return res.status(401).json({ message: 'Dedicated admin console sign-in required.' });
  const users = readUsers();
  const sessionUser = findSessionUser(req, users) || (OWNER_EMAIL ? users[OWNER_EMAIL] : null);
  res.json({
    ok: true,
    isAdmin: true,
    user: sessionUser ? publicProfile(sessionUser) : { gamerTag: 'Administrator', role: 'admin' }
  });
});

// 3. Admin Overview Metrics
app.get('/api/admin/overview', requireAdmin, (req, res) => {
  const users = readUsers();
  const matches = readMatches();
  const userList = Object.values(users);
  const matchList = Object.values(matches);

  const totalUsers = userList.length;
  const verifiedUsers = userList.filter((u) => u.verified).length;
  const totalMatches = matchList.length;
  const pendingReviews = matchList.filter((m) => ['pending-owner', 'disputed'].includes(m.status)).length;
  const activeFixtures = matchList.filter((m) => ['accepted', 'awaiting-opponent', 'pending'].includes(m.status)).length;
  const approvedMatches = matchList.filter((m) => m.status === 'approved').length;

  const sortedPlayers = [...userList].sort((a, b) => (b.rating || 1000) - (a.rating || 1000));
  const topPlayer = sortedPlayers[0] ? {
    gamerTag: sortedPlayers[0].gamerTag || sortedPlayers[0].gamerName,
    rating: sortedPlayers[0].rating || 1000,
    wins: sortedPlayers[0].wins || 0
  } : null;

  const announcement = getSiteContent('announcement', { active: false });

  res.json({
    ok: true,
    stats: {
      totalUsers,
      verifiedUsers,
      totalMatches,
      pendingReviews,
      activeFixtures,
      approvedMatches,
      topPlayer,
      announcementActive: Boolean(announcement && announcement.active)
    }
  });
});

// 4. Admin Users List
app.get('/api/admin/users', requireAdmin, (req, res) => {
  const users = readUsers();
  let assignedIds = false;
  for (const user of Object.values(users)) {
    if (!user.id) {
      user.id = crypto.randomUUID();
      assignedIds = true;
    }
  }
  if (assignedIds) writeUsers(users);
  const userList = Object.values(users)
    .sort((a, b) => (b.rating || 1000) - (a.rating || 1000))
    .map((u) => ({
      id: u.id,
      name: u.firstName || u.name,
      gamerTag: u.gamerTag || u.gamerName,
      rating: u.rating || 1000,
      wins: u.wins || 0,
      draws: u.draws || 0,
      losses: u.losses || 0,
      rankedMatches: u.rankedMatches || 0,
      verified: Boolean(u.verified),
      role: u.role || ((OWNER_EMAIL && u.email.toLowerCase() === OWNER_EMAIL.toLowerCase()) ? 'admin' : 'user'),
      isOwner: Boolean(OWNER_EMAIL && u.email.toLowerCase() === OWNER_EMAIL.toLowerCase()),
      platform: u.platform || '',
      country: u.country || '',
      timeZone: u.timeZone || 'UTC',
      clubName: u.clubName || '',
      awards: publicAwards(u)
    }));
  res.json({ ok: true, users: userList });
});

// 5. Admin Add User Live
app.post('/api/admin/users', requireAdmin, async (req, res) => {
  const { email, gamerTag, name, rating, verified, role, password, platform, country, timeZone, clubName } = req.body || {};
  if (!email || !gamerTag) return res.status(400).json({ message: 'Email and gamer tag are required.' });
  const cleanEmail = String(email).trim().toLowerCase();
  const users = readUsers();
  if (users[cleanEmail]) return res.status(409).json({ message: 'A player with this email already exists.' });

  let passwordHash = null;
  if (password && String(password).length >= 6) {
    passwordHash = await hashPassword(String(password));
  }

  const newUser = {
    id: crypto.randomUUID(),
    email: cleanEmail,
    firstName: String(name || gamerTag).trim(),
    name: String(name || gamerTag).trim(),
    gamerTag: String(gamerTag).trim(),
    gamerName: String(gamerTag).trim(),
    platform: ['Mobile', 'Console', 'PC'].includes(platform) ? platform : '',
    country: String(country || '').trim().slice(0, 60),
    timeZone: normalizedTimeZone(timeZone) || 'UTC',
    clubName: String(clubName || '').trim().slice(0, 60),
    rating: Number.isSafeInteger(Number(rating)) ? Number(rating) : LEAGUE_CONFIG.elo.initialRating,
    wins: 0,
    draws: 0,
    losses: 0,
    rankedMatches: 0,
    verified: verified !== false,
    role: role === 'admin' ? 'admin' : 'user',
    passwordHash,
    createdAt: new Date().toISOString()
  };

  users[cleanEmail] = newUser;
  writeUsers(users);
  res.json({ ok: true, user: publicProfile(newUser), message: `Player ${newUser.gamerTag} created successfully.` });
});

// 6. Admin Update User Live
app.put('/api/admin/users/:id', requireAdmin, (req, res) => {
  const identifier = req.params.id;
  const users = readUsers();
  const entry = findUserEntry(users, identifier);
  if (!entry) return res.status(404).json({ message: 'Player account not found.' });
  const [originalEmail, user] = entry;

  const { email, gamerTag, name, rating, verified, role, platform, country, timeZone, clubName, awards } = req.body || {};

  if (gamerTag) {
    const newTag = String(gamerTag).trim();
    if (!/^[\p{L}\p{N}_. -]{3,32}$/u.test(newTag)) return res.status(400).json({ message: 'Enter a valid gamer tag with 3 to 32 letters, numbers, spaces, dots, underscores, or hyphens.' });
    if (Object.entries(users).some(([emailKey, candidate]) => emailKey !== originalEmail && String(candidate.gamerTag || '').toLocaleLowerCase() === newTag.toLocaleLowerCase())) {
      return res.status(409).json({ message: 'That gamer tag is already in use.' });
    }
    user.gamerTag = newTag;
    user.gamerName = newTag;
  }
  if (name) {
    user.firstName = String(name).trim();
    user.name = String(name).trim();
  }
  if (rating !== undefined && Number.isSafeInteger(Number(rating))) {
    user.rating = Number(rating);
  }
  if (verified !== undefined) user.verified = Boolean(verified);
  if (role) user.role = role === 'admin' ? 'admin' : 'user';
  if (platform !== undefined) {
    if (platform && !['Mobile', 'Console', 'PC'].includes(platform)) return res.status(400).json({ message: 'Choose a supported eFootball platform.' });
    user.platform = platform || '';
  }
  if (country !== undefined) {
    if (String(country).trim().length > 60) return res.status(400).json({ message: 'Country must be 60 characters or fewer.' });
    user.country = String(country).trim();
  }
  if (timeZone !== undefined) {
    const validTimeZone = normalizedTimeZone(String(timeZone));
    if (!validTimeZone) return res.status(400).json({ message: 'Enter a valid time zone.' });
    user.timeZone = validTimeZone;
  }
  if (clubName !== undefined) {
    if (String(clubName).trim().length > 60) return res.status(400).json({ message: 'Club name must be 60 characters or fewer.' });
    user.clubName = String(clubName).trim();
  }
  if (awards !== undefined) {
    if (!Array.isArray(awards) || awards.length > 20) return res.status(400).json({ message: 'A player can have up to 20 prizes.' });
    const allowedTypes = ['badge', 'cup', 'medal', 'champion', 'runner-up', 'golden-boot', 'playmaker', 'clean-sheet', 'mvp', 'hat-trick', 'unbeaten', 'centurion', 'iron-wall', 'comeback'];
    const allowedThemes = ['gold', 'ice', 'violet', 'crimson', 'emerald', 'royal', 'neon', 'carbon'];
    const allowedEffects = ['shine', 'pulse', 'sparkle', 'reveal'];
    const cleanAwards = [];
    for (const award of awards) {
      const title = String(award?.title || '').trim();
      if (!title || title.length > 32 || !allowedTypes.includes(award?.type) || !allowedThemes.includes(award?.theme) || !allowedEffects.includes(award?.effect)) {
        return res.status(400).json({ message: 'Each prize needs a name up to 32 characters, a supported type, finish, and animation.' });
      }
      const existingAward = (Array.isArray(user.awards) ? user.awards : []).find((item) => item.id && item.id === award.id);
      cleanAwards.push({
        id: existingAward?.id || crypto.randomUUID(), type: award.type, title, theme: award.theme, effect: award.effect,
        awardedAt: existingAward?.awardedAt || new Date().toISOString()
      });
    }
    user.awards = cleanAwards;
  }

  // If email address was edited
  if (email && String(email).trim().toLowerCase() !== originalEmail) {
    const newEmail = String(email).trim().toLowerCase();
    if (!safeEmail(newEmail)) return res.status(400).json({ message: 'Enter a valid email address.' });
    if (users[newEmail]) return res.status(409).json({ message: 'That email is already registered to another player.' });
    user.email = newEmail;
    delete users[originalEmail];
    deleteUser.run(originalEmail);
    invalidateUsersCache();
    users[newEmail] = user;
  }

  writeUsers(users);
  res.json({ ok: true, user: publicProfile(user), message: `Player ${user.gamerTag} updated live.` });
});

// 7. Admin Delete User Live
app.delete('/api/admin/users/:id', requireAdmin, (req, res) => {
  const users = readUsers();
  const entry = findUserEntry(users, req.params.id);
  if (!entry) return res.status(404).json({ message: 'Player account not found.' });
  const [email, user] = entry;
  if (OWNER_EMAIL && email === OWNER_EMAIL) {
    return res.status(400).json({ message: 'The primary owner account cannot be deleted.' });
  }
  const deletedTag = user.gamerTag || 'Player';
  delete users[email];
  deleteUser.run(email);
  invalidateUsersCache();
  res.json({ ok: true, message: `Player ${deletedTag} deleted successfully.` });
});

// 8. Admin Reset Password Live
app.post('/api/admin/users/:id/reset-password', requireAdmin, async (req, res) => {
  const { newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 6) {
    return res.status(400).json({ message: 'Password must be at least 6 characters.' });
  }
  const users = readUsers();
  const entry = findUserEntry(users, req.params.id);
  if (!entry) return res.status(404).json({ message: 'Player account not found.' });
  const [, user] = entry;

  user.passwordHash = await hashPassword(String(newPassword));
  user.sessionTokenHash = null;
  writeUsers(users);
  res.json({ ok: true, message: `Password for ${user.gamerTag || 'player'} has been updated.` });
});

// 9. Admin All Matches List
app.get('/api/admin/all-matches', requireAdmin, (req, res) => {
  const matches = readMatches();
  const users = readUsers();
  const list = Object.values(matches).map((m) => {
    const challenger = users[m.challengerEmail] || { gamerTag: m.challengerEmail };
    const opponent = users[m.opponentEmail] || { gamerTag: m.opponentEmail };
    return {
      id: m.id,
      competition: m.competition || 'open',
      ranked: Boolean(m.ranked),
      status: m.status,
      scheduledAt: m.scheduledAt,
      timeZone: m.timeZone,
      challenger: { id: challenger.id, gamerTag: challenger.gamerTag, rating: challenger.rating },
      opponent: { id: opponent.id, gamerTag: opponent.gamerTag, rating: opponent.rating },
      scores: m.result ? { challenger: m.result.challengerScore, opponent: m.result.opponentScore } : null,
      reports: m.result?.reports ? Object.entries(m.result.reports).map(([em, rep]) => ({
        playerId: users[em]?.id || null,
        playerTag: users[em]?.gamerTag || em,
        challengerScore: rep.challengerScore,
        opponentScore: rep.opponentScore,
        hasEvidence: Boolean(rep.evidence?.file)
      })) : [],
      ratingChanges: m.result?.ratingChanges || null,
      reviewNote: m.result?.reviewNote || null
    };
  }).sort((a, b) => Date.parse(b.scheduledAt || 0) - Date.parse(a.scheduledAt || 0));

  res.json({ ok: true, matches: list });
});

// 10. Admin Create Match
app.post('/api/admin/matches', requireAdmin, (req, res) => {
  const { challengerId, opponentId, competition, scheduledAt, ranked } = req.body || {};
  const users = readUsers();
  const challengerEntry = findUserEntry(users, challengerId);
  const opponentEntry = findUserEntry(users, opponentId);

  if (!challengerEntry || !opponentEntry) {
    return res.status(400).json({ message: 'Both player accounts must exist before creating a fixture.' });
  }
  const [cEmail] = challengerEntry;
  const [oEmail] = opponentEntry;
  if (cEmail === oEmail) {
    return res.status(400).json({ message: 'Challenger and opponent must be different players.' });
  }

  const matches = readMatches();
  const matchId = `adm-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const newMatch = {
    id: matchId,
    challengerEmail: cEmail,
    opponentEmail: oEmail,
    competition: competition || 'cup',
    ranked: ranked !== false,
    scheduledAt: scheduledAt || new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    timeZone: 'UTC',
    status: 'accepted',
    createdAt: new Date().toISOString(),
    reminderMinutes: 30,
    accessTokens: {},
    emailStatus: {}
  };

  matches[matchId] = newMatch;
  writeMatches(matches);
  res.json({ ok: true, match: newMatch, message: 'Match fixture created.' });
});

// 11. Admin Edit Match Live
app.put('/api/admin/matches/:id', requireAdmin, async (req, res) => {
  const matches = readMatches();
  const match = matches[req.params.id];
  if (!match) return res.status(404).json({ message: 'Match not found.' });

  const { status, challengerScore, opponentScore, scheduledAt, competition, ranked, reviewNote } = req.body || {};
  const hasChallengerScore = challengerScore !== undefined;
  const hasOpponentScore = opponentScore !== undefined;
  const parseScore = (value) => typeof value === 'string' && !value.trim() ? NaN : Number(value);
  if (hasChallengerScore !== hasOpponentScore) {
    return res.status(400).json({ message: 'Provide both match scores.' });
  }
  const submittedChallengerScore = hasChallengerScore ? parseScore(challengerScore) : undefined;
  const submittedOpponentScore = hasOpponentScore ? parseScore(opponentScore) : undefined;
  if (hasChallengerScore && (!validScore(submittedChallengerScore) || !validScore(submittedOpponentScore))) {
    return res.status(400).json({ message: 'Scores must be valid numbers between 0 and 99.' });
  }

  const alreadyApproved = match.status === 'approved';
  if (alreadyApproved && status && status !== 'approved') {
    return res.status(409).json({ message: 'An approved result cannot be reopened from this editor.' });
  }
  if (alreadyApproved && ranked !== undefined && Boolean(ranked) !== (match.ranked !== false)) {
    return res.status(409).json({ message: 'The ranking type of an approved match cannot be changed.' });
  }
  if (alreadyApproved && hasChallengerScore &&
      (submittedChallengerScore !== match.result?.challengerScore || submittedOpponentScore !== match.result?.opponentScore)) {
    return res.status(409).json({ message: 'Approved scores cannot be edited without recalculating the player records.' });
  }

  if (competition) match.competition = competition;
  if (scheduledAt) match.scheduledAt = scheduledAt;

  if (hasChallengerScore && !alreadyApproved) {
    match.result ||= {};
    match.result.challengerScore = submittedChallengerScore;
    match.result.opponentScore = submittedOpponentScore;
  }

  if (reviewNote !== undefined) {
    match.result ||= {};
    match.result.reviewNote = String(reviewNote).trim().slice(0, 500);
  }

  let approvalStarted = false;
  let users = null;
  if (status === 'approved' && !alreadyApproved) {
    const finalChallengerScore = hasChallengerScore ? submittedChallengerScore : match.result?.challengerScore;
    const finalOpponentScore = hasOpponentScore ? submittedOpponentScore : match.result?.opponentScore;
    if (!validScore(finalChallengerScore) || !validScore(finalOpponentScore)) {
      return res.status(400).json({ message: 'Enter valid scores before approving this match.' });
    }

    users = readUsers();
    const challenger = users[match.challengerEmail];
    const opponent = users[match.opponentEmail];
    if (!challenger || !opponent) return res.status(409).json({ message: 'A player account for this match could not be found.' });

    match.ranked = ranked === undefined ? match.ranked !== false : Boolean(ranked);
    match.result ||= {};
    match.result.challengerScore = finalChallengerScore;
    match.result.opponentScore = finalOpponentScore;
    match.result.ratingChanges = applyMatchOutcome(challenger, opponent, finalChallengerScore, finalOpponentScore, match.ranked);
    match.result.approvedAt = new Date().toISOString();
    match.result.approvedBy = 'Admin Console';
    match.status = 'approved';
    writeUsers(users);
    approvalStarted = true;
  } else if (status) {
    if (!alreadyApproved) {
      match.status = status;
      if (ranked !== undefined) match.ranked = Boolean(ranked);
    }
  } else if (ranked !== undefined && !alreadyApproved) {
    match.ranked = Boolean(ranked);
  }

  writeMatches(matches);
  const emailsSent = approvalStarted ? await notifyApprovedMatchParticipants(match, users) : null;
  if (approvalStarted) writeMatches(matches);
  res.json({
    ok: true,
    match,
    emailsSent,
    message: approvalStarted
      ? emailsSent
        ? 'Match result approved and emailed to both players.'
        : 'Match result approved, but one or more player emails could not be sent. Check the email configuration and server logs.'
      : 'Match updated successfully.'
  });
});

// 12. Admin Force-Approve Match
app.post('/api/admin/matches/:id/force-approve', requireAdmin, async (req, res) => {
  const matches = readMatches();
  const match = matches[req.params.id];
  if (!match) return res.status(404).json({ message: 'Match not found.' });
  if (match.status === 'approved') {
    return res.status(409).json({ message: 'This match is already approved. Re-approving it would double-count the result.' });
  }

  const body = req.body || {};
  const parseScore = (value) => typeof value === 'string' && !value.trim() ? NaN : Number(value);
  const challengerScore = parseScore(body.challengerScore);
  const opponentScore = parseScore(body.opponentScore);
  if (!validScore(challengerScore) || !validScore(opponentScore)) {
    return res.status(400).json({ message: 'Scores must be valid numbers between 0 and 99.' });
  }

  const users = readUsers();
  const challenger = users[match.challengerEmail];
  const opponent = users[match.opponentEmail];
  if (!challenger || !opponent) return res.status(409).json({ message: 'A player account for this match could not be found.' });

  match.ranked = body.ranked === undefined ? match.ranked !== false : Boolean(body.ranked);
  match.result ||= {};
  match.result.challengerScore = challengerScore;
  match.result.opponentScore = opponentScore;
  match.result.approvedAt = new Date().toISOString();
  match.result.approvedBy = 'Admin Console (Forced)';
  match.result.reviewNote = String(body.note || 'Approved via Admin Console').trim().slice(0, 500);
  const ratingChanges = applyMatchOutcome(challenger, opponent, challengerScore, opponentScore, match.ranked);
  match.result.ratingChanges = ratingChanges;
  match.status = 'approved';
  writeUsers(users);
  writeMatches(matches);
  const emailsSent = await notifyApprovedMatchParticipants(match, users);
  writeMatches(matches);
  res.json({
    ok: true,
    status: 'approved',
    ratingChanges,
    emailsSent,
    message: emailsSent
      ? `Match approved (${challengerScore}–${opponentScore}); both players were emailed.`
      : 'Match approved, but one or more player emails could not be sent. Check the email configuration and server logs.'
  });
});

// 13. Admin Delete Match
app.delete('/api/admin/matches/:id', requireAdmin, (req, res) => {
  const matches = readMatches();
  if (!matches[req.params.id]) return res.status(404).json({ message: 'Match not found.' });
  deleteMatchChatMessages.run(req.params.id);
  delete matches[req.params.id];
  writeMatches(matches);
  res.json({ ok: true, message: 'Match deleted.' });
});

// 14. Admin Live Content Operations
app.get('/api/admin/activity', requireAdmin, (req, res) => {
  const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit || '40'), 10) || 40));
  const activity = database.prepare(`SELECT id, actor, action, entity, entity_id AS entityId, summary, created_at AS createdAt
    FROM admin_activity ORDER BY created_at DESC LIMIT ?`).all(limit);
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ ok: true, activity });
});

app.get('/api/admin/content', requireAdmin, (req, res) => {
  res.json({
    ok: true,
    content: {
      announcement: getSiteContent('announcement'),
      tournaments: getSiteContent('tournaments'),
      clubs: getSiteContent('clubs'),
      bracket: getSiteContent('bracket'),
      seasons: getSiteContent('seasons', [])
    }
  });
});

app.put('/api/admin/content/:key', requireAdmin, (req, res) => {
  const { key } = req.params;
  const validKeys = ['announcement', 'tournaments', 'clubs', 'bracket', 'seasons', 'settings'];
  if (!validKeys.includes(key)) return res.status(400).json({ message: 'Invalid content key.' });
  const data = req.body;
  if (!data || typeof data !== 'object') return res.status(400).json({ message: 'Content data must be a valid JSON object or array.' });
  setSiteContent(key, data);
  recordAdminActivity(req, 'updated', 'site content', key, `Updated ${key} content`);
  res.json({ ok: true, key, message: `Content for ${key} updated live.` });
});

// 15. Admin Recalculate Leaderboard
app.post('/api/admin/rankings/recalculate', requireAdmin, (req, res) => {
  const users = readUsers();
  let updatedCount = 0;
  for (const user of Object.values(users)) {
    if (ensureMatchProfile(user)) updatedCount++;
  }
  if (updatedCount) writeUsers(users);
  res.json({ ok: true, message: `Player rankings verified and refreshed. (${updatedCount} corrected)` });
});

// 16. Public Site Content Endpoints
app.get('/api/site/announcement', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=10');
  res.json({ ok: true, announcement: getSiteContent('announcement', { active: false }) });
});

app.get('/api/site/tournaments', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=30');
  const tournaments = getSiteContent('tournaments', []);
  const users = readUsers();
  const visible = tournaments.filter((tournament) => tournament.published !== false).map((tournament) => ({
    ...tournament,
    registeredCount: Object.values(users).filter((candidate) => candidate.verified && candidate.tournamentInterests?.[tournament.id]).length
  }));
  res.json({ ok: true, tournaments: visible });
});

app.get('/api/member-tournaments', (req, res) => {
  const user = authenticatedUser(req);
  const tournaments = database.prepare(`SELECT t.id, t.owner_name AS organizer, t.owner_email AS ownerEmail, t.title, t.event_kind AS eventKind, t.format, t.platform, t.player_limit AS playerLimit, t.starts_at AS startsAt, t.registration_deadline AS registrationDeadline, t.prize, t.details, t.rules, t.settings_json AS settingsJson, t.review_status AS reviewStatus, t.admin_note AS adminNote, t.created_at AS createdAt, COUNT(e.user_email) AS entrantCount, MAX(CASE WHEN e.user_email = ? THEN 1 ELSE 0 END) AS joined, MAX(CASE WHEN t.owner_email = ? THEN 1 ELSE 0 END) AS isOrganizer FROM member_tournaments t LEFT JOIN member_tournament_entries e ON e.tournament_id = t.id WHERE t.review_status = 'approved' OR t.owner_email = ? GROUP BY t.id ORDER BY t.created_at DESC LIMIT 100`).all(user?.email || '', user?.email || '', user?.email || '');
  tournaments.forEach((tournament) => {
    delete tournament.ownerEmail;
    if (!tournament.isOrganizer) tournament.adminNote = '';
    try { tournament.settings = JSON.parse(tournament.settingsJson || '{}'); } catch { tournament.settings = {}; }
    delete tournament.settingsJson;
  });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, tournaments });
});

app.post('/api/member-tournaments/:id/join', (req, res) => {
  const user = authenticatedUser(req);
  if (!user) return res.status(401).json({ message: 'Sign in to join this tournament.' });
  const tournament = database.prepare('SELECT id, owner_email, player_limit, registration_deadline, review_status AS reviewStatus FROM member_tournaments WHERE id = ?').get(req.params.id);
  if (!tournament) return res.status(404).json({ message: 'This community tournament is no longer available.' });
  if (tournament.reviewStatus !== 'approved') return res.status(409).json({ message: 'This tournament is waiting for administrator approval.' });
  if (tournament.registration_deadline && Date.parse(`${tournament.registration_deadline}T23:59:59Z`) < Date.now()) return res.status(409).json({ message: 'Registration for this tournament has closed.' });
  if (tournament.owner_email.toLowerCase() === user.email.toLowerCase()) return res.status(409).json({ message: 'You organize this tournament already.' });
  const count = database.prepare('SELECT COUNT(*) AS count FROM member_tournament_entries WHERE tournament_id = ?').get(tournament.id).count;
  if (count >= tournament.player_limit) return res.status(409).json({ message: 'This tournament has reached its player limit.' });
  const playerName = String(user.gamerTag || user.gamerName || user.firstName || user.name || 'League player').slice(0, 80);
  try {
    database.prepare('INSERT INTO member_tournament_entries (tournament_id, user_email, player_name, joined_at) VALUES (?, ?, ?, ?)').run(tournament.id, user.email, playerName, new Date().toISOString());
  } catch (error) {
    if (isConstraintViolation(error)) return res.status(409).json({ message: 'You have already joined this tournament.' });
    throw error;
  }
  res.status(201).json({ ok: true, message: 'You joined the tournament. Contact the organizer using the meetup details.' });
});

app.delete('/api/member-tournaments/:id/join', (req, res) => {
  const user = authenticatedUser(req);
  if (!user) return res.status(401).json({ message: 'Sign in to manage your tournament entry.' });
  const result = database.prepare('DELETE FROM member_tournament_entries WHERE tournament_id = ? AND user_email = ?').run(req.params.id, user.email);
  if (!result.changes) return res.status(404).json({ message: 'You are not entered in this tournament.' });
  res.json({ ok: true, message: 'Your tournament entry was withdrawn.' });
});

app.post('/api/member-tournaments', (req, res) => {
  const user = authenticatedUser(req);
  if (!user) return res.status(401).json({ message: 'Sign in to organize a tournament.' });
  const title = String(req.body?.title || '').trim().slice(0, 70);
  const eventKind = String(req.body?.eventKind || 'tournament').trim();
  const format = String(req.body?.format || '').trim().slice(0, 80);
  const platform = String(req.body?.platform || 'Any platform').trim().slice(0, 80);
  const playerLimit = Number.parseInt(req.body?.playerLimit, 10);
  const startsAt = String(req.body?.startsAt || '').trim().slice(0, 40);
  const registrationDeadline = String(req.body?.registrationDeadline || '').trim().slice(0, 40);
  const prize = String(req.body?.prize || '').trim().slice(0, 120);
  const details = String(req.body?.details || '').trim().slice(0, 500);
  const rules = String(req.body?.rules || '').trim().slice(0, 3000);
  const settingsInput = req.body?.settings && typeof req.body.settings === 'object' && !Array.isArray(req.body.settings) ? req.body.settings : {};
  const settings = {
    legs: [1, 2].includes(Number(settingsInput.legs)) ? Number(settingsInput.legs) : 1,
    groupCount: Math.min(16, Math.max(2, Number.parseInt(settingsInput.groupCount, 10) || 4)),
    qualifiers: Math.min(8, Math.max(1, Number.parseInt(settingsInput.qualifiers, 10) || 2)),
    matchLength: Math.min(30, Math.max(6, Number.parseInt(settingsInput.matchLength, 10) || 10)),
    pointsWin: Math.min(10, Math.max(0, Number.parseInt(settingsInput.pointsWin, 10) || 3)),
    pointsDraw: Math.min(10, Math.max(0, Number.parseInt(settingsInput.pointsDraw, 10) || 1)),
    pointsLoss: Math.min(10, Math.max(0, Number.parseInt(settingsInput.pointsLoss, 10) || 0)),
    tieBreakers: String(settingsInput.tieBreakers || 'Points, goal difference, goals scored, head-to-head').trim().slice(0, 200)
  };
  const validDate = (value) => !value || (/^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)));
  if (title.length < 3) return res.status(400).json({ message: 'Give your tournament a name (at least 3 characters).' });
  if (!['league', 'tournament', 'cup', 'ladder', 'community', 'custom'].includes(eventKind)) return res.status(400).json({ message: 'Choose a valid competition type.' });
  if (format.length < 3) return res.status(400).json({ message: 'Describe the competition format.' });
  if (!Number.isInteger(playerLimit) || playerLimit < 2 || playerLimit > 128) return res.status(400).json({ message: 'Choose a field size between 2 and 128 players.' });
  if (!validDate(startsAt) || !validDate(registrationDeadline)) return res.status(400).json({ message: 'Choose valid competition dates.' });
  const id = `member-tourn-${crypto.randomBytes(9).toString('hex')}`;
  const ownerName = String(user.gamerTag || user.gamerName || user.firstName || user.name || 'League player').slice(0, 80);
  database.prepare('INSERT INTO member_tournaments (id, owner_email, owner_name, title, event_kind, format, platform, player_limit, starts_at, registration_deadline, prize, details, rules, settings_json, review_status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, user.email, ownerName, title, eventKind, format, platform, playerLimit, startsAt, registrationDeadline, prize, details, rules, JSON.stringify(settings), 'pending', new Date().toISOString());
  res.status(201).json({ ok: true, message: 'Your competition was sent to administrators for review. It will appear publicly when approved.', id, reviewStatus: 'pending' });
});

app.get('/api/admin/member-tournaments', requireAdmin, (req, res) => {
  const tournaments = database.prepare(`SELECT t.id, t.owner_name AS organizer, t.title, t.event_kind AS eventKind, t.format, t.platform, t.player_limit AS playerLimit, t.starts_at AS startsAt, t.registration_deadline AS registrationDeadline, t.prize, t.details, t.rules, t.settings_json AS settingsJson, t.review_status AS reviewStatus, t.admin_note AS adminNote, t.created_at AS createdAt, COUNT(e.user_email) AS entrantCount FROM member_tournaments t LEFT JOIN member_tournament_entries e ON e.tournament_id = t.id GROUP BY t.id ORDER BY CASE t.review_status WHEN 'pending' THEN 0 ELSE 1 END, t.created_at DESC LIMIT 200`).all().map((event) => {
    try { event.settings = JSON.parse(event.settingsJson || '{}'); } catch { event.settings = {}; }
    delete event.settingsJson;
    return event;
  });
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ ok: true, tournaments });
});

app.patch('/api/admin/member-tournaments/:id', requireAdmin, (req, res) => {
  const event = database.prepare('SELECT * FROM member_tournaments WHERE id = ?').get(req.params.id);
  if (!event) return res.status(404).json({ message: 'Member competition not found.' });
  const title = String(req.body?.title ?? event.title).trim().slice(0, 70);
  const eventKind = String(req.body?.eventKind ?? event.event_kind);
  const format = String(req.body?.format ?? event.format).trim().slice(0, 80);
  const platform = String(req.body?.platform ?? event.platform).trim().slice(0, 80);
  const playerLimit = Number.parseInt(req.body?.playerLimit ?? event.player_limit, 10);
  const startsAt = String(req.body?.startsAt ?? event.starts_at).trim().slice(0, 40);
  const registrationDeadline = String(req.body?.registrationDeadline ?? event.registration_deadline).trim().slice(0, 40);
  const prize = String(req.body?.prize ?? event.prize).trim().slice(0, 120);
  const details = String(req.body?.details ?? event.details).trim().slice(0, 500);
  const rules = String(req.body?.rules ?? event.rules).trim().slice(0, 3000);
  const adminNote = String(req.body?.adminNote ?? event.admin_note).trim().slice(0, 500);
  const reviewStatus = String(req.body?.reviewStatus ?? event.review_status);
  if (title.length < 3 || format.length < 3 || !Number.isInteger(playerLimit) || playerLimit < 2 || playerLimit > 128) return res.status(400).json({ message: 'Name, format, and player limit must be valid.' });
  if (!['league', 'tournament', 'cup', 'ladder', 'community', 'custom'].includes(eventKind)) return res.status(400).json({ message: 'Choose a valid competition type.' });
  if (!['pending', 'approved', 'rejected', 'paused'].includes(reviewStatus)) return res.status(400).json({ message: 'Choose a valid review status.' });
  const validDate = (value) => !value || (/^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)));
  if (!validDate(startsAt) || !validDate(registrationDeadline)) return res.status(400).json({ message: 'Choose valid competition dates.' });
  const entrantCount = database.prepare('SELECT COUNT(*) AS count FROM member_tournament_entries WHERE tournament_id = ?').get(event.id).count;
  if (playerLimit < entrantCount) return res.status(409).json({ message: `Player limit cannot be lower than the ${entrantCount} existing entrants.` });
  const settingsInput = req.body?.settings && typeof req.body.settings === 'object' && !Array.isArray(req.body.settings) ? req.body.settings : JSON.parse(event.settings_json || '{}');
  const boundedSetting = (value, fallback, min, max) => Math.min(max, Math.max(min, Number.parseInt(value, 10) || fallback));
  const settings = {
    legs: [1, 2].includes(Number(settingsInput.legs)) ? Number(settingsInput.legs) : 1,
    groupCount: boundedSetting(settingsInput.groupCount, 4, 2, 16),
    qualifiers: boundedSetting(settingsInput.qualifiers, 2, 1, 8),
    matchLength: boundedSetting(settingsInput.matchLength, 10, 6, 30),
    pointsWin: boundedSetting(settingsInput.pointsWin, 3, 0, 10),
    pointsDraw: boundedSetting(settingsInput.pointsDraw, 1, 0, 10),
    pointsLoss: boundedSetting(settingsInput.pointsLoss, 0, 0, 10),
    tieBreakers: String(settingsInput.tieBreakers || 'Points, goal difference, goals scored, head-to-head').trim().slice(0, 200)
  };
  database.prepare('UPDATE member_tournaments SET title = ?, event_kind = ?, format = ?, platform = ?, player_limit = ?, starts_at = ?, registration_deadline = ?, prize = ?, details = ?, rules = ?, settings_json = ?, review_status = ?, admin_note = ? WHERE id = ?')
    .run(title, eventKind, format, platform, playerLimit, startsAt, registrationDeadline, prize, details, rules, JSON.stringify(settings), reviewStatus, adminNote, event.id);
  res.json({ ok: true, message: 'Member competition updated.', reviewStatus });
});

app.get('/api/site/cup', (req, res) => {
  const tournaments = getSiteContent('tournaments', []);
  const event = tournaments.find((tournament) => tournament.published !== false && tournament.featuredCup === true) || null;
  const bracket = event ? getSiteContent('bracket', null) : null;
  res.setHeader('Cache-Control', 'public, max-age=15');
  res.json({ ok: true, event, bracket });
});

app.get('/api/site/clubs', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=30');
  res.json({ ok: true, clubs: getPublicClubs(readUsers()) });
});

app.get('/api/site/clans', (req, res) => {
  const user = authenticatedUser(req);
  const email = user?.email || '';
  const clans = database.prepare(`SELECT c.id, c.name, c.tag, c.about, c.platform, c.created_at AS createdAt, COUNT(cm.user_email) AS memberCount, MAX(CASE WHEN cm.user_email = ? THEN 1 ELSE 0 END) AS isMember, MAX(CASE WHEN c.owner_email = ? THEN 1 ELSE 0 END) AS isOwner FROM clans c LEFT JOIN clan_members cm ON cm.clan_id = c.id WHERE c.review_status = 'approved' GROUP BY c.id ORDER BY memberCount DESC, LOWER(c.name)`).all(email, email);
  const statuses = database.prepare(`SELECT s.id, s.clan_id AS clanId, c.name AS clanName, c.tag AS clanTag, s.author_email AS authorEmail, s.message, s.created_at AS createdAt, s.expires_at AS expiresAt FROM clan_statuses s JOIN clans c ON c.id = s.clan_id WHERE c.review_status = 'approved' AND s.expires_at > ? ORDER BY s.created_at DESC LIMIT 100`).all(new Date().toISOString());
  const users = readUsers();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, clans, statuses: statuses.map((status) => ({
    ...status,
    author: users[status.authorEmail]?.gamerTag || users[status.authorEmail]?.gamerName || 'League player',
    isMine: status.authorEmail.toLowerCase() === email.toLowerCase(),
    canDelete: status.authorEmail.toLowerCase() === email.toLowerCase() || Boolean(user?.role === 'admin')
  })).map(({ authorEmail, ...status }) => status) });
});

app.get('/api/me/notifications', (req, res) => {
  const user = authenticatedUser(req);
  if (!user) return res.status(401).json({ message: 'Sign in to view your notifications.' });
  const notifications = database.prepare(`
    SELECT id, kind, title, body, link, sender_name AS senderName, is_read AS isRead, created_at AS createdAt
    FROM user_notifications
    WHERE user_email = ?
    ORDER BY created_at DESC
    LIMIT 40
  `).all(user.email.toLowerCase()).map((item) => ({
    ...item,
    isRead: Boolean(Number(item.isRead))
  }));
  const unreadCount = notifications.filter((item) => !item.isRead).length;
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ ok: true, notifications, unreadCount });
});

app.post('/api/me/notifications/read', (req, res) => {
  const user = authenticatedUser(req);
  if (!user) return res.status(401).json({ message: 'Sign in to update notifications.' });
  const email = user.email.toLowerCase();
  const id = String(req.body?.id || '').trim();
  if (id) {
    database.prepare('UPDATE user_notifications SET is_read = 1 WHERE id = ? AND user_email = ?').run(id, email);
  } else {
    database.prepare('UPDATE user_notifications SET is_read = 1 WHERE user_email = ?').run(email);
  }
  res.json({ ok: true });
});

app.post('/api/admin/notifications', requireAdmin, (req, res) => {
  const title = String(req.body?.title || '').trim().slice(0, 140);
  const body = String(req.body?.body || '').trim().slice(0, 600);
  const link = String(req.body?.link || '').trim().slice(0, 300);
  const targetEmail = String(req.body?.email || '').trim().toLowerCase();
  if (!title || !body) return res.status(400).json({ message: 'Enter both a title and message.' });
  if (targetEmail) {
    createUserNotification(targetEmail, { kind: 'admin', title, body, link, senderName: 'League Admin' });
    return res.status(201).json({ ok: true, delivered: 1, message: 'Message sent to player.' });
  }
  const users = readUsers();
  let delivered = 0;
  for (const user of Object.values(users)) {
    if (user.verified && !isDemoAccount(user)) {
      createUserNotification(user.email, { kind: 'admin', title, body, link, senderName: 'League Admin' });
      delivered += 1;
    }
  }
  res.status(201).json({ ok: true, delivered, message: `Message delivered to ${delivered} player(s).` });
});

app.get('/api/me/clans', (req, res) => {
  const user = authenticatedUser(req);
  if (!user) return res.status(401).json({ message: 'Sign in to view your clans.' });
  const clans = database.prepare(`SELECT c.id, c.name, c.tag, c.review_status AS reviewStatus, CASE WHEN c.owner_email = ? THEN c.admin_note ELSE '' END AS adminNote, cm.member_role AS role FROM clans c LEFT JOIN clan_members cm ON cm.clan_id = c.id AND cm.user_email = ? WHERE cm.user_email = ? OR c.owner_email = ? ORDER BY c.created_at DESC`).all(user.email, user.email, user.email, user.email);
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ ok: true, clans });
});

app.post('/api/clans', (req, res) => {
  const user = authenticatedUser(req);
  if (!user) return res.status(401).json({ message: 'Sign in to create a clan.' });
  const name = String(req.body?.name || '').trim().slice(0, 40);
  const tag = String(req.body?.tag || '').trim().toUpperCase().slice(0, 8);
  const about = String(req.body?.about || '').trim().slice(0, 250);
  const platform = String(req.body?.platform || 'Any platform').trim().slice(0, 80);
  if (name.length < 3) return res.status(400).json({ message: 'Clan name must be at least 3 characters.' });
  if (!/^[A-Z0-9]{2,8}$/.test(tag)) return res.status(400).json({ message: 'Clan tag must contain 2 to 8 letters or numbers.' });
  if (!platform) return res.status(400).json({ message: 'Choose a platform.' });
  const id = `clan-${crypto.randomBytes(9).toString('hex')}`;
  const now = new Date().toISOString();
  try {
    const createClan = database.transaction(() => {
      database.prepare('INSERT INTO clans (id, owner_email, name, tag, about, platform, review_status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, user.email, name, tag, about, platform, 'pending', now);
      database.prepare('INSERT INTO clan_members (clan_id, user_email, member_role, joined_at) VALUES (?, ?, ?, ?)').run(id, user.email, 'owner', now);
    });
    createClan();
  } catch (error) {
    if (isUniqueViolation(error)) return res.status(409).json({ message: 'That clan tag is already in use. Choose another.' });
    throw error;
  }
  createUserNotification(user.email, {
    kind: 'clan',
    title: `Clan "${name}" submitted`,
    body: `Your clan [${tag}] was sent to administrators for review.`,
    link: 'community.html#clans',
    senderName: 'League System'
  });
  res.status(201).json({ ok: true, id, reviewStatus: 'pending', message: 'Your clan was sent to administrators for review.' });
});

app.post('/api/clans/:id/join', (req, res) => {
  const user = authenticatedUser(req);
  if (!user) return res.status(401).json({ message: 'Sign in to join a clan.' });
  const clan = database.prepare('SELECT id, review_status AS reviewStatus FROM clans WHERE id = ?').get(req.params.id);
  if (!clan || clan.reviewStatus !== 'approved') return res.status(404).json({ message: 'This clan is not available to join.' });
  try {
    database.prepare('INSERT INTO clan_members (clan_id, user_email, member_role, joined_at) VALUES (?, ?, ?, ?)').run(clan.id, user.email, 'member', new Date().toISOString());
  } catch (error) {
    if (isUniqueViolation(error)) return res.status(409).json({ message: 'You are already in this clan.' });
    throw error;
  }
  res.status(201).json({ ok: true, message: 'You joined the clan.' });
});

app.delete('/api/clans/:id/join', (req, res) => {
  const user = authenticatedUser(req);
  if (!user) return res.status(401).json({ message: 'Sign in to leave a clan.' });
  const membership = database.prepare('SELECT member_role AS role FROM clan_members WHERE clan_id = ? AND user_email = ?').get(req.params.id, user.email);
  if (!membership) return res.status(404).json({ message: 'You are not a member of this clan.' });
  if (membership.role === 'owner') return res.status(409).json({ message: 'The clan owner cannot leave the clan. Ask an administrator to transfer or close it.' });
  database.prepare('DELETE FROM clan_members WHERE clan_id = ? AND user_email = ?').run(req.params.id, user.email);
  res.json({ ok: true, message: 'You left the clan.' });
});

app.post('/api/clans/:id/statuses', clanStatusRateLimit, (req, res) => {
  const user = authenticatedUser(req);
  if (!user) return res.status(401).json({ message: 'Sign in to post a clan status.' });
  const clan = database.prepare('SELECT id, review_status FROM clans WHERE id = ?').get(req.params.id);
  if (!clan || clan.review_status !== 'approved') return res.status(404).json({ message: 'This clan is not available.' });
  const member = database.prepare('SELECT 1 FROM clan_members WHERE clan_id = ? AND user_email = ?').get(clan.id, user.email);
  if (!member) return res.status(403).json({ message: 'Join this clan before posting a status.' });
  const message = String(req.body?.message || '').trim().slice(0, 500);
  if (!message) return res.status(400).json({ message: 'Write a status before posting.' });
  const now = Date.now();
  const id = crypto.randomUUID();
  database.prepare('INSERT INTO clan_statuses (id, clan_id, author_email, message, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, clan.id, user.email, message, new Date(now).toISOString(), new Date(now + 24 * 60 * 60 * 1000).toISOString());
  res.status(201).json({ ok: true, id, message: 'Your clan status is live for 24 hours.' });
});

app.delete('/api/clans/statuses/:id', (req, res) => {
  const user = authenticatedUser(req);
  if (!user) return res.status(401).json({ message: 'Sign in to remove a clan status.' });
  const status = database.prepare('SELECT id, author_email FROM clan_statuses WHERE id = ?').get(req.params.id);
  if (!status) return res.status(404).json({ message: 'Clan status not found.' });
  const isAdmin = user.role === 'admin' || Boolean(OWNER_EMAIL && user.email.toLowerCase() === OWNER_EMAIL);
  if (status.author_email.toLowerCase() !== user.email.toLowerCase() && !isAdmin) return res.status(403).json({ message: 'You can only remove your own status.' });
  database.prepare('DELETE FROM clan_statuses WHERE id = ?').run(status.id);
  res.json({ ok: true, message: 'Clan status removed.' });
});

app.get('/api/admin/clans', requireAdmin, (req, res) => {
  const clans = database.prepare(`SELECT c.id, c.name, c.tag, c.about, c.platform, c.review_status AS reviewStatus, c.admin_note AS adminNote, c.created_at AS createdAt, COUNT(cm.user_email) AS memberCount FROM clans c LEFT JOIN clan_members cm ON cm.clan_id = c.id GROUP BY c.id ORDER BY CASE c.review_status WHEN 'pending' THEN 0 ELSE 1 END, c.created_at DESC LIMIT 200`).all();
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ ok: true, clans });
});

app.patch('/api/admin/clans/:id', requireAdmin, (req, res) => {
  const clan = database.prepare('SELECT id, owner_email AS ownerEmail FROM clans WHERE id = ?').get(req.params.id);
  if (!clan) return res.status(404).json({ message: 'Clan not found.' });
  const name = String(req.body?.name || '').trim().slice(0, 40);
  const tag = String(req.body?.tag || '').trim().toUpperCase().slice(0, 8);
  const about = String(req.body?.about || '').trim().slice(0, 250);
  const platform = String(req.body?.platform || 'Any platform').trim().slice(0, 80);
  const adminNote = String(req.body?.adminNote || '').trim().slice(0, 500);
  const reviewStatus = String(req.body?.reviewStatus || 'pending');
  if (name.length < 3 || !/^[A-Z0-9]{2,8}$/.test(tag) || !platform) return res.status(400).json({ message: 'Clan name, tag, and platform must be valid.' });
  if (!['pending', 'approved', 'rejected', 'paused'].includes(reviewStatus)) return res.status(400).json({ message: 'Choose a valid review status.' });
  try {
    database.prepare('UPDATE clans SET name = ?, tag = ?, about = ?, platform = ?, review_status = ?, admin_note = ? WHERE id = ?').run(name, tag, about, platform, reviewStatus, adminNote, clan.id);
  } catch (error) {
    if (isUniqueViolation(error)) return res.status(409).json({ message: 'That clan tag is already in use.' });
    throw error;
  }
  createUserNotification(clan.ownerEmail, {
    kind: 'clan',
    title: `Clan "${name}" [${tag}] ${reviewStatus}`,
    body: adminNote || `Your clan status was updated to ${reviewStatus}.`,
    link: 'community.html#clans',
    senderName: 'League Admin'
  });
  res.json({ ok: true, message: 'Clan settings and approval status updated.' });
});

app.get('/api/site/seasons', (req, res) => {
  const seasons = getSiteContent('seasons', []);
  const published = (Array.isArray(seasons) ? seasons : []).filter((season) => season && season.published !== false)
    .sort((a, b) => Number(b.year || 0) - Number(a.year || 0) || String(b.archivedAt || '').localeCompare(String(a.archivedAt || '')));
  res.setHeader('Cache-Control', 'public, max-age=30');
  res.json({ ok: true, seasons: published });
});

const statusMediaFromDataUrl = (value) => {
  if (typeof value !== 'string' || value.length > 12 * 1024 * 1024) throw new Error('Choose an image or video up to 8 MB.');
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/i.exec(value.trim());
  if (!match) throw new Error('Use a supported image or video file.');
  const contents = Buffer.from(match[2], 'base64');
  const detected = detectUploadType(contents);
  if (!detected || !['image', 'video'].includes(detected.kind)) throw new Error('The selected file is not a real image or video.');
  if (!contents.length || contents.length > 8 * 1024 * 1024) throw new Error('Status media must be 8 MB or smaller.');
  return { contents, contentType: detected.contentType };
};

app.get('/api/statuses', (req, res) => {
  const users = readUsers();
  const viewer = findSessionUser(req, users);
  const clanMemberEmails = new Set(database.prepare("SELECT DISTINCT cm.user_email FROM clan_members cm JOIN clans c ON c.id = cm.clan_id WHERE c.review_status = 'approved'").all().map((row) => row.user_email.toLowerCase()));
  const following = new Set(viewer ? database.prepare('SELECT following_email FROM player_follows WHERE follower_email = ?').all(viewer.email).map((row) => row.following_email) : []);
  const latestByAuthor = new Map();
  database.prepare('SELECT id, author_email, caption, media_url, media_type, created_at, expires_at FROM player_statuses WHERE expires_at > ? ORDER BY created_at DESC').all(new Date().toISOString()).forEach((status) => {
    if (!latestByAuthor.has(status.author_email.toLowerCase())) latestByAuthor.set(status.author_email.toLowerCase(), status);
  });
  const players = Object.values(users).filter((user) => isPublicRankingPlayer(user) && clanMemberEmails.has(user.email.toLowerCase())).map((user) => {
    const email = user.email.toLowerCase();
    const status = latestByAuthor.get(email);
    return {
      id: user.id, gamerTag: user.gamerTag, firstName: user.firstName || user.name || '', avatarUrl: user.avatar?.url || user.avatar?.file || null,
      isFollowing: following.has(email), hasStatus: Boolean(status), status: status ? { id: status.id, caption: status.caption, mediaUrl: status.media_url, mediaType: status.media_type, createdAt: status.created_at, expiresAt: status.expires_at } : null
    };
  }).sort((a, b) => Number(b.hasStatus) - Number(a.hasStatus) || Number(b.isFollowing) - Number(a.isFollowing) || a.gamerTag.localeCompare(b.gamerTag));
  res.json({ players, signedIn: Boolean(viewer), viewerId: viewer?.id || null });
});

app.post('/api/statuses', async (req, res) => {
  const user = findSessionUser(req, readUsers());
  if (!user) return res.status(401).json({ message: 'Sign in with a verified account to post a status.' });
  const caption = String(req.body?.caption || '').trim().slice(0, 240);
  if (!caption && !req.body?.mediaDataUrl) return res.status(400).json({ message: 'Add a caption or photo/video to your status.' });
  let mediaUrl = null;
  let mediaType = null;
  try {
    if (req.body?.mediaDataUrl) {
      const media = statusMediaFromDataUrl(req.body.mediaDataUrl);
      mediaType = media.contentType;
      const uploaded = await uploadToCloudinary(media.contents, media.contentType, media.contentType.startsWith('video/') ? 'video' : 'image');
      mediaUrl = uploaded.deliveryUrl || uploaded.url;
    }
  } catch (error) { return res.status(400).json({ message: error.message }); }
  const now = new Date();
  const expires = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  database.prepare('INSERT INTO player_statuses (id, author_email, caption, media_url, media_type, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(crypto.randomUUID(), user.email, caption, mediaUrl, mediaType, now.toISOString(), expires.toISOString());
  res.status(201).json({ ok: true, message: 'Your status is live for 24 hours.' });
});

app.post('/api/players/:id/follow', (req, res) => {
  const users = readUsers();
  const viewer = findSessionUser(req, users);
  if (!viewer) return res.status(401).json({ message: 'Sign in with a verified account to follow players.' });
  const target = Object.values(users).find((candidate) => candidate.id === req.params.id && isPublicRankingPlayer(candidate));
  if (!target) return res.status(404).json({ message: 'Player not found.' });
  if (target.email.toLowerCase() === viewer.email.toLowerCase()) return res.status(400).json({ message: 'You cannot follow yourself.' });
  const existing = database.prepare('SELECT 1 FROM player_follows WHERE follower_email = ? AND following_email = ?').get(viewer.email, target.email);
  if (existing) {
    database.prepare('DELETE FROM player_follows WHERE follower_email = ? AND following_email = ?').run(viewer.email, target.email);
    return res.json({ ok: true, following: false });
  }
  database.prepare('INSERT INTO player_follows (follower_email, following_email, created_at) VALUES (?, ?, ?)').run(viewer.email, target.email, new Date().toISOString());
  res.json({ ok: true, following: true });
});

app.get('/api/site/bracket', (req, res) => {
  const tournaments = getSiteContent('tournaments', []);
  const cupPublished = tournaments.some((tournament) => tournament.published !== false && tournament.featuredCup === true);
  res.setHeader('Cache-Control', 'public, max-age=15');
  res.json({ ok: true, bracket: cupPublished ? getSiteContent('bracket', null) : null });
});

app.get('/api/site/live-streams', (req, res) => {
  const users = readUsers();
  const now = Date.now();
  const streams = Object.values(readMatches())
    .filter((match) => {
      if (match.status !== 'accepted' || !match.streamUrl) return false;
      const scheduledTime = Date.parse(match.scheduledAt);
      if (!Number.isFinite(scheduledTime) || scheduledTime < now - 8 * 60 * 60 * 1000) return false;
      try {
        return Boolean(normalizePublicStreamUrl(match.streamUrl));
      } catch {
        return false;
      }
    })
    .sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt))
    .slice(0, 50)
    .map((match) => {
      const { challenger, opponent } = matchParticipants(match, users);
      if (!challenger || !opponent) return null;
      return {
        id: match.id,
        challenger: publicMatchProfile(challenger),
        opponent: publicMatchProfile(opponent),
        scheduledAt: match.scheduledAt,
        timeZone: match.timeZone || 'UTC',
        streamUrl: match.streamUrl
      };
    })
    .filter(Boolean);

  res.setHeader('Cache-Control', 'public, max-age=15');
  res.json({ ok: true, streams });
});

app.get('/api/site/community', (req, res) => {
  const users = readUsers();
  const signedInUser = findSessionUser(req, users);
  const validTypes = ['news', 'discussion', 'looking-friendly', 'looking-ranked'];
  const category = String(req.query.category || 'all');
  const sort = String(req.query.sort || 'latest');
  const tag = String(req.query.tag || '').trim();
  const search = String(req.query.search || '').trim();
  const page = Number(req.query.page || 1);
  if (!['all', ...validTypes].includes(category)) return res.status(400).json({ message: 'Choose a valid community category.' });
  if (!['latest', 'liked'].includes(sort)) return res.status(400).json({ message: 'Choose latest or most liked sorting.' });
  if (tag.length > 24) return res.status(400).json({ message: 'Choose a tag no longer than 24 characters.' });
  if (search.length > 120) return res.status(400).json({ message: 'Search text must be 120 characters or fewer.' });
  if (!Number.isSafeInteger(page) || page < 1 || page > 10000) return res.status(400).json({ message: 'Choose a valid community page.' });
  const where = [];
  const parameters = [];
  if (category !== 'all') {
    where.push('post_type = ?');
    parameters.push(category);
  }
  if (search) {
    where.push('(instr(lower(message), lower(?)) > 0 OR instr(lower(tags), lower(?)) > 0)');
    parameters.push(search, search);
  }
  if (tag) {
    where.push("instr(',' || lower(tags) || ',', ',' || lower(?) || ',') > 0");
    parameters.push(tag);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = database.prepare(`SELECT COUNT(*) AS count FROM community_posts ${whereSql}`).get(...parameters).count;
  const pageSize = 10;
  const offset = (page - 1) * pageSize;
  const orderBy = sort === 'liked'
    ? 'is_pinned DESC, like_count DESC, created_at DESC'
    : 'is_pinned DESC, created_at DESC';
  const posts = database.prepare(`
    SELECT
      community_posts.id,
      community_posts.author_email,
      community_posts.post_type,
      community_posts.message,
      community_posts.image_file,
      community_posts.created_at,
      community_posts.tags,
      community_posts.is_pinned,
      (SELECT COUNT(*) FROM community_post_reactions WHERE post_id = community_posts.id) AS like_count,
      (SELECT COUNT(*) FROM community_post_comments WHERE post_id = community_posts.id) AS comment_count,
      EXISTS (
        SELECT 1 FROM community_post_reactions
        WHERE post_id = community_posts.id AND user_email = ?
      ) AS liked_by_me,
      EXISTS (
        SELECT 1 FROM community_post_reports
        WHERE post_id = community_posts.id AND reporter_email = ?
      ) AS reported_by_me
    FROM community_posts
    ${whereSql}
    ORDER BY ${orderBy}
    LIMIT ? OFFSET ?
  `).all(signedInUser?.email || '', signedInUser?.email || '', ...parameters, pageSize, offset).map((post) => {
    const author = users[post.author_email.toLowerCase()];
    const isMine = Boolean(signedInUser && signedInUser.email.toLowerCase() === post.author_email.toLowerCase());
    const canModerate = Boolean(signedInUser && isCommunityModerator(signedInUser));
    return {
      id: post.id,
      type: post.post_type,
      message: post.message,
      imageUrl: post.image_file ? `/api/site/community/posts/${encodeURIComponent(post.id)}/image` : null,
      tags: post.tags ? post.tags.split(',').filter(Boolean) : [],
      isPinned: Boolean(post.is_pinned),
      likeCount: post.like_count,
      commentCount: post.comment_count,
      likedByMe: Boolean(post.liked_by_me),
      reportedByMe: Boolean(post.reported_by_me),
      author: author ? { id: author.id, gamerTag: author.gamerTag || 'Player', avatarUrl: publicMatchProfile(author).avatarUrl } : { id: null, gamerTag: 'Player', avatarUrl: null },
      createdAt: post.created_at,
      isMine,
      canDelete: Boolean(isMine || canModerate),
      canModerate,
      canReport: Boolean(signedInUser && !isMine && !post.reported_by_me)
    };
  });
  const allMatches = readMatches();
  const clips = database.prepare(`
    SELECT id, match_id, uploader_email, file_name, external_url, created_at
    FROM community_match_clips
    ORDER BY created_at DESC
    LIMIT 100
  `).all().map((clip) => {
    const match = allMatches[clip.match_id];
    if (!isPublicPlayedMatch(match)) return null;
    const { challenger, opponent } = matchParticipants(match, users);
    const uploader = users[clip.uploader_email.toLowerCase()];
    if (!challenger || !opponent || !uploader) return null;
    return {
      id: clip.id,
      type: clip.file_name ? 'upload' : 'link',
      videoUrl: clip.file_name ? `/api/site/community/clips/${encodeURIComponent(clip.id)}/video` : null,
      externalUrl: clip.external_url,
      match: {
        id: match.id,
        challenger: publicMatchProfile(challenger),
        opponent: publicMatchProfile(opponent),
        challengerScore: match.result.challengerScore,
        opponentScore: match.result.opponentScore,
        ranked: Boolean(match.ranked),
        approvedAt: match.result.approvedAt || match.createdAt
      },
      uploader: { id: uploader.id, gamerTag: uploader.gamerTag || 'Player' },
      createdAt: clip.created_at,
      isMine: Boolean(signedInUser && signedInUser.email.toLowerCase() === clip.uploader_email.toLowerCase()),
      canDelete: Boolean(signedInUser && (signedInUser.email.toLowerCase() === clip.uploader_email.toLowerCase() || isCommunityModerator(signedInUser)))
    };
  }).filter(Boolean);
  const availableTags = [...new Set(database.prepare("SELECT tags FROM community_posts WHERE tags <> ''").all()
    .flatMap((entry) => entry.tags.split(',').map((entryTag) => entryTag.trim()).filter(Boolean)))].sort((a, b) => a.localeCompare(b));

  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ ok: true, posts, clips, tags: availableTags, page, pageSize, total, hasMore: offset + posts.length < total });
});

app.get('/api/site/community/posts/:id/image', (req, res) => {
  const post = database.prepare('SELECT image_file, image_content_type FROM community_posts WHERE id = ?').get(req.params.id);
  if (!post?.image_file || !post.image_content_type) return res.sendStatus(404);
  if (/^https?:\/\//i.test(post.image_file)) return res.redirect(302, post.image_file);
  const file = path.join(COMMUNITY_MEDIA_DIR, path.basename(post.image_file));
  if (!fs.existsSync(file)) return res.status(404).json({ message: 'This community image is unavailable.' });
  res.setHeader('Content-Type', post.image_content_type);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=60');
  res.sendFile(file, (error) => {
    if (error && !res.headersSent) {
      console.error('Community image could not be served:', error);
      res.status(404).json({ message: 'This community image is unavailable.' });
    }
  });
});

app.get('/api/site/community/posts/:id/comments', (req, res) => {
  const post = database.prepare('SELECT id FROM community_posts WHERE id = ?').get(req.params.id);
  if (!post) return res.status(404).json({ message: 'Community post not found.' });
  const users = readUsers();
  const currentUser = findSessionUser(req, users);
  const rows = database.prepare(`
    SELECT id, parent_id, author_email, message, created_at, updated_at
    FROM community_post_comments
    WHERE post_id = ?
    ORDER BY created_at ASC, ctid ASC
  `).all(post.id);
  const comments = new Map(rows.map((entry) => {
    const author = users[entry.author_email.toLowerCase()];
    const isMine = Boolean(currentUser && currentUser.email.toLowerCase() === entry.author_email.toLowerCase());
    return [entry.id, {
      id: entry.id,
      parentId: entry.parent_id,
      message: entry.message,
      createdAt: entry.created_at,
      updatedAt: entry.updated_at,
      author: { gamerTag: author?.gamerTag || 'Player' },
      isMine,
      canEdit: isMine,
      canDelete: Boolean(isMine || (currentUser && isCommunityModerator(currentUser))),
      replies: []
    }];
  }));
  const roots = [];
  for (const comment of comments.values()) {
    const parent = comment.parentId && comments.get(comment.parentId);
    if (parent) parent.replies.push(comment);
    else roots.push(comment);
  }
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ comments: roots });
});

app.get('/api/site/community/clips/:id/video', (req, res) => {
  const clip = database.prepare('SELECT match_id, file_name, content_type FROM community_match_clips WHERE id = ?').get(req.params.id);
  if (!clip?.file_name || !clip.content_type || !isPublicPlayedMatch(readMatches()[clip.match_id])) return res.sendStatus(404);
  if (/^https?:\/\//i.test(clip.file_name)) return res.redirect(302, clip.file_name);
  const file = path.join(COMMUNITY_MEDIA_DIR, path.basename(clip.file_name));
  if (!fs.existsSync(file)) return res.status(404).json({ message: 'This match clip is unavailable.' });
  res.setHeader('Content-Type', clip.content_type);
  res.setHeader('Content-Disposition', 'inline; filename="approved-match-clip"');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=60');
  res.sendFile(file, (error) => {
    if (error && !res.headersSent) {
      console.error('Community match clip could not be served:', error);
      res.status(404).json({ message: 'This match clip is unavailable.' });
    }
  });
});

app.post('/api/community/posts', communityPostRateLimit, async (req, res) => {
  const user = findSessionUser(req, readUsers());
  if (!user) return res.status(401).json({ authenticated: false, message: 'Sign in with a verified account to post in the Community.' });
  const postType = req.body?.type;
  const validTypes = ['news', 'discussion', 'looking-friendly', 'looking-ranked'];
  if (!validTypes.includes(postType)) return res.status(400).json({ message: 'Choose news, discussion, friendly match, or ranked match.' });
  if (typeof req.body?.message !== 'string') return res.status(400).json({ message: 'Write a message for your community post.' });
  const message = req.body.message.trim();
  if (!message || message.length > 1200) return res.status(400).json({ message: 'Community posts must contain 1 to 1,200 characters.' });
  if (typeof (req.body?.tags ?? '') !== 'string' || (req.body.tags || '').length > 150) {
    return res.status(400).json({ message: 'Post tags must be 150 characters or fewer.' });
  }
  const tags = (req.body.tags || '').split(',').map((tag) => tag.trim().replace(/^#+/, '')).filter(Boolean);
  const uniqueTags = [...new Map(tags.map((tag) => [tag.toLowerCase(), tag])).values()];
  if (uniqueTags.length > 5 || uniqueTags.some((tag) => tag.length > 24)) {
    return res.status(400).json({ message: 'Add up to five tags, each no longer than 24 characters.' });
  }

  let image = null;
  if (req.body.imageDataUrl) {
    try {
      image = await saveCommunityImage(req.body.imageDataUrl);
    } catch (error) {
      return res.status(400).json({ message: error.message });
    }
  }
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  try {
    database.prepare(`
      INSERT INTO community_posts (id, author_email, post_type, message, image_file, image_content_type, created_at, tags)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, user.email, postType, message, image?.file || null, image?.contentType || null, createdAt, uniqueTags.join(','));
  } catch (error) {
    if (image) removeCommunityMedia(image.file);
    console.error('Community post could not be saved:', error);
    return res.status(500).json({ message: 'Your community post could not be saved. Try again later.' });
  }
  res.status(201).json({ ok: true, id, message: 'Your post is now visible in the Community.' });
});

app.post('/api/community/posts/:id/reactions', communityInteractionRateLimit, (req, res) => {
  const user = findSessionUser(req, readUsers());
  if (!user) return res.status(401).json({ authenticated: false, message: 'Sign in to react to community posts.' });
  const post = database.prepare('SELECT id FROM community_posts WHERE id = ?').get(req.params.id);
  if (!post) return res.status(404).json({ message: 'Community post not found.' });
  const toggleReaction = database.transaction(() => {
    const existing = database.prepare('SELECT 1 FROM community_post_reactions WHERE post_id = ? AND user_email = ?').get(post.id, user.email);
    if (existing) {
      database.prepare('DELETE FROM community_post_reactions WHERE post_id = ? AND user_email = ?').run(post.id, user.email);
    } else {
      database.prepare('INSERT INTO community_post_reactions (post_id, user_email, created_at) VALUES (?, ?, ?)').run(post.id, user.email, new Date().toISOString());
    }
    return {
      liked: !existing,
      count: database.prepare('SELECT COUNT(*) AS count FROM community_post_reactions WHERE post_id = ?').get(post.id).count
    };
  });
  try {
    res.json({ ok: true, ...toggleReaction() });
  } catch (error) {
    console.error(`Community reaction could not be updated for post ${post.id}:`, error);
    res.status(500).json({ message: 'Your reaction could not be updated. Try again later.' });
  }
});

app.post('/api/community/posts/:id/comments', communityInteractionRateLimit, (req, res) => {
  const user = findSessionUser(req, readUsers());
  if (!user) return res.status(401).json({ authenticated: false, message: 'Sign in to comment on community posts.' });
  const post = database.prepare('SELECT id FROM community_posts WHERE id = ?').get(req.params.id);
  if (!post) return res.status(404).json({ message: 'Community post not found.' });
  if (typeof req.body?.message !== 'string') return res.status(400).json({ message: 'Write a comment before posting.' });
  const message = req.body.message.trim();
  if (!message || message.length > 500) return res.status(400).json({ message: 'Comments must contain 1 to 500 characters.' });
  let parentId = null;
  if (req.body.parentId !== undefined && req.body.parentId !== null && req.body.parentId !== '') {
    const parent = database.prepare('SELECT id, parent_id FROM community_post_comments WHERE id = ? AND post_id = ?').get(String(req.body.parentId), post.id);
    if (!parent || parent.parent_id) return res.status(400).json({ message: 'Replies must be attached to a comment on this post.' });
    parentId = parent.id;
  }
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  try {
    database.prepare(`
      INSERT INTO community_post_comments (id, post_id, parent_id, author_email, message, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, post.id, parentId, user.email, message, createdAt);
  } catch (error) {
    console.error('Community comment could not be saved:', error);
    return res.status(500).json({ message: 'Your comment could not be saved. Try again later.' });
  }
  const author = user.gamerTag || 'Player';
  res.status(201).json({
    comment: {
      id, parentId, message, createdAt, updatedAt: null, author: { gamerTag: author },
      isMine: true, canEdit: true, canDelete: true, replies: []
    },
    message: 'Comment posted.'
  });
});

app.patch('/api/community/comments/:id', communityInteractionRateLimit, (req, res) => {
  const user = findSessionUser(req, readUsers());
  if (!user) return res.status(401).json({ authenticated: false, message: 'Sign in to edit your comment.' });
  const comment = database.prepare('SELECT id, author_email FROM community_post_comments WHERE id = ?').get(req.params.id);
  if (!comment) return res.status(404).json({ message: 'Comment not found.' });
  if (comment.author_email.toLowerCase() !== user.email.toLowerCase()) return res.status(403).json({ message: 'You can only edit your own comments.' });
  if (typeof req.body?.message !== 'string') return res.status(400).json({ message: 'Write a comment before saving.' });
  const message = req.body.message.trim();
  if (!message || message.length > 500) return res.status(400).json({ message: 'Comments must contain 1 to 500 characters.' });
  const updatedAt = new Date().toISOString();
  try {
    database.prepare('UPDATE community_post_comments SET message = ?, updated_at = ? WHERE id = ?').run(message, updatedAt, comment.id);
  } catch (error) {
    console.error(`Community comment could not be updated: ${comment.id}`, error);
    return res.status(500).json({ message: 'Your comment could not be updated. Try again later.' });
  }
  res.json({ ok: true, message, updatedAt });
});

app.delete('/api/community/comments/:id', communityInteractionRateLimit, (req, res) => {
  const user = findSessionUser(req, readUsers());
  if (!user) return res.status(401).json({ authenticated: false, message: 'Sign in to remove a comment.' });
  const comment = database.prepare('SELECT id, author_email FROM community_post_comments WHERE id = ?').get(req.params.id);
  if (!comment) return res.status(404).json({ message: 'Comment not found.' });
  if (comment.author_email.toLowerCase() !== user.email.toLowerCase() && !isCommunityModerator(user)) {
    return res.status(403).json({ message: 'You can only remove your own comments.' });
  }
  try {
    database.prepare('DELETE FROM community_post_comments WHERE id = ?').run(comment.id);
  } catch (error) {
    console.error(`Community comment could not be removed: ${comment.id}`, error);
    return res.status(500).json({ message: 'The comment could not be removed. Try again later.' });
  }
  res.json({ ok: true, message: 'Comment removed.' });
});

app.post('/api/community/posts/:id/report', communityReportRateLimit, (req, res) => {
  const user = findSessionUser(req, readUsers());
  if (!user) return res.status(401).json({ authenticated: false, message: 'Sign in to report a community post.' });
  const post = database.prepare('SELECT id, author_email FROM community_posts WHERE id = ?').get(req.params.id);
  if (!post) return res.status(404).json({ message: 'Community post not found.' });
  if (post.author_email.toLowerCase() === user.email.toLowerCase()) return res.status(400).json({ message: 'You cannot report your own post.' });
  const reason = String(req.body?.reason || '');
  if (!['spam', 'harassment', 'off-topic', 'other'].includes(reason)) return res.status(400).json({ message: 'Choose a valid reason for reporting this post.' });
  try {
    database.prepare(`
      INSERT INTO community_post_reports (id, post_id, reporter_email, reason, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(crypto.randomUUID(), post.id, user.email, reason, new Date().toISOString());
  } catch (error) {
    if (isUniqueViolation(error)) return res.status(409).json({ message: 'You have already reported this post.' });
    console.error('Community post report could not be saved:', error);
    return res.status(500).json({ message: 'Your report could not be saved. Try again later.' });
  }
  res.status(201).json({ ok: true, message: 'Report sent to the community moderators.' });
});

app.get('/api/admin/community/reports', requireAdmin, (req, res) => {
  const users = readUsers();
  const reports = database.prepare(`
    SELECT community_post_reports.id, community_post_reports.post_id, community_post_reports.reporter_email,
      community_post_reports.reason, community_post_reports.created_at, community_posts.author_email,
      community_posts.message
    FROM community_post_reports
    JOIN community_posts ON community_posts.id = community_post_reports.post_id
    WHERE community_post_reports.status = 'open'
    ORDER BY community_post_reports.created_at DESC
    LIMIT 100
  `).all().map((report) => ({
    id: report.id,
    postId: report.post_id,
    reason: report.reason,
    createdAt: report.created_at,
    message: report.message,
    reporter: users[report.reporter_email.toLowerCase()]?.gamerTag || 'Player',
    author: users[report.author_email.toLowerCase()]?.gamerTag || 'Player'
  }));
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ reports });
});

app.patch('/api/admin/community/reports/:id', requireAdmin, (req, res) => {
  if (req.body?.status !== 'reviewed') return res.status(400).json({ message: 'Mark this report as reviewed to continue.' });
  let result;
  try {
    result = database.prepare("UPDATE community_post_reports SET status = 'reviewed' WHERE id = ? AND status = 'open'").run(req.params.id);
  } catch (error) {
    console.error(`Community report could not be updated: ${req.params.id}`, error);
    return res.status(500).json({ message: 'The report could not be updated. Try again later.' });
  }
  if (!result.changes) return res.status(404).json({ message: 'Open community report not found.' });
  res.json({ ok: true, message: 'Report marked as reviewed.' });
});

app.patch('/api/community/posts/:id/pin', communityInteractionRateLimit, (req, res) => {
  const user = findSessionUser(req, readUsers());
  if (!user) return res.status(401).json({ authenticated: false, message: 'Sign in as a moderator to pin posts.' });
  if (!isCommunityModerator(user)) return res.status(403).json({ message: 'Only community moderators can pin posts.' });
  const pinned = req.body?.pinned;
  if (typeof pinned !== 'boolean') return res.status(400).json({ message: 'Choose whether to pin or unpin this post.' });
  let result;
  try {
    result = database.prepare('UPDATE community_posts SET is_pinned = ? WHERE id = ?').run(pinned ? 1 : 0, req.params.id);
  } catch (error) {
    console.error(`Community post pin could not be updated: ${req.params.id}`, error);
    return res.status(500).json({ message: 'The post could not be pinned. Try again later.' });
  }
  if (!result.changes) return res.status(404).json({ message: 'Community post not found.' });
  res.json({ ok: true, pinned, message: pinned ? 'Post pinned.' : 'Post unpinned.' });
});

app.delete('/api/community/posts/:id', (req, res) => {
  const user = findSessionUser(req, readUsers());
  if (!user) return res.status(401).json({ authenticated: false, message: 'Sign in to manage your community post.' });
  const post = database.prepare('SELECT id, author_email, image_file FROM community_posts WHERE id = ?').get(req.params.id);
  if (!post) return res.status(404).json({ message: 'Community post not found.' });
  if (post.author_email.toLowerCase() !== user.email.toLowerCase() && !isCommunityModerator(user)) {
    return res.status(403).json({ message: 'You can only remove your own community post.' });
  }
  try {
    removeCommunityMedia(post.image_file);
    database.prepare('DELETE FROM community_posts WHERE id = ?').run(post.id);
  } catch (error) {
    console.error('Community post could not be removed:', error);
    return res.status(500).json({ message: 'Your community post could not be removed. Try again later.' });
  }
  res.json({ ok: true, message: 'Community post removed.' });
});

app.get('/api/site/community/chat', (req, res) => {
  const users = readUsers();
  const currentUser = findSessionUser(req, users);
  const messages = database.prepare(`
    SELECT id, sender_email, message, created_at
    FROM community_chat_messages
    ORDER BY created_at DESC
    LIMIT 100
  `).all().reverse().map((entry) => {
    const sender = users[entry.sender_email.toLowerCase()];
    return {
      id: entry.id,
      message: entry.message,
      sender: sender ? { id: sender.id, gamerTag: sender.gamerTag || 'Player' } : { id: null, gamerTag: 'Player' },
      createdAt: entry.created_at,
      isMine: Boolean(currentUser && currentUser.email.toLowerCase() === entry.sender_email.toLowerCase()),
      canDelete: Boolean(currentUser && (currentUser.email.toLowerCase() === entry.sender_email.toLowerCase() || isCommunityModerator(currentUser)))
    };
  });
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ ok: true, messages });
});

app.post('/api/community/chat', communityChatRateLimit, (req, res) => {
  const user = findSessionUser(req, readUsers());
  if (!user) return res.status(401).json({ authenticated: false, message: 'Sign in with a verified account to join the chat.' });
  if (typeof req.body?.message !== 'string') return res.status(400).json({ message: 'Write a chat message first.' });
  const message = req.body.message.trim();
  if (!message || message.length > 500) return res.status(400).json({ message: 'Chat messages must contain 1 to 500 characters.' });
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  try {
    database.prepare('INSERT INTO community_chat_messages (id, sender_email, message, created_at) VALUES (?, ?, ?, ?)').run(id, user.email, message, createdAt);
    database.prepare(`
      DELETE FROM community_chat_messages
      WHERE id NOT IN (SELECT id FROM community_chat_messages ORDER BY created_at DESC LIMIT 1000)
    `).run();
  } catch (error) {
    console.error('Community chat message could not be saved:', error);
    return res.status(500).json({ message: 'Your message could not be posted. Try again later.' });
  }
  res.status(201).json({ ok: true, id, message: 'Message posted.' });
});

app.delete('/api/community/chat/:id', (req, res) => {
  const user = findSessionUser(req, readUsers());
  if (!user) return res.status(401).json({ authenticated: false, message: 'Sign in to manage your chat message.' });
  const entry = database.prepare('SELECT id, sender_email FROM community_chat_messages WHERE id = ?').get(req.params.id);
  if (!entry) return res.status(404).json({ message: 'Chat message not found.' });
  if (entry.sender_email.toLowerCase() !== user.email.toLowerCase() && !isCommunityModerator(user)) {
    return res.status(403).json({ message: 'You can only remove your own chat message.' });
  }
  try {
    database.prepare('DELETE FROM community_chat_messages WHERE id = ?').run(entry.id);
  } catch (error) {
    console.error('Community chat message could not be removed:', error);
    return res.status(500).json({ message: 'The chat message could not be removed. Try again later.' });
  }
  res.json({ ok: true, message: 'Chat message removed.' });
});

app.delete('/api/community/clips/:id', (req, res) => {
  const user = findSessionUser(req, readUsers());
  if (!user) return res.status(401).json({ authenticated: false, message: 'Sign in to manage your match clip.' });
  const clip = database.prepare('SELECT id, uploader_email, file_name FROM community_match_clips WHERE id = ?').get(req.params.id);
  if (!clip) return res.status(404).json({ message: 'Match clip not found.' });
  if (clip.uploader_email.toLowerCase() !== user.email.toLowerCase() && !isCommunityModerator(user)) {
    return res.status(403).json({ message: 'You can only remove your own match clip.' });
  }
  try {
    removeCommunityMedia(clip.file_name);
    database.prepare('DELETE FROM community_match_clips WHERE id = ?').run(clip.id);
  } catch (error) {
    console.error('Community match clip could not be removed:', error);
    return res.status(500).json({ message: 'Your match clip could not be removed. Try again later.' });
  }
  res.json({ ok: true, message: 'Match clip removed.' });
});

// --- TOURNAMENTS LIVE MANAGEMENT & PLAYER REGISTRATION ---

// Admin: Create tournament
app.post('/api/admin/tournaments', requireAdmin, (req, res) => {
  const tournaments = getSiteContent('tournaments', []);
  const { title, kicker, badge, format, slots, status, dates, startsAt, desc, registrationOpen, checkInOpen, prizePool, prizeDetails, eventType, platform, rules, minXP, maxXP, entryLink, featuredCup, published } = req.body || {};
  const isFeaturedCup = featuredCup === true;
  if (published !== undefined && typeof published !== 'boolean') return res.status(400).json({ message: 'Tournament visibility must be set to published or draft.' });
  if (!title || !format) return res.status(400).json({ message: 'Title and format are required.' });
  if (startsAt && !Number.isFinite(Date.parse(startsAt))) return res.status(400).json({ message: 'Choose a valid event start date and time.' });
  const cleanTitle = isFeaturedCup ? 'Tim League Cup 2026' : String(title).trim().slice(0, 80);
  const cleanFormat = String(format).trim().slice(0, 100);
  const tournamentStatus = ['Registration Open', 'Coming Soon', 'In Progress', 'Completed', 'Cancelled'].includes(status) ? status : 'Coming Soon';
  const cleanMinXP = minXP === null || minXP === '' || minXP === undefined ? null : Number(minXP);
  const cleanMaxXP = maxXP === null || maxXP === '' || maxXP === undefined ? null : Number(maxXP);
  if (!cleanTitle || !cleanFormat) return res.status(400).json({ message: 'Tournament title and format cannot be blank.' });
  if ((cleanMinXP !== null && (!Number.isSafeInteger(cleanMinXP) || cleanMinXP < 0 || cleanMinXP > 3000)) ||
      (cleanMaxXP !== null && (!Number.isSafeInteger(cleanMaxXP) || cleanMaxXP < 0 || cleanMaxXP > 3000)) ||
      (cleanMinXP !== null && cleanMaxXP !== null && cleanMinXP > cleanMaxXP)) {
    return res.status(400).json({ message: 'Enter valid XP limits from 0 to 3,000, with minimum no greater than maximum.' });
  }
  if (isFeaturedCup && tournaments.some((event) => event.featuredCup)) {
    return res.status(409).json({ message: 'Only one tournament can be featured as the League Cup. Edit the existing League Cup event instead.' });
  }
  const newT = {
    id: `tourn-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
    title: cleanTitle,
    kicker: String(kicker || '').trim().slice(0, 80),
    badge: String(badge || 'EVENT').trim().toUpperCase().slice(0, 20),
    format: cleanFormat,
    slots: String(slots || 'TBC').trim(),
    status: tournamentStatus === 'Registration Open' && registrationOpen !== true ? 'Coming Soon' : tournamentStatus,
    published: published !== false,
    eventType: String(eventType || '').trim().slice(0, 50),
    platform: String(platform || '').trim().slice(0, 80),
    dates: String(dates || 'TBC').trim().slice(0, 100),
    startsAt: startsAt && Number.isFinite(Date.parse(startsAt)) ? new Date(startsAt).toISOString() : null,
    desc: String(desc || '').trim().slice(0, 500),
    rules: String(rules || '').trim().slice(0, 3000),
    registrationOpen: tournamentStatus === 'Registration Open' && registrationOpen === true,
    checkInOpen: checkInOpen === true,
    featuredCup: isFeaturedCup,
    prizePool: String(prizePool || '').trim().slice(0, 100),
    prizeDetails: String(prizeDetails || '').trim().slice(0, 1000),
    minXP: cleanMinXP,
    maxXP: cleanMaxXP,
    entryLink: String(entryLink || '').trim().slice(0, 200),
    createdAt: new Date().toISOString()
  };
  tournaments.push(newT);
  setSiteContent('tournaments', tournaments);
  recordAdminActivity(req, 'created', 'tournament', newT.id, `Created ${newT.title} · ${newT.published ? 'published' : 'draft'}`);
  res.status(201).json({ ok: true, tournament: newT, message: `Tournament "${newT.title}" created successfully.` });
});

// Admin: Edit tournament
app.put('/api/admin/tournaments/:id', requireAdmin, (req, res) => {
  const tournaments = getSiteContent('tournaments', []);
  const idx = tournaments.findIndex(t => t.id === req.params.id);
  if (idx === -1) return res.status(404).json({ message: 'Tournament not found.' });
  const { title, kicker, badge, format, slots, status, dates, startsAt, desc, registrationOpen, checkInOpen, prizePool, prizeDetails, eventType, platform, rules, minXP, maxXP, entryLink, featuredCup, published } = req.body || {};
  const t = tournaments[idx];
  if (published !== undefined && typeof published !== 'boolean') return res.status(400).json({ message: 'Tournament visibility must be set to published or draft.' });
  const isFeaturedCup = featuredCup === undefined ? Boolean(t.featuredCup) : featuredCup === true;
  const cleanMinXP = minXP === undefined ? t.minXP ?? t.minElo ?? null : minXP === null || minXP === '' ? null : Number(minXP);
  const cleanMaxXP = maxXP === undefined ? t.maxXP ?? t.maxElo ?? null : maxXP === null || maxXP === '' ? null : Number(maxXP);
  if ((cleanMinXP !== null && (!Number.isSafeInteger(cleanMinXP) || cleanMinXP < 0 || cleanMinXP > 3000)) ||
      (cleanMaxXP !== null && (!Number.isSafeInteger(cleanMaxXP) || cleanMaxXP < 0 || cleanMaxXP > 3000)) ||
      (cleanMinXP !== null && cleanMaxXP !== null && cleanMinXP > cleanMaxXP)) {
    return res.status(400).json({ message: 'Enter valid XP limits from 0 to 3,000, with minimum no greater than maximum.' });
  }
  if (isFeaturedCup && tournaments.some((event) => event.id !== t.id && event.featuredCup)) {
    return res.status(409).json({ message: 'Only one tournament can be featured as the League Cup. Remove the current League Cup designation first.' });
  }
  if (isFeaturedCup) t.title = 'Tim League Cup 2026';
  else if (title) t.title = String(title).trim().slice(0, 80);
  if (kicker !== undefined) t.kicker = String(kicker).trim().slice(0, 80);
  if (badge !== undefined) t.badge = String(badge).trim().toUpperCase().slice(0, 20);
  if (format) t.format = String(format).trim().slice(0, 100);
  if (slots !== undefined) t.slots = String(slots).trim();
  if (status && ['Registration Open', 'Coming Soon', 'In Progress', 'Completed', 'Cancelled'].includes(status)) t.status = status;
  if (dates !== undefined) t.dates = String(dates).trim().slice(0, 100);
  if (startsAt !== undefined) {
    if (startsAt && !Number.isFinite(Date.parse(startsAt))) return res.status(400).json({ message: 'Choose a valid event start date and time.' });
    t.startsAt = startsAt ? new Date(startsAt).toISOString() : null;
  }
  if (desc !== undefined) t.desc = String(desc).trim().slice(0, 500);
  if (registrationOpen !== undefined) t.registrationOpen = Boolean(registrationOpen);
  if (checkInOpen !== undefined) t.checkInOpen = Boolean(checkInOpen);
  if (featuredCup !== undefined) t.featuredCup = isFeaturedCup;
  if (published !== undefined) t.published = published;
  if (eventType !== undefined) t.eventType = String(eventType).trim().slice(0, 50);
  if (platform !== undefined) t.platform = String(platform).trim().slice(0, 80);
  if (prizePool !== undefined) t.prizePool = String(prizePool).trim().slice(0, 100);
  if (prizeDetails !== undefined) t.prizeDetails = String(prizeDetails).trim().slice(0, 1000);
  if (rules !== undefined) t.rules = String(rules).trim().slice(0, 3000);
  t.minXP = cleanMinXP;
  t.maxXP = cleanMaxXP;
  if (entryLink !== undefined) t.entryLink = String(entryLink).trim().slice(0, 200);
  if (t.status !== 'Registration Open' || !t.registrationOpen) {
    t.status = t.status === 'Registration Open' ? 'Coming Soon' : t.status;
    t.registrationOpen = false;
  }
  t.updatedAt = new Date().toISOString();
  setSiteContent('tournaments', tournaments);
  recordAdminActivity(req, 'updated', 'tournament', t.id, `Updated ${t.title} · ${t.published ? 'published' : 'draft'}`);
  res.json({ ok: true, tournament: t, message: `Tournament "${t.title}" updated live.` });
});

// Admin: Delete tournament
app.delete('/api/admin/tournaments/:id', requireAdmin, (req, res) => {
  const tournaments = getSiteContent('tournaments', []);
  const idx = tournaments.findIndex(t => t.id === req.params.id);
  if (idx === -1) return res.status(404).json({ message: 'Tournament not found.' });
  const removed = tournaments.splice(idx, 1)[0];
  setSiteContent('tournaments', tournaments);
  recordAdminActivity(req, 'deleted', 'tournament', removed.id, `Deleted ${removed.title}`);
  res.json({ ok: true, message: `Tournament "${removed.title}" deleted.` });
});

// Admin: Get registration totals for all tournament cards.
app.get('/api/admin/tournaments/interests', requireAdmin, (req, res) => {
  const tournaments = getSiteContent('tournaments', []);
  const users = Object.values(readUsers());
  const interestCounts = Object.fromEntries(tournaments.map((tournament) => [
    tournament.id,
    users.filter((user) => user.verified && user.tournamentInterests?.[tournament.id]).length
  ]));
  res.json({ ok: true, interestCounts });
});

// User: Register or toggle interest in a tournament
app.post('/api/tournaments/:id/register-interest', (req, res) => {
  const users = readUsers();
  const user = findSessionUser(req, users);
  if (!user) return res.status(401).json({ message: 'Please sign in to register for this tournament.' });
  const tournId = req.params.id;
  const tournaments = getSiteContent('tournaments', []);
  const tourn = tournaments.find(t => t.id === tournId);
  if (!tourn) return res.status(404).json({ message: 'Tournament not found.' });

  user.tournamentInterests = user.tournamentInterests || {};
  if (user.tournamentInterests[tournId]) {
    delete user.tournamentInterests[tournId];
    writeUsers(users);
    return res.json({ ok: true, registered: false, message: `Registration withdrawn from ${tourn.title}.` });
  }
  if (tourn.published === false) {
    return res.status(409).json({ message: 'This tournament is not published yet.' });
  }
  if (!tourn.registrationOpen || tourn.status !== 'Registration Open') {
    return res.status(409).json({ message: 'Registration for this tournament is closed.' });
  }
  const rating = Number(user.rating) || 1000;
  const minimumXP = tourn.minXP ?? tourn.minElo;
  const maximumXP = tourn.maxXP ?? tourn.maxElo;
  if (Number.isFinite(minimumXP) && rating < minimumXP) {
    return res.status(403).json({ message: `This tournament requires at least ${minimumXP} XP.` });
  }
  if (Number.isFinite(maximumXP) && rating > maximumXP) {
    return res.status(403).json({ message: `This tournament is limited to ${maximumXP} XP.` });
  }
  const slotLimit = Number.parseInt(String(tourn.slots || ''), 10);
  const registeredCount = Object.values(users).filter((candidate) => candidate.verified && candidate.tournamentInterests?.[tournId]).length;
  if (Number.isSafeInteger(slotLimit) && slotLimit > 0 && registeredCount >= slotLimit) {
    return res.status(409).json({ message: 'All tournament places have been filled.' });
  }
  user.tournamentInterests[tournId] = { registeredAt: new Date().toISOString(), tournamentTitle: tourn.title };
  writeUsers(users);
  res.json({ ok: true, registered: true, message: `Registration confirmed for ${tourn.title}.` });
});

app.post('/api/tournaments/:id/check-in', (req, res) => {
  const users = readUsers();
  const user = findSessionUser(req, users);
  if (!user) return res.status(401).json({ message: 'Sign in to check in to this tournament.' });
  const tournaments = getSiteContent('tournaments', []);
  const tournament = tournaments.find((event) => event.id === req.params.id && event.published !== false);
  if (!tournament) return res.status(404).json({ message: 'Tournament not found.' });
  let entry = user.tournamentInterests?.[tournament.id];
  if (!entry) return res.status(409).json({ message: 'Register for this tournament before checking in.' });
  if (typeof entry !== 'object') {
    entry = { registeredAt: null, tournamentTitle: tournament.title };
    user.tournamentInterests[tournament.id] = entry;
  }
  if (!tournament.checkInOpen) return res.status(409).json({ message: 'Check-in has not opened for this tournament yet.' });
  if (entry.checkedInAt) return res.json({ ok: true, checkedIn: true, checkedInAt: entry.checkedInAt, message: 'You are already checked in.' });
  entry.checkedInAt = new Date().toISOString();
  writeUsers(users);
  res.json({ ok: true, checkedIn: true, checkedInAt: entry.checkedInAt, message: `Check-in confirmed for ${tournament.title}.` });
});

// User: Get my tournament interests
app.get('/api/me/tournaments', (req, res) => {
  const users = readUsers();
  const user = findSessionUser(req, users);
  if (!user) return res.status(401).json({ authenticated: false });
  const interests = user.tournamentInterests || {};
  const tournaments = getSiteContent('tournaments', []);
  const myTournaments = tournaments
    .filter(t => t.published !== false && interests[t.id])
    .map(t => ({ ...t, registeredAt: interests[t.id].registeredAt, checkedInAt: interests[t.id].checkedInAt || null }));
  res.json({ ok: true, timeZone: user.timeZone || null, tournaments: myTournaments, interestIds: myTournaments.map((tournament) => tournament.id) });
});

// Public: Get single tournament with public participants
app.get('/api/site/tournaments/:id', (req, res) => {
  const tournaments = getSiteContent('tournaments', []);
  const tourn = tournaments.find(t => t.id === req.params.id && t.published !== false);
  if (!tourn) return res.status(404).json({ message: 'Tournament not found.' });

  const users = readUsers();
  const participants = [];
  for (const u of Object.values(users)) {
    if (u.verified && u.tournamentInterests && u.tournamentInterests[tourn.id]) {
      participants.push({
        gamerTag: u.gamerTag || u.gamerName || 'Player',
        avatarUrl: publicMatchProfile(u).avatarUrl,
        rating: u.rating || 1000,
        registeredAt: u.tournamentInterests[tourn.id].registeredAt || null,
        checkedIn: Boolean(u.tournamentInterests[tourn.id].checkedInAt)
      });
    }
  }
  participants.sort((a, b) => (b.rating || 1000) - (a.rating || 1000));

  const entryCount = participants.length;

  res.json({
    ok: true,
    tournament: tourn,
    participants,
    totalParticipants: entryCount
  });
});

// Admin: Get detailed tournament participants including email and status
app.get('/api/admin/tournaments/:id/participants', requireAdmin, (req, res) => {
  const tournaments = getSiteContent('tournaments', []);
  const tourn = tournaments.find(t => t.id === req.params.id);
  if (!tourn) return res.status(404).json({ message: 'Tournament not found.' });

  const users = readUsers();
  const list = [];
  let assignedIds = false;
  for (const u of Object.values(users)) {
    if (u.verified && u.tournamentInterests && u.tournamentInterests[tourn.id]) {
      if (!u.id) {
        u.id = crypto.randomUUID();
        assignedIds = true;
      }
      list.push({
        id: u.id,
        gamerTag: u.gamerTag || u.gamerName,
        name: u.firstName || u.name,
        rating: u.rating || 1000,
        wins: u.wins || 0,
        draws: u.draws || 0,
        losses: u.losses || 0,
        registeredAt: u.tournamentInterests[tourn.id].registeredAt || null,
        checkedInAt: u.tournamentInterests[tourn.id].checkedInAt || null
      });
    }
  }
  if (assignedIds) writeUsers(users);
  list.sort((a, b) => (b.rating || 1000) - (a.rating || 1000));
  res.json({ ok: true, tournament: tourn, participants: list });
});

// Admin: Remove player from tournament
app.delete('/api/admin/tournaments/:id/participants/:userId', requireAdmin, (req, res) => {
  const users = readUsers();
  const entry = findUserEntry(users, req.params.userId);
  if (!entry) return res.status(404).json({ message: 'Player is not registered for this tournament.' });
  const [, user] = entry;
  if (!user || !user.tournamentInterests || !user.tournamentInterests[req.params.id]) {
    return res.status(404).json({ message: 'Player is not registered for this tournament.' });
  }
  delete user.tournamentInterests[req.params.id];
  writeUsers(users);
  res.json({ ok: true, message: `Removed ${user.gamerTag || 'player'} from tournament.` });
});

const sendMatchReminders = async () => {
  if (!mailer) return;
  const matches = readMatches();
  const users = readUsers();
  const now = Date.now();
  let changed = false;
  for (const match of Object.values(matches)) {
    if (match.status !== 'accepted') continue;
    const scheduledTime = Date.parse(match.scheduledAt);
    if (now < scheduledTime - match.reminderMinutes * 60 * 1000 || now >= scheduledTime) continue;
    const [challenger, opponent] = [users[match.challengerEmail], users[match.opponentEmail]];
    if (!challenger || !opponent) continue;
    match.reminderSentTo ||= {};
    for (const [recipient, other] of [[challenger, opponent], [opponent, challenger]]) {
      if (match.reminderEnabledByEmail?.[recipient.email] === false) continue;
      if (match.reminderSentTo[recipient.email]) continue;
      const token = createToken();
      try {
        await sendEmail({
          to: recipient.email,
          subject: `Match reminder: ${other.gamerTag} vs ${recipient.gamerTag}`,
          html: emailLayout('Your match is coming up', `Your ${match.ranked ? 'ranked' : 'friendly'} match with ${other.gamerTag} is scheduled for ${formatMatchTime(scheduledTime, match.timeZone)} (${match.timeZone || 'UTC'}). Open your private link to review the details.`, privateMatchUrl(match.id, token), 'Open private match link', recipient.firstName, 'This private link expires in 180 days. Do not forward it; it grants access to this match only.')
        });
        match.accessTokens ||= {};
        match.accessTokens[recipient.email] = { tokenHash: hashToken(token), expiresAt: Date.now() + 180 * 24 * 60 * 60 * 1000 };
        match.reminderSentTo[recipient.email] = true;
        changed = true;
      } catch (error) {
        console.error(`Match reminder email failed for match ${match.id}:`, error);
      }
    }
  }
  if (changed) writeMatches(matches);
};

const reminderTimer = setInterval(() => {
  sendMatchReminders().catch((error) => console.error('Match reminder check failed:', error));
}, 60 * 1000);
reminderTimer.unref();

app.listen(PORT, () => {
  console.log(`Tim eFootball League running at ${BASE_URL}`);
  console.log(mailer ? 'Email delivery: SMTP enabled' : 'Email delivery: disabled (configure SMTP settings in .env)');
});

