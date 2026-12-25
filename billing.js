'use strict';

const crypto = require('node:crypto');
const { getConfig } = require('./env');
const { escapeHtml } = require('./http');
const { qrSvg } = require('./qr');

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Computes invoice totals & tax split across:
 *   GST_INTRA  -> CGST (rate/2%) + SGST (rate/2%)
 *   GST_INTER  -> IGST (rate%)
 *   VAT        -> VAT  (rate%)
 *   ZERO_RATED -> 0% export tax
 */
function calculateInvoiceTotals(items, options) {
  const cfg = getConfig();
  const regime = String((options && options.taxRegime) || cfg.company.taxRegime || 'GST_INTRA').toUpperCase();
  const rate = options && options.taxRate !== undefined && options.taxRate !== ''
    ? Math.max(0, Math.min(100, Number(options.taxRate)))
    : cfg.company.gstRate;
  const discount = Math.max(0, Number((options && options.discount) || 0));
  const alreadyPaid = Math.max(0, Number((options && options.amountPaid) || 0));

  let subtotal = 0;
  const normalizedItems = (items || []).map((it) => {
    const qty = Math.max(0, Number(it.qty) || 1);
    const unitPrice = Math.max(0, Number(it.unit_price ?? it.unitPrice) || 0);
    const amount = round2(qty * unitPrice);
    subtotal += amount;
    return {
      description: String(it.description || 'Freight charge').slice(0, 200),
      sac_code: String(it.sac_code || it.sacCode || cfg.company.sacCode),
      qty,
      unit_price: round2(unitPrice),
      amount
    };
  });

  subtotal = round2(subtotal);
  const clampedDiscount = round2(Math.min(subtotal, discount));
  const taxable = round2(Math.max(0, subtotal - clampedDiscount));

  let cgst = 0, sgst = 0, igst = 0, vat = 0;
  let effectiveRate = rate;

  if (regime === 'ZERO_RATED') {
    effectiveRate = 0;
  } else if (regime === 'GST_RCM') {
    // Goods Transport Agency (GTA) Reverse Charge: tax payable by recipient (shown at 5% ref; 0 charged on invoice face)
    effectiveRate = options && options.taxRate !== undefined && options.taxRate !== '' ? Number(options.taxRate) : 5;
  } else if (regime === 'GST_INTRA') {
    cgst = round2(taxable * (rate / 2) / 100);
    sgst = round2(taxable * (rate / 2) / 100);
  } else if (regime === 'GST_INTER') {
    igst = round2(taxable * rate / 100);
  } else if (regime === 'VAT') {
    vat = round2(taxable * rate / 100);
  } else {
    igst = round2(taxable * rate / 100);
  }

  const taxTotal = round2(cgst + sgst + igst + vat);
  const grandTotal = round2(taxable + taxTotal);
  const balanceDue = round2(Math.max(0, grandTotal - alreadyPaid));

  return {
    items: normalizedItems,
    tax_regime: regime,
    tax_rate: effectiveRate,
    subtotal,
    discount: clampedDiscount,
    taxable_amount: taxable,
    cgst_amount: cgst,
    sgst_amount: sgst,
    igst_amount: igst,
    vat_amount: vat,
    tax_total: taxTotal,
    grand_total: grandTotal,
    balance_due: balanceDue
  };
}

function nextInvoiceNumber(db) {
  const year = new Date().getFullYear();
  const prefix = 'INV-' + year + '-';
  const row = db.prepare(
    'SELECT invoice_number FROM invoices WHERE invoice_number LIKE ? ORDER BY id DESC LIMIT 1'
  ).get(prefix + '%');
  let seq = 1;
  if (row && row.invoice_number) {
    const tail = Number(row.invoice_number.split('-').pop());
    if (Number.isFinite(tail)) seq = tail + 1;
  }
  return prefix + String(seq).padStart(4, '0');
}

