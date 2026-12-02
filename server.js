import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { createDatabase } from './database.js';
import { isValidGtin } from './lib/gtin.js';
import { createHash, randomBytes, timingSafeEqual, createSign, createVerify, createPublicKey } from 'node:crypto';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config();

const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const EPOINT_PUBLIC_KEY = process.env.EPOINT_PUBLIC_KEY || '';
const EPOINT_PRIVATE_KEY = process.env.EPOINT_PRIVATE_KEY || '';
const PAYMENT_BASE_URL = process.env.PAYMENT_BASE_URL || `http://localhost:${PORT}`;
// Public identifiers and optional email delivery settings. Never expose provider secrets.
const GA_MEASUREMENT_ID = (process.env.GA_MEASUREMENT_ID || '').trim();
const PUBLIC_SITE_URL = (process.env.PUBLIC_SITE_URL || process.env.PAYMENT_BASE_URL || 'https://dreamgrind.store').replace(/\/+$/, '');
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const RESEND_FROM_EMAIL = process.env.RESEND_FROM_EMAIL || '';
const CART_RECOVERY_ENABLED = Boolean(RESEND_API_KEY && RESEND_FROM_EMAIL);
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const APPLE_CLIENT_ID = process.env.APPLE_CLIENT_ID || '';
const APPLE_TEAM_ID = process.env.APPLE_TEAM_ID || '';
const APPLE_KEY_ID = process.env.APPLE_KEY_ID || '';
const APPLE_PRIVATE_KEY = (process.env.APPLE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
const GOOGLE_AUTH_ENABLED = Boolean(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);
const APPLE_AUTH_ENABLED = Boolean(APPLE_CLIENT_ID && APPLE_TEAM_ID && APPLE_KEY_ID && APPLE_PRIVATE_KEY);
const GOOGLE_CLIENT_METADATA_URL = 'https://accounts.google.com/.well-known/openid-configuration';
const APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys';
// Azerbaijan checkout is enabled by default. Set AZERBAIJAN_CHECKOUT_ENABLED=false only for an emergency pause.
const AZERBAIJAN_CHECKOUT_ENABLED = process.env.AZERBAIJAN_CHECKOUT_ENABLED !== 'false';
const USD_TO_AZN = 1.70;
function effectiveProductPrice(product, now = Date.now()) {
  const current = Number(product?.price || 0);
  const compareAt = Number(product?.oldPrice || 0);
  if (compareAt > current && product?.saleEndsAt) {
    const end = Date.parse(product.saleEndsAt);
    if (Number.isFinite(end) && end <= now) return compareAt;
  }
  return current;
}
function normalizeVariantValue(value) {
  return String(value ?? '').trim().toLocaleLowerCase('en-US');
}
function findVariantCombination(product, color, size) {
  const variants = Array.isArray(product?.variantCombinations) ? product.variantCombinations : [];
  return variants.find(variant => normalizeVariantValue(variant.color) === normalizeVariantValue(color)
    && normalizeVariantValue(variant.size) === normalizeVariantValue(size)) || null;
}
function effectiveVariantPrice(product, variant, now = Date.now()) {
  if (!variant) return effectiveProductPrice(product, now);
  const current = Number(product?.price || 0);
  const compareAt = Number(product?.oldPrice || 0);
  const variantPrice = Number(variant.price || 0);
  if (compareAt > current && current > 0 && product?.saleEndsAt) {
    const end = Date.parse(product.saleEndsAt);
    if (Number.isFinite(end) && end <= now) return Number((variantPrice * compareAt / current).toFixed(2));
  }
  return Number(variantPrice.toFixed(2));
}

// Market prices are stored in their local currencies. Epoint checkout settles in AZN.
const CURRENCY_TO_AZN = { US: USD_TO_AZN, CA: USD_TO_AZN / 1.36, UK: USD_TO_AZN / 0.75, AZ: 1 };
function countryCodeFromName(country) {
  if (country === 'Canada') return 'CA';
  if (country === 'United Kingdom') return 'UK';
  if (country === 'Azerbaijan') return 'AZ';
  return 'US';
}

// Checkout receives the national part from the browser and stores one canonical E.164 number.
function normalizePhoneForCountry(country, value) {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);

  if (country === 'Azerbaijan') {
    if (digits.startsWith('994')) digits = digits.slice(3);
    if (digits.startsWith('0')) digits = digits.slice(1);
    return /^\d{9}$/.test(digits) ? `+994${digits}` : null;
  }

  if (country === 'United States' || country === 'Canada') {
    if (digits.startsWith('1') && digits.length === 11) digits = digits.slice(1);
    return /^\d{10}$/.test(digits) ? `+1${digits}` : null;
  }

  if (country === 'United Kingdom') {
    if (digits.startsWith('44')) digits = digits.slice(2);
    if (digits.startsWith('0')) digits = digits.slice(1);
    return /^\d{9,10}$/.test(digits) ? `+44${digits}` : null;
  }

  return null;
}
function isProductAvailableForCountry(product, country) {
  const code = countryCodeFromName(country);
  if (code === 'AZ') return product?.availabilityByCountry?.AZ === true && Number(product?.countryPrices?.AZ) > 0;
  return product?.availabilityByCountry?.[code] !== false;
}
function effectiveProductPriceForCountry(product, country, now = Date.now()) {
  const code = countryCodeFromName(country);
  const usdAmount = effectiveProductPrice(product, now);
  if (code === 'US') return usdAmount;
  const configured = Number(product?.countryPrices?.[code]);
  // Azerbaijan's Admin-entered final AZN price is the exact customer price.
  if (code === 'AZ') return Number.isFinite(configured) && configured > 0 ? Number(configured.toFixed(2)) : 0;
  const baseUsd = Number(product?.price || 0);
  if (Number.isFinite(configured) && configured > 0 && baseUsd > 0) return Number((configured * usdAmount / baseUsd).toFixed(2));
  const rate = code === 'CA' ? 1.36 : 0.75;
  return Number((usdAmount * rate).toFixed(2));
}
function effectiveVariantPriceForCountry(product, variant, country, now = Date.now()) {
  const code = countryCodeFromName(country);
  const usdAmount = effectiveVariantPrice(product, variant, now);
  if (code === 'US') return usdAmount;
  const configured = Number(product?.countryPrices?.[code]);
  // Azerbaijan variants use the exact Admin-entered all-in AZN price too.
  if (code === 'AZ') return Number.isFinite(configured) && configured > 0 ? Number(configured.toFixed(2)) : 0;
  const baseUsd = Number(product?.price || 0);
  if (Number.isFinite(configured) && configured > 0 && baseUsd > 0) return Number((configured * usdAmount / baseUsd).toFixed(2));
  const rate = code === 'CA' ? 1.36 : 0.75;
  return Number((usdAmount * rate).toFixed(2));
}
function validateVariantCombinations(variants) {
  if (!Array.isArray(variants) || variants.length === 0) return null;
  const seen = new Set();
  for (const variant of variants) {
    const color = normalizeVariantValue(variant.color);
    const size = normalizeVariantValue(variant.size);
    if (!color && !size) return 'Each variant must include a color or a size.';
    const key = JSON.stringify([color, size]);
    if (seen.has(key)) return 'Each color/size combination must be unique.';
    seen.add(key);
  }
  const hasColor = variants.some(v => normalizeVariantValue(v.color));
  const hasNoColor = variants.some(v => !normalizeVariantValue(v.color));
  const hasSize = variants.some(v => normalizeVariantValue(v.size));
  const hasNoSize = variants.some(v => !normalizeVariantValue(v.size));
  if (hasColor && hasNoColor) return 'Use a color for every variant, or omit color for every variant.';
  if (hasSize && hasNoSize) return 'Use a size for every variant, or omit size for every variant.';
  return null;
}
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error('JWT_SECRET must be set and at least 32 characters long.');
  process.exit(1);
}
if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
  console.error('ADMIN_EMAIL and ADMIN_PASSWORD must be set in .env before starting.');
  process.exit(1);
}

const db = await createDatabase();
db.data.checkoutTokens ||= {};
db.data.orderTrackingTokens ||= {};
db.data.reviews ||= [];
db.data.cartRecoveries ||= [];

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false
}));
app.use((req, res, next) => {
  const policy = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self' https://epoint.az https://appleid.apple.com",
    "img-src 'self' data: blob: https://images.unsplash.com https://*.unsplash.com",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self' 'unsafe-inline' https://www.googletagmanager.com",
    "connect-src 'self' https://www.google-analytics.com https://analytics.google.com https://www.googletagmanager.com https://epoint.az",
    "font-src 'self' data:",
    "frame-src https://epoint.az",
    "upgrade-insecure-requests"
  ].join('; ');
  res.setHeader('Content-Security-Policy-Report-Only', policy);
  next();
});
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());
app.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: 'draft-8', legacyHeaders: false }));

