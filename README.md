# Tim eFootball League

## Run the website

Install Node.js 18 or newer, then run these commands from this folder:

```powershell
npm install
npm start
```

Open `http://localhost:3000` in the browser. Do not open pages directly as `file://` URLs; the site loads account and match data from the server. Create an account and verify its email before signing in. The Match Centre uses the signed-in account as the challenger; profile selection is never trusted from the browser.

## Install and offline access

On supported browsers, use the browser’s install option to add Tim eFootball League to your device. Successfully visited page shells can be reopened offline, and an offline page is shown for pages that have not been cached. Match actions, sign-in, tournament registration, community activity, and all live or personal data still require an internet connection; the site does not store those API responses for offline use.

## Configure match challenges

Copy `.env.example` to `.env` and configure SMTP with a verified sender. For Gmail SMTP, use a Google App Password, never your normal Gmail password. Set `BASE_URL` to the public HTTPS origin when deploying; invitation and private match links use this value.

The Match Centre player directory and Rankings player table load player names, XP, and ranked W–D–L records from server-side profile data. Challenge creation and score reporting require the verified account that owns the player profile. Public player data does not include email addresses.

Participants receive private, expiring email links to view their match. Sign in with the verified account associated with the player profile to accept invitations, report scores, or manage a match. Do not forward private links. The server stores only hashed participant link tokens. Keep SMTP enabled and the server online for delivery.

For owner review, set `OWNER_EMAIL` to the owner’s email address and `OWNER_REVIEW_TOKEN` to a unique random secret of at least 32 characters. Generate one with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. The owner receives private review links by email; rotating this token revokes old owner links. Without both settings, ranked results cannot be approved.

Keep `.env`, user data, and screenshots private; use persistent protected storage in production. Only authorized administrators can retrieve evidence. Configure `ADMIN_KEY` and `ADMIN_PASSWORD` with unique secrets in the hosting environment; the server has no built-in administrator credentials.

Live player rankings use verified player profiles (XP K=32; new profiles start at 1000). Only owner-approved ranked results change ratings and ranked W-D-L records; friendly matches do not. Homepage league totals, recent results, club standings, and personal season summaries are calculated from saved player profiles, approved match records, and administrator-published events. Empty states are shown when the database has no matching records.

Administrators manage published competitions in one workspace. Tournament setup offers knockout, groups-to-playoffs, round-robin, Swiss, and ladder formats, plus quick-start event ideas that load as unpublished drafts. Add real dates and prize details before publishing; only published events appear in the Tournament Hub and accept registrations. Verified members can also organize community tournaments from their accounts, choose a supported format and field size, and enter other members’ tournaments. Member-created tournaments are stored in SQLite and shown in the Tournament Hub. The old `cup.html` address redirects to the Tournament Hub.

## Profile feedback

Signed-in players can privately send feature suggestions, bug reports, or general feedback from their profile and track each submission’s status. Administrators review submissions in the Player Feedback inbox and can mark them received, under review, planned, implemented, or not planned. Feedback is visible only to its sender and administrators.

## Community sharing

Verified members can share eFootball news, discussions, images, friendly/ranked match requests, and messages in the public community lobby. Community posts and chat show the member's gamer tag, not their email address. Members can remove their own posts, messages, and clips; administrators can moderate public community content. The lobby retains the latest 1,000 messages.

Only a participant in a played match with an approved score can share one match clip for that match. Direct uploads accept MP4 or WebM up to 25 MB; external links must use HTTPS on YouTube, Twitch, Kick, TikTok, Instagram, Facebook, or X. Community images accept JPG, PNG, or WebP up to 5 MB. Uploaded media is stored in `COMMUNITY_MEDIA_DIR` (defaults to `data/community-media`), so configure this directory on persistent protected storage in production.