function verifyWebhookSignature(rawBody, signatureHeader) {
  const secret = getConfig().payments.webhookSecret;
  if (!secret || !signatureHeader) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const provided = String(signatureHeader).replace(/^sha256=/, '').trim();
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function createPaymentOrder(invoice, amount) {
  const cfg = getConfig().payments;
  const provider = cfg.provider;
  const amountValue = round2(amount);
  const currency = invoice.currency || getConfig().company.currency || 'USD';
  const orderRef = 'ORD-' + crypto.randomBytes(4).toString('hex').toUpperCase();

  if (provider === 'razorpay' && cfg.razorpayKeyId && cfg.razorpayKeySecret) {
    const auth = Buffer.from(cfg.razorpayKeyId + ':' + cfg.razorpayKeySecret).toString('base64');
    const resp = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { Authorization: 'Basic ' + auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: Math.round(amountValue * 100),
        currency,
        receipt: invoice.invoice_number
      })
    });
    const json = await resp.json();
    if (!resp.ok) throw new Error(json.error?.description || 'Razorpay order failed');
    return { provider: 'razorpay', gatewayOrderId: json.id, keyId: cfg.razorpayKeyId, amount: amountValue, currency, mode: 'live' };
  }

  if (provider === 'stripe' && cfg.stripeSecretKey) {
    const params = new URLSearchParams({
      amount: String(Math.round(amountValue * 100)),
      currency: currency.toLowerCase(),
      'metadata[invoice_number]': invoice.invoice_number
    });
    const resp = await fetch('https://api.stripe.com/v1/payment_intents', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + cfg.stripeSecretKey, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString()
    });
    const json = await resp.json();
    if (!resp.ok) throw new Error(json.error?.message || 'Stripe PaymentIntent failed');
    return { provider: 'stripe', gatewayOrderId: json.id, clientSecret: json.client_secret, amount: amountValue, currency, mode: 'live' };
  }

  // Sandbox mode (offline-ready; zero external gateway calls)
  return {
    provider: 'sandbox',
    gatewayOrderId: orderRef,
    amount: amountValue,
    currency,
    mode: 'sandbox'
  };
}

