# IRONLINE — Freight Website & Full-Stack Logistics Management System

working link of a website :- https://ironline-jbp91sb76-yash-889c.vercel.app/


Single-repo, zero-external-dependency **Node 24** (`node:sqlite` + `node:crypto` + `node:http`) transportation website & **35-endpoint Logistics Management System** covering public freight showcase, 3D portal modes, live tracking, GST/VAT/RCM invoicing, payment webhooks, QR/LR/E-Way generation, 3D CBM load calculator, AI 2-opt route optimizer, AR aging, audit logs, driver payouts, and installable PWA driver app with offline sync queue.

## Local Development

```bash
# 1. Configure .env (already created locally; template in .env.example)
cp .env.example .env

# 2. Run the server (creates & seeds ./data/ironline.db automatically)
npm start
```

Open:
- **Public Website:** http://127.0.0.1:4173/
- **LMS Portal (Admin / Dispatcher / Accountant / Customer / Driver):** http://127.0.0.1:4173/portal
- **Health Check:** http://127.0.0.1:4173/api/health

> Dev login quick-fill buttons appear only when `NODE_ENV=development`. Default seeded accounts use `DEMO_USER_PASSWORD` from `.env`:
> `admin@ironline.local`, `dispatch@ironline.local`, `accounts@ironline.local`, `customer@harbourfit.local`, `driver@ironline.local`.

---

## Pre-Production Security Checklist

1. Generate strong secrets and put them in `.env` (never commit `.env`):
   ```bash
   node -e "console.log('AUTH_SECRET=' + require('crypto').randomBytes(32).toString('hex'))"
   node -e "console.log('PAYMENT_WEBHOOK_SECRET=' + require('crypto').randomBytes(32).toString('hex'))"
   ```
2. Set `NODE_ENV=production` and `APP_URL=https://your-real-domain.com`.
3. Immediately rotate passwords for all seeded users via **Security & Backup → Change Account Password** (or set a strong `DEMO_USER_PASSWORD` before first boot).
4. Set `PAYMENT_PROVIDER=razorpay` (with `RAZORPAY_KEY_ID` + `RAZORPAY_KEY_SECRET`) or `PAYMENT_PROVIDER=stripe` (with `STRIPE_SECRET_KEY`). Point your payment webhook to `https://your-real-domain.com/api/payments/webhook`.
5. Optional: add `GEMINI_API_KEY` for narrative summaries inside AI Route Optimizer (the Haversine + 2-opt solver runs locally with no key).

---

## Deployment Options

### Option 1 — VPS / Cloud VM with Docker Compose + Auto HTTPS (Recommended)

```bash
# On your Ubuntu/Debian VPS (with Docker & Compose installed):
cp .env.example .env
nano .env                 # Fill AUTH_SECRET, PAYMENT_WEBHOOK_SECRET, APP_URL, DEMO_USER_PASSWORD

# Update your domain inside Caddyfile, then uncomment the caddy service & volumes in docker-compose.yml
docker compose up -d --build
docker compose ps
```

Caddy automatically issues & renews a Let's Encrypt TLS certificate, enabling:
- **PWA "Add to Home Screen"** for drivers
- **Mobile Camera QR Scanner** (`getUserMedia` requires HTTPS outside localhost)
- **Secure `HttpOnly; SameSite=Lax; Secure` auth cookies**

### Option 2 — Render.com (One-Click Blueprint)

1. Push this repo to GitHub/GitLab (verify `.env`, `data/`, and `uploads/` are ignored by `.gitignore`).
2. In Render Dashboard → **New → Blueprint**, select the repository — Render detects [render.yaml](render.yaml).
3. Provide `APP_URL` and `DEMO_USER_PASSWORD` (plus optional Razorpay/Stripe/Gemini keys).
4. Persistent disk mounts at `/var/data`, keeping `ironline.db` and `uploads/` intact across deploys.

### Option 3 — Railway / Fly.io

- Both platforms auto-detect [Dockerfile](Dockerfile).
- Set env vars: `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=4173`, `DATABASE_PATH=/data/ironline.db`, `UPLOAD_DIR=/uploads`, `AUTH_SECRET`, `PAYMENT_WEBHOOK_SECRET`, `APP_URL`.
- Attach persistent volumes to `/data` and `/uploads`.

---

## Backups & Restore

- **1-Click Admin Backup:** Sign in as Admin → **Security & Backup → Download .DB Backup** (runs SQLite `VACUUM INTO` for a consistent live snapshot without locking).
- **Restore:** Stop the server, replace `/data/ironline.db` with the backup file (remove old `-wal`/`-shm` files if present), and restart.
- **Automated Daily Cron (VPS):**
  ```cron
  0 3 * * * docker cp ironline-lms:/data/ironline.db /backups/ironline-$(date +\%F).db
  ```
