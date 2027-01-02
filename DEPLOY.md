# Neon and Render deployment

The application uses Neon Postgres for persistent data. Profile photos, match evidence, community images, and uploaded clips are stored in Cloudinary. Only their URLs are saved in Neon.

## Create Neon

1. Create a Neon project at https://neon.tech.
2. Copy the connection string from the Connect dialog and keep `sslmode=require`.

## Back up before migration

Copy the repository `data` directory, including `efootball.sqlite`, `users.json`, `challenges.json`, and media folders. Set `MIGRATION_BACKUP_PATH` to that backup directory. The migration refuses to run without this check.

## Render variables

Add these in Render Service > Environment:

- `DATABASE_URL`
- `BASE_URL`
- `NODE_ENV=production`
- `CLOUDINARY_CLOUD_NAME`
- `CLOUDINARY_API_KEY`
- `CLOUDINARY_API_SECRET`
- `OWNER_EMAIL`
- `OWNER_REVIEW_TOKEN`
- `SMTP_HOST`
- `SMTP_PORT`
- `SMTP_SECURE`
- `SMTP_USER`
- `SMTP_PASS`
- `SMTP_FROM`
- `ADMIN_CONSOLE_PASSWORD`
- `GOOGLE_CLIENT_ID` if Google sign-in is enabled

Keep `.env` local only. It is ignored by Git. Use `.env.example` as the checklist.

## Run the migration once

After creating the backup and setting `DATABASE_URL`, run:

```bash
npm install
npm run migrate:neon
```

The command creates the schema, copies every SQLite table, imports `users.json` and `challenges.json`, uses conflict-safe inserts, and never deletes or modifies source files.

## Deploy and monitor

Push the changes and deploy Render. The service uses `npm start`, listens on `process.env.PORT`, and no longer requires a Render disk. Configure UptimeRobot to request `/api/health`. A healthy response is HTTP 200 with `{ "ok": true }`. During a Neon cold start it returns HTTP 503 briefly while the connection retry runs.

## Persistence test checklist

1. Sign up.
2. Verify email.
3. Log in.
4. Challenge a match.
5. Report a score with screenshots.
6. Check rankings and Elo changes.
7. Open the admin page and review the match.
8. Upload a profile picture and community image or clip.
9. Confirm the media URLs resolve from Cloudinary.
10. Redeploy Render.
11. Open the match, rankings, tournaments, community, and admin pages again.
12. Confirm users, match data, Elo, tournaments, admin access, and uploaded media remain present.
