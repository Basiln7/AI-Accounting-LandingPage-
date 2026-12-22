// Ad media storage: Cloudflare R2 when it is configured, else the local UPLOAD_DIR.
//
// R2 is S3-compatible; requests are signed with AWS Signature V4 (aws4fetch, no SDK). Set:
//   R2_ACCOUNT_ID         Cloudflare dashboard → R2 → Account details
//   R2_ACCESS_KEY_ID      R2 → Manage API tokens → token with "Object Read & Write" on the bucket
//   R2_SECRET_ACCESS_KEY
//   R2_BUCKET             the bucket's name
//   R2_ENDPOINT           optional: only for an EU bucket (https://<account>.eu.r2.cloudflarestorage.com),
//                         or a local S3-compatible test server (http://localhost:…, never in production)
//   R2_PUBLIC_URL         optional: the bucket's public address (custom domain or r2.dev). If set, /media/…
//                         redirects there so Cloudflare's CDN serves the bytes; if not, this server streams them.
//
// The bucket can stay private: without R2_PUBLIC_URL nothing in it is reachable except through /media/…,
// which only serves files listed in the "videos" collection.
import fs from 'node:fs';
import { AwsClient } from 'aws4fetch';

export const R2_PREFIX = 'ads/';
const env = (k) => String(process.env[k] || '').trim();

export function r2Config() {
  const c = {
    account: env('R2_ACCOUNT_ID'), key: env('R2_ACCESS_KEY_ID'), secret: env('R2_SECRET_ACCESS_KEY'),
    bucket: env('R2_BUCKET'), publicUrl: env('R2_PUBLIC_URL').replace(/\/+$/, ''),
    endpoint: env('R2_ENDPOINT').replace(/\/+$/, '')
  };
  const localTest = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(c.endpoint) && process.env.NODE_ENV !== 'production';
  if (c.endpoint && !(/^https:\/\/[a-z0-9.-]+$/i.test(c.endpoint) || localTest)) c.endpoint = '';
  if (!c.endpoint) c.endpoint = `https://${c.account}.r2.cloudflarestorage.com`;
  const set = [c.account, c.key, c.secret, c.bucket].filter(Boolean).length;
  c.enabled = set === 4;
  c.partial = set > 0 && set < 4;
  if (c.publicUrl && !/^https:\/\/[^\s/]+(\/[^\s]*)?$/i.test(c.publicUrl)) c.publicUrl = '';
  return c;
}

/** Explains a half-done setup at startup (never prints a secret). */
export function r2Problem() {
  const c = r2Config();
  if (!c.partial) return '';
  const missing = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'].filter((k) => !env(k));
  return `R2 is only partly set up (missing ${missing.join(', ')}): ad uploads are saved on this server's disk instead.`;
}

let client = null, clientFor = '';
function r2() {
  const c = r2Config();
  if (!c.enabled) throw new Error('R2 is not configured.');
  const id = c.account + c.key;
  if (!client || clientFor !== id) {
    client = new AwsClient({ accessKeyId: c.key, secretAccessKey: c.secret, service: 's3', region: 'auto', retries: 0 });   // retries are done here (a file stream can't be re-sent)
    clientFor = id;
  }
  return { client, c, url: (key) => `${c.endpoint}/${encodeURIComponent(c.bucket)}/${key.split('/').map(encodeURIComponent).join('/')}` };
}

const short = (t) => String(t || '').replace(/\s+/g, ' ').replace(/<\?xml[^>]*>/, '').slice(0, 200);
async function check(res, what) {
  if (res.ok) return res;
  const body = await res.text().catch(() => '');
  const code = (body.match(/<Code>([^<]+)<\/Code>/) || [])[1] || '';
  const hint = {
    AccessDenied: 'the R2 token has no access to this bucket (it needs "Object Read & Write" on it)',
    NoSuchBucket: 'there is no bucket with the name in R2_BUCKET',
    InvalidAccessKeyId: 'R2_ACCESS_KEY_ID is wrong',
    SignatureDoesNotMatch: 'R2_SECRET_ACCESS_KEY is wrong',
    InvalidArgument: 'R2_ACCOUNT_ID or the bucket name is wrong'
  }[code];
  const err = new Error(`R2 ${what} failed (${res.status}${code ? ' ' + code : ''})${hint ? ': ' + hint : ''}. ${hint ? '' : short(body)}`.trim());
  err.status = res.status;
  throw err;
}

export const mediaKey = (v) => `${R2_PREFIX}${String(v._id)}.${v.ext}`;

/** Uploads a file from disk, streamed (never fully in memory). */
export async function r2Put(key, file, contentType, size) {
  const { client: cl, url } = r2();
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await cl.fetch(url(key), {
        method: 'PUT',
        body: fs.createReadStream(file),   // reopened on every attempt
        duplex: 'half',
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(size),
          'Cache-Control': 'public, max-age=31536000, immutable'   // a new upload always gets a new id
        }
      });
      if (res.status >= 500 && attempt < 3) { await res.body?.cancel(); throw Object.assign(new Error('R2 busy'), { retry: true }); }
      return void await check(res, 'upload');
    } catch (e) {
      const network = !e.status;   // no HTTP answer at all (connection reset, DNS…)
      if (attempt >= 3 || !(e.retry || network)) throw e;
      await new Promise((r) => setTimeout(r, 800 * attempt));
    }
  }
}

/** Fetches an object (or a byte range of it). Returns the fetch Response; 404 = missing. */
export async function r2Get(key, { range, method = 'GET' } = {}) {
  const { client: cl, url } = r2();
  const res = await cl.fetch(url(key), { method, headers: range ? { Range: range } : {} });
  if (res.status === 404 || res.status === 416) return res;
  return check(res, 'download');
}

export async function r2Delete(key) {
  const { client: cl, url } = r2();
  const res = await cl.fetch(url(key), { method: 'DELETE' });
  if (res.status === 404) return;
  await check(res, 'delete');
}

/** Writes, reads back and deletes a small object: proves the whole setup works. */
export async function r2SelfTest() {
  const key = `${R2_PREFIX}.connection-test-${Date.now()}.txt`;
  const { client: cl, url } = r2();
  await check(await cl.fetch(url(key), { method: 'PUT', body: 'ok', headers: { 'Content-Type': 'text/plain' } }), 'test upload');
  const back = await (await check(await cl.fetch(url(key)), 'test download')).text();
  await r2Delete(key);
  if (back !== 'ok') throw new Error('R2 returned different content than was uploaded.');
}

export const publicMediaUrl = (v) => {
  const { publicUrl } = r2Config();
  return publicUrl && v.storage === 'r2' ? `${publicUrl}/${v.key || mediaKey(v)}` : '';
};