function escapeXml(value) {
  return String(value ?? '').replace(/[<>&"']/g, ch => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[ch]));
}
app.get('/robots.txt', (_req, res) => {
  res.type('text/plain').send(`User-agent: *
Allow: /
Disallow: /admin.html
Disallow: /api/
Sitemap: ${PUBLIC_SITE_URL}/sitemap.xml
`);
});
app.get('/sitemap.xml', (_req, res) => {
  const urls = [`${PUBLIC_SITE_URL}/`];
  const markets = [
    { code: 'US', country: 'United States' },
    { code: 'CA', country: 'Canada' },
    { code: 'UK', country: 'United Kingdom' },
    { code: 'AZ', country: 'Azerbaijan' }
  ];
  for (const product of db.data.products) {
    if (!product || product.id == null) continue;
    for (const market of markets) {
      if (isProductAvailableForCountry(product, market.country) && effectiveProductPriceForCountry(product, market.country) > 0) {
        urls.push(`${PUBLIC_SITE_URL}/?product=${encodeURIComponent(product.id)}&country=${market.code}`);
      }
    }
  }
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map(url => `<url><loc>${escapeXml(url)}</loc></url>`).join('')}</urlset>`;
  res.type('application/xml').set('Cache-Control', 'public, max-age=900').send(body);
});
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function createPaymentReceipt(order) {
  const issuedAt = order.paymentUpdatedAt || new Date().toISOString();
  const year = new Date(issuedAt).getUTCFullYear() || new Date().getUTCFullYear();
  const discount = Math.max(0, Number(order.loyaltyDiscountAzn) || 0);
  const items = (Array.isArray(order.items) ? order.items : []).map(item => {
    const unitPrice = Number(item.unitPrice) || 0;
    const quantity = Math.max(1, Number(item.qty) || 1);
    return {
      title: String(item.title || 'Product'),
      variant: item.variant ? String(item.variant) : null,
      quantity,
      unitPrice,
      lineTotal: Number((unitPrice * quantity).toFixed(2))
    };
  });
  const inferredGross = items.reduce((sum, item) => sum + item.lineTotal, 0);
  const explicitTax = order.vatAmount ?? order.taxAmount;
  const taxAmount = explicitTax === null || explicitTax === undefined || !Number.isFinite(Number(explicitTax))
    ? null
    : Number(Number(explicitTax).toFixed(2));
  return {
    type: 'merchant_payment_receipt',
    number: 'DG-RCP-' + year + '-' + String(order.id).replace(/[^a-z0-9]/gi, '').toUpperCase(),
    issuedAt,
    orderId: String(order.id),
    seller: {
      name: String(process.env.BUSINESS_LEGAL_NAME || 'DreamGrind'),
      taxId: String(process.env.BUSINESS_TAX_ID || ''),
      address: String(process.env.BUSINESS_ADDRESS || ''),
      website: PUBLIC_SITE_URL
    },
    customer: {
      name: String(order.name || ''),
      email: String(order.email || ''),
      phone: String(order.phone || ''),
      address: [order.address, order.addressLine2, order.city, order.state || order.region || order.province, order.zip || order.zipCode || order.postalCode || order.postal_code, order.country].filter(Boolean).join(', ')
    },
    items,
    grossSubtotal: Number(Number(order.grossSubtotalAzn ?? inferredGross).toFixed(2)),
    discount,
    subtotal: Number(Number(order.subtotal ?? Math.max(0, inferredGross - discount)).toFixed(2)),
    shipping: Number(Number(order.shipping || 0).toFixed(2)),
    taxAmount,
    taxRate: order.taxRate == null ? null : Number(order.taxRate),
    amountPaid: Number(Number(order.paymentAmount ?? order.total ?? 0).toFixed(2)),
    currency: 'AZN',
    paymentProvider: 'Epoint',
    transactionId: order.paymentTransaction ? String(order.paymentTransaction) : null
  };
}

function ensurePaymentReceipt(order) {
  if (!order || order.receipt) return false;
  if (!['Paid', 'Refunded'].includes(order.paymentStatus)) return false;
  if (!order.paymentTransaction && !(Number(order.paymentAmount) > 0)) return false;
  order.receipt = createPaymentReceipt(order);
  return true;
}

function paymentReceiptAvailable(order) {
  return Boolean(order && (order.receipt || (
    ['Paid', 'Refunded'].includes(order.paymentStatus) &&
    (order.paymentTransaction || Number(order.paymentAmount) > 0)
  )));
}

function renderPaymentReceiptHtml(order) {
  const receipt = order.receipt || createPaymentReceipt(order);
  const isAz = order.country === 'Azerbaijan';
  const e = escapeHtml;
  const money = value => Number(value || 0).toLocaleString(isAz ? 'az-AZ' : 'en-GB', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }) + ' AZN';
  const dateText = new Date(receipt.issuedAt).toLocaleString(isAz ? 'az-AZ' : 'en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short'
  });
  const refunded = order.paymentStatus === 'Refunded';
  const labels = isAz ? {
    title: 'Ödəniş qəbzi', receiptNo: 'Qəbz nömrəsi', orderNo: 'Sifariş nömrəsi',
    date: 'Tarix', customer: 'Müştəri', delivery: 'Çatdırılma ünvanı',
    product: 'Məhsul', quantity: 'Say', unit: 'Vahid qiymət', amount: 'Məbləğ',
    subtotal: 'Məhsulların cəmi', discount: 'Grind Points endirimi',
    shipping: 'Çatdırılma', tax: 'ƏDV / vergi', taxUnknown: 'Ayrıca göstərilməyib',
    paid: 'Yekun ödənilib', method: 'Ödəniş üsulu', transaction: 'Əməliyyat ID-si',
    status: 'Status', paidStatus: 'Ödənilib', refundedStatus: 'Geri qaytarılıb',
    print: 'PDF kimi saxla / Çap et', printHint: 'Açılan pəncərədə “PDF kimi saxla” seçin.',
    note: 'Bu sənəd Epoint vasitəsilə həyata keçirilmiş ödənişi təsdiqləyən DreamGrind ödəniş qəbzidir. Dövlətin fiskal e-kassa çeki və ya elektron vergi hesab-fakturası deyil.',
    thanks: 'DreamGrind seçiminiz üçün təşəkkür edirik!'
  } : {
    title: 'Payment Receipt', receiptNo: 'Receipt number', orderNo: 'Order number',
    date: 'Date', customer: 'Customer', delivery: 'Delivery address',
    product: 'Product', quantity: 'Qty', unit: 'Unit price', amount: 'Amount',
    subtotal: 'Items subtotal', discount: 'Grind Points discount',
    shipping: 'Shipping', tax: 'VAT / tax', taxUnknown: 'Not separately itemised',
    paid: 'Total paid', method: 'Payment method', transaction: 'Transaction ID',
    status: 'Status', paidStatus: 'Paid', refundedStatus: 'Refunded',
    print: 'Save as PDF / Print', printHint: 'Choose “Save as PDF” in the print dialog.',
    note: 'This is a DreamGrind payment receipt confirming payment through Epoint. It is not a state-issued fiscal e-cash-register receipt or an electronic tax invoice.',
    thanks: 'Thank you for shopping with DreamGrind.'
  };
  const rows = receipt.items.map(item =>
    '<tr><td><strong>' + e(item.title) + '</strong>' +
      (item.variant ? '<small>' + e(item.variant) + '</small>' : '') +
    '</td><td class="numeric">' + e(item.quantity) + '</td><td class="numeric">' +
      e(money(item.unitPrice)) + '</td><td class="numeric">' + e(money(item.lineTotal)) + '</td></tr>'
  ).join('');
  const sellerMeta = [
    receipt.seller.taxId ? (isAz ? 'VÖEN: ' : 'Tax ID: ') + e(receipt.seller.taxId) : '',
    receipt.seller.address ? e(receipt.seller.address) : '',
    receipt.seller.website ? e(receipt.seller.website) : ''
  ].filter(Boolean).join('<br>');
  const customerMeta = [
    '<strong>' + e(receipt.customer.name) + '</strong>',
    e(receipt.customer.email),
    e(receipt.customer.phone),
    receipt.customer.address ? e(receipt.customer.address) : ''
  ].filter(Boolean).join('<br>');
  const discountRow = receipt.discount > 0
    ? '<div class="total-row"><span>' + e(labels.discount) + '</span><strong>−' + e(money(receipt.discount)) + '</strong></div>'
    : '';
  const shippingRow = receipt.shipping > 0
    ? '<div class="total-row"><span>' + e(labels.shipping) + '</span><strong>' + e(money(receipt.shipping)) + '</strong></div>'
    : '';
  const taxRow = receipt.taxAmount === null
    ? '<div class="total-row muted"><span>' + e(labels.tax) + '</span><span>' + e(labels.taxUnknown) + '</span></div>'
    : '<div class="total-row"><span>' + e(labels.tax) + '</span><strong>' + e(money(receipt.taxAmount)) + '</strong></div>';
  const transactionRow = receipt.transactionId
    ? '<div class="meta-row"><span>' + e(labels.transaction) + '</span><strong>' + e(receipt.transactionId) + '</strong></div>'
    : '';
  return [
    '<!doctype html><html lang="' + (isAz ? 'az' : 'en') + '"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">',
    '<title>' + e(labels.title) + ' ' + e(receipt.number) + ' | DreamGrind</title>',
    '<style>',
    '*{box-sizing:border-box}body{margin:0;background:#eef2f5;color:#172b3a;font-family:Arial,Helvetica,sans-serif}',
    '.toolbar{max-width:850px;margin:24px auto 12px;display:flex;justify-content:flex-end;gap:12px;align-items:center;padding:0 18px}',
    '.toolbar button{border:0;border-radius:9px;background:#102b3f;color:#fff;padding:12px 18px;font-weight:700;font-size:14px;cursor:pointer}',
    '.toolbar span{font-size:12px;color:#667784}.sheet{max-width:850px;margin:0 auto 36px;background:#fff;border:1px solid #e1e8ed;border-radius:16px;padding:48px 54px;box-shadow:0 18px 60px rgba(17,42,62,.08)}',
    '.head{display:flex;justify-content:space-between;gap:24px;align-items:flex-start;border-bottom:2px solid #102b3f;padding-bottom:26px}',
    '.brand{font-size:26px;font-weight:800;letter-spacing:-.7px;color:#102b3f}.eyebrow{font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#0c8c88;font-weight:800;margin-top:9px}',
    'h1{font-size:25px;margin:0 0 10px;text-align:right}.status{display:inline-block;padding:7px 12px;border-radius:20px;background:' + (refunded ? '#fff0ed' : '#e7f7f1') + ';color:' + (refunded ? '#a63f2c' : '#147454') + ';font-size:11px;font-weight:800;letter-spacing:.7px;text-transform:uppercase}',
    '.receipt-no{text-align:right;font-size:12px;color:#697987;line-height:1.8;margin-top:12px}.details{display:grid;grid-template-columns:1fr 1fr;gap:24px;padding:26px 0}',
    '.detail-label{font-size:10px;letter-spacing:1.5px;text-transform:uppercase;color:#71808c;font-weight:800;margin-bottom:9px}.detail-value{font-size:13px;line-height:1.8;overflow-wrap:anywhere}',
    'table{width:100%;border-collapse:collapse;margin-top:8px}th{background:#f4f7f9;text-align:left;color:#647481;font-size:10px;text-transform:uppercase;letter-spacing:.9px;padding:13px 10px}td{padding:15px 10px;border-bottom:1px solid #e8edf0;font-size:12px;vertical-align:top}td small{display:block;color:#71808c;margin-top:4px}.numeric{text-align:right;white-space:nowrap}',
    '.summary{width:min(100%,360px);margin:22px 0 0 auto}.total-row{display:flex;justify-content:space-between;gap:16px;padding:9px 0;border-bottom:1px solid #edf0f2;font-size:12px}.total-row strong{white-space:nowrap}.muted{color:#778692}',
    '.grand{margin-top:8px;background:#102b3f;color:#fff;border-radius:10px;padding:16px;font-size:14px}.grand strong{font-size:20px}',
    '.payment{margin-top:26px;border-top:1px solid #e7ecef;padding-top:18px}.meta-row{display:flex;justify-content:space-between;gap:16px;padding:7px 0;font-size:12px}.meta-row span{color:#71808c}.meta-row strong{text-align:right;overflow-wrap:anywhere}',
    '.notice{margin-top:24px;background:#f7f9fa;border:1px solid #e7ecef;border-radius:10px;padding:14px;color:#5e6e79;font-size:11px;line-height:1.6}.foot{text-align:center;margin-top:26px;color:#72818c;font-size:11px}',
    '@media(max-width:620px){.toolbar{margin-top:14px;flex-direction:column;align-items:stretch}.toolbar button{width:100%}.sheet{margin:0 10px 20px;padding:26px 18px;border-radius:12px}.head{flex-direction:column}.head-right{width:100%}h1,.receipt-no{text-align:left}.details{grid-template-columns:1fr;gap:16px}.numeric{white-space:normal}th,td{padding:10px 6px;font-size:10px}}',
    '@page{size:A4;margin:14mm}@media print{body{background:#fff}.toolbar{display:none}.sheet{max-width:none;margin:0;padding:0;border:0;border-radius:0;box-shadow:none}.notice{break-inside:avoid}tr{break-inside:avoid}}',
    '</style></head><body>',
    '<div class="toolbar"><span>' + e(labels.printHint) + '</span><button type="button" onclick="window.print()">' + e(labels.print) + '</button></div>',
    '<main class="sheet"><header class="head"><div><div class="brand">DreamGrind</div><div class="eyebrow">' + e(labels.title) + '</div>',
    sellerMeta ? '<div class="detail-value muted" style="margin-top:13px">' + sellerMeta + '</div>' : '',
    '</div><div class="head-right"><h1>' + e(labels.title) + '</h1><div style="text-align:right"><span class="status">' + e(refunded ? labels.refundedStatus : labels.paidStatus) + '</span></div>',
    '<div class="receipt-no">' + e(labels.receiptNo) + ': <strong>' + e(receipt.number) + '</strong><br>' + e(labels.orderNo) + ': <strong>' + e(order.id) + '</strong><br>' + e(labels.date) + ': ' + e(dateText) + '</div></div></header>',
    '<section class="details"><div><div class="detail-label">' + e(labels.customer) + '</div><div class="detail-value">' + customerMeta + '</div></div>',
    '<div><div class="detail-label">' + e(labels.delivery) + '</div><div class="detail-value">' + e(receipt.customer.address || '—') + '</div></div></section>',
    '<table><thead><tr><th>' + e(labels.product) + '</th><th class="numeric">' + e(labels.quantity) + '</th><th class="numeric">' + e(labels.unit) + '</th><th class="numeric">' + e(labels.amount) + '</th></tr></thead><tbody>',
    rows || '<tr><td colspan="4">—</td></tr>',
    '</tbody></table><section class="summary">',
    '<div class="total-row"><span>' + e(labels.subtotal) + '</span><strong>' + e(money(receipt.grossSubtotal)) + '</strong></div>',
    discountRow, shippingRow, taxRow,
    '<div class="total-row grand"><span>' + e(labels.paid) + '</span><strong>' + e(money(receipt.amountPaid)) + '</strong></div></section>',
    '<section class="payment"><div class="meta-row"><span>' + e(labels.method) + '</span><strong>' + e(receipt.paymentProvider) + '</strong></div>',
    transactionRow, '<div class="meta-row"><span>' + e(labels.status) + '</span><strong>' + e(refunded ? labels.refundedStatus : labels.paidStatus) + '</strong></div></section>',
    '<div class="notice">' + e(labels.note) + '</div><div class="foot">' + e(labels.thanks) + '<br>' + e(receipt.seller.website || 'DreamGrind') + '</div></main></body></html>'
  ].join('');
}

function renderProductLandingPage(product, countryCode) {
  const markets = { US:{country:'United States',currency:'USD',locale:'en-US'}, CA:{country:'Canada',currency:'CAD',locale:'en-CA'}, UK:{country:'United Kingdom',currency:'GBP',locale:'en-GB'}, AZ:{country:'Azerbaijan',currency:'AZN',locale:'az-AZ'} };
  const market = markets[countryCode] || markets.US;
  const available = isProductAvailableForCountry(product, market.country);
  const variants = Array.isArray(product.variantCombinations) ? product.variantCombinations : [];
  const prices = variants.length ? variants.map(v => effectiveVariantPriceForCountry(product,v,market.country)).filter(v => Number.isFinite(v) && v > 0) : [effectiveProductPriceForCountry(product,market.country)].filter(v => Number.isFinite(v) && v > 0);
  const price = prices.length ? Math.min(...prices) : 0;
  const images = (Array.isArray(product.images) ? product.images : []).concat(product.image || []).filter(value => { try { const parsed = new URL(String(value || '')); return parsed.protocol === 'http:' || parsed.protocol === 'https:'; } catch { return false; } }).slice(0,8);
  const image = images[0] || '';
  const title = String(product.title || 'DreamGrind product');
  const description = String(product.description || ('Explore ' + title + ' at DreamGrind.')).replace(/<[^>]*>/g,' ').replace(/\\s+/g,' ').trim().slice(0,300);
  const url = PUBLIC_SITE_URL + '/?product=' + encodeURIComponent(product.id) + '&country=' + countryCode;
  const priceText = price > 0 ? new Intl.NumberFormat(market.locale,{style:'currency',currency:market.currency}).format(price) : 'Unavailable';
  const inStock = available && Number(product.stock) > 0;
  const offer = { '@type': variants.length ? 'AggregateOffer' : 'Offer', url, priceCurrency:market.currency, ...(variants.length ? {lowPrice:Number(Math.min(...prices).toFixed(2)),highPrice:Number(Math.max(...prices).toFixed(2)),offerCount:prices.length} : {price:Number(price.toFixed(2))}), availability:inStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock' };
  const schema = { '@context':'https://schema.org', '@type':'Product', name:title, description, image:images, sku:String(product.id), offers:offer, ...(product.brand ? {brand:{'@type':'Brand',name:String(product.brand).slice(0,100)}} : {}), ...(isValidGtin(product.gtin) ? {gtin:String(product.gtin)} : {}), ...(product.mpn ? {mpn:String(product.mpn).slice(0,100)} : {}) };
  const breadcrumb = { '@context':'https://schema.org', '@type':'BreadcrumbList', itemListElement:[{'@type':'ListItem',position:1,name:'Home',item:PUBLIC_SITE_URL + '/'},{'@type':'ListItem',position:2,name:String(product.category || 'Shop'),item:PUBLIC_SITE_URL + '/#shop'},{'@type':'ListItem',position:3,name:title,item:url}] };
  const esc = escapeHtml;
  const gallery = images.map((src,i) => '<img src="' + esc(src) + '" alt="' + esc(title) + ' - image ' + (i+1) + '" loading="' + (i ? 'lazy' : 'eager') + '" decoding="async" style="width:100%;max-width:520px;aspect-ratio:1/1;object-fit:contain">').join('');
  const head = '<!doctype html><html lang="' + (countryCode === 'AZ' ? 'az' : 'en') + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#071a2c"><title>' + esc(title) + ' | DreamGrind</title><meta name="description" content="' + esc(description) + '"><link rel="canonical" href="' + esc(url) + '"><meta property="og:type" content="product"><meta property="og:title" content="' + esc(title) + ' | DreamGrind"><meta property="og:description" content="' + esc(description) + '"><meta property="og:url" content="' + esc(url) + '">' + (image ? '<meta property="og:image" content="' + esc(image) + '">' : '') + '<meta name="twitter:card" content="summary_large_image"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/style.css?v=20261127-edit-v1"><link rel="stylesheet" href="/dreamgrind-premium.css?v=20261127-center-v3"><link rel="stylesheet" href="/growth.css?v=20261127-edit-v1"><script type="application/ld+json">' + JSON.stringify(schema).replace(/</g,'\\u003c') + '</script><script type="application/ld+json">' + JSON.stringify(breadcrumb).replace(/</g,'\\u003c') + '</script></head>';
  return head + '<body><main style="max-width:1180px;margin:32px auto;padding:24px"><a href="/">DreamGrind</a><nav aria-label="Breadcrumb"><a href="/">Home</a> / <a href="/#shop">' + esc(product.category || 'Shop') + '</a> / ' + esc(title) + '</nav><article style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:32px;margin-top:28px"><div>' + gallery + '</div><div><p style="text-transform:uppercase;letter-spacing:.16em;color:#0b8984;font-size:11px;font-weight:800">' + esc(product.category || 'DreamGrind') + '</p><h1>' + esc(title) + '</h1><p>' + esc(description) + '</p><p style="font-size:26px;font-weight:800">' + esc(priceText) + '</p><p>' + (inStock ? 'Available to order' : 'Currently unavailable') + '</p><p>Secure payment by Epoint. Delivery information is shown before checkout.</p><a href="/?product=' + encodeURIComponent(product.id) + '&country=' + countryCode + '" style="display:inline-flex;padding:14px 20px;border-radius:12px;background:#071a2c;color:white;text-decoration:none;font-weight:800">View product and buy</a></div></article></main><script>try{localStorage.setItem("dg_country",' + JSON.stringify(countryCode) + ')}catch(e){}</script></body></html>';
}
app.get('/', (req,res,next) => {
  if (req.query.product == null) return next();
  const id = Number(req.query.product);
  if (!Number.isInteger(id) || id < 1) return next();
  const product = db.data.products.find(item => Number(item.id) === id);
  if (!product) return next();
  const requested = String(req.query.country || 'US').toUpperCase();
  const country = ['US','CA','UK','AZ'].includes(requested) ? requested : 'US';
  res.set('Cache-Control','public, max-age=60, stale-while-revalidate=300').type('html').send(renderProductLandingPage(product,country));
});
app.use(express.static(path.join(__dirname, 'public'), { index: false, maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0 }));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false });
const orderLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Too many checkout attempts. Please try again shortly.' } });
const contactLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 6, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Too many messages. Please try again later.' } });
const reviewLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Too many review attempts. Please try again later.' } });
const cartRecoveryLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 8, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Too many cart reminder requests. Please try again later.' } });
const emailSchema = z.string().trim().email().max(254);
const registerSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: emailSchema,
  password: z.string().min(8).max(128)
});
const loginSchema = z.object({ email: emailSchema, password: z.string().min(1).max(128) });
const orderSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: emailSchema,
  phone: z.string().trim().min(7).max(20),
  address: z.string().trim().min(5).max(200),
  city: z.string().trim().min(2).max(120),
  state: z.string().trim().max(120).optional(),
region: z.string().trim().max(120).optional(),
province: z.string().trim().max(120).optional(),

zip: z.string().trim().max(30).optional(),
zipCode: z.string().trim().max(30).optional(),
postalCode: z.string().trim().max(30).optional(),
postal_code: z.string().trim().max(30).optional(),
  addressLine2: z.string().trim().max(180).optional(),
  deliveryNotes: z.string().trim().max(500).optional(),
  country: z.enum(['United States', 'Canada', 'United Kingdom', 'Azerbaijan']),
  items: z.array(z.object({ id: z.coerce.number().int().positive(), qty: z.coerce.number().int().min(1).max(20), variant: z.string().max(180).nullable().optional(), variantColor: z.string().trim().max(60).nullable().optional(), variantSize: z.string().trim().max(60).nullable().optional() })).min(1).max(50),
  redeemGrindPoints: z.coerce.number().int().min(0).max(10000000).optional()
}).superRefine((data, ctx) => {
  // A postal/ZIP code is required for every destination. Accept legacy field aliases,
  // but reject missing, whitespace-only, or implausibly short values server-side.
  const postalCode = [data.zip, data.zipCode, data.postalCode, data.postal_code]
    .map(value => String(value || '').trim())
    .find(value => value.length >= 2);
  if (!postalCode) {
    ctx.addIssue({
      code: 'custom',
      path: ['zip'],
      message: 'Postal code is required.'
    });
  }
});
const messageSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  email: emailSchema.optional(),
  text: z.string().trim().min(1).max(2000)
});
function oauthBase64Url(value) {
  return Buffer.from(value).toString('base64').replace(/=/g, '').replace(/\\+/g, '-').replace(/\\//g, '_');
}
function decodeJwtPayloadPart(value) {
  return JSON.parse(Buffer.from(String(value).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
}
async function verifyProviderIdToken(token, provider, expectedNonce = '') {
  const [headerPart, payloadPart, signaturePart] = String(token || '').split('.');
  if (!headerPart || !payloadPart || !signaturePart) throw new Error('Invalid identity token.');
  const header = decodeJwtPayloadPart(headerPart);
  const claims = decodeJwtPayloadPart(payloadPart);
  const config = provider === 'google'
    ? { alg: 'RS256', kty: 'RSA', issuers: ['https://accounts.google.com', 'accounts.google.com'], audience: GOOGLE_CLIENT_ID, jwks: 'https://www.googleapis.com/oauth2/v3/certs' }
    : { alg: 'RS256', kty: 'RSA', issuers: ['https://appleid.apple.com'], audience: APPLE_CLIENT_ID, jwks: 'https://appleid.apple.com/auth/keys' };
  if (header.alg !== config.alg) throw new Error('Identity token algorithm is not supported.');
  if (!config.issuers.includes(claims.iss) || claims.aud !== config.audience || !claims.sub) throw new Error('Identity token claims are invalid.');
  if (Number(claims.exp || 0) <= Math.floor(Date.now() / 1000)) throw new Error('Identity token has expired.');
  if (expectedNonce && claims.nonce !== expectedNonce && claims.nonce !== createHash('sha256').update(expectedNonce).digest('hex')) throw new Error('Identity token nonce did not match.');
  const jwksResponse = await fetch(config.jwks);
  const jwks = await jwksResponse.json();
  if (!jwksResponse.ok || !Array.isArray(jwks.keys)) throw new Error('Unable to load identity provider signing keys.');
  const jwk = jwks.keys.find(item => item.kid === header.kid && item.kty === config.kty && (config.kty !== 'EC' || item.crv === 'P-256'));
  if (!jwk) throw new Error('Identity token signing key was not found.');
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  const verifier = createVerify('RSA-SHA256');
  verifier.update(headerPart + '.' + payloadPart);
  verifier.end();
  const normalizedSignature = signaturePart.replace(/-/g, '+').replace(/_/g, '/');
  const signature = Buffer.from(normalizedSignature + '='.repeat((4 - normalizedSignature.length % 4) % 4), 'base64');
  const signatureValid = verifier.verify(key, signature);
  if (!signatureValid) throw new Error('Identity token signature is invalid.');
  return claims;
}
function appleClientSecret() {
  if (!APPLE_AUTH_ENABLED) throw new Error('Apple Sign in is not configured.');
  const now = Math.floor(Date.now() / 1000);
  const header = oauthBase64Url(JSON.stringify({ alg: 'ES256', kid: APPLE_KEY_ID }));
  const payload = oauthBase64Url(JSON.stringify({
    iss: APPLE_TEAM_ID, iat: now, exp: now + 300,
    aud: 'https://appleid.apple.com', sub: APPLE_CLIENT_ID
  }));
  const unsigned = header + '.' + payload;
  const signature = createSign('SHA256').update(unsigned).sign({ key: APPLE_PRIVATE_KEY, dsaEncoding: 'ieee-p1363' });
  return unsigned + '.' + oauthBase64Url(signature);
}
function oauthStateCookie(res, provider, state, nonce = '') {
  res.cookie('dg_oauth_state', JSON.stringify({ provider, state, nonce }), {
    httpOnly: true,
    secure: true,
    sameSite: provider === 'apple' ? 'none' : 'lax',
    maxAge: 10 * 60 * 1000,
    path: '/'
  });
}
function verifyOAuthState(req, res, provider, receivedState) {
  const stored = req.cookies?.dg_oauth_state;
  if (!stored || !receivedState) return false;
  try {
    const parsed = JSON.parse(stored);
    const valid = parsed.provider === provider && parsed.state === receivedState;
    res.clearCookie('dg_oauth_state', { httpOnly: true, secure: true, sameSite: provider === 'apple' ? 'none' : 'lax', path: '/' });
    return valid ? parsed : false;
  } catch {
    res.clearCookie('dg_oauth_state', { httpOnly: true, secure: true, sameSite: provider === 'apple' ? 'none' : 'lax', path: '/' });
    return false;
  }
}
async function findOrCreateSocialUser({ provider, subject, email, name }) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!subject || !email || !emailSchema.safeParse(normalizedEmail).success) throw new Error('The identity provider did not return a verified email address.');
  const providerKey = provider === 'google' ? 'googleId' : 'appleId';
  let user = db.data.users.find(item => item[providerKey] === subject);
  if (user) {
    if (user.email !== normalizedEmail) {
      if (db.data.users.some(item => item.id !== user.id && item.email === normalizedEmail)) throw new Error('This email already belongs to another account. Sign in with your existing method first.');
      user.email = normalizedEmail;
    }
  } else {
    user = db.data.users.find(item => item.email === normalizedEmail);
    if (user) {
      if (user[providerKey] && user[providerKey] !== subject) throw new Error('This email is already linked to a different social account.');
      user[providerKey] = subject;
      if (!user.name && name) user.name = String(name).slice(0, 80);
    } else {
      user = {
        id: nextId('USR', db.data.users),
        name: String(name || normalizedEmail.split('@')[0]).trim().slice(0, 80) || 'Customer',
        email: normalizedEmail, passwordHash: null, role: 'customer', loyaltyPoints: 0,
        [providerKey]: subject, createdAt: new Date().toISOString()
      };
      db.data.users.push(user);
    }
  }
  user[providerKey] = subject;
  await db.write();
  return user;
}
function safeReturnPath(value) {
  const path = String(value || '/');
  return path.startsWith('/') && !path.startsWith('//') && !path.includes('\\\\') ? path : '/';
}

function createEpointSignature(data) {
  if (!EPOINT_PRIVATE_KEY) {
    throw new Error('EPOINT_PRIVATE_KEY is not configured.');
  }

  return createHash('sha1')
    .update(EPOINT_PRIVATE_KEY + data + EPOINT_PRIVATE_KEY, 'utf8')
    .digest('base64');
}

function encodeEpointData(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}async function createEpointPayment({
  orderId,
  amount,
  description
}) {
  if (!EPOINT_PUBLIC_KEY || !EPOINT_PRIVATE_KEY) {
    throw new Error('Epoint keys are not configured yet.');
  }
  const payload = {
  public_key: EPOINT_PUBLIC_KEY,
  amount: Number(amount).toFixed(2),
  currency: 'AZN',
  language: 'en',
  order_id: String(orderId),
  description: description || `DreamGrind order ${orderId}`,
  success_redirect_url: `${PAYMENT_BASE_URL}/?payment=success&order_id=${encodeURIComponent(orderId)}`,
  error_redirect_url: `${PAYMENT_BASE_URL}/?payment=error&order_id=${encodeURIComponent(orderId)}`
};
  

  const data = encodeEpointData(payload);
  const signature = createEpointSignature(data);

  const response = await fetch('https://epoint.az/api/1/request', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({
      data,
      signature
    })
  });

  const result = await response.json();

  if (!response.ok || result.status !== 'success' || !result.redirect_url) {
    throw new Error(result.message || 'Epoint payment request failed.');
  }

  return result;
}
function signUser(user) {
  return jwt.sign({ sub: user.id, role: user.role, email: user.email }, JWT_SECRET, { expiresIn: '7d' });
}
function setSession(res, user) {
  res.cookie('dg_session', signUser(user), {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/'
  });
}
const GRIND_POINTS_PER_AZN = 1;
const GRIND_POINTS_PER_AZN_REWARD = 100;
const GRIND_POINTS_MAX_REDEMPTION_RATE = 0.10;
function getGrindPointsBalance(user) {
  return Math.max(0, Math.floor(Number(user?.loyaltyPoints) || 0));
}
function restoreGrindPointsRedemption(order) {
  if (!order || !Number(order.loyaltyPointsRedeemed) || order.loyaltyPointsRedemptionRestoredAt) return;
  const user = order.userId ? db.data.users.find(item => item.id === order.userId) : null;
  if (user) user.loyaltyPoints = getGrindPointsBalance(user) + Math.max(0, Math.floor(Number(order.loyaltyPointsRedeemed) || 0));
  order.loyaltyPointsRefunded = Math.max(0, Math.floor(Number(order.loyaltyPointsRedeemed) || 0));
  order.loyaltyPointsRefundedAt = new Date().toISOString();
  order.loyaltyPointsRedemptionRestoredAt = new Date().toISOString();
}
function buildGrindPointsLedger(userId) {
  return (db.data.orders || []).filter(order => order.userId === userId).flatMap(order => {
    const entries = [];
    if (Number(order.loyaltyPointsEarned) > 0) entries.push({ id:order.id+':earned', orderId:order.id, type:'earned', points:Number(order.loyaltyPointsEarned), createdAt:order.loyaltyPointsAwardedAt || order.paymentUpdatedAt || order.createdAt });
    if (Number(order.loyaltyPointsRedeemed) > 0) entries.push({ id:order.id+':redeemed', orderId:order.id, type:'redeemed', points:-Number(order.loyaltyPointsRedeemed), createdAt:order.loyaltyPointsRedeemedAt || order.createdAt });
    if (Number(order.loyaltyPointsRefunded) > 0) entries.push({ id:order.id+':refund', orderId:order.id, type:'refund', points:Number(order.loyaltyPointsRefunded), createdAt:order.loyaltyPointsRefundedAt || order.refundedAt || order.createdAt });
    if (order.loyaltyPointsReversedAt && Number(order.loyaltyPointsEarned)>0) entries.push({ id:order.id+':reversed', orderId:order.id, type:'reversed', points:-Number(order.loyaltyPointsEarned), createdAt:order.loyaltyPointsReversedAt });
    return entries;
  }).sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
function applyGrindPointsRefund(order) {
  if (!order || order.loyaltyPointsRefundProcessedAt) return;
  const user = order.userId ? db.data.users.find(item => item.id === order.userId) : null;
  const earned = Math.max(0, Math.floor(Number(order.loyaltyPointsEarned) || 0));
  if (user && earned > 0) user.loyaltyPoints = Math.max(0, getGrindPointsBalance(user) - earned);
  restoreGrindPointsRedemption(order);
  if (earned > 0) order.loyaltyPointsReversedAt = new Date().toISOString();
  order.loyaltyPointsRefundProcessedAt = new Date().toISOString();
}
function sanitizeUser(user) {
  return { id: user.id, name: user.name, email: user.email, role: user.role, createdAt: user.createdAt, loyaltyPoints: getGrindPointsBalance(user), loyaltyPointsValueAzn: Number((getGrindPointsBalance(user) / GRIND_POINTS_PER_AZN_REWARD).toFixed(2)) };
}
function getSessionUser(req) {
  const token = req.cookies.dg_session;
  if (!token) return null;
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    return db.data.users.find(u => u.id === payload.sub) || null;
  } catch {
    return null;
  }
}
function requireAuth(req, res, next) {
  const user = getSessionUser(req);
  if (!user) return res.status(401).json({ error: 'Authentication required.' });
  req.user = user;
  next();
}
function requireAdmin(req, res, next) {
  const user = getSessionUser(req);
  if (!user || user.role !== 'admin') return res.status(403).json({ error: 'Admin access required.' });
  req.user = user;
  next();
}
function nextId(prefix, collection) {
  return `${prefix}${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`;
}
async function ensureProducts() {
  if (process.env.DATABASE_URL) return;
  db.data.products = [
    { id: 1, title: 'Mini LED Ceiling Fan', price: 29.99 },
    { id: 2, title: 'Portable Desk Vacuum', price: 19.99 },
    { id: 3, title: 'Interactive Pet Ball', price: 24.99 },
    { id: 4, title: 'Travel Organizer Pouch', price: 21.99 },
    { id: 5, title: 'Foldable Phone Stand', price: 15.99 },
    { id: 6, title: 'Kitchen Storage Box', price: 17.49 },
    { id: 7, title: 'Pet Grooming Glove', price: 11.99 },
    { id: 8, title: 'Smart Cable Organizer', price: 12.99 }
  ];
  await db.write();
}
async function ensureAdmin() {
  const existing = db.data.users.find(u => u.email === ADMIN_EMAIL);
  if (!existing) {
    const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 12);
    db.data.users.push({ id: nextId('USR', db.data.users), name: 'DreamGrind Admin', email: ADMIN_EMAIL, passwordHash, role: 'admin', createdAt: new Date().toISOString() });
    await db.write();
    return;
  }
  if (existing.role !== 'admin') {
    existing.role = 'admin';
    await db.write();
  }
}
await ensureProducts();
// Keep Azerbaijan listings safe: only products with an explicitly entered final AZN price may be sold.
// Existing catalogue and product records are preserved; unpriced AZ items are hidden until configured in Admin.
let azMarketMigrationChanged = false;
for (const product of db.data.products) {
  product.availabilityByCountry ||= {};
  product.countryPrices ||= {};
  if (!(Number(product.countryPrices.AZ) > 0) && product.availabilityByCountry.AZ !== false) {
    product.availabilityByCountry.AZ = false;
    azMarketMigrationChanged = true;
  }
}
if (azMarketMigrationChanged) await db.write();
await ensureAdmin();

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'dreamgrind-api' }));
app.get('/api/store-config', (_req, res) => res.set('Cache-Control', 'no-store').json({
  azerbaijanCheckoutEnabled: AZERBAIJAN_CHECKOUT_ENABLED,
  azerbaijanShippingQuoteRequired: false,
  analyticsMeasurementId: GA_MEASUREMENT_ID,
  cartRecoveryEnabled: CART_RECOVERY_ENABLED,
  publicSiteUrl: PUBLIC_SITE_URL
}));

app.get('/api/auth/google', authLimiter, (req, res) => {
  if (!GOOGLE_AUTH_ENABLED) return res.status(503).send('Google sign-in is not configured yet.');
  const state = randomBytes(32).toString('hex');
  const nonce = randomBytes(32).toString('hex');
  oauthStateCookie(res, 'google', state, nonce);
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: PUBLIC_SITE_URL + '/api/auth/google/callback',
    response_type: 'code',
    scope: 'openid email profile',
    state, nonce,
    prompt: 'select_account'
  }).toString();
  res.redirect(url.toString());
});
app.get('/api/auth/google/callback', authLimiter, async (req, res) => {
  const callbackUrl = new URL(PUBLIC_SITE_URL + '/api/auth/google/callback');
  try {
    if (!GOOGLE_AUTH_ENABLED) return res.status(503).send('Google sign-in is not configured yet.');
    const state = String(req.query.state || '');
    const code = String(req.query.code || '');
    const oauthRecord = verifyOAuthState(req, res, 'google', state);
    if (!oauthRecord || !code) return res.status(400).send('Google sign-in could not be verified. Please try again.');
    req.oauthNonce = oauthRecord.nonce || '';
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: PUBLIC_SITE_URL + '/api/auth/google/callback',
        grant_type: 'authorization_code'
      })
    });
    const tokens = await tokenResponse.json();
    if (!tokenResponse.ok || !tokens.id_token) return res.status(401).send('Google sign-in failed. Please try again.');
    const userInfoResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: 'Bearer ' + tokens.access_token }
    });
    const profile = await userInfoResponse.json();
    if (!userInfoResponse.ok || profile.email_verified !== true) return res.status(401).send('Google did not return a verified email address.');
    const nonce = req.oauthNonce || '';
    const claims = await verifyProviderIdToken(tokens.id_token, 'google', nonce);
    if (claims.sub !== profile.sub || claims.email !== profile.email || claims.email_verified !== true) return res.status(401).send('Google identity did not match the verified profile.');
    const user = await findOrCreateSocialUser({ provider: 'google', subject: claims.sub, email: claims.email, name: profile.name });
    setSession(res, user);
    res.redirect('/');
  } catch (error) {
    console.error('Google OAuth callback failed:', error.message);
    res.status(500).send('Google sign-in failed. Please try again.');
  }
});

app.get('/api/auth/apple', authLimiter, (req, res) => {
  if (!APPLE_AUTH_ENABLED) return res.status(503).send('Apple sign-in is not configured yet.');
  const state = randomBytes(32).toString('hex');
  const nonce = randomBytes(32).toString('hex');
  const appleNonce = createHash('sha256').update(nonce).digest('hex');
  oauthStateCookie(res, 'apple', state, nonce);
  const url = new URL('https://appleid.apple.com/auth/authorize');
  url.search = new URLSearchParams({
    client_id: APPLE_CLIENT_ID,
    redirect_uri: PUBLIC_SITE_URL + '/api/auth/apple/callback',
    response_type: 'code',
    response_mode: 'form_post',
    scope: 'name email',
    state,
    nonce: appleNonce
  }).toString();
  res.redirect(url.toString());
});

app.post('/api/auth/apple/callback', authLimiter, async (req, res) => {
  try {
    if (!APPLE_AUTH_ENABLED) return res.status(503).send('Apple sign-in is not configured yet.');
    const state = String(req.body?.state || '');
    const code = String(req.body?.code || '');
    const oauthRecord = verifyOAuthState(req, res, 'apple', state);
    if (!oauthRecord || !code) return res.status(400).send('Apple sign-in could not be verified. Please try again.');
    req.oauthNonce = oauthRecord.nonce || '';
    const tokenResponse = await fetch('https://appleid.apple.com/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: APPLE_CLIENT_ID, client_secret: appleClientSecret(),
        redirect_uri: PUBLIC_SITE_URL + '/api/auth/apple/callback',
        grant_type: 'authorization_code'
      })
    });
    const tokens = await tokenResponse.json();
    if (!tokenResponse.ok || !tokens.id_token) return res.status(401).send('Apple sign-in failed. Please try again.');
    const nonce = req.oauthNonce || '';
    const claims = await verifyProviderIdToken(tokens.id_token, 'apple', nonce);
    if (!claims.sub || claims.email_verified !== true && claims.email_verified !== 'true') return res.status(401).send('Apple identity could not be verified.');
    let appleName = '';
    try {
      const userPayload = typeof req.body.user === 'string' ? JSON.parse(req.body.user) : req.body.user;
      appleName = [userPayload?.name?.firstName, userPayload?.name?.lastName].filter(Boolean).join(' ');
    } catch {}
    const user = await findOrCreateSocialUser({ provider: 'apple', subject: claims.sub, email: claims.email, name: appleName });
    setSession(res, user);
    res.redirect('/');
  } catch (error) {
    console.error('Apple OAuth callback failed:', error.message);
    res.status(500).send('Apple sign-in failed. Please try again.');
  }
});

app.post('/api/auth/register', authLimiter, async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Please check your name, email and password.' });
  const { name, email, password } = parsed.data;
  const normalizedEmail = email.toLowerCase();
  if (db.data.users.some(u => u.email === normalizedEmail)) return res.status(409).json({ error: 'An account with this email already exists.' });
  const passwordHash = await bcrypt.hash(password, 12);
  const user = { id: nextId('USR', db.data.users), name, email: normalizedEmail, passwordHash, role: 'customer', loyaltyPoints: 0, createdAt: new Date().toISOString() };
  db.data.users.push(user);
  await db.write();
  setSession(res, user);
  res.status(201).json({ user: sanitizeUser(user) });
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid login details.' });
  const { email, password } = parsed.data;
  const user = db.data.users.find(u => u.email === email.toLowerCase());
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) return res.status(401).json({ error: 'Email or password is incorrect.' });
  setSession(res, user);
  res.json({ user: sanitizeUser(user) });
});

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('dg_session', { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/' });
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  const user = getSessionUser(req);
  res.json({ user: user ? sanitizeUser(user) : null });
});

app.get('/api/loyalty/me', requireAuth, (req, res) => {
  const points = getGrindPointsBalance(req.user);
  res.set('Cache-Control','no-store');
  res.json({ balance:points, valueAzn:Number((points/GRIND_POINTS_PER_AZN_REWARD).toFixed(2)), rules:{earnPerAzn:GRIND_POINTS_PER_AZN,pointsPerAzn:GRIND_POINTS_PER_AZN_REWARD,maxRedemptionRate:GRIND_POINTS_MAX_REDEMPTION_RATE}, history:buildGrindPointsLedger(req.user.id) });
});

app.get('/api/products', (_req, res) => {
  const paidOrders = db.data.orders.filter(order => order.paymentStatus === 'Paid');
  const sold = new Map();
  for (const order of paidOrders) {
    for (const item of (Array.isArray(order.items) ? order.items : [])) {
      const id = Number(item.id);
      if (Number.isInteger(id)) sold.set(id, (sold.get(id) || 0) + Math.max(0, Number(item.qty) || 0));
    }
  }
  const reviewStats = new Map();
  for (const review of (db.data.reviews || []).filter(item => item.verifiedPurchase === true)) {
    const bucket = reviewStats.get(Number(review.productId)) || { sum: 0, count: 0 };
    bucket.sum += Number(review.rating) || 0;
    bucket.count += 1;
    reviewStats.set(Number(review.productId), bucket);
  }
  res.set('Cache-Control', 'no-store').json({ products: db.data.products.map(product => {
    const stats = reviewStats.get(Number(product.id));
    return {
      ...product,
      unitsSold: sold.get(Number(product.id)) || 0,
      rating: stats?.count ? Number((stats.sum / stats.count).toFixed(1)) : null,
      reviews: stats?.count || 0
    };
  }) });
});

app.get('/feed/google.xml', (req, res) => {
  const code = String(req.query.country || 'US').toUpperCase();
  const markets = { US:{country:'United States',currency:'USD'}, CA:{country:'Canada',currency:'CAD'}, UK:{country:'United Kingdom',currency:'GBP'} };
  const market = markets[code];
  if (!market) return res.status(400).type('text/plain').send('Unsupported Google Shopping target country.');
  const items = db.data.products.filter(product => isProductAvailableForCountry(product, market.country)).map(product => {
    const images = (Array.isArray(product.images) ? product.images : []).concat(product.image || []).filter(url => { try { const parsed = new URL(String(url || '')); return parsed.protocol === 'http:' || parsed.protocol === 'https:'; } catch { return false; } });
    const gtinValid = isValidGtin(product.gtin);
    const mpn = String(product.mpn || '').trim();
    const brand = String(product.brand || '').trim();
    const identifierMissingConfirmed = product.identifierExists === false;
    const stock = Number(product.stock);
    if (!images.length || !(stock > 0) || (!gtinValid && !(mpn && brand) && !identifierMissingConfirmed)) return null;
    const variants = Array.isArray(product.variantCombinations) ? product.variantCombinations : [];
    const rows = variants.length ? variants : [null];
    return rows.map(variant => {
      const price = variant ? effectiveVariantPriceForCountry(product, variant, market.country) : effectiveProductPriceForCountry(product, market.country);
      if (!(Number.isFinite(price) && price > 0)) return null;
      const variantText = variant ? [variant.color, variant.size].filter(Boolean).join(' / ') : '';
      const suffix = variant ? '-' + Buffer.from([variant.color || '', variant.size || ''].join('|')).toString('base64url').slice(0,24) : '';
      const itemId = String(product.id) + suffix;
      const title = variantText ? String(product.title || '') + ' - ' + variantText : String(product.title || '');
      const description = String(product.description || product.title || '').replace(/<[^>]*>/g,' ').replace(/\\s+/g,' ').trim().slice(0,4500);
      const url = PUBLIC_SITE_URL + '/?product=' + encodeURIComponent(product.id) + '&country=' + code;
      const identifier = gtinValid ? '<g:gtin>' + escapeXml(product.gtin) + '</g:gtin>' : (mpn && brand ? '<g:mpn>' + escapeXml(mpn) + '</g:mpn>' : '<g:identifier_exists>no</g:identifier_exists>');
      const brandAttribute = brand ? '<g:brand>' + escapeXml(brand) + '</g:brand>' : '';
      const attrs = variant ? (variant.color ? '<g:color>' + escapeXml(variant.color) + '</g:color>' : '') + (variant.size ? '<g:size>' + escapeXml(variant.size) + '</g:size>' : '') : '';
      const group = variants.length ? '<g:item_group_id>' + escapeXml(product.id) + '</g:item_group_id>' : '';
      return '<item><g:id>' + escapeXml(itemId) + '</g:id><g:title>' + escapeXml(title) + '</g:title><g:description>' + escapeXml(description) + '</g:description><g:link>' + escapeXml(url) + '</g:link><g:image_link>' + escapeXml(images[0]) + '</g:image_link>' + images.slice(1,10).map(image => '<g:additional_image_link>' + escapeXml(image) + '</g:additional_image_link>').join('') + '<g:availability>in_stock</g:availability><g:condition>new</g:condition><g:price>' + price.toFixed(2) + ' ' + market.currency + '</g:price>' + brandAttribute + identifier + attrs + group + '</item>';
    }).filter(Boolean).join('');
  }).filter(Boolean);
  const xml = '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:g="http://base.google.com/ns/1.0"><channel><title>DreamGrind ' + code + '</title><link>' + escapeXml(PUBLIC_SITE_URL) + '</link><description>DreamGrind product feed for ' + market.country + '</description>' + items.join('') + '</channel></rss>';
  res.type('application/xml').set('Cache-Control','public, max-age=900').send(xml);
});
app.get('/api/reviews/:productId', (req, res) => {
  const productId = Number(req.params.productId);
  if (!Number.isInteger(productId) || productId < 1) return res.status(400).json({ error: 'Invalid product.' });
  const reviews = (db.data.reviews || []).filter(review => Number(review.productId) === productId && review.verifiedPurchase === true)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 50)
    .map(review => ({ id: review.id, rating: review.rating, title: review.title, text: review.text, customerName: review.customerName, verifiedPurchase: true, createdAt: review.createdAt }));
  res.set('Cache-Control', 'no-store').json({ reviews });
});

app.post('/api/reviews', reviewLimiter, async (req, res) => {
  const schema = z.object({
    productId: z.coerce.number().int().positive(),
    orderId: z.string().trim().min(5).max(40),
    email: emailSchema,
    rating: z.number().int().min(1).max(5),
    title: z.string().trim().max(100).optional().default(''),
    text: z.string().trim().min(10).max(1500)
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter your order number, checkout email, a 1–5 star rating and a review of at least 10 characters.' });
  const { productId, orderId, email, rating, title, text: reviewText } = parsed.data;
  const product = db.data.products.find(item => Number(item.id) === productId);
  if (!product) return res.status(404).json({ error: 'Product not found.' });
  const order = db.data.orders.find(item => String(item.id).toUpperCase() === orderId.toUpperCase() && String(item.email || '').toLowerCase() === email.toLowerCase() && item.paymentStatus === 'Paid');
  if (!order || !(Array.isArray(order.items) ? order.items : []).some(item => Number(item.id) === productId)) {
    return res.status(403).json({ error: 'We could not verify a paid purchase of this product with those order details.' });
  }
  if ((db.data.reviews || []).some(review => String(review.orderId).toUpperCase() === order.id.toUpperCase() && Number(review.productId) === productId)) {
    return res.status(409).json({ error: 'A review for this product has already been submitted for this order.' });
  }
  const review = {
    id: nextId('REV', db.data.reviews), productId, orderId: order.id, rating, title, text: reviewText,
    customerName: String(order.name || 'Customer').trim().split(/\s+/)[0].slice(0, 40),
    verifiedPurchase: true, createdAt: new Date().toISOString()
  };
  db.data.reviews.unshift(review);
  await db.write();
  res.status(201).json({ ok: true, review: { id: review.id, rating: review.rating, title: review.title, text: review.text, customerName: review.customerName, verifiedPurchase: true, createdAt: review.createdAt } });
});

app.post('/api/cart-recovery', cartRecoveryLimiter, async (req, res) => {
  if (!CART_RECOVERY_ENABLED) return res.status(503).json({ error: 'Cart reminders are not configured yet.' });
  const schema = z.object({
    email: emailSchema, consent: z.literal(true),
    country: z.enum(['United States', 'Canada', 'United Kingdom', 'Azerbaijan']),
    items: z.array(z.object({ id: z.coerce.number().int().positive(), qty: z.coerce.number().int().min(1).max(20), variantColor: z.string().trim().max(60).nullable().optional(), variantSize: z.string().trim().max(60).nullable().optional() })).min(1).max(12)
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Please check the reminder details.' });
  const { email, country, items } = parsed.data;
  const summary = [];
  for (const item of items) {
    const product = db.data.products.find(p => Number(p.id) === item.id);
    if (!product || !isProductAvailableForCountry(product, country)) continue;
    const hasVariants = Array.isArray(product.variantCombinations) && product.variantCombinations.length > 0;
    const variant = hasVariants ? findVariantCombination(product, item.variantColor, item.variantSize) : null;
    if (hasVariants && !variant) continue;
    const price = variant ? effectiveVariantPriceForCountry(product, variant, country) : effectiveProductPriceForCountry(product, country);
    summary.push({ id: product.id, title: String(product.title || 'DreamGrind product').slice(0, 160), qty: item.qty, price: Number(price.toFixed(2)), url: `${PUBLIC_SITE_URL}/?product=${encodeURIComponent(product.id)}` });
  }
  if (!summary.length) return res.status(400).json({ error: 'No available products were found in this cart.' });
  const token = randomBytes(24).toString('hex');
  const normalizedEmail = email.toLowerCase();
  let record = (db.data.cartRecoveries || []).find(item => item.email === normalizedEmail && item.status === 'pending');
  if (!record) {
    record = { id: nextId('CAR', db.data.cartRecoveries), email: normalizedEmail, createdAt: new Date().toISOString(), status: 'pending', attempts: 0 };
    db.data.cartRecoveries.unshift(record);
  }
  record.country = country;
  record.items = summary;
  record.createdAt = new Date().toISOString();
  record.unsubscribeTokenHash = createHash('sha256').update(token).digest('hex');
  record.cancelTokenHash = createHash('sha256').update(token).digest('hex');
  record.consentAt = new Date().toISOString();
  record.lastAttemptAt = null;
  await db.write();
  res.status(202).json({ ok: true, cancelToken: token });
});

app.post('/api/cart-recovery/cancel', async (req, res) => {
  const parsed = z.object({ email: emailSchema, token: z.string().length(48) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid reminder preference.' });
  const hash = createHash('sha256').update(parsed.data.token).digest('hex');
  const record = (db.data.cartRecoveries || []).find(item => item.email === parsed.data.email.toLowerCase() && item.cancelTokenHash === hash && item.status === 'pending');
  if (record) { record.status = 'cancelled'; record.cancelledAt = new Date().toISOString(); await db.write(); }
  res.json({ ok: true });
});

app.get('/api/cart-recovery/unsubscribe/:token', async (req, res) => {
  const tokenHash = createHash('sha256').update(String(req.params.token || '')).digest('hex');
  const record = (db.data.cartRecoveries || []).find(item => item.unsubscribeTokenHash === tokenHash);
  if (record) { record.status = 'unsubscribed'; record.unsubscribedAt = new Date().toISOString(); await db.write(); }
  res.type('html').send('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DreamGrind email preferences</title><body style="font:16px system-ui;max-width:620px;margin:12vh auto;padding:24px;color:#17324a"><h1>Email reminders turned off</h1><p>You will not receive further DreamGrind abandoned-cart reminders at this address.</p><a href="/">Return to DreamGrind</a></body></html>');
});

app.post('/api/newsletter', contactLimiter, async (req, res) => {
  const parsed = z.object({ email: emailSchema }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter a valid email.' });
  const email = parsed.data.email.toLowerCase();
  if (!db.data.newsletter.some(x => x.email === email)) db.data.newsletter.push({ email, createdAt: new Date().toISOString() });
  await db.write();
  res.status(201).json({ ok: true });
});

app.post('/api/orders', orderLimiter, async (req, res) => {
  const parsed = orderSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid order details.' });
 const {
  name,
  email,
  phone,
  address,
  city,
  country,
  state,
  region,
  province,
  zip,
  zipCode,
  postalCode,
  postal_code,
  items,
  addressLine2,
  deliveryNotes
} = parsed.data;
  if (country === 'Azerbaijan' && !AZERBAIJAN_CHECKOUT_ENABLED) {
    return res.status(403).json({ error: 'Azerbaijan checkout is temporarily paused. Please contact DreamGrind.' });
  }
  const normalizedCustomerPhone = normalizePhoneForCountry(country, phone);
  if (!normalizedCustomerPhone) {
    const phoneError = country === 'Azerbaijan'
      ? 'Enter 9 Azerbaijan mobile digits. A leading 0 is optional; +994 is added automatically.'
      : country === 'United Kingdom'
        ? 'Enter 9 or 10 UK phone digits. A leading 0 is optional; +44 is added automatically.'
        : 'Enter a 10-digit US or Canadian phone number. +1 is added automatically.';
    return res.status(400).json({ error: phoneError });
  }
  if (country === 'Azerbaijan' && !String(state || region || province || '').trim()) {
    return res.status(400).json({ error: 'Enter the rayon or administrative area for the Azerbaijan delivery address.' });
  }
  const currentUser = getSessionUser(req);
  const checkoutToken = randomBytes(32).toString('hex');
  const productMap = new Map(db.data.products.map(p => [p.id, p]));
  const normalizedItems = [];
  for (const item of items) {
    const p = productMap.get(item.id);
    if (!p) return res.status(400).json({ error: 'One of the selected products is no longer available.' });
    if (!isProductAvailableForCountry(p, country)) {
      return res.status(400).json({ error: `“${p.title}” is not available for delivery to ${country}. Please remove it from your cart.` });
    }
    const combinations = Array.isArray(p.variantCombinations) ? p.variantCombinations : [];
    let selectedCombination = null;
    if (combinations.length) {
      selectedCombination = findVariantCombination(p, item.variantColor, item.variantSize);
      if (!selectedCombination) {
        return res.status(400).json({ error: `Please choose a valid color and size for “${p.title}”.` });
      }
    } else if (item.variantColor || item.variantSize) {
      return res.status(400).json({ error: `The options for “${p.title}” have changed. Please add it to your cart again.` });
    }
    const variantLabel = selectedCombination
      ? [selectedCombination.color ? `Color: ${selectedCombination.color}` : '', selectedCombination.size ? `Size: ${selectedCombination.size}` : ''].filter(Boolean).join(' · ')
      : (item.variant ?? null);
    const countryCode = countryCodeFromName(country);
    const unitPriceLocal = selectedCombination
      ? effectiveVariantPriceForCountry(p, selectedCombination, country)
      : effectiveProductPriceForCountry(p, country);
    const unitPriceAzn = unitPriceLocal * CURRENCY_TO_AZN[countryCode];
    normalizedItems.push({
      id: p.id,
      title: p.title,
      unitPrice: Number(unitPriceAzn.toFixed(2)), // Epoint settlement amount, in AZN
      marketUnitPrice: Number(unitPriceLocal.toFixed(2)),
      qty: item.qty,
      variant: variantLabel,
      variantColor: selectedCombination?.color ?? null,
      variantSize: selectedCombination?.size ?? null
    });
  }
  const grossSubtotalAzn = Number(normalizedItems.reduce((s, x) => s + x.unitPrice * x.qty, 0).toFixed(2));
  const requestedPoints = currentUser ? Math.max(0, Math.floor(Number(parsed.data.redeemGrindPoints) || 0)) : 0;
  const availablePoints = currentUser ? getGrindPointsBalance(currentUser) : 0;
  const maxPointsByOrder = Math.floor(grossSubtotalAzn * GRIND_POINTS_MAX_REDEMPTION_RATE * GRIND_POINTS_PER_AZN_REWARD + 1e-8);
  const redeemedPoints = Math.min(requestedPoints, availablePoints, maxPointsByOrder);
  const loyaltyDiscountAzn = Number((redeemedPoints / GRIND_POINTS_PER_AZN_REWARD).toFixed(2));
  const subtotal = Number(Math.max(0, grossSubtotalAzn - loyaltyDiscountAzn).toFixed(2));
  const orderCountryCode = countryCodeFromName(country);
  const grossMarketSubtotal = Number(normalizedItems.reduce((s, x) => s + x.marketUnitPrice * x.qty, 0).toFixed(2));
  const marketDiscount = loyaltyDiscountAzn / (CURRENCY_TO_AZN[orderCountryCode] || 1);
  const marketSubtotal = Number(Math.max(0, grossMarketSubtotal - marketDiscount).toFixed(2));
  const marketCurrency = ({ US: 'USD', CA: 'CAD', UK: 'GBP', AZ: 'AZN' })[orderCountryCode];
  // Azerbaijan's confirmed delivery/tax costs are already built into the product's final AZN price.
  // Keep a zero shipping line at checkout to avoid charging the customer twice.
  const shipping = 0;
  const trackingToken = randomBytes(32).toString('hex');
  const trackingTokenHash = createHash('sha256').update(trackingToken).digest('hex');
  const order = {
    id: nextId('DG', db.data.orders),
    userId: currentUser?.id ?? null,
    createdAt: new Date().toISOString(),
    status: 'Awaiting payment',
    paymentStatus: 'Pending',
    trackingNumber: null,
    name,
    email: email.toLowerCase(),
    phone: normalizedCustomerPhone,
    address,
    addressLine2: addressLine2 || '',
    deliveryNotes: deliveryNotes || '',
    city,
    state: state || region || province || '',
    zip: zip || zipCode || postalCode || postal_code || '',
    country,
    marketCurrency,
    marketSubtotal,
    marketTotal: Number((marketSubtotal + shipping).toFixed(2)),
    grossSubtotalAzn,
    loyaltyPointsRedeemed: redeemedPoints,
    loyaltyDiscountAzn,
    loyaltyPointsRedeemedAt: redeemedPoints > 0 ? new Date().toISOString() : null,
    currency: 'AZN',
    items: normalizedItems,
    subtotal,
    shipping,
    total: Number((subtotal + shipping).toFixed(2)),
    shippingQuoteRequired: false,
    checkoutExpiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString()
  };
  if (redeemedPoints > 0 && currentUser) currentUser.loyaltyPoints = getGrindPointsBalance(currentUser) - redeemedPoints;
  db.data.orders.unshift(order);
  db.data.orderTrackingTokens[order.id] = {
    hash: trackingTokenHash,
    createdAt: new Date().toISOString(),
    // Guest tracking remains available for 90 days on the ordering browser.
    expiresAt: Date.now() + 90 * 24 * 60 * 60 * 1000
  };
  db.data.checkoutTokens[order.id] = {
    hash: createHash('sha256').update(checkoutToken).digest('hex'),
    expiresAt: Date.now() + 30 * 60 * 1000
  };
  await db.write();
  // Keep the guest tracking secret in an HttpOnly cookie scoped only to this order's tracking endpoint.
  res.cookie(`dg_track_${order.id}`, trackingToken, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    maxAge: 90 * 24 * 60 * 60 * 1000,
    path: `/api/orders/track/${encodeURIComponent(order.id)}`
  });
  res.cookie(`dg_receipt_${order.id}`, trackingToken, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    maxAge: 90 * 24 * 60 * 60 * 1000,
    path: `/api/orders/${encodeURIComponent(order.id)}/receipt`
  });
  res.status(201).json({
    order: { id: order.id, status: order.status, createdAt: order.createdAt, total: order.total, subtotal: order.subtotal, loyaltyPointsRedeemed: order.loyaltyPointsRedeemed, loyaltyDiscountAzn: order.loyaltyDiscountAzn },
    requiresShippingQuote: false,
    checkoutToken,
    trackingToken
  });
});
app.post('/api/payment/create', orderLimiter, async (req, res) => {
  const parsed = z.object({
    orderId: z.string().trim().min(3),
    checkoutToken: z.string().length(64)
  }).safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid order ID.' });
  }

  const order = db.data.orders.find(o => o.id === parsed.data.orderId);
  // Keep old manual-quote orders compatible, but all new Azerbaijan orders use normal checkout.
  if (order?.country === 'Azerbaijan' && (order.shippingQuoteRequired === true || !Number.isFinite(Number(order.shipping)) || !(Number(order.total) > 0))) {
    return res.status(409).json({ error: 'This older Azerbaijan order still needs its delivery quote confirmed by Admin.' });
  }
  const tokenRecord = order ? db.data.checkoutTokens?.[order.id] : null;
  const submittedTokenHash = createHash('sha256').update(parsed.data.checkoutToken).digest('hex');

  // The random token authorizes payment for this order without requiring an account.
  if (!order || !tokenRecord || tokenRecord.expiresAt < Date.now() || tokenRecord.hash !== submittedTokenHash) {
    return res.status(404).json({ error: 'Checkout session expired. Please start checkout again.' });
  }

  if (!EPOINT_PUBLIC_KEY || !EPOINT_PRIVATE_KEY) {
    restoreGrindPointsRedemption(order);
    delete db.data.checkoutTokens[order.id];
    await db.write();
    return res.status(503).json({ error: 'Epoint payment is not configured yet.' });
  }

  try {
    const payment = await createEpointPayment({
      orderId: order.id,
      amount: order.total,
      description: `DreamGrind order ${order.id}`
    });

    res.json({
      ok: true,
      redirect_url: payment.redirect_url,
      transaction: payment.transaction || null
    });
  } catch (error) {
    console.error('EPOINT PAYMENT ERROR:', error);
    restoreGrindPointsRedemption(order);
    delete db.data.checkoutTokens[order.id];
    await db.write();
    res.status(502).json({ error: 'Unable to create payment.' });
  }
});
app.post('/api/payment/callback', async (req, res) => {
  const { data, signature } = req.body;

  if (!data || !signature) {
    return res.status(400).json({
      error: 'Missing payment callback data.'
    });
  }

  try {
    const expectedSignature = createEpointSignature(data);
    const expectedBytes = Buffer.from(expectedSignature, 'utf8');
    const receivedBytes = Buffer.from(String(signature), 'utf8');

    if (expectedBytes.length !== receivedBytes.length || !timingSafeEqual(expectedBytes, receivedBytes)) {
      console.error('EPOINT CALLBACK: invalid signature');
      return res.status(400).json({ error: 'Invalid signature.' });
    }

    const decoded = JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
    if (!decoded || typeof decoded.order_id !== 'string' || typeof decoded.status !== 'string') {
      return res.status(400).json({ error: 'Invalid payment callback data.' });
    }

    const order = db.data.orders.find(o => o.id === decoded.order_id);
    if (!order) {
      console.error('EPOINT CALLBACK: order not found:', decoded.order_id);
      return res.status(404).json({ error: 'Order not found.' });
    }

    if (decoded.status === 'success') {
      const callbackAmount = Number(decoded.amount);
      if (!Number.isFinite(callbackAmount) || Math.round(callbackAmount * 100) !== Math.round(Number(order.total) * 100)) {
        console.error('EPOINT CALLBACK: amount mismatch for order:', order.id);
        return res.status(400).json({ error: 'Payment amount does not match the order.' });
      }
      if (decoded.operation_code != null && String(decoded.operation_code) !== '100') {
        console.error('EPOINT CALLBACK: unexpected operation code for order:', order.id);
        return res.status(400).json({ error: 'Unexpected payment operation.' });
      }
      if (order.paymentStatus === 'Cancelled' || order.status === 'Cancelled') {
        return res.status(409).json({ error: 'This order was cancelled after its checkout expired. Please place a new order.' });
      }
      if (order.paymentStatus !== 'Refunded') {
        const wasAlreadyPaid = order.paymentStatus === 'Paid';
        order.status = 'Processing';
        order.paymentStatus = 'Paid';
        order.paymentTransaction = decoded.transaction || null;
        order.paymentAmount = callbackAmount;
        order.paymentUpdatedAt = new Date().toISOString();
        order.receipt ||= createPaymentReceipt(order);
        if (!wasAlreadyPaid && order.userId && !order.loyaltyPointsAwardedAt) {
          const customer = db.data.users.find(user => user.id === order.userId);
          const grossAzn = Number(order.grossSubtotalAzn ?? (Number(order.marketTotal ?? order.total) * (CURRENCY_TO_AZN[countryCodeFromName(order.country)] || 1))) || 0;
          const netAzn = Math.max(0, grossAzn - (Number(order.loyaltyDiscountAzn) || 0));
          const points = Math.max(0, Math.floor(netAzn * GRIND_POINTS_PER_AZN));
          if (customer && points > 0) { customer.loyaltyPoints = getGrindPointsBalance(customer) + points; order.loyaltyPointsEarned = points; order.loyaltyPointsAwardedAt = new Date().toISOString(); }
        }
        for (const recovery of (db.data.cartRecoveries || [])) { if (recovery.email === String(order.email || '').toLowerCase() && recovery.status === 'pending') recovery.status = 'recovered'; }
        if (db.data.checkoutTokens) delete db.data.checkoutTokens[order.id];
      }
    } else if (decoded.status === 'returned') {
      order.status = 'Refunded';
      order.paymentStatus = 'Refunded';
      order.refundedAt = new Date().toISOString();
      order.paymentTransaction = decoded.transaction || order.paymentTransaction || null;
      order.paymentUpdatedAt = new Date().toISOString();
      applyGrindPointsRefund(order);
      if (db.data.checkoutTokens) delete db.data.checkoutTokens[order.id];
    } else if (['failed', 'error', 'server_error'].includes(decoded.status)) {
      // A delayed failure callback must never overwrite an already confirmed payment.
      if (!['Paid', 'Refunded'].includes(order.paymentStatus)) {
        restoreGrindPointsRedemption(order);
        order.paymentStatus = 'Failed';
        order.status = 'Awaiting payment';
        order.paymentTransaction = decoded.transaction || null;
        order.paymentUpdatedAt = new Date().toISOString();
        order.paymentError = decoded.message || decoded.bank_response || 'Payment failed.';
      }
    } else if (decoded.status !== 'new') {
      return res.status(400).json({ error: 'Unsupported payment status.' });
    }

    await db.write();
    console.log('EPOINT CALLBACK:', order.id, decoded.status, decoded.transaction || '');
    return res.json({ ok: true });
  } catch (error) {
    console.error('EPOINT CALLBACK ERROR:', error);
    return res.status(400).json({
      error: 'Invalid payment callback.'
    });
  }
});
app.get('/api/orders/me', requireAuth, async (req, res) => {
  const orders = db.data.orders.filter(o => o.userId === req.user.id);
  let changed = false;
  for (const order of orders) if (ensurePaymentReceipt(order)) changed = true;
  if (changed) await db.write();
  res.set('Cache-Control', 'no-store');
  res.json({ orders: orders.map(order => ({ ...order, receiptAvailable: paymentReceiptAvailable(order) })) });
});

app.get('/api/orders/:id/receipt', orderLimiter, async (req, res) => {
  const code = String(req.params.id || '').trim().toUpperCase();
  const order = db.data.orders.find(item => String(item.id).toUpperCase() === code);
  if (!order) return res.status(404).send('Receipt not found.');
  const currentUser = getSessionUser(req);
  const isOwnerSession = Boolean(currentUser && order.userId && currentUser.id === order.userId);
  const token = req.cookies?.[`dg_receipt_${order.id}`] || '';
  const expectedHash = db.data.orderTrackingTokens?.[order.id]?.hash || '';
  const expiresAt = Number(db.data.orderTrackingTokens?.[order.id]?.expiresAt || 0);
  const submittedHash = token ? createHash('sha256').update(token).digest('hex') : '';
  const validToken = Boolean(
    expiresAt > Date.now() &&
    /^[a-f0-9]{64}$/i.test(expectedHash) &&
    /^[a-f0-9]{64}$/i.test(submittedHash) &&
    timingSafeEqual(Buffer.from(expectedHash, 'hex'), Buffer.from(submittedHash, 'hex'))
  );
  if (!isOwnerSession && !validToken) return res.status(401).send('Use the same browser used at checkout or sign in to view this receipt.');
  if (!paymentReceiptAvailable(order)) return res.status(409).send('The receipt will be available after Epoint confirms payment.');
  const changed = ensurePaymentReceipt(order);
  if (changed) await db.write();
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  return res.type('html').send(renderPaymentReceiptHtml(order));
});

app.post('/api/orders/track/:code', orderLimiter, (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const order = db.data.orders.find(o => o.id === code);
  if (!order) return res.status(404).json({ error: 'Order not found. Check the order number and try again.' });
  const currentUser = getSessionUser(req);
  const isOwnerSession = Boolean(currentUser && order.userId && currentUser.id === order.userId);
  const cookieToken = req.cookies?.[`dg_track_${order.id}`] || '';
  const bodyToken = typeof req.body?.trackingToken === 'string' ? req.body.trackingToken.trim() : '';
  const submittedTrackingToken = bodyToken || cookieToken;
  const expectedTrackingHash = db.data.orderTrackingTokens?.[order.id]?.hash || null;
  const trackingRecordExpiresAt = Number(db.data.orderTrackingTokens?.[order.id]?.expiresAt || 0);
  const submittedTrackingHash = submittedTrackingToken ? createHash('sha256').update(submittedTrackingToken).digest('hex') : '';
  let validTrackingToken = false;
  if (trackingRecordExpiresAt > Date.now() && expectedTrackingHash && /^[a-f0-9]{64}$/i.test(expectedTrackingHash) && /^[a-f0-9]{64}$/i.test(submittedTrackingHash)) {
    validTrackingToken = timingSafeEqual(Buffer.from(expectedTrackingHash, 'hex'), Buffer.from(submittedTrackingHash, 'hex'));
  }
  // Owners use their session; guests use the HttpOnly cookie or private token. Never expose data from an order number alone.
  if (!isOwnerSession && !validTrackingToken) return res.status(401).json({ error: 'Use the same browser you used to place the order, or open your private tracking link.' });
  res.set('Cache-Control', 'no-store');
  return res.json({ order: {
    id: order.id, status: order.status, paymentStatus: order.paymentStatus, createdAt: order.createdAt,
    trackingNumber: order.trackingNumber || null, trackingUrl: order.trackingUrl || null,
    total: order.total, currency: order.currency || 'AZN',
    receiptAvailable: paymentReceiptAvailable(order)
  } });
});

app.post('/api/messages', contactLimiter, async (req, res) => {
  const parsed = messageSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Please enter a valid name, email and message.' });
  const user = getSessionUser(req);
  const name = parsed.data.name || user?.name || '';
  const email = (parsed.data.email || user?.email || '').toLowerCase();
  if (!user && (name.length < 2 || !email)) {
    return res.status(400).json({ error: 'Please enter your name and email address.' });
  }
  const message = {
    id: nextId('MSG', db.data.messages),
    userId: user?.id ?? null,
    name,
    email,
    text: parsed.data.text,
    from: 'customer',
    createdAt: new Date().toISOString()
  };
  db.data.messages.push(message);
  await db.write();
  res.status(201).json({ message: { id: message.id, text: message.text, createdAt: message.createdAt } });
});

app.get('/api/messages/me', requireAuth, (req, res) => {
  res.json({ messages: db.data.messages.filter(m => m.userId === req.user.id).map(m => ({ id: m.id, text: m.text, from: m.from, createdAt: m.createdAt })) });
});

app.get('/api/admin/summary', requireAdmin, (_req, res) => {
  const orders = db.data.orders.filter(order => order.paymentStatus === 'Paid');
const revenue = orders.reduce((s, o) => s + o.total, 0);

res.json({
  users: db.data.users.length,
  orders: db.data.orders.length,
  revenue,
  messages: db.data.messages.length,
  newsletter: db.data.newsletter?.length || 0
});
});
app.get('/api/admin/orders', requireAdmin, async (_req, res) => {
  let changed = false;
  for (const order of db.data.orders) if (ensurePaymentReceipt(order)) changed = true;
  if (changed) await db.write();
  res.set('Cache-Control', 'no-store');
  res.json({ orders: db.data.orders.map(order => ({ ...order, receiptAvailable: paymentReceiptAvailable(order) })) });
});
app.get('/api/admin/orders/:id/receipt', requireAdmin, async (req, res) => {
  const order = db.data.orders.find(item => String(item.id).toUpperCase() === String(req.params.id || '').toUpperCase());
  if (!order) return res.status(404).send('Receipt not found.');
  if (!paymentReceiptAvailable(order)) return res.status(409).send('The receipt will be available after Epoint confirms payment.');
  const changed = ensurePaymentReceipt(order);
  if (changed) await db.write();
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  return res.type('html').send(renderPaymentReceiptHtml(order));
});
app.get('/api/admin/messages', requireAdmin, (_req, res) => res.json({ messages: db.data.messages }));
app.get('/api/admin/newsletter', requireAdmin, (_req, res) => res.json({ subscribers: db.data.newsletter || [] }));
app.get('/api/admin/users', requireAdmin, (_req, res) => res.json({ users: db.data.users.map(sanitizeUser) }));

const adminOrderUpdateSchema = z.object({
  status: z.enum(['Awaiting shipping quote', 'Awaiting payment', 'Processing', 'Shipped', 'In transit', 'Delivered', 'Cancelled', 'Refunded']),
  trackingNumber: z.string().trim().max(120).nullable().optional(),
  trackingUrl: z.string().trim().url().max(1000).nullable().optional()
});
const azShippingQuoteSchema = z.object({ shippingFeeAzn: z.number().finite().min(0).max(100000) });
app.post('/api/admin/orders/:id/payment-link', requireAdmin, async (req, res) => {
  const parsed = azShippingQuoteSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter a valid Azerbaijan shipping fee in AZN.' });
  const order = db.data.orders.find(o => o.id === req.params.id.toUpperCase());
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.country !== 'Azerbaijan') return res.status(400).json({ error: 'This payment-link action is only for Azerbaijan orders.' });
  if (['Paid', 'Refunded'].includes(order.paymentStatus) || order.status === 'Cancelled') return res.status(409).json({ error: 'This order has already been paid, refunded or cancelled.' });
  if (!EPOINT_PUBLIC_KEY || !EPOINT_PRIVATE_KEY) return res.status(503).json({ error: 'Epoint payment keys are not configured.' });

  const shippingFee = Number(parsed.data.shippingFeeAzn.toFixed(2));
  const total = Number((Number(order.subtotal || 0) + shippingFee).toFixed(2));
  if (!(total > 0)) return res.status(400).json({ error: 'The order total must be greater than zero.' });

  try {
    const payment = await createEpointPayment({ orderId: order.id, amount: total, description: `DreamGrind Azerbaijan order ${order.id}` });
    order.shipping = shippingFee;
    order.total = total;
    order.marketTotal = total;
    order.marketCurrency = 'AZN';
    order.currency = 'AZN';
    order.shippingQuoteRequired = false;
    order.shippingQuoteConfirmedAt = new Date().toISOString();
    order.paymentLinkCreatedAt = new Date().toISOString();
    order.status = 'Awaiting payment';
    order.paymentStatus = 'Pending';
    order.paymentLink = payment.redirect_url;
    await db.write();
    res.json({ ok: true, redirect_url: payment.redirect_url, subtotal: order.subtotal, shipping: shippingFee, total });
  } catch (error) {
    console.error('AZERBAIJAN PAYMENT LINK ERROR:', error);
    res.status(502).json({ error: 'Unable to create Epoint payment link.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const parsed = adminOrderUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid order update.' });
  const order = db.data.orders.find(o => o.id === req.params.id.toUpperCase());
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  order.status = parsed.data.status;
  if (parsed.data.trackingNumber !== undefined) order.trackingNumber = parsed.data.trackingNumber || null;
  if (parsed.data.trackingUrl !== undefined) order.trackingUrl = parsed.data.trackingUrl || null;
  if (parsed.data.status === 'Cancelled') restoreGrindPointsRedemption(order);
  if (parsed.data.status === 'Refunded') {
    order.paymentStatus = 'Refunded';
    order.refundedAt ||= new Date().toISOString();
    applyGrindPointsRefund(order);
  }
  await db.write();
  res.json({ order });
});

const adminProductSchema = z.object({
  title: z.string().trim().min(2).max(160),
  price: z.number().finite().positive().max(100000),
  oldPrice: z.number().finite().positive().max(100000).nullable().optional(),
  saleEndsAt: z.string().datetime().nullable().optional(),
  countryPrices: z.object({
    US: z.number().finite().positive().max(100000).nullable().optional(),
    CA: z.number().finite().positive().max(100000).nullable().optional(),
    UK: z.number().finite().positive().max(100000).nullable().optional(),
    AZ: z.number().finite().positive().max(100000).nullable().optional()
  }).optional(),
  availabilityByCountry: z.object({
    US: z.boolean().optional(), CA: z.boolean().optional(), UK: z.boolean().optional(), AZ: z.boolean().optional()
  }).optional(),
  description: z.string().trim().max(10000).optional(),
  variantCombinations: z.array(z.object({
    color: z.string().trim().min(1).max(60).nullable(),
    size: z.string().trim().min(1).max(60).nullable(),
    price: z.number().finite().positive().max(100000)
  })).max(100).optional(),

  images: z.array(
    z.string().trim().url().max(1000)
  ).max(8).optional(),

  video: z.string().trim().url().max(1000).nullable().optional(),

  stock: z.number().int().min(0).max(100000).optional(),
  category: z.string().trim().min(2).max(80).optional(),
  brand: z.string().trim().max(100).nullable().optional(),
  gtin: z.string().trim().refine(isValidGtin, 'Enter a valid GTIN with a correct check digit.').nullable().optional(),
  mpn: z.string().trim().max(100).nullable().optional(),
  identifierExists: z.boolean().optional()
});
app.post('/api/admin/products', requireAdmin, async (req, res) => {
  const parsed = adminProductSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid product details.' });
  if (parsed.data.oldPrice != null && parsed.data.oldPrice <= parsed.data.price) return res.status(400).json({ error: 'Compare-at price must be higher than the current price.' });
  if (parsed.data.saleEndsAt && parsed.data.oldPrice == null) return res.status(400).json({ error: 'A sale end time requires a compare-at price.' });
  if (parsed.data.availabilityByCountry?.AZ === true && !(Number(parsed.data.countryPrices?.AZ) > 0)) {
    return res.status(400).json({ error: 'Enter the final all-in Azerbaijan price in AZN before enabling this product for Azerbaijan.' });
  }
  const variantError = validateVariantCombinations(parsed.data.variantCombinations || []);
  if (variantError) return res.status(400).json({ error: variantError });
  const product = {
    id: Math.max(0, ...db.data.products.map(p => p.id || 0)) + 1,
    title: parsed.data.title,
    price: Number(Number(parsed.data.price).toFixed(2)),
    oldPrice: parsed.data.oldPrice ?? null,
    saleEndsAt: parsed.data.saleEndsAt ?? null,
    countryPrices: { US: Number(parsed.data.price), CA: null, UK: null, AZ: null, ...(parsed.data.countryPrices || {}) },
    availabilityByCountry: { US: true, CA: true, UK: true, AZ: false, ...(parsed.data.availabilityByCountry || {}) },
    description: parsed.data.description ?? '',
    variantCombinations: parsed.data.variantCombinations || [],
    images: parsed.data.images || [],
video: parsed.data.video || null,
    stock: parsed.data.stock ?? 0,
    category: parsed.data.category || 'General',
    brand: parsed.data.brand || null,
    gtin: parsed.data.gtin || null,
    mpn: parsed.data.mpn || null,
    identifierExists: parsed.data.identifierExists === false ? false : null,
    createdAt: new Date().toISOString(),
    rating: 5,
    reviews: 0,
    badge: 'New'
};
  db.data.products.push(product);
  await db.write();
  res.status(201).json({ product });
});
app.patch('/api/admin/products/:id', requireAdmin, async (req, res) => {
  const parsed = adminProductSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid product details.' });
  const product = db.data.products.find(p => String(p.id) === String(req.params.id));
  if (!product) return res.status(404).json({ error: 'Product not found.' });
  const nextPrice = parsed.data.price !== undefined ? parsed.data.price : Number(product.price);
  const nextOldPrice = parsed.data.oldPrice !== undefined ? parsed.data.oldPrice : (product.oldPrice ?? null);
  const nextSaleEndsAt = parsed.data.saleEndsAt !== undefined ? parsed.data.saleEndsAt : (product.saleEndsAt ?? null);
  if (nextOldPrice != null && nextOldPrice <= nextPrice) return res.status(400).json({ error: 'Compare-at price must be higher than the current price.' });
  if (nextSaleEndsAt && nextOldPrice == null) return res.status(400).json({ error: 'A sale end time requires a compare-at price.' });
  const nextAzAvailable = parsed.data.availabilityByCountry?.AZ ?? product.availabilityByCountry?.AZ ?? false;
  const hasAzPriceUpdate = parsed.data.countryPrices && Object.prototype.hasOwnProperty.call(parsed.data.countryPrices, 'AZ');
  const nextAzPrice = hasAzPriceUpdate ? parsed.data.countryPrices.AZ : product.countryPrices?.AZ;
  if (nextAzAvailable && !(Number(nextAzPrice) > 0)) {
    return res.status(400).json({ error: 'Enter the final all-in Azerbaijan price in AZN before enabling this product for Azerbaijan.' });
  }
  const variantError = validateVariantCombinations(parsed.data.variantCombinations || product.variantCombinations || []);
  if (variantError) return res.status(400).json({ error: variantError });
  for (const [key, value] of Object.entries(parsed.data)) {
    if (value !== undefined) product[key] = value;
  }
  if (parsed.data.countryPrices !== undefined) product.countryPrices = { ...(product.countryPrices || {}), ...parsed.data.countryPrices };
  if (parsed.data.availabilityByCountry !== undefined) {
    product.availabilityByCountry = { US: true, CA: true, UK: true, AZ: false, ...(product.availabilityByCountry || {}), ...parsed.data.availabilityByCountry };
  }
  if (parsed.data.price !== undefined) product.price = Number(Number(parsed.data.price).toFixed(2));
  await db.write();
  res.json({ product });
});
app.delete('/api/admin/products/:id', requireAdmin, async (req, res) => {
  const before = db.data.products.length;
  db.data.products = db.data.products.filter(p => String(p.id) !== String(req.params.id));
  if (db.data.products.length === before) return res.status(404).json({ error: 'Product not found.' });
  await db.write();
  res.json({ ok: true });
});

app.use((req, res, next) => { if (req.method !== 'GET' || req.path.startsWith('/api/')) return next(); res.sendFile(path.join(__dirname, 'public', 'index.html')); });

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Server error.' });
});


async function processCartRecoveryQueue() {
  if (!CART_RECOVERY_ENABLED) return;
  const now = Date.now();
  const due = (db.data.cartRecoveries || []).filter(record => record.status === 'pending'
    && now - Date.parse(record.createdAt) >= 2 * 60 * 60 * 1000
    && (!record.lastAttemptAt || now - Date.parse(record.lastAttemptAt) >= 6 * 60 * 60 * 1000)).slice(0, 10);
  for (const record of due) {
    const paidSince = db.data.orders.some(order => {
      const paidAt = Date.parse(order.paymentUpdatedAt || order.createdAt || '');
      return String(order.email || '').toLowerCase() === record.email
        && order.paymentStatus === 'Paid' && Number.isFinite(paidAt) && paidAt >= Date.parse(record.createdAt);
    });
    if (paidSince) { record.status = 'recovered'; await db.write(); continue; }
    const token = randomBytes(24).toString('hex');
    record.unsubscribeTokenHash = createHash('sha256').update(token).digest('hex');
    record.lastAttemptAt = new Date().toISOString();
    record.attempts = (Number(record.attempts) || 0) + 1;
    await db.write();
    const rows = (record.items || []).map(item => `<li style="margin:0 0 10px"><a href="${escapeXml(item.url)}">${escapeXml(item.title)}</a> × ${Number(item.qty) || 1}</li>`).join('');
    const unsubscribeUrl = `${PUBLIC_SITE_URL}/api/cart-recovery/unsubscribe/${token}`;
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: RESEND_FROM_EMAIL, to: [record.email], subject: 'Your DreamGrind finds are still here',
          html: `<div style="font:15px/1.6 Arial,sans-serif;color:#18334b;max-width:560px;margin:auto"><h1 style="font-size:25px">Still thinking it over?</h1><p>The items you viewed at DreamGrind are still available to explore. Product availability and prices can change, so please check the store for the latest details.</p><ul>${rows}</ul><p><a href="${PUBLIC_SITE_URL}/" style="display:inline-block;padding:12px 18px;background:#087fc2;color:#fff;text-decoration:none;border-radius:8px">Return to DreamGrind</a></p><p style="font-size:12px;color:#6b7d8e">You received this reminder because you explicitly asked DreamGrind to email you about your unfinished checkout. <a href="${unsubscribeUrl}">Unsubscribe from these reminders</a>.</p></div>`
        })
      });
      if (response.ok) { record.status = 'sent'; record.sentAt = new Date().toISOString(); }
      else { const detail = await response.text().catch(() => ''); record.lastError = `Resend ${response.status}: ${detail.slice(0, 300)}`; console.error('CART RECOVERY EMAIL ERROR:', response.status, detail.slice(0, 300)); }
      await db.write();
    } catch (error) {
      record.lastError = String(error?.message || error).slice(0, 300);
      console.error('CART RECOVERY EMAIL ERROR:', error);
      await db.write();
    }
  }
}
if (CART_RECOVERY_ENABLED) {
  const cartRecoveryTimer = setInterval(() => { processCartRecoveryQueue().catch(error => console.error('CART RECOVERY WORKER ERROR:', error)); }, 15 * 60 * 1000);
  cartRecoveryTimer.unref?.();
  processCartRecoveryQueue().catch(error => console.error('CART RECOVERY WORKER ERROR:', error));
}

async function processExpiredCheckoutOrders() {
  const now = Date.now();
  const graceMs = 5 * 60 * 1000;
  let changed = false;

  for (const order of (db.data.orders || [])) {
    if (!order || order.paymentStatus !== 'Pending' || order.status !== 'Awaiting payment') continue;
    if (order.shippingQuoteRequired === true || order.shippingQuoteConfirmedAt == null && order.country === 'Azerbaijan' && !db.data.checkoutTokens?.[order.id]) continue;

    const checkout = db.data.checkoutTokens?.[order.id];
    const tracking = db.data.orderTrackingTokens?.[order.id];
    const storedExpiry = Number(checkout?.expiresAt || tracking?.expiresAt || (Date.parse(order.checkoutExpiresAt || '') || 0));
    if (!storedExpiry || now < storedExpiry + graceMs) continue;

    // Never cancel an order that has any positive or already confirmed payment evidence.
    if (order.paymentStatus === 'Paid' || order.paymentStatus === 'Refunded' || order.paymentTransaction || Number(order.paymentAmount) > 0) continue;

    restoreGrindPointsRedemption(order);
    order.status = 'Cancelled';
    order.cancelledAt = new Date(now).toISOString();
    order.cancellationReason = 'Checkout session expired before payment confirmation.';
    if (db.data.checkoutTokens) delete db.data.checkoutTokens[order.id];
    changed = true;
  }

  if (changed) await db.write();
  return changed;
}

const expiredCheckoutTimer = setInterval(() => {
  processExpiredCheckoutOrders().catch(error => console.error('EXPIRED CHECKOUT CLEANUP ERROR:', error));
}, 15 * 60 * 1000);
expiredCheckoutTimer.unref?.();
processExpiredCheckoutOrders().catch(error => console.error('EXPIRED CHECKOUT CLEANUP ERROR:', error));

app.listen(PORT, () => console.log(`DreamGrind running at http://localhost:${PORT}`));
