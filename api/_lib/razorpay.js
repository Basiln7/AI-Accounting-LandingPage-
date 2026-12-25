// Razorpay client: configuration, REST calls and signature checks. No SDK needed: it is five small requests.
// Guide: docs/RAZORPAY.md. The payment rules (what counts as paid, enrolling) are in payments.js.
//
// Settings (environment only, never in the code or the database):
//   RAZORPAY_KEY_ID          rzp_test_… or rzp_live_…   (public: the browser gets it too)
//   RAZORPAY_KEY_SECRET      secret: signs the checkout result and logs in to Razorpay's API
//   RAZORPAY_WEBHOOK_SECRET  secret you choose when adding the webhook in Razorpay's dashboard
//   RAZORPAY_ALLOW_TEST=1    lets a production server use TEST keys for a short trial (anyone can "pay" with a test card!)
import crypto from 'node:crypto';
import { HttpError } from './core.js';

const env = (k) => (process.env[k] || '').trim();
const KEY_ID_RE = /^rzp_(test|live)_[A-Za-z0-9]{6,40}$/;
export const ORDER_RE = /^order_[A-Za-z0-9]{6,40}$/;
export const PAYMENT_RE = /^pay_[A-Za-z0-9]{6,40}$/;
const TIMEOUT_MS = 8000;

const isProd = () => process.env.NODE_ENV === 'production' || !!process.env.VERCEL;

/** The course on sale. The price is decided here, never by the browser. If you change it, change the
    page too (index.html and js/i18n.js show ₹1,499): `npm run test:payments` checks that they agree. */
export const PRODUCT = { plan: 'Recorded course', description: 'AI for Accountants: recorded course', amount: 149900, currency: 'INR' };   // paise

/** 149900 → "₹1,499", 149950 → "₹1,499.50" */
export const inr = (paise) => '₹' + (paise / 100).toLocaleString('en-IN', paise % 100 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 });

/** Why online payment is off although something is filled in ('' = fine, or not set up at all). */
export function razorpayProblem() {
  const id = env('RAZORPAY_KEY_ID'), secret = env('RAZORPAY_KEY_SECRET');
  if (!id && !secret) return '';
  if (!id || !secret) return `Razorpay is OFF: ${id ? 'RAZORPAY_KEY_SECRET' : 'RAZORPAY_KEY_ID'} is missing.`;
  if (!KEY_ID_RE.test(id)) return 'Razorpay is OFF: RAZORPAY_KEY_ID must look like rzp_test_… or rzp_live_….';
  if (id.startsWith('rzp_test_') && isProd() && env('RAZORPAY_ALLOW_TEST') !== '1') {
    return 'Razorpay is OFF: these are TEST keys on the live site, so anyone could enrol with a test card. Use the live keys, or set RAZORPAY_ALLOW_TEST=1 for a short trial.';
  }
  return '';
}

export function razorpayConfig() {
  const keyId = env('RAZORPAY_KEY_ID'), keySecret = env('RAZORPAY_KEY_SECRET');
  return {
    enabled: !!keyId && !!keySecret && !razorpayProblem(),
    keyId, keySecret, webhookSecret: env('RAZORPAY_WEBHOOK_SECRET'),
    mode: keyId.startsWith('rzp_live_') ? 'live' : 'test'
  };
}

/** Tests point this at a pretend Razorpay on this computer. Ignored in production, and for any other host. */
function apiBase() {
  const b = env('RAZORPAY_API_BASE');
  return !isProd() && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(b) ? b : 'https://api.razorpay.com';
}

export class RazorpayError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

async function call(method, path, body) {
  const { enabled, keyId, keySecret } = razorpayConfig();
  if (!enabled) throw new HttpError(503, 'Online payment is not available right now.');
  let res, data = null;
  try {
    res = await fetch(apiBase() + '/v1/' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Authorization: 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64'), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    data = await res.json();
  } catch (e) {
    if (!res || res.ok) throw new RazorpayError(0, 'NETWORK', e.name === 'TimeoutError' ? 'Razorpay did not answer in time.' : 'Could not reach Razorpay.');
  }
  if (!res.ok) {
    const err = (data && data.error) || {};
    throw new RazorpayError(res.status, err.code || 'HTTP_' + res.status,
      res.status === 401 ? 'Razorpay refused the API keys: check RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.' : String(err.description || 'Razorpay error ' + res.status).slice(0, 300));
  }
  return data;
}

export const createOrder = ({ amount, currency, receipt, notes }) => call('POST', 'orders', { amount, currency, receipt, notes });
/** Every attempt to pay an order (failed ones too). */
export const orderPayments = async (orderId) => (await call('GET', `orders/${encodeURIComponent(orderId)}/payments`)).items || [];
export const fetchPayment = (paymentId) => call('GET', `payments/${encodeURIComponent(paymentId)}`);
export const capturePayment = (paymentId, amount, currency) => call('POST', `payments/${encodeURIComponent(paymentId)}/capture`, { amount, currency });

/* ---------------- Signatures (HMAC-SHA256, hex) ---------------- */
function validHmac(secret, message, given) {
  if (!secret || typeof given !== 'string' || !/^[0-9a-f]{64}$/i.test(given)) return false;
  return crypto.timingSafeEqual(crypto.createHmac('sha256', secret).update(message).digest(), Buffer.from(given, 'hex'));
}
/** What the checkout hands the browser after a successful payment. */
export const validCheckoutSignature = (orderId, paymentId, signature) => validHmac(razorpayConfig().keySecret, `${orderId}|${paymentId}`, signature);
/** `raw` must be the exact bytes received, not re-written JSON. */
export const validWebhookSignature = (raw, signature) => validHmac(razorpayConfig().webhookSecret, raw, signature);
