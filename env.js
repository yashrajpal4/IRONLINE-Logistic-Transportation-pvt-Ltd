'use strict';

const fs = require('node:fs');
const path = require('node:path');

function loadEnv(envPath) {
  const target = envPath || path.join(process.cwd(), '.env');
  if (!fs.existsSync(target)) return;
  const content = fs.readFileSync(target, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!Object.prototype.hasOwnProperty.call(process.env, key)) {
      process.env[key] = val;
    }
  }
}

function getConfig() {
  const isVercel = Boolean(process.env.VERCEL);
  const defaultDb = isVercel ? '/tmp/ironline.db' : './data/ironline.db';
  const defaultUploads = isVercel ? '/tmp/uploads' : './uploads';
  return {
    nodeEnv: process.env.NODE_ENV || 'development',
    port: Number(process.env.PORT) || 4173,
    host: process.env.HOST || '127.0.0.1',
    appUrl: process.env.APP_URL || (process.env.VERCEL_URL ? 'https://' + process.env.VERCEL_URL : 'http://127.0.0.1:4173'),
    dbPath: path.resolve(process.cwd(), process.env.DATABASE_PATH || defaultDb),
    uploadDir: path.resolve(process.cwd(), process.env.UPLOAD_DIR || defaultUploads),
    maxUploadBytes: (Number(process.env.MAX_UPLOAD_MB) || 5) * 1024 * 1024,
    authSecret: process.env.AUTH_SECRET || '',
    tokenTtlHours: Number(process.env.TOKEN_TTL_HOURS) || 24,
    demoPassword: process.env.DEMO_USER_PASSWORD || 'Ironline@2026',
    company: {
      name: process.env.COMPANY_NAME || 'Ironline Logistics Pvt. Ltd.',
      address: process.env.COMPANY_ADDRESS || '14 Harbour Logistics Park, JNPT Road, Navi Mumbai 400707',
      email: process.env.COMPANY_EMAIL || 'billing@ironline.local',
      phone: process.env.COMPANY_PHONE || '+91 22 4090 1100',
      taxId: process.env.COMPANY_TAX_ID || '27AAACI9901K1Z5',
      state: process.env.COMPANY_STATE || 'Maharashtra',
      currency: process.env.DEFAULT_CURRENCY || 'USD',
      taxRegime: process.env.DEFAULT_TAX_REGIME || 'GST_INTRA',
      gstRate: Number(process.env.DEFAULT_GST_RATE ?? 18),
      sacCode: process.env.DEFAULT_SAC_CODE || '996511'
    },
    fx: {
      USD: 1,
      INR: Number(process.env.FX_INR) || 84.5,
      EUR: Number(process.env.FX_EUR) || 0.92,
      GBP: Number(process.env.FX_GBP) || 0.79
    },
    payments: {
      provider: (process.env.PAYMENT_PROVIDER || 'sandbox').toLowerCase(),
      webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || '',
      razorpayKeyId: process.env.RAZORPAY_KEY_ID || '',
      razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET || '',
      stripeSecretKey: process.env.STRIPE_SECRET_KEY || '',
      stripePublishableKey: process.env.STRIPE_PUBLISHABLE_KEY || ''
    },
    ai: {
      openaiKey: process.env.OPENAI_API_KEY || '',
      geminiKey: process.env.GEMINI_API_KEY || ''
    }
  };
}

module.exports = { loadEnv, getConfig };
