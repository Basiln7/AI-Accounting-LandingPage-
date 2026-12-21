// Local development: the same server as production (scripts/server.mjs), on port 5188 by default.
// Usage: npm run dev   (reads .env, or .env.local)
if (process.env.NODE_ENV === 'production') {
  console.error('npm run dev is for local development. On the server use: npm start');
  process.exit(1);
}
await import('./server.mjs');