function fmtMoney(currency, val) {
  const sym = currency === 'INR' ? '₹' : currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : '$';
  return sym + Number(val || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function renderInvoiceHtml(invoice, items, customer, payments) {
  const co = getConfig().company;
  const cur = invoice.currency || co.currency || 'USD';
  const rowsHtml = items.map((it) => `
    <tr>
      <td>${escapeHtml(it.description)}</td>
      <td class="num">${escapeHtml(it.sac_code)}</td>
      <td class="num">${escapeHtml(it.qty)}</td>
      <td class="num">${fmtMoney(cur, it.unit_price)}</td>
      <td class="num">${fmtMoney(cur, it.amount)}</td>
    </tr>`).join('');

  const taxRows = [];
  if (invoice.cgst_amount > 0) taxRows.push(`<tr><td colspan="4" class="lbl">CGST (${invoice.tax_rate / 2}%)</td><td class="num">${fmtMoney(cur, invoice.cgst_amount)}</td></tr>`);
  if (invoice.sgst_amount > 0) taxRows.push(`<tr><td colspan="4" class="lbl">SGST (${invoice.tax_rate / 2}%)</td><td class="num">${fmtMoney(cur, invoice.sgst_amount)}</td></tr>`);
  if (invoice.igst_amount > 0) taxRows.push(`<tr><td colspan="4" class="lbl">IGST (${invoice.tax_rate}%)</td><td class="num">${fmtMoney(cur, invoice.igst_amount)}</td></tr>`);
  if (invoice.vat_amount > 0)  taxRows.push(`<tr><td colspan="4" class="lbl">VAT (${invoice.tax_rate}%)</td><td class="num">${fmtMoney(cur, invoice.vat_amount)}</td></tr>`);
  if (invoice.tax_regime === 'ZERO_RATED') taxRows.push(`<tr><td colspan="4" class="lbl">Export Tax (Zero-Rated 0%)</td><td class="num">${fmtMoney(cur, 0)}</td></tr>`);
  if (invoice.tax_regime === 'GST_RCM') taxRows.push(`<tr><td colspan="4" class="lbl">GST Payable under Reverse Charge (${invoice.tax_rate}% RCM by Consignee)</td><td class="num">${fmtMoney(cur, 0)}</td></tr>`);

  const qrPayload = 'IRONLINE|' + invoice.invoice_number + '|' + cur + ' ' + Number(invoice.grand_total).toFixed(2) + '|GST:' + co.taxId + '|BAL:' + Number(invoice.balance_due).toFixed(2);
  const invQr = qrSvg(qrPayload, 92);

  const payHtml = payments.length ? payments.map((p) => `
    <tr>
      <td>${escapeHtml(p.paid_at || p.created_at)}</td>
      <td>${escapeHtml(String(p.method || '').toUpperCase())} (${escapeHtml(p.provider)})</td>
      <td>${escapeHtml(p.reference || p.gateway_order_id || '-')}</td>
      <td class="num">${fmtMoney(cur, p.amount)}</td>
    </tr>`).join('') : '<tr><td colspan="4" style="color:#666">No payments recorded yet.</td></tr>';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Tax Invoice ${escapeHtml(invoice.invoice_number)}</title>
  <link href="https://fonts.googleapis.com/css2?family=Exo+2:wght@800&family=Public+Sans:wght@400;700&display=swap" rel="stylesheet">
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #e2dedd; color: #141516; font-family: 'Public Sans', system-ui, sans-serif; padding: 32px 16px; }
    .sheet { max-width: 820px; margin: 0 auto; background: #fff; padding: 48px; border: 1px solid rgba(20,21,22,0.14); }
    .top { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #141516; padding-bottom: 24px; margin-bottom: 28px; gap: 20px; }
    .brand { font-family: 'Exo 2', sans-serif; font-weight: 800; font-size: 26px; letter-spacing: 0.1em; }
    .tag { display: inline-block; padding: 4px 10px; font-size: 11px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; background: ${invoice.status === 'paid' ? '#1e6b3a' : '#c94032'}; color: #fff; margin-top: 8px; }
    h1 { font-family: 'Exo 2', sans-serif; font-weight: 800; font-size: 28px; margin: 0; text-align: right; }
    .meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 28px; margin-bottom: 30px; font-size: 13px; line-height: 1.5; }
    .kicker { font-size: 10px; font-weight: 700; letter-spacing: 0.16em; text-transform: uppercase; color: #706d6c; margin-bottom: 6px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 24px; }
    th { text-align: left; font-size: 10px; font-weight: 700; letter-spacing: 0.14em; text-transform: uppercase; padding: 10px 8px; border-bottom: 1.5px solid #141516; color: #555; }
    td { padding: 10px 8px; border-bottom: 1px solid #e5e2e0; }
    .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .lbl { text-align: right; color: #555; font-weight: 700; }
    .grand td { font-size: 15px; font-weight: 700; border-top: 1.5px solid #141516; border-bottom: 1.5px solid #141516; background: #faf9f8; }
    .balance td { font-weight: 700; color: ${invoice.balance_due > 0 ? '#c94032' : '#1e6b3a'}; }
    .actions { max-width: 820px; margin: 0 auto 16px; display: flex; justify-content: flex-end; gap: 10px; }
    .btn { padding: 10px 18px; border: 0; background: #141516; color: #fff; font-family: inherit; font-weight: 700; font-size: 12px; letter-spacing: 0.1em; text-transform: uppercase; cursor: pointer; }
    .foot { display: flex; justify-content: space-between; align-items: flex-end; border-top: 1px solid #ddd; padding-top: 20px; margin-top: 24px; font-size: 12px; color: #666; }
    @media print { body { background: #fff; padding: 0; } .sheet { border: 0; padding: 24px; } .actions { display: none; } }
  </style>
</head>
<body>
  <div class="actions">
    <button class="btn" onclick="window.print()">Print / Save PDF</button>
    <button class="btn" style="background:#706d6c" onclick="window.close()">Close</button>
  </div>
  <div class="sheet">
    <div class="top">
      <div>
        <div class="brand">IRONLINE</div>
        <div style="font-size:12px;color:#555;margin-top:6px;line-height:1.5">
          ${escapeHtml(co.name)}<br>
          ${escapeHtml(co.address)}<br>
          GSTIN / Tax ID: <strong>${escapeHtml(co.taxId)}</strong><br>
          ${escapeHtml(co.email)} · ${escapeHtml(co.phone)}
        </div>
      </div>
      <div>
        <h1>TAX INVOICE</h1>
        <div style="text-align:right;font-size:13px;margin-top:6px">
          <strong>${escapeHtml(invoice.invoice_number)}</strong><br>
          Issued: ${escapeHtml(invoice.issued_at)}<br>
          Due: ${escapeHtml(invoice.due_date || 'Upon Receipt')}<br>
          <span class="tag">${escapeHtml(invoice.status)}</span>
        </div>
      </div>
    </div>

    <div class="meta-grid">
      <div>
        <div class="kicker">Bill To</div>
        <strong>${escapeHtml(customer ? customer.company : 'Customer')}</strong><br>
        ${escapeHtml(customer ? customer.contact_name : '')}<br>
        ${escapeHtml(customer ? customer.billing_address : '')}<br>
        Tax ID / GSTIN: <strong>${escapeHtml(customer && customer.tax_id ? customer.tax_id : 'Unregistered')}</strong><br>
        ${escapeHtml(customer ? customer.email : '')}
      </div>
      <div>
        <div class="kicker">Tax &amp; Shipment Details</div>
        Tax Regime: <strong>${escapeHtml(invoice.tax_regime)}</strong><br>
        Place of Supply: <strong>${escapeHtml(customer && customer.state ? customer.state : co.state)}</strong><br>
        Currency: <strong>${escapeHtml(cur)}</strong><br>
        Shipment Ref: <strong>${escapeHtml(invoice.tracking_id || '-')}</strong><br>
        Primary SAC Code: <strong>${escapeHtml(co.sacCode)}</strong>
      </div>
    </div>

    <table>
      <thead>
        <tr>
          <th>Description</th>
          <th class="num">SAC</th>
          <th class="num">Qty</th>
          <th class="num">Rate</th>
          <th class="num">Amount</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
        <tr><td colspan="4" class="lbl">Subtotal</td><td class="num">${fmtMoney(cur, invoice.subtotal)}</td></tr>
        ${invoice.discount > 0 ? `<tr><td colspan="4" class="lbl">Discount</td><td class="num">-${fmtMoney(cur, invoice.discount)}</td></tr>` : ''}
        <tr><td colspan="4" class="lbl">Taxable Value</td><td class="num">${fmtMoney(cur, invoice.taxable_amount)}</td></tr>
        ${taxRows.join('')}
        <tr class="grand"><td colspan="4" class="lbl">Grand Total (${escapeHtml(cur)})</td><td class="num">${fmtMoney(cur, invoice.grand_total)}</td></tr>
        <tr><td colspan="4" class="lbl">Amount Paid</td><td class="num">${fmtMoney(cur, invoice.amount_paid)}</td></tr>
        <tr class="balance"><td colspan="4" class="lbl">Balance Due</td><td class="num">${fmtMoney(cur, invoice.balance_due)}</td></tr>
      </tbody>
    </table>

    <div class="kicker">Payment Ledger</div>
    <table>
      <thead><tr><th>Date</th><th>Method</th><th>Reference</th><th class="num">Amount</th></tr></thead>
      <tbody>${payHtml}</tbody>
    </table>

    <div class="foot">
      <div style="display:flex;align-items:center;gap:14px">
        <div style="border:1px solid #ddd;padding:4px;line-height:0">${invQr}</div>
        <div>
          <div style="font-size:10px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#141516;margin-bottom:4px">Scan to Verify Invoice</div>
          ${escapeHtml(invoice.notes || 'Goods transport agency / intermodal logistics services. Subject to standard terms.')}
        </div>
      </div>
      <div style="text-align:right">
        <div style="border-top:1px solid #141516;padding-top:6px;min-width:180px;font-weight:700;color:#141516">Authorized Signatory</div>
        <div>${escapeHtml(co.name)}</div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

function renderLrHtml(shipment, customer, trip) {
  const cfg = getConfig();
  const co = cfg.company;
  const trackUrl = cfg.appUrl.replace(/\/$/, '') + '/api/public/track/' + encodeURIComponent(shipment.tracking_id);
  const qr = qrSvg(trackUrl, 108);
  const lrNo = 'LR-' + String(shipment.tracking_id || '').replace(/^IL-/, '');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Consignment Note / LR ${escapeHtml(lrNo)}</title>
  <link href="https://fonts.googleapis.com/css2?family=Exo+2:wght@800&family=Public+Sans:wght@400;700&display=swap" rel="stylesheet">
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #e2dedd; color: #141516; font-family: 'Public Sans', system-ui, sans-serif; padding: 28px 14px; }
    .actions { max-width: 860px; margin: 0 auto 14px; display: flex; justify-content: flex-end; gap: 8px; }
    .btn { padding: 9px 16px; border: 0; background: #141516; color: #fff; font-weight: 700; font-size: 11px; letter-spacing: 0.1em; text-transform: uppercase; cursor: pointer; }
    .sheet { max-width: 860px; margin: 0 auto; background: #fff; border: 2px solid #141516; padding: 28px; }
    .hdr { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #141516; padding-bottom: 16px; gap: 16px; }
    .brand { font-family: 'Exo 2', sans-serif; font-weight: 800; font-size: 24px; letter-spacing: 0.1em; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; border-bottom: 1.5px solid #141516; }
    .cell { padding: 12px; border-right: 1px solid #ccc; font-size: 12.5px; line-height: 1.45; }
    .cell:last-child { border-right: 0; }
    .k { font-size: 9.5px; font-weight: 700; letter-spacing: 0.14em; text-transform: uppercase; color: #666; margin-bottom: 4px; }
    table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    th, td { border: 1px solid #ccc; padding: 9px 10px; text-align: left; }
    th { font-size: 10px; text-transform: uppercase; letter-spacing: 0.12em; background: #f4f2f0; }
    .sigs { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 20px; margin-top: 38px; text-align: center; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; }
    .sigs div { border-top: 1px solid #141516; padding-top: 6px; }
    @media print { body { background: #fff; padding: 0; } .actions { display: none; } }
  </style>
</head>
<body>
  <div class="actions">
    <button class="btn" onclick="window.print()">Print LR / Bilty</button>
    <button class="btn" style="background:#706d6c" onclick="window.close()">Close</button>
  </div>
  <div class="sheet">
    <div class="hdr">
      <div>
        <div class="brand">IRONLINE · LR / BILTY</div>
        <div style="font-size:11.5px;color:#555;margin-top:4px">${escapeHtml(co.name)} · ${escapeHtml(co.address)}<br>GSTIN: <strong>${escapeHtml(co.taxId)}</strong> · ${escapeHtml(co.phone)}</div>
      </div>
      <div style="display:flex;align-items:center;gap:14px">
        <div style="text-align:right;font-size:12px">
          <div class="k">Consignment Note</div>
          <strong style="font-size:18px">${escapeHtml(lrNo)}</strong><br>
          Tracking: <strong>${escapeHtml(shipment.tracking_id)}</strong><br>
          E-Way Bill: <strong>${escapeHtml(shipment.eway_bill_no || 'Pending')}</strong>
        </div>
        <div style="border:1px solid #141516;padding:3px;line-height:0">${qr}</div>
      </div>
    </div>

    <div class="grid">
      <div class="cell">
        <div class="k">Consignor / Booking Party</div>
        <strong>${escapeHtml(customer ? customer.company : 'Walk-In Shipper')}</strong><br>
        ${escapeHtml(customer ? customer.contact_name : '')}<br>
        ${escapeHtml(customer ? customer.billing_address : shipment.origin)}<br>
        GSTIN: <strong>${escapeHtml(customer && customer.tax_id ? customer.tax_id : 'Unregistered')}</strong>
      </div>
      <div class="cell">
        <div class="k">Transit &amp; Dispatch Details</div>
        Origin: <strong>${escapeHtml(shipment.origin)}</strong> &rarr; Destination: <strong>${escapeHtml(shipment.destination)}</strong><br>
        Mode: <strong>${escapeHtml(String(shipment.mode).toUpperCase())}</strong> · Terms: <strong>${escapeHtml(shipment.freight_terms || 'TBB')}</strong><br>
        Vehicle / Unit: <strong>${escapeHtml((trip && trip.unit_code) || shipment.vessel_or_unit || 'TBD')}</strong> (${escapeHtml((trip && trip.plate_number) || '-')})<br>
        Driver: <strong>${escapeHtml((trip && trip.driver_name) || 'Assigned at ramp')}</strong>
      </div>
    </div>

    <table style="margin-top:16px">
      <thead>
        <tr>
          <th>Cargo Profile</th>
          <th>Container / Seal Ref</th>
          <th>Gross Weight</th>
          <th>Declared Value</th>
          <th>Freight Amount</th>
          <th>Customs Ref</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>${escapeHtml(String(shipment.cargo_type || 'dry').toUpperCase())}</td>
          <td>${escapeHtml(shipment.container_ref || '-')} / ${escapeHtml(shipment.seal_or_temp || '-')}</td>
          <td>${escapeHtml(shipment.weight_tonnes)} MT</td>
          <td>$${Number(shipment.declared_value || 0).toLocaleString('en-US')}</td>
          <td>${fmtMoney(co.currency, shipment.quoted_amount)}</td>
          <td>${escapeHtml(shipment.customs_ref || '-')}</td>
        </tr>
      </tbody>
    </table>

    <p style="font-size:11px;color:#555;margin:14px 0 0;line-height:1.5">
      Note: Carrier liability governed by standard GTA terms. Recipient must verify seal integrity prior to sign-off and provide 6-digit delivery OTP to driver. GST payable under <strong>${escapeHtml(shipment.freight_terms === 'PAID' ? 'Forward Charge' : 'RCM / Contract Terms')}</strong>.
    </p>

    <div class="sigs">
      <div>Consignor Signature</div>
      <div>Driver / Carrier</div>
      <div>Consignee (with Stamp)</div>
    </div>
  </div>
</body>
</html>`;
}

function renderLabelHtml(shipment) {
  const cfg = getConfig();
  const trackUrl = cfg.appUrl.replace(/\/$/, '') + '/api/public/track/' + encodeURIComponent(shipment.tracking_id);
  const qr = qrSvg(trackUrl, 190);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Shipping Label ${escapeHtml(shipment.tracking_id)}</title>
  <link href="https://fonts.googleapis.com/css2?family=Exo+2:wght@800&family=Public+Sans:wght@400;700&display=swap" rel="stylesheet">
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #e2dedd; font-family: 'Public Sans', sans-serif; padding: 24px; display: flex; flex-direction: column; align-items: center; gap: 12px; }
    .btn { padding: 8px 16px; border: 0; background: #141516; color: #fff; font-weight: 700; font-size: 11px; letter-spacing: 0.1em; text-transform: uppercase; cursor: pointer; }
    .label { width: 384px; background: #fff; border: 3px solid #141516; padding: 18px; color: #141516; }
    .top { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #141516; padding-bottom: 10px; }
    .brand { font-family: 'Exo 2', sans-serif; font-weight: 800; font-size: 20px; letter-spacing: 0.1em; }
    .mode { background: #141516; color: #fff; padding: 4px 10px; font-weight: 700; font-size: 12px; letter-spacing: 0.1em; }
    .trk { font-family: 'Exo 2', sans-serif; font-weight: 800; font-size: 32px; letter-spacing: -0.01em; margin: 14px 0 4px; text-align: center; }
    .route { text-align: center; font-size: 14px; font-weight: 700; border-bottom: 2px solid #141516; padding-bottom: 12px; margin-bottom: 12px; }
    .qr { display: flex; justify-content: center; margin: 10px 0; }
    .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; font-size: 12px; border-top: 2px solid #141516; padding-top: 10px; }
    .prio { margin-top: 10px; background: #c94032; color: #fff; text-align: center; font-weight: 700; padding: 6px; font-size: 12px; letter-spacing: 0.14em; }
    @media print { body { background: #fff; padding: 0; } .btn { display: none; } }
  </style>
</head>
<body>
  <button class="btn" onclick="window.print()">Print 4&times;6 Thermal Label</button>
  <div class="label">
    <div class="top"><span class="brand">IRONLINE</span><span class="mode">${escapeHtml(String(shipment.mode).toUpperCase())}</span></div>
    <div class="trk">${escapeHtml(shipment.tracking_id)}</div>
    <div class="route">${escapeHtml(shipment.origin)} &rarr; ${escapeHtml(shipment.destination)}</div>
    <div class="qr">${qr}</div>
    <div class="meta">
      <div><strong>WT:</strong> ${escapeHtml(shipment.weight_tonnes)} MT</div>
      <div><strong>CARGO:</strong> ${escapeHtml(String(shipment.cargo_type || 'dry').toUpperCase())}</div>
      <div><strong>ETA:</strong> ${escapeHtml(shipment.eta_date || 'TBD')}</div>
      <div><strong>EWB:</strong> ${escapeHtml(shipment.eway_bill_no || '-')}</div>
    </div>
    ${shipment.priority ? '<div class="prio">PRIORITY DISPATCH</div>' : ''}
  </div>
</body>
</html>`;
}

function buildEwayBillJson(shipment, customer, trip) {
  const co = getConfig().company;
  const modeCode = { road: '1', rail: '2', air: '3', ocean: '4' }[shipment.mode] || '1';
  const val = Number(shipment.declared_value || shipment.quoted_amount || 0);
  return {
    version: '1.0.0421',
    billLists: [{
      userGstin: co.taxId,
      supplyType: 'O',
      subSupplyType: 1,
      docType: 'INV',
      docNo: 'LR-' + String(shipment.tracking_id || '').replace(/^IL-/, ''),
      docDate: new Date().toLocaleDateString('en-GB'),
      fromGstin: co.taxId,
      fromTrdName: co.name,
      fromPlace: shipment.origin,
      fromStateCode: 27,
      toGstin: (customer && customer.tax_id) || 'URP',
      toTrdName: (customer && customer.company) || 'Consignee',
      toPlace: shipment.destination,
      toStateCode: 27,
      totalValue: val,
      cgstValue: 0,
      sgstValue: 0,
      igstValue: 0,
      totInvValue: val,
      transMode: modeCode,
      transporterId: co.taxId,
      transporterName: co.name,
      vehicleNo: (trip && trip.plate_number) || '',
      itemList: [{
        itemNo: 1,
        productName: String(shipment.cargo_type || 'dry').toUpperCase() + ' Freight Consignment',
        hsnCode: Number(co.sacCode) || 996511,
        quantity: Number(shipment.weight_tonnes) || 1,
        qtyUnit: 'MTS',
        taxableAmount: val
      }]
    }]
  };
}

function renderNoteHtml(note, invoice, customer) {
  const co = getConfig().company;
  const cur = invoice.currency || co.currency || 'USD';
  const title = note.note_type === 'credit' ? 'CREDIT NOTE' : 'DEBIT NOTE';
  const qr = qrSvg('IRONLINE|' + note.note_number + '|' + title + '|REF:' + invoice.invoice_number + '|' + cur + ' ' + Number(note.grand_total).toFixed(2), 92);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${title} ${escapeHtml(note.note_number)}</title>
  <link href="https://fonts.googleapis.com/css2?family=Exo+2:wght@800&family=Public+Sans:wght@400;700&display=swap" rel="stylesheet">
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #e2dedd; color: #141516; font-family: 'Public Sans', sans-serif; padding: 28px 14px; }
    .actions { max-width: 780px; margin: 0 auto 14px; display: flex; justify-content: flex-end; gap: 8px; }
    .btn { padding: 9px 16px; border: 0; background: #141516; color: #fff; font-weight: 700; font-size: 11px; letter-spacing: 0.1em; text-transform: uppercase; cursor: pointer; }
    .sheet { max-width: 780px; margin: 0 auto; background: #fff; border: 1px solid #ccc; padding: 40px; }
    .top { display: flex; justify-content: space-between; border-bottom: 2px solid #141516; padding-bottom: 18px; margin-bottom: 22px; }
    .brand { font-family: 'Exo 2', sans-serif; font-weight: 800; font-size: 24px; letter-spacing: 0.1em; }
    h1 { font-family: 'Exo 2', sans-serif; font-weight: 800; font-size: 26px; margin: 0; text-align: right; color: ${note.note_type === 'credit' ? '#1e6b3a' : '#c94032'}; }
    table { width: 100%; border-collapse: collapse; margin-top: 20px; font-size: 13px; }
    th, td { padding: 10px 8px; border-bottom: 1px solid #e2e0de; text-align: left; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .foot { display: flex; justify-content: space-between; align-items: center; margin-top: 28px; padding-top: 16px; border-top: 1px solid #ddd; font-size: 12px; color: #555; }
    @media print { body { background: #fff; padding: 0; } .actions { display: none; } .sheet { border: 0; } }
  </style>
</head>
<body>
  <div class="actions"><button class="btn" onclick="window.print()">Print / Save PDF</button></div>
  <div class="sheet">
    <div class="top">
      <div><div class="brand">IRONLINE</div><div style="font-size:12px;color:#555;margin-top:6px">${escapeHtml(co.name)}<br>GSTIN: ${escapeHtml(co.taxId)}</div></div>
      <div><h1>${title}</h1><div style="text-align:right;font-size:13px;margin-top:4px"><strong>${escapeHtml(note.note_number)}</strong><br>Ref Invoice: <strong>${escapeHtml(invoice.invoice_number)}</strong><br>Issued: ${escapeHtml(note.issued_at)}</div></div>
    </div>
    <p style="font-size:13px"><strong>Party:</strong> ${escapeHtml(customer ? customer.company : '-')} (Tax ID: ${escapeHtml(customer && customer.tax_id ? customer.tax_id : '-')})</p>
    <table>
      <thead><tr><th>Adjustment Reason</th><th>Tax Regime</th><th class="num">Base</th><th class="num">Tax</th><th class="num">Total</th></tr></thead>
      <tbody><tr><td>${escapeHtml(note.reason)}</td><td>${escapeHtml(note.tax_regime)} (${escapeHtml(note.tax_rate)}%)</td><td class="num">${fmtMoney(cur, note.subtotal)}</td><td class="num">${fmtMoney(cur, note.tax_total)}</td><td class="num"><strong>${fmtMoney(cur, note.grand_total)}</strong></td></tr></tbody>
    </table>
    <div class="foot">
      <div style="display:flex;align-items:center;gap:12px"><div style="border:1px solid #ddd;padding:3px;line-height:0">${qr}</div><div>${note.note_type === 'credit' ? 'Credits reduce balance payable on the referenced tax invoice.' : 'Debit adjustment adds supplementary charges to the referenced tax invoice.'}</div></div>
      <div style="font-weight:700;color:#141516">Authorized Signatory</div>
    </div>
  </div>
</body>
</html>`;
}

function renderPublicTrackHtml(shipment, events, pod, expiresAt) {
  const stepNames = ['Booked', 'Origin Hub', 'In Transit', 'Customs', 'Delivered'];
  const step = Number(shipment.current_step) || 0;
  const pct = (step / (stepNames.length - 1)) * 100;
  const stepsHtml = stepNames.map((lb, idx) => {
    const done = idx < step || (shipment.status === 'delivered' && idx === step);
    const cur = !done && idx === step;
    return `<div class="st ${done ? 'done' : (cur ? 'cur' : '')}"><span class="dot"></span><span>${escapeHtml(lb)}</span></div>`;
  }).join('');
  const evHtml = (events || []).map((ev) => `<li><span class="tm">${escapeHtml(ev.event_time)}</span>${escapeHtml(ev.description)}</li>`).join('') || '<li>No transit updates posted yet.</li>';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Track ${escapeHtml(shipment.tracking_id)} — IRONLINE</title>
  <link href="https://fonts.googleapis.com/css2?family=Exo+2:wght@800&family=Public+Sans:wght@400;700&display=swap" rel="stylesheet">
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #0a0b0c; color: #f7f5ef; font-family: 'Public Sans', system-ui, sans-serif; padding: 32px 16px; }
    .wrap { max-width: 780px; margin: 0 auto; }
    .brand { display: flex; justify-content: space-between; align-items: center; padding-bottom: 20px; border-bottom: 1px solid rgba(247,245,239,0.14); margin-bottom: 28px; }
    .brand strong { font-family: 'Exo 2', sans-serif; font-weight: 800; letter-spacing: 0.14em; font-size: 16px; }
    .badge { padding: 5px 12px; border-radius: 999px; font-size: 11px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; background: ${shipment.status === 'delivered' ? '#1e6b3a' : '#c94032'}; }
    h1 { font-family: 'Exo 2', sans-serif; font-weight: 800; font-size: clamp(28px, 5vw, 44px); margin: 0 0 6px; }
    .route { color: rgba(247,245,239,0.72); font-size: 15px; margin: 0 0 32px; }
    .tl { position: relative; display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; padding-top: 22px; margin-bottom: 34px; }
    .rail { position: absolute; top: 9px; left: 10%; right: 10%; height: 2px; background: rgba(247,245,239,0.16); }
    .fill { height: 100%; width: ${pct}%; background: #f05c4c; }
    .st { position: relative; text-align: center; font-size: 11px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: rgba(247,245,239,0.45); padding-top: 10px; }
    .st .dot { position: absolute; top: -18px; left: 50%; transform: translateX(-50%); width: 12px; height: 12px; border-radius: 50%; background: #0a0b0c; border: 2px solid rgba(247,245,239,0.3); }
    .st.done { color: #f7f5ef; } .st.done .dot { background: #f05c4c; border-color: #f05c4c; }
    .st.cur { color: #f7f5ef; } .st.cur .dot { background: #f7f5ef; border-color: #f05c4c; box-shadow: 0 0 0 4px rgba(240,92,76,0.22); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 18px; padding: 22px 0; border-top: 1px solid rgba(247,245,239,0.14); border-bottom: 1px solid rgba(247,245,239,0.14); margin-bottom: 28px; }
    .k { font-size: 10px; font-weight: 700; letter-spacing: 0.14em; text-transform: uppercase; color: rgba(247,245,239,0.5); margin-bottom: 4px; }
    ul { list-style: none; padding: 0; margin: 0; border-left: 1px solid rgba(247,245,239,0.16); }
    li { position: relative; padding: 0 0 18px 18px; font-size: 13.5px; color: rgba(247,245,239,0.85); }
    li::before { content: ''; position: absolute; left: -4px; top: 5px; width: 7px; height: 7px; border-radius: 50%; background: #f05c4c; }
    .tm { display: block; font-size: 11px; color: rgba(247,245,239,0.48); margin-bottom: 2px; }
    .foot { margin-top: 32px; font-size: 11.5px; color: rgba(247,245,239,0.45); display: flex; justify-content: space-between; flex-wrap: wrap; gap: 12px; }
    a { color: #f05c4c; text-decoration: none; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="brand"><strong>IRONLINE TRACKING</strong><span class="badge">${escapeHtml(String(shipment.status).replace(/_/g, ' '))}</span></div>
    <h1>${escapeHtml(shipment.tracking_id)}</h1>
    <p class="route">${escapeHtml(shipment.origin)} &rarr; ${escapeHtml(shipment.destination)}</p>
    <div class="tl"><div class="rail"><div class="fill"></div></div>${stepsHtml}</div>
    <div class="grid">
      <div><div class="k">Mode</div>${escapeHtml(String(shipment.mode).toUpperCase())}</div>
      <div><div class="k">Weight</div>${escapeHtml(shipment.weight_tonnes)} MT</div>
      <div><div class="k">ETA</div>${escapeHtml(shipment.eta_date || 'Pending')}</div>
      <div><div class="k">Delivery Proof</div>${pod && pod.otp_verified ? ('Verified · ' + escapeHtml(pod.recipient_name)) : 'Pending'}</div>
    </div>
    <ul>${evHtml}</ul>
    <div class="foot"><span>Read-only shared link · Expires ${escapeHtml(expiresAt)}</span><a href="/">Visit IRONLINE &rarr;</a></div>
  </div>
</body>
</html>`;
}

module.exports = {
  round2,
  calculateInvoiceTotals,
  nextInvoiceNumber,
  verifyWebhookSignature,
  createPaymentOrder,
  renderInvoiceHtml,
  renderLrHtml,
  renderLabelHtml,
  buildEwayBillJson,
  renderNoteHtml,
  renderPublicTrackHtml
};
