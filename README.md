# Content board

The team's content approval board, running on your own free Cloudflare account.
Deploys straight from GitHub. On its first run it creates its own databases and tables,
the four team accounts (Kiki, Nabila, Nanda, Rinesa) and the December 2026 sample month.

## Setup

1. GitHub: create a new **private** repository called `content-board` and upload all
   these files into it (Add file > Upload files, drag everything in, Commit).
2. Cloudflare: Workers & Pages > Create > Import a repository > pick `content-board` > Deploy.
   Keep the default settings (deploy command `npx wrangler deploy`).
3. Cloudflare: open the new `content-board` Worker > Settings > Variables and Secrets > Add.
   Type **Secret**, name `SETUP_CODE`, and a value only you know. Save (it redeploys).
4. Open the board's address (shown on the Worker page, ending in workers.dev).
   Enter your setup code and choose your password. You're signed in as Kiki, the admin.
5. Click your name at the bottom left > Team access > Invite link for each person,
   and send each their own link. They open it and set their own password.

## Later

- New invite link or forgotten password: Team access > Reset link.
- Updates: replace the changed files in GitHub. Cloudflare redeploys by itself and keeps all content.

## What's in here

- `public/index.html` the board
- `public/seed/` the December sample screenshots
- `src/worker.js` the server: sign-in, saving, uploads, first-run setup
- `src/seed.json` the December sample content
- `wrangler.jsonc` Cloudflare settings
