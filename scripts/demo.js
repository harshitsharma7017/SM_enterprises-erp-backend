/**
 * npm run demo — the whole platform filled with one finished example order.
 *
 * Starts this API on its usual port, but on a separate database named
 * <DB_NAME>_demo that is rebuilt on every start, with uploaded files kept in
 * memory. The real database and the storage bucket are never opened.
 * The example itself is in demo-scenario.js.
 */
import http from 'http';
import { spawnSync } from 'child_process';
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';

dotenv.config();
const DEMO_DB = `${process.env.DB_NAME || 'garment_erp'}_demo`;
const DEMO_EMAIL = 'demo@example.com';
const DEMO_PASSWORD = 'Demo@1234';

// In-memory stand-in for the S3 bucket: PUT, GET and DELETE by path.
const files = new Map();
const fileServer = http.createServer((req, res) => {
  const key = req.url.split('?')[0];
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.method === 'PUT') files.set(key, { body: Buffer.concat(chunks), type: req.headers['content-type'] });
    if (req.method === 'DELETE') files.delete(key);
    if (['PUT', 'DELETE'].includes(req.method)) return res.writeHead(200).end();
    const file = files.get(key);
    if (!file) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': file.type || 'application/octet-stream' }).end(file.body);
  });
});
await new Promise((resolve) => fileServer.listen(0, '127.0.0.1', resolve));

// Set before anything reads src/config/env.js; dotenv never overrides these.
Object.assign(process.env, {
  DB_NAME: DEMO_DB,
  SUPER_ADMIN_EMAIL: DEMO_EMAIL,
  S3_ENDPOINT: `http://127.0.0.1:${fileServer.address().port}`,
  S3_REGION: 'auto',
  S3_BUCKET: 'demo',
  S3_ACCESS_KEY_ID: 'demo',
  S3_SECRET_ACCESS_KEY: 'demo',
});

const stop = (message) => { console.error(`\n${message}`); process.exit(1); };

// Checked before the database is rebuilt: a demo that is already running keeps its data.
const PORT = process.env.PORT || 5000;
await new Promise((resolve) => {
  const probe = http.createServer().on('error', () => stop(`Port ${PORT} is in use. Stop the backend that is running there first, then run this again.`));
  probe.listen(PORT, () => probe.close(resolve));
});

const server = await mysql.createConnection({
  host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '',
}).catch((error) => stop(`MySQL is not reachable: ${error.message || error.code}. Start MySQL and run this again.`));
// Only a database this script made (it carries the marker table) is ever dropped.
const [tables] = await server.query('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ?', [DEMO_DB]);
if (tables.length && !tables.some((t) => t.name === 'demo_database')) stop(`A database named ${DEMO_DB} already exists and was not made by this script, so it was left alone. Rename it first.`);
console.log(`Building the demo database ${DEMO_DB} …`);
await server.query('DROP DATABASE IF EXISTS ??', [DEMO_DB]);
await server.query('CREATE DATABASE ?? CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci', [DEMO_DB]);
await server.query('CREATE TABLE ??.demo_database (created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)', [DEMO_DB]);
await server.end();

for (const [script, ...args] of [['migrate'], ['seed-rbac'], ['seed-lookups'], ['seed-number-series'], ['create-admin', DEMO_EMAIL, DEMO_PASSWORD, 'Demo Admin']]) {
  const run = spawnSync(process.execPath, [`scripts/${script}.js`, ...args], { env: process.env, encoding: 'utf8' });
  if (run.status !== 0) stop(`scripts/${script}.js failed:\n${run.stdout}\n${run.stderr}`);
}

const { config } = await import('../src/config/env.js');
if (config.db.name !== DEMO_DB) stop('The demo database was not selected; nothing was written.');
const { default: app } = await import('../src/app.js');
const { playScenario } = await import('./demo-scenario.js');
await new Promise((resolve) => { app.listen(config.port, resolve); });

console.log('Playing the example order through the API …');
// The request log of the example would bury the result; it is back once the example is done.
const print = process.stdout.write;
process.stdout.write = () => true;
const tour = await playScenario({ base: `http://127.0.0.1:${config.port}/api`, email: DEMO_EMAIL, password: DEMO_PASSWORD })
  .catch((error) => stop(`The example stopped: ${error.message}`));
process.stdout.write = print;

console.log('\nThe example, step by step:');
let group = '';
for (const step of tour) {
  if (step.group !== group) console.log(`\n  ${group = step.group}`);
  console.log(`    ${step.title.padEnd(44)} ${config.frontendUrl}${step.path}`);
}
console.log(`
Demo ready. Start the frontend (npm run dev) and log in at ${config.frontendUrl}
  Admin:       ${DEMO_EMAIL} / ${DEMO_PASSWORD}
  Other roles: packing@example.com, accounts@example.com, quality@example.com, exports@example.com (same password)
Everything you change here is gone at the next start. Press Ctrl+C to stop.`);
