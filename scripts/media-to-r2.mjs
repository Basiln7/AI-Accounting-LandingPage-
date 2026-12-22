// Moves ad media that is still on this server's disk (UPLOAD_DIR) into Cloudflare R2.
//   npm run media:to-r2                 copy every local ad to R2 and switch it over (local files are kept)
//   npm run media:to-r2 -- --dry-run    only list what would be copied
//   npm run media:to-r2 -- --delete-local   also delete each local file once its R2 copy is checked
// Safe to run again: ads already in R2 are skipped. Each copy is checked (size read back from R2)
// before the database points at it, so visitors never get a broken ad.
import fsp from 'node:fs/promises';
import { promptsDb, videoFile } from '../api/_lib/prompts.js';
import { r2Config, r2Problem, r2Put, r2Get, r2SelfTest, mediaKey } from '../api/_lib/storage.js';

const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const DELETE_LOCAL = args.has('--delete-local');
const mb = (n) => (n / 1048576).toFixed(1) + ' MB';

if (r2Problem()) { console.error(r2Problem()); process.exit(1); }
if (!r2Config().enabled) { console.error('R2 is not set up: fill in R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET first.'); process.exit(1); }

try { await r2SelfTest(); } catch (e) { console.error('R2 check failed: ' + e.message); process.exit(1); }
console.log(`R2 bucket "${r2Config().bucket}" works.${DRY ? ' (dry run: nothing will change)' : ''}\n`);

const videos = (await promptsDb()).collection('videos');
const todo = await videos.find({ storage: { $ne: 'r2' } }).toArray();
if (!todo.length) { console.log('Nothing to move: every ad is already in R2.'); process.exit(0); }

let moved = 0, missing = 0, failed = 0;
for (const v of todo) {
  const file = videoFile(v);
  const name = v.label || v.original_name || String(v._id);
  let stat;
  try { stat = await fsp.stat(file); } catch { console.log(`  MISSING  ${name}: no file at ${file}`); missing++; continue; }
  if (DRY) { console.log(`  would copy  ${name} (${mb(stat.size)})`); continue; }
  const key = mediaKey(v);
  try {
    await r2Put(key, file, v.mime, stat.size);
    const head = await r2Get(key, { method: 'HEAD' });
    const size = Number(head.headers.get('content-length'));
    if (head.status !== 200 || size !== stat.size) throw new Error(`check failed (R2 has ${size} bytes, disk ${stat.size})`);
    await videos.updateOne({ _id: v._id }, { $set: { storage: 'r2', key } });
    if (DELETE_LOCAL) await fsp.rm(file, { force: true });
    console.log(`  copied   ${name} (${mb(stat.size)})${DELETE_LOCAL ? ', local file deleted' : ''}`);
    moved++;
  } catch (e) {
    console.log(`  FAILED   ${name}: ${e.message}`);
    failed++;
  }
}
console.log(`\n${DRY ? 'Dry run.' : `Moved ${moved}.`}${missing ? ` ${missing} had no file on disk.` : ''}${failed ? ` ${failed} failed (run again to retry).` : ''}`);
if (!DRY && moved && !DELETE_LOCAL) console.log('Local copies were kept. Once the ads play fine, free the disk with:  npm run media:to-r2 -- --delete-local');
process.exit(failed ? 1 : 0);
