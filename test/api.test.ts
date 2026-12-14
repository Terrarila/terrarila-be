import 'reflect-metadata';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, rm } from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { QueryResultRow } from 'pg';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/bootstrap.js';
import { CONFIG, loadConfig } from '../src/common/config.js';
import { SQL, createPool } from '../src/database/database.service.js';
import type { SqlClient } from '../src/database/database.service.js';
import { GOOGLE_VERIFY, createGoogleVerifier } from '../src/auth/google.js';
import { seedCatalog } from '../scripts/seed.js';
import { MailDeliveryError, NOTIFICATION_MAILER } from '../src/notifications/mailgun.js';
import type { MailMessage } from '../src/notifications/mailgun.js';
import { loadMailgunConfig } from '../src/notifications/mailgun.config.js';
import { NotificationsService } from '../src/notifications/notifications.service.js';

const deliveredNotifications: MailMessage[] = [];
let notificationFailure: MailDeliveryError | null = null;
const enableNotifications = () => {
  config.mailgun = loadMailgunConfig({
    MAILGUN_ENABLED: 'true',
    MAILGUN_DOMAIN: 'mg.example.com',
    MAILGUN_REGION: 'EU',
    MAILGUN_API_KEY: 'fixture-only',
    MAILGUN_FROM: 'shop@mg.example.com',
    MAILGUN_NOTIFY_TO: 'owner@example.com',
    ADMIN_APP_URL: 'https://admin.example.com',
  });
};

const config = loadConfig({
  NODE_ENV: 'test',
  MEDIA_ROOT: mkdtempSync(join(tmpdir(), 'petite-terre-media-test-')),
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgresql://test:test@localhost/test',
  PG_SSL: process.env.TEST_PG_SSL ?? 'disable',
  GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com',
  SWAGGER_ENABLED: 'true',
});
let app: INestApplication;
let sql: SqlClient;
let cleanup: () => Promise<void>;
let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
let members: { id: string; category: string; legacyId: string; parentMaterialId: string | null }[];
let subject = 10000;

before(async () => {
  if (process.env.TEST_DATABASE_URL) {
    const admin = createPool(config);
    const schema = `test_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const url = new URL(config.databaseUrl);
    url.searchParams.set('options', `-c search_path=${schema},public`);
    const pool = createPool(config, url.toString());
    sql = {
      query: (text, values) => pool.query(text, values),
      async transaction(work) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          try {
            const result = await work(client);
            await client.query('COMMIT');
            return result;
          } catch (error) {
            await client.query('ROLLBACK');
            throw error;
          }
        } finally {
          client.release();
        }
      },
    };
    cleanup = async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    };
    for (const file of (await readdir('migrations')).sort())
      await sql.query(await readFile(`migrations/${file}`, 'utf8'));
  } else {
    const db = new PGlite();
    const wrap = (database: Pick<PGlite, 'query'>): SqlClient => ({
      async query<T extends QueryResultRow>(text: string, values: unknown[] = []) {
        return { rows: (await database.query<T>(text, values)).rows };
      },
    });
    sql = { ...wrap(db), transaction: (work) => db.transaction((tx) => work(wrap(tx))) };
    cleanup = () => db.close();
    for (const file of (await readdir('migrations')).sort())
      await db.exec(await readFile(`migrations/${file}`, 'utf8'));
  }
  await seedCatalog(sql, 'https://assets.example');
  members = (
    await sql.query<{
      id: string;
      category: string;
      legacyId: string;
      parentMaterialId: string | null;
    }>(
      `SELECT m.id,c.code AS category,m.legacy_id AS "legacyId",m.parent_material_id AS "parentMaterialId" FROM materials m JOIN material_categories c ON c.id=m.category_id ORDER BY c.sort_order,m.sort_order`,
    )
  ).rows;
  const keys = await generateKeyPair('RS256');
  privateKey = keys.privateKey;
  const publicKey = await exportJWK(keys.publicKey);
  publicKey.kid = 'test-key';
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(CONFIG)
    .useValue(config)
    .overrideProvider(SQL)
    .useValue(sql)
    .overrideProvider(NOTIFICATION_MAILER)
    .useValue({
      async send(message: MailMessage) {
        if (notificationFailure) throw notificationFailure;
        deliveredNotifications.push(message);
        return '<fixture@mg.example.com>';
      },
    })
    .overrideProvider(GOOGLE_VERIFY)
    .useValue(createGoogleVerifier(config, createLocalJWKSet({ keys: [publicKey] })))
    .compile();
  app = module.createNestApplication({ bodyParser: false, logger: false });
  await configureApp(app, config);
});
after(async () => {
  if (app) await app.close();
  if (cleanup) await cleanup();
  await rm(config.mediaRoot, { recursive: true, force: true });
});
beforeEach(async () => {
  config.mailgun = null;
  deliveredNotifications.length = 0;
  notificationFailure = null;
  // Only the disposable fixture owner bypasses append-only protection to reset each test.
  await sql.query('ALTER TABLE admin_audit_log DISABLE TRIGGER admin_audit_append_only');
  await sql.query(
    'TRUNCATE public_request_limits,feedback,auth_login_limits,design_requests,payments,invoices,orders,quotes,sessions,auth_challenges,users,admin_audit_log CASCADE',
  );
  await sql.query('ALTER TABLE admin_audit_log ENABLE TRIGGER admin_audit_append_only');
  await sql.query(
    `UPDATE materials SET price_vnd=NULL,unit=NULL,availability='inquiry',published=true,revision=1`,
  );
  await sql.query(`UPDATE products SET price_vnd=NULL,published=false,availability='inquiry'`);
  await sql.query(
    'UPDATE pricing_policy SET labour_bps=NULL,deposit_bps=NULL,quantity_mode=NULL,shipping_mode=NULL,revision=1',
  );
});

test('new orders and inquiries notify once after save; disabled mode and rejected input do not enqueue', async () => {
  await inquire(randomUUID()).expect(201);
  assert.equal((await sql.query('SELECT id FROM email_notifications')).rows.length, 0);
  enableNotifications();
  const key = randomUUID();
  const inquiry = await inquire(key).expect(201);
  await inquire(key).expect(201);
  await inquire(key, { ...guestInput(), note: 'Changed content' }).expect(409);
  await inquire(randomUUID(), { ...guestInput(), materialIds: [randomUUID()] }).expect(400);
  assert.equal(deliveredNotifications.length, 1);
  assert.match(deliveredNotifications[0]!.subject, new RegExp(inquiry.body.number));
  assert.match(deliveredNotifications[0]!.text, /0901234567/);
  assert.match(deliveredNotifications[0]!.text, /chưa phải đơn hàng/);

  const admin = await login(true);
  const buyer = await login();
  await configurePricing(admin.token);
  const priced = await quote(buyer.token).expect(201);
  const orderKey = randomUUID();
  const sendOrder = () =>
    request(server())
      .post('/v1/orders')
      .auth(buyer.token, { type: 'bearer' })
      .set('Idempotency-Key', orderKey)
      .send(orderInput(priced.body.id));
  const order = await sendOrder().expect(201);
  await sendOrder().expect(201);
  assert.equal(deliveredNotifications.length, 2);
  assert.match(deliveredNotifications[1]!.text, new RegExp(`/orders/${order.body.id}`));
  assert.match(deliveredNotifications[1]!.text, /không xác nhận khách đã thanh toán/);
  assert.deepEqual(
    (await sql.query('SELECT status,attempts FROM email_notifications ORDER BY created_at')).rows,
    [
      { status: 'accepted', attempts: 1 },
      { status: 'accepted', attempts: 1 },
    ],
  );
});

test('Mailgun failure preserves receipts and retries due jobs; permanent errors stop', async () => {
  enableNotifications();
  notificationFailure = new MailDeliveryError('http_429', true);
  const inquiry = await inquire(randomUUID()).expect(201);
  assert.ok(
    (await sql.query('SELECT id FROM design_requests WHERE id=$1', [inquiry.body.id])).rows[0],
  );
  let row = (await sql.query('SELECT * FROM email_notifications')).rows[0]!;
  assert.equal(row.status, 'pending');
  assert.equal(row.attempts, 1);
  const notifications = app.get(NotificationsService);
  assert.equal((await notifications.drain()).retried, 0); // Backoff prevents immediate replay.
  await sql.query("UPDATE email_notifications SET next_attempt_at=now()-interval '1 second'");
  notificationFailure = null;
  assert.equal((await notifications.drain()).accepted, 1);
  assert.equal((await notifications.drain()).accepted, 0);
  assert.equal(deliveredNotifications.length, 1);

  notificationFailure = new MailDeliveryError('http_401', false);
  await inquire(randomUUID()).expect(201);
  row = (await sql.query("SELECT * FROM email_notifications WHERE status='failed'")).rows[0]!;
  assert.equal(row.attempts, 1);
  assert.equal(row.last_error, 'http_401');
  assert.equal((await notifications.drain()).failed, 0);
});

test('notification leases exclude simultaneous workers, recover crashes and cap attempts', async () => {
  enableNotifications();
  notificationFailure = new MailDeliveryError('network_or_timeout', true);
  await inquire(randomUUID()).expect(201);
  await sql.query("UPDATE email_notifications SET next_attempt_at=now()-interval '1 second'");
  const notifications = app.get(NotificationsService);
  notificationFailure = null;
  const jobs = await Promise.all([notifications.drain(), notifications.drain()]);
  assert.equal(
    jobs.reduce((sum, job) => sum + job.accepted, 0),
    1,
  );
  assert.equal(deliveredNotifications.length, 1);
  await sql.query(
    "UPDATE email_notifications SET status='sending',attempts=4,lease_token=gen_random_uuid(),lease_until=now()-interval '1 second'",
  );
  notificationFailure = new MailDeliveryError('http_500', true);
  assert.equal((await notifications.drain()).failed, 1);
  assert.equal((await sql.query('SELECT attempts FROM email_notifications')).rows[0]!.attempts, 5);
  await sql.query(
    "UPDATE email_notifications SET status='sending',lease_until=now()-interval '1 second'",
  );
  await notifications.drain();
  assert.equal(
    (await sql.query('SELECT status FROM email_notifications')).rows[0]!.status,
    'failed',
  );
});

test('outbox rolls back with business data and maintenance requires the cron secret', async () => {
  enableNotifications();
  const notifications = app.get(NotificationsService);
  await assert.rejects(
    sql.transaction!(async (client) => {
      const row = (
        await client.query(
          `INSERT INTO design_requests(number,tracking_code,guest_hash,idempotency_key,request_hash,selection,contact)
      VALUES('ABCDEF01','ABCDEF01','fixture',$1,'fixture','[]','{}') RETURNING id`,
          [randomUUID()],
        )
      ).rows[0]!;
      await notifications.enqueue(client, 'design_request', String(row.id));
      throw new Error('fixture rollback');
    }),
    /fixture rollback/,
  );
  assert.equal((await sql.query('SELECT id FROM email_notifications')).rows.length, 0);
  assert.equal((await sql.query('SELECT id FROM design_requests')).rows.length, 0);
  await request(server()).get('/v1/maintenance/notifications').expect(401);
  config.cronSecret = 'fixture-cron-secret';
  try {
    await request(server())
      .get('/v1/maintenance/notifications')
      .auth('wrong', { type: 'bearer' })
      .expect(401);
    const result = await request(server())
      .get('/v1/maintenance/notifications')
      .auth(config.cronSecret, { type: 'bearer' })
      .expect(200);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.body.accepted, 0);
  } finally {
    config.cronSecret = undefined;
  }
});
const server = () => app.getHttpServer();
const ids = (category: string) =>
  members
    .filter((m) => m.category === category && (category !== 'glass' || m.parentMaterialId !== null))
    .map((m) => m.id);
async function login(admin = false) {
  const sub = String(++subject);
  const challenge = await request(server()).post('/v1/auth/challenge').expect(200);
  const token = await new SignJWT({
    email: `u${sub}@gmail.com`,
    email_verified: true,
    name: `User ${sub}`,
    nonce: challenge.body.nonce,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setSubject(sub)
    .setAudience(config.googleClientId!)
    .setIssuer('https://accounts.google.com')
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
  const response = await request(server())
    .post('/v1/auth/google')
    .send({ idToken: token, challengeId: challenge.body.challengeId })
    .expect(200);
  if (admin) await sql.query(`UPDATE users SET role='admin' WHERE id=$1`, [response.body.user.id]);
  return {
    token: response.body.accessToken as string,
    userId: response.body.user.id as string,
    idToken: token,
    challengeId: challenge.body.challengeId as string,
  };
}
async function configurePricing(adminToken: string) {
  await request(server())
    .patch('/v1/admin/pricing')
    .auth(adminToken, { type: 'bearer' })
    .set('If-Match', '1')
    .send({
      labourBps: 5000,
      depositBps: 5000,
      quantityMode: 'per_selection',
      shippingMode: 'separate',
      deliveryAreaCodes: ['HCM'],
    })
    .expect(200);
  await sql.query(
    `UPDATE materials SET price_vnd=CASE WHEN category_id=(SELECT id FROM material_categories WHERE code='glass') THEN 100000 ELSE 10000 END,unit='portion',availability='available'`,
  );
}
function quote(token: string, mossCount = 3) {
  return request(server())
    .post('/v1/quotes')
    .auth(token, { type: 'bearer' })
    .send({
      kind: 'custom',
      items: [ids('glass')[0], ...ids('moss').slice(0, mossCount)].map((materialId) => ({
        materialId,
        quantity: 1,
      })),
    });
}

test('catalog DELETE enforces admin, UUID and revision, removes rows and audits the previous record', async () => {
  const admin = await login(true);
  const buyer = await login();
  for (const resource of ['materials', 'products', 'portfolio']) {
    const input =
      resource === 'materials'
        ? {
            category: 'moss',
            legacyId: 'delete-fixture',
            slug: 'delete-fixture',
            name: 'Delete fixture',
          }
        : {
            name: 'Delete fixture',
            slug: `delete-${resource}`,
            images: [{ url: '/assets/fixture.webp', alt: 'Fixture' }],
            published: true,
          };
    const created = await request(server())
      .post(`/v1/admin/${resource}`)
      .auth(admin.token, { type: 'bearer' })
      .send(input)
      .expect(201);
    const path = `/v1/admin/${resource}/${created.body.id}`;
    await request(server()).delete(path).set('If-Match', '1').expect(401);
    await request(server())
      .delete(path)
      .auth(buyer.token, { type: 'bearer' })
      .set('If-Match', '1')
      .expect(403);
    await request(server()).delete(path).auth(admin.token, { type: 'bearer' }).expect(400);
    await request(server())
      .delete(`/v1/admin/${resource}/invalid`)
      .auth(admin.token, { type: 'bearer' })
      .set('If-Match', '1')
      .expect(400);
    await request(server())
      .delete(path)
      .auth(admin.token, { type: 'bearer' })
      .set('If-Match', '2')
      .expect(409);
    const table = resource === 'portfolio' ? 'portfolio_entries' : resource;
    assert.equal(
      (await sql.query(`SELECT id FROM ${table} WHERE id=$1`, [created.body.id])).rows.length,
      1,
    );
    await request(server())
      .delete(path)
      .auth(admin.token, { type: 'bearer' })
      .set('If-Match', '1')
      .expect(200);
    assert.equal(
      (await sql.query(`SELECT id FROM ${table} WHERE id=$1`, [created.body.id])).rows.length,
      0,
    );
    const audit = (
      await sql.query(
        'SELECT actor_subject,changes FROM admin_audit_log WHERE entity_id=$1 AND action=$2',
        [created.body.id, `${table}.deleted`],
      )
    ).rows;
    assert.equal(audit.length, 1);
    assert.equal(audit[0]!.actor_subject, admin.userId);
    assert.equal(audit[0]!.changes._before.name, input.name);
    await request(server())
      .delete(path)
      .auth(admin.token, { type: 'bearer' })
      .set('If-Match', '1')
      .expect(409);
    assert.equal(
      (
        await sql.query('SELECT id FROM admin_audit_log WHERE entity_id=$1 AND action=$2', [
          created.body.id,
          `${table}.deleted`,
        ])
      ).rows.length,
      1,
    );
  }
  const preflight = await request(server())
    .options('/v1/admin/products/fixture')
    .set('Origin', 'http://localhost:3000')
    .set('Access-Control-Request-Method', 'DELETE')
    .set('Access-Control-Request-Headers', 'Authorization,If-Match')
    .expect(204);
  assert.match(String(preflight.headers['access-control-allow-methods']), /DELETE/);
});

test('material DELETE blocks linked presets and child sizes without deleting dependent data', async () => {
  const admin = await login(true);
  const parent = (
    await sql.query(
      `INSERT INTO materials(category_id,legacy_id,slug,name)
    SELECT id,'delete-parent','delete-parent','Parent' FROM material_categories WHERE code='glass' RETURNING id`,
      [],
    )
  ).rows[0]!;
  const child = (
    await sql.query(
      `INSERT INTO materials(category_id,legacy_id,slug,name,parent_material_id,size_label)
    SELECT category_id,'delete-child','delete-child','Child',id,'10x10' FROM materials WHERE id=$1 RETURNING id`,
      [parent.id],
    )
  ).rows[0]!;
  const remove = (id: string) =>
    request(server())
      .delete(`/v1/admin/materials/${id}`)
      .auth(admin.token, { type: 'bearer' })
      .set('If-Match', '1');
  const blocked = await remove(parent.id).expect(409);
  assert.equal(blocked.body.code, 'CATALOG_IN_USE');
  assert.equal(
    (await sql.query('SELECT id FROM materials WHERE id=ANY($1::uuid[])', [[parent.id, child.id]]))
      .rows.length,
    2,
  );
  const preset = (
    await sql.query(
      "INSERT INTO design_presets(slug,name,image_url) VALUES('delete-preset','Fixture','/assets/fixture.webp') RETURNING id",
    )
  ).rows[0]!;
  await sql.query('INSERT INTO design_preset_materials(preset_id,material_id) VALUES($1,$2)', [
    preset.id,
    child.id,
  ]);
  await remove(child.id).expect(409);
  assert.equal(
    (
      await sql.query(
        'SELECT id FROM admin_audit_log WHERE action=$1 AND entity_id=ANY($2::uuid[])',
        ['materials.deleted', [parent.id, child.id]],
      )
    ).rows.length,
    0,
  );
  await sql.query('DELETE FROM design_presets WHERE id=$1', [preset.id]);
  await remove(child.id).expect(200);
  await remove(parent.id).expect(200);
});

test('deleting a product removes its synced portfolio entry while preserving saved order and invoice snapshots', async () => {
  const admin = await login(true);
  const buyer = await login();
  await configurePricing(admin.token);
  const product = await request(server())
    .post('/v1/admin/products')
    .auth(admin.token, { type: 'bearer' })
    .send({
      name: 'Historical product',
      slug: 'historical-delete',
      images: [{ url: '/assets/fixture.webp', alt: 'Fixture' }],
      priceVnd: 150000,
      availability: 'available',
      published: true,
    })
    .expect(201);
  const quote = await request(server())
    .post('/v1/quotes')
    .auth(buyer.token, { type: 'bearer' })
    .send({ kind: 'product', productId: product.body.id, quantity: 1 })
    .expect(201);
  const order = await request(server())
    .post('/v1/orders')
    .auth(buyer.token, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .send(orderInput(quote.body.id))
    .expect(201);
  const before = await request(server())
    .get(`/v1/orders/${order.body.id}/invoice`)
    .auth(buyer.token, { type: 'bearer' })
    .expect(200);
  await request(server())
    .delete(`/v1/admin/products/${product.body.id}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '1')
    .expect(200);
  const portfolio = await request(server()).get('/v1/portfolio?limit=100').expect(200);
  assert.equal(
    portfolio.body.items.some((row: { id: string }) => row.id === product.body.id),
    false,
  );
  await request(server()).get('/v1/products/historical-delete').expect(404);
  const after = await request(server())
    .get(`/v1/orders/${order.body.id}/invoice`)
    .auth(buyer.token, { type: 'bearer' })
    .expect(200);
  assert.deepEqual(after.body.snapshot, before.body.snapshot);
  await request(server())
    .get(`/v1/orders/${order.body.id}`)
    .auth(buyer.token, { type: 'bearer' })
    .expect(200);
});

test('catalog deletion rolls back when audit insertion fails', async () => {
  const admin = await login(true);
  const product = await request(server())
    .post('/v1/admin/products')
    .auth(admin.token, { type: 'bearer' })
    .send({
      name: 'Rollback fixture',
      slug: 'delete-rollback',
      images: [{ url: '/assets/fixture.webp', alt: 'Fixture' }],
    })
    .expect(201);
  await sql.query(`CREATE FUNCTION reject_delete_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.action='products.deleted' THEN RAISE EXCEPTION 'fixture rejection'; END IF; RETURN NEW; END $$`);
  await sql.query(
    'CREATE TRIGGER reject_delete_audit BEFORE INSERT ON admin_audit_log FOR EACH ROW EXECUTE FUNCTION reject_delete_audit()',
  );
  try {
    await request(server())
      .delete(`/v1/admin/products/${product.body.id}`)
      .auth(admin.token, { type: 'bearer' })
      .set('If-Match', '1')
      .expect(500);
    assert.equal(
      (await sql.query('SELECT id FROM products WHERE id=$1', [product.body.id])).rows.length,
      1,
    );
  } finally {
    await sql.query('DROP TRIGGER reject_delete_audit ON admin_audit_log');
    await sql.query('DROP FUNCTION reject_delete_audit()');
    await sql.query('DELETE FROM products WHERE id=$1', [product.body.id]);
  }
});

test('removing a synced Portfolio item preserves its product, stays removed after edits, and can be restored explicitly', async () => {
  const admin = await login(true);
  const product = await request(server())
    .post('/v1/admin/products')
    .auth(admin.token, { type: 'bearer' })
    .send({
      name: 'Keep source product',
      slug: 'keep-source-product',
      images: [{ url: '/assets/fixture.webp', alt: 'Fixture' }],
      priceVnd: 150000,
      availability: 'available',
      published: true,
    })
    .expect(201);
  const id = product.body.id;
  const remove = (revision: string) =>
    request(server())
      .delete(`/v1/admin/portfolio/${id}`)
      .auth(admin.token, { type: 'bearer' })
      .set('If-Match', revision);
  await remove('2').expect(409);
  await remove('1').expect(200);
  const source = await request(server()).get('/v1/products/keep-source-product').expect(200);
  assert.equal(source.body.id, id);
  let stored = (
    await sql.query('SELECT revision,published,show_in_portfolio FROM products WHERE id=$1', [id])
  ).rows[0]!;
  assert.equal(stored.published, true);
  assert.equal(stored.show_in_portfolio, false);
  assert.equal(stored.revision, 2);
  for (const path of ['/v1/portfolio?limit=100', '/v1/admin/portfolio?limit=100']) {
    const response = await request(server())
      .get(path)
      .auth(admin.token, { type: 'bearer' })
      .expect(200);
    assert.equal(
      response.body.items.some((row: { id: string }) => row.id === id),
      false,
    );
  }
  await request(server())
    .patch(`/v1/admin/products/${id}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '2')
    .send({ name: 'Edited source product' })
    .expect(200);
  stored = (await sql.query('SELECT show_in_portfolio FROM products WHERE id=$1', [id])).rows[0]!;
  assert.equal(stored.show_in_portfolio, false);
  const audit = (
    await sql.query(
      "SELECT changes FROM admin_audit_log WHERE entity_id=$1 AND action='products.portfolio_removed'",
      [id],
    )
  ).rows;
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.changes._before.show_in_portfolio, true);
  await request(server())
    .patch(`/v1/admin/products/${id}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '3')
    .send({ showInPortfolio: true })
    .expect(200);
  const restored = await request(server()).get('/v1/portfolio?limit=100').expect(200);
  assert.equal(
    restored.body.items.some((row: { id: string }) => row.id === id),
    true,
  );
  await request(server())
    .delete(`/v1/admin/products/${id}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '4')
    .expect(200);
});
const orderInput = (quoteId: string) => ({
  quoteId,
  recipientName: 'Test customer',
  phone: '0901234567',
  fulfillment: 'pickup',
});

function assertNoPurchasePrice(value: unknown) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    assert.notEqual(key, 'purchasePriceVnd');
    assert.notEqual(key, 'purchase_price_vnd');
    assert.notEqual(key, 'purchaseUnit');
    assert.notEqual(key, 'purchase_unit');
    assertNoPurchasePrice(child);
  }
}

test('material purchase prices are nullable, validated, revision-protected and restricted to admin catalog responses', async () => {
  const admin = await login(true);
  const customer = await login();
  const input = {
    category: 'moss',
    legacyId: 'private-cost-fixture',
    slug: 'private-cost-fixture',
    name: 'Private cost fixture',
    unit: 'phần',
    priceVnd: 100000,
    purchasePriceVnd: 61729,
    purchaseUnit: 'túi 500g',
    published: true,
  };
  await request(server()).post('/v1/admin/materials').send(input).expect(401);
  await request(server())
    .post('/v1/admin/materials')
    .auth(customer.token, { type: 'bearer' })
    .send(input)
    .expect(403);
  const created = await request(server())
    .post('/v1/admin/materials')
    .auth(admin.token, { type: 'bearer' })
    .send(input)
    .expect(201);
  const id = created.body.id;
  const adminList = () =>
    request(server()).get('/v1/admin/materials?limit=100').auth(admin.token, { type: 'bearer' });
  const patch = (body: object, revision = '1') =>
    request(server())
      .patch(`/v1/admin/materials/${id}`)
      .auth(admin.token, { type: 'bearer' })
      .set('If-Match', revision)
      .send(body);
  try {
    await request(server()).get('/v1/admin/materials').expect(401);
    await request(server())
      .get('/v1/admin/materials')
      .auth(customer.token, { type: 'bearer' })
      .expect(403);
    let item = (await adminList().expect(200)).body.items.find(
      (item: { id: string }) => item.id === id,
    );
    assert.equal(item.purchasePriceVnd, input.purchasePriceVnd);
    assert.equal(item.purchaseUnit, input.purchaseUnit);
    await patch({ purchaseUnit: null }).expect(400);
    await patch({ purchaseUnit: '   ' }).expect(400);
    await patch({ purchaseUnit: 'x'.repeat(81) }).expect(400);
    assert.equal(item.priceVnd, input.priceVnd);
    for (const purchasePriceVnd of [-1, 1.5, '1000', 2147483648])
      await patch({ purchasePriceVnd }).expect(400);
    await request(server())
      .patch(`/v1/admin/materials/${id}`)
      .auth(customer.token, { type: 'bearer' })
      .set('If-Match', '1')
      .send({ purchasePriceVnd: 1 })
      .expect(403);
    await patch({ purchasePriceVnd: 0 }).expect(200);
    await patch({ purchasePriceVnd: 3 }).expect(409);
    item = (await adminList().expect(200)).body.items.find(
      (item: { id: string }) => item.id === id,
    );
    assert.equal(item.purchasePriceVnd, 0);
    await patch({ purchasePriceVnd: null }, '2').expect(200);
    item = (await adminList().expect(200)).body.items.find(
      (item: { id: string }) => item.id === id,
    );
    assert.equal(item.purchasePriceVnd, null);
    assert.equal(item.priceVnd, input.priceVnd);
    const publicList = await request(server()).get('/v1/materials?limit=100').expect(200);
    assertNoPurchasePrice(publicList.body);
    assertNoPurchasePrice(
      (
        await request(server())
          .get('/v1/materials?limit=100')
          .auth(admin.token, { type: 'bearer' })
          .expect(200)
      ).body,
    );
  } finally {
    await sql.query('DELETE FROM materials WHERE id=$1', [id]);
  }
});

test('purchase prices never leak into size details, validation, presets, templates, quotes or saved order snapshots', async () => {
  const admin = await login(true);
  const customer = await login();
  await configurePricing(admin.token);
  const chosen = [ids('glass')[0]!, ids('moss')[0]!];
  await sql.query(
    "UPDATE materials SET purchase_price_vnd=61729,purchase_unit='túi 500g' WHERE id=ANY($1::uuid[])",
    [chosen],
  );
  try {
    for (const path of [
      '/v1/materials?limit=100',
      '/v1/design-presets?limit=100',
      '/v1/portfolio-templates?limit=100',
    ]) {
      assertNoPurchasePrice((await request(server()).get(path).expect(200)).body);
    }
    const valid = await request(server())
      .post('/v1/configurations/validate')
      .send({ materialIds: chosen })
      .expect(200);
    assertNoPurchasePrice(valid.body);
    const priced = await quote(customer.token).expect(201);
    assertNoPurchasePrice(priced.body);
    const order = await request(server())
      .post('/v1/orders')
      .auth(customer.token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send(orderInput(priced.body.id))
      .expect(201);
    assertNoPurchasePrice(
      (
        await request(server())
          .get(`/v1/orders/${order.body.id}`)
          .auth(customer.token, { type: 'bearer' })
          .expect(200)
      ).body,
    );
    assertNoPurchasePrice(
      (
        await request(server())
          .get(`/v1/orders/${order.body.id}/invoice`)
          .auth(customer.token, { type: 'bearer' })
          .expect(200)
      ).body,
    );
  } finally {
    await sql.query('UPDATE materials SET purchase_price_vnd=NULL WHERE id=ANY($1::uuid[])', [
      chosen,
    ]);
  }
});

test('Portfolio templates sync live sources and apply only explicitly configured valid recipes', async () => {
  const admin = await login(true);
  const customer = await login();
  for (const resource of ['products', 'portfolio']) {
    const input = {
      name: `Template ${resource}`,
      slug: `template-${resource}`,
      images: [{ url: '/assets/fixture.webp', alt: 'Fixture' }],
      published: true,
    };
    const source = await request(server())
      .post(`/v1/admin/${resource}`)
      .auth(admin.token, { type: 'bearer' })
      .send(input)
      .expect(201);
    const path = `/v1/admin/portfolio/${source.body.id}/recipe`;
    const templates = () => request(server()).get('/v1/portfolio-templates?limit=100');
    let entry = (await templates().expect(200)).body.items.find(
      (item: { id: string }) => item.id === source.body.id,
    );
    assert.equal(entry.selectable, false);
    assert.equal(entry.configured, false);
    await request(server()).get(path).expect(401);
    await request(server()).get(path).auth(customer.token, { type: 'bearer' }).expect(403);
    const initial = await request(server())
      .get(path)
      .auth(admin.token, { type: 'bearer' })
      .expect(200);
    assert.equal(initial.body.revision, 0);
    const inputRecipe = { enabled: true, materialIds: [ids('glass')[0], ids('moss')[0]] };
    const save = (revision?: string, body = inputRecipe) => {
      const req = request(server()).patch(path).auth(admin.token, { type: 'bearer' });
      if (revision !== undefined) req.set('If-Match', revision);
      return req.send(body);
    };
    await save().expect(400);
    await save('0', { ...inputRecipe, materialIds: [randomUUID()] }).expect(400);
    const saved = await save('0').expect(200);
    assert.equal(saved.body.revision, 1);
    await save('0').expect(409);
    entry = (await templates().expect(200)).body.items.find(
      (item: { id: string }) => item.id === source.body.id,
    );
    assert.equal(entry.selectable, true);
    assert.equal(entry.materials.length, 2);
    assert.equal(entry.name, input.name);
    await request(server())
      .patch(`/v1/admin/${resource}/${source.body.id}`)
      .auth(admin.token, { type: 'bearer' })
      .set('If-Match', '1')
      .send({ name: 'Updated source', images: [{ url: '/assets/updated.webp', alt: 'Updated' }] })
      .expect(200);
    entry = (await templates().expect(200)).body.items.find(
      (item: { id: string }) => item.id === source.body.id,
    );
    assert.equal(entry.name, 'Updated source');
    assert.equal(entry.imageUrl, '/assets/updated.webp');
    await save('1', { ...inputRecipe, enabled: false }).expect(200);
    entry = (await templates().expect(200)).body.items.find(
      (item: { id: string }) => item.id === source.body.id,
    );
    assert.equal(entry.selectable, false);
    await request(server())
      .delete(`/v1/admin/${resource}/${source.body.id}`)
      .auth(admin.token, { type: 'bearer' })
      .set('If-Match', '2')
      .expect(200);
    assert.equal(
      (
        await sql.query(
          'SELECT id FROM design_presets WHERE source_product_id=$1 OR source_portfolio_id=$1',
          [source.body.id],
        )
      ).rows.length,
      0,
    );
  }
});

test('Portfolio recipes enforce glass sizes and selection limits, and unavailable materials disable the whole template', async () => {
  const admin = await login(true);
  const source = await request(server())
    .post('/v1/admin/products')
    .auth(admin.token, { type: 'bearer' })
    .send({
      name: 'Validated template',
      slug: 'validated-template',
      published: true,
      images: [{ url: '/assets/fixture.webp', alt: 'Fixture' }],
    })
    .expect(201);
  const path = `/v1/admin/portfolio/${source.body.id}/recipe`;
  const save = (materialIds: string[], revision: string) =>
    request(server())
      .patch(path)
      .auth(admin.token, { type: 'bearer' })
      .set('If-Match', revision)
      .send({ enabled: true, materialIds });
  const shape = members.find(
    (item) => item.category === 'glass' && item.parentMaterialId === null,
  )!;
  await save([shape.id], '0').expect(422);
  await save([ids('glass')[0]!, ...ids('moss').slice(0, 4)], '0').expect(422);
  await save([ids('glass')[0]!, ids('glass')[0]!], '0').expect(400);
  assert.equal(
    (await sql.query('SELECT id FROM design_presets WHERE source_product_id=$1', [source.body.id]))
      .rows.length,
    0,
  );
  await save([ids('glass')[0]!, ids('moss')[0]!], '0').expect(200);
  const read = async () =>
    (await request(server()).get('/v1/portfolio-templates?limit=100').expect(200)).body.items.find(
      (item: { id: string }) => item.id === source.body.id,
    );
  await sql.query("UPDATE materials SET availability='unavailable' WHERE id=$1", [ids('moss')[0]]);
  assert.equal((await read()).selectable, false);
  await sql.query("UPDATE materials SET availability='available' WHERE id=$1", [ids('moss')[0]]);
  await request(server())
    .patch(`/v1/admin/products/${source.body.id}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '1')
    .send({ showInPortfolio: false })
    .expect(200);
  assert.equal(await read(), undefined);
  const audit = (
    await sql.query(
      "SELECT changes FROM admin_audit_log WHERE action='portfolio.recipe_updated' AND entity_id=$1",
      [source.body.id],
    )
  ).rows;
  assert.equal(audit.length, 1);
  await request(server())
    .delete(`/v1/admin/products/${source.body.id}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '2')
    .expect(200);
});

test('public catalog reflects FE assets/rules, leaves unknown prices null and hides draft products', async () => {
  const categories = await request(server()).get('/v1/material-categories').expect(200);
  assert.equal(categories.body.find((c: { code: string }) => c.code === 'moss').maxSelections, 3);
  const moss = await request(server()).get('/v1/materials?category=moss').expect(200);
  assert.equal(moss.body.items.length, 7);
  assert.equal(moss.body.items[0].priceVnd, null);
  assert.match(moss.body.items[0].imageUrl, /^https:\/\/assets.example\/assets\/materials\/moss\//);
  assert.match(moss.headers['cache-control']!, /s-maxage=60/);
  assert.match(moss.headers['x-request-id']!, /^[0-9a-f-]{36}$/);
  await request(server()).get('/v1/content/about').expect(200);
  const products = await request(server()).get('/v1/products').expect(200);
  assert.equal(products.body.items.length, 0);
  await request(server()).get('/v1/products/reu-nho').expect(404);
});

test('pagination is bounded and cannot repeat the first page; input validation rejects unknown fields', async () => {
  const first = await request(server()).get('/v1/materials?limit=2').expect(200);
  const next = await request(server())
    .get(`/v1/materials?limit=2&cursor=${first.body.nextCursor}`)
    .expect(200);
  assert.notEqual(first.body.items[0].id, next.body.items[0].id);
  await request(server()).get('/v1/materials?limit=101').expect(400);
  await request(server()).get('/v1/materials?cursor=not-a-cursor').expect(400);
  await request(server()).get('/v1/materials?unexpected=1').expect(400);
  const docs = await request(server()).get('/openapi.json').expect(200);
  assert.ok(docs.body.paths['/v1/orders']);
  assert.ok(docs.body.components.schemas.DesignRequestDto.properties.phone);
  assert.ok(docs.body.components.schemas.DesignRequestDto.properties.materialIds);
  assert.deepEqual(docs.body.paths['/v1/design-requests'].post.tags, ['Design requests']);
  assert.deepEqual(docs.body.paths['/v1/design-requests'].post.security, [{ guest: [] }]);
  assert.ok(
    docs.body.paths['/v1/design-requests'].post.parameters.some(
      (parameter: { name: string }) => parameter.name === 'Idempotency-Key',
    ),
  );

  await request(server()).get('/health/live').expect(200);
  await request(server()).get('/health/ready').expect(200);
});

test('server selection validation enforces one glass, max three moss, and unique active IDs', async () => {
  const selected = [ids('glass')[0], ...ids('moss').slice(0, 3), ...ids('gravel')];
  await request(server())
    .post('/v1/configurations/validate')
    .send({ materialIds: selected })
    .expect(200);
  await request(server())
    .post('/v1/configurations/validate')
    .send({ materialIds: [...selected, ids('moss')[3]] })
    .expect(422);
  await request(server())
    .post('/v1/configurations/validate')
    .send({ materialIds: ids('moss').slice(0, 1) })
    .expect(422);
  await request(server())
    .post('/v1/configurations/validate')
    .send({ materialIds: [selected[0], selected[0]] })
    .expect(400);
  await request(server())
    .post('/v1/configurations/validate')
    .send({ materialIds: [randomUUID()] })
    .expect(400);
  await request(server())
    .post('/v1/configurations/validate')
    .send({ materialIds: selected, totalVnd: 1 })
    .expect(400);
});

test('Google login consumes nonce once, profile persists by Google sub, session revocation is effective', async () => {
  const user = await login();
  await request(server())
    .post('/v1/auth/google')
    .send({ idToken: user.idToken, challengeId: user.challengeId })
    .expect(401);
  const me = await request(server())
    .get('/v1/auth/me')
    .auth(user.token, { type: 'bearer' })
    .expect(200);
  assert.equal(me.body.id, user.userId);
  await request(server()).get('/v1/auth/me').auth('invalid', { type: 'bearer' }).expect(401);
  const malformed = user.idToken.slice(0, -8) + 'AAAAAAAA';
  await request(server())
    .post('/v1/auth/google')
    .send({ idToken: malformed, challengeId: user.challengeId })
    .expect(401);
  const stored = (await sql.query('SELECT token_hash FROM sessions')).rows[0]!.token_hash;
  assert.notEqual(stored, user.token);
  await request(server()).post('/v1/auth/logout').auth(user.token, { type: 'bearer' }).expect(200);
  await request(server()).get('/v1/auth/me').auth(user.token, { type: 'bearer' }).expect(401);
});

test('admin writes require an active admin, optimistic revision, valid money and unit; audit is atomic', async () => {
  const user = await login();
  const admin = await login(true);
  const id = ids('moss')[0]!;
  await request(server()).patch(`/v1/admin/materials/${id}`).send({ name: 'No' }).expect(401);
  await request(server())
    .patch(`/v1/admin/materials/${id}`)
    .auth(user.token, { type: 'bearer' })
    .set('If-Match', '1')
    .send({ name: 'No' })
    .expect(403);
  await request(server())
    .patch(`/v1/admin/materials/${id}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '1')
    .send({ priceVnd: 10000 })
    .expect(400);
  await request(server())
    .patch(`/v1/admin/materials/${id}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '1')
    .send({ priceVnd: 10000, unit: 'portion' })
    .expect(200);
  await request(server())
    .patch(`/v1/admin/materials/${id}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '1')
    .send({ priceVnd: 20000 })
    .expect(409);
  const audit = await sql.query(`SELECT action FROM admin_audit_log WHERE entity_id=$1`, [id]);
  assert.equal(audit.rows.length, 1);
});

test('quotes refuse unconfigured pricing, calculate from DB, reject tampering and enforce moss cap', async () => {
  const user = await login();
  const admin = await login(true);
  await quote(user.token).expect(503);
  await configurePricing(admin.token);
  const result = await quote(user.token).expect(201);
  assert.equal(result.body.subtotalVnd, 130000);
  assert.equal(result.body.labourVnd, 65000);
  assert.equal(result.body.totalVnd, 195000);
  assert.equal(result.body.depositVnd, 97500);
  await quote(user.token, 4).expect(422);
  await request(server())
    .post('/v1/quotes')
    .auth(user.token, { type: 'bearer' })
    .send({ kind: 'custom', items: [{ materialId: ids('glass')[0], quantity: 2 }] })
    .expect(400);
  await request(server())
    .post('/v1/quotes')
    .auth(user.token, { type: 'bearer' })
    .send({ kind: 'custom', items: [{ materialId: ids('glass')[0], quantity: 1 }], totalVnd: 1 })
    .expect(400);
});

test('50% labour and 50% deposit round fractions of one dong up deterministically', async () => {
  const user = await login();
  const admin = await login(true);
  await configurePricing(admin.token);
  await sql.query(`UPDATE materials SET price_vnd=100001 WHERE id=$1`, [ids('glass')[0]]);
  const first = await quote(user.token, 0).expect(201);
  assert.equal(first.body.labourVnd, 50001);
  assert.equal(first.body.totalVnd, 150002);
  assert.equal(first.body.depositVnd, 75001);
  await sql.query(`UPDATE materials SET price_vnd=100002 WHERE id=$1`, [ids('glass')[0]]);
  const second = await quote(user.token, 0).expect(201);
  assert.equal(second.body.totalVnd, 150003);
  assert.equal(second.body.depositVnd, 75002);
});

test('orders are idempotent, owner-isolated and produce an immutable order-summary invoice', async () => {
  const admin = await login(true);
  const buyer = await login();
  const other = await login();
  await configurePricing(admin.token);
  const priced = await quote(buyer.token).expect(201);
  const key = randomUUID();
  const body = orderInput(priced.body.id);
  const created = await request(server())
    .post('/v1/orders')
    .auth(buyer.token, { type: 'bearer' })
    .set('Idempotency-Key', key)
    .send(body)
    .expect(201);
  const replay = await request(server())
    .post('/v1/orders')
    .auth(buyer.token, { type: 'bearer' })
    .set('Idempotency-Key', key)
    .send(body)
    .expect(201);
  assert.equal(created.body.id, replay.body.id);
  await request(server())
    .post('/v1/orders')
    .auth(buyer.token, { type: 'bearer' })
    .set('Idempotency-Key', key)
    .send({ ...body, note: 'changed' })
    .expect(409);
  const invoice = await request(server())
    .get(`/v1/orders/${created.body.id}/invoice`)
    .auth(buyer.token, { type: 'bearer' })
    .expect(200);
  assert.equal(invoice.body.snapshot.totalVnd, 195000);
  await sql.query(`UPDATE materials SET price_vnd=999999 WHERE id=$1`, [ids('moss')[0]]);
  const preserved = await request(server())
    .get(`/v1/orders/${created.body.id}/invoice`)
    .auth(buyer.token, { type: 'bearer' })
    .expect(200);
  assert.equal(preserved.body.snapshot.totalVnd, 195000);
  await request(server())
    .get(`/v1/orders/${created.body.id}`)
    .auth(other.token, { type: 'bearer' })
    .expect(404);
  await request(server())
    .get(`/v1/orders/${created.body.id}/invoice`)
    .auth(other.token, { type: 'bearer' })
    .expect(404);
});

test('stale catalog and expired quotes cannot be checked out', async () => {
  const buyer = await login();
  const admin = await login(true);
  await configurePricing(admin.token);
  const priced = await quote(buyer.token).expect(201);
  await sql.query('UPDATE materials SET revision=revision+1 WHERE id=$1', [ids('moss')[0]]);
  await request(server())
    .post('/v1/orders')
    .auth(buyer.token, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .send(orderInput(priced.body.id))
    .expect(409);
  const expired = await quote(buyer.token).expect(201);
  await sql.query(`UPDATE quotes SET expires_at=now()-interval '1 minute' WHERE id=$1`, [
    expired.body.id,
  ]);
  await request(server())
    .post('/v1/orders')
    .auth(buyer.token, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .send(orderInput(expired.body.id))
    .expect(409);
});

test('manual payments cannot duplicate a bank reference, overpay, or complete an unpaid order', async () => {
  const buyer = await login();
  const admin = await login(true);
  await configurePricing(admin.token);
  const priced = await quote(buyer.token).expect(201);
  const order = await request(server())
    .post('/v1/orders')
    .auth(buyer.token, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .send(orderInput(priced.body.id))
    .expect(201);
  const path = `/v1/admin/orders/${order.body.id}`;
  await request(server())
    .patch(`${path}/status`)
    .auth(admin.token, { type: 'bearer' })
    .send({ status: 'building' })
    .expect(409);
  await request(server())
    .post(`${path}/payments`)
    .auth(admin.token, { type: 'bearer' })
    .send({ amountVnd: 97500, reference: 'VCB:TEST1' })
    .expect(201);
  await request(server())
    .post(`${path}/payments`)
    .auth(admin.token, { type: 'bearer' })
    .send({ amountVnd: 97500, reference: 'VCB:TEST1' })
    .expect(201);
  const count = await sql.query('SELECT count(*)::int AS count FROM payments');
  assert.equal(count.rows[0]!.count, 1);
  await request(server())
    .post(`${path}/payments`)
    .auth(admin.token, { type: 'bearer' })
    .send({ amountVnd: 100000, reference: 'VCB:TEST2' })
    .expect(422);
  await request(server())
    .patch(`${path}/status`)
    .auth(admin.token, { type: 'bearer' })
    .send({ status: 'building' })
    .expect(200);
  await request(server())
    .patch(`${path}/status`)
    .auth(admin.token, { type: 'bearer' })
    .send({ status: 'ready' })
    .expect(200);
  await request(server())
    .patch(`${path}/status`)
    .auth(admin.token, { type: 'bearer' })
    .send({ status: 'completed' })
    .expect(409);
  await request(server())
    .post(`${path}/payments`)
    .auth(admin.token, { type: 'bearer' })
    .send({ amountVnd: 97500, reference: 'VCB:TEST2' })
    .expect(201);
  await request(server())
    .patch(`${path}/status`)
    .auth(admin.token, { type: 'bearer' })
    .send({ status: 'completed' })
    .expect(200);
});

test('production configuration forbids insecure database TLS and wildcard CORS', () => {
  assert.throws(() =>
    loadConfig({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://user:pw@db.example/db',
      PG_SSL: 'disable',
    }),
  );
  assert.throws(() =>
    loadConfig({ DATABASE_URL: 'postgresql://user:pw@db.example/db', CORS_ORIGINS: '*' }),
  );
});

test('admin catalog create/publish and About editing are protected; product quote adds no custom labour', async () => {
  const admin = await login(true);
  const buyer = await login();
  await configurePricing(admin.token);
  const productInput = {
    highlightImageUrl: '/assets/products/highlight.webp',
    slug: 'test-ready-product',
    name: 'Test ready-made product',
    images: [{ url: 'https://assets.example/product.png', alt: 'Test' }],
    priceVnd: 500000,
    published: true,
    availability: 'available',
  };
  await request(server())
    .post('/v1/admin/products')
    .auth(buyer.token, { type: 'bearer' })
    .send(productInput)
    .expect(403);
  const created = await request(server())
    .post('/v1/admin/products')
    .auth(admin.token, { type: 'bearer' })
    .send(productInput)
    .expect(201);
  const publicProduct = await request(server()).get('/v1/products/test-ready-product').expect(200);
  assert.equal(publicProduct.body.priceVnd, 500000);
  assert.equal(publicProduct.body.highlightImageUrl, productInput.highlightImageUrl);
  const publicList = await request(server()).get('/v1/products').expect(200);
  assert.equal(
    publicList.body.items.find((p: { id: string }) => p.id === created.body.id).highlightImageUrl,
    productInput.highlightImageUrl,
  );
  await request(server())
    .patch(`/v1/admin/products/${created.body.id}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '1')
    .send({ highlightImageUrl: 'javascript:alert(1)' })
    .expect(400);
  const productQuote = await request(server())
    .post('/v1/quotes')
    .auth(buyer.token, { type: 'bearer' })
    .send({ kind: 'product', productId: created.body.id, quantity: 2 })
    .expect(201);
  assert.equal(productQuote.body.totalVnd, 1000000);
  assert.equal(productQuote.body.labourVnd, 0);
  await request(server())
    .patch(`/v1/admin/products/${created.body.id}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '1')
    .send({ name: 'Changed product', highlightImageUrl: null })
    .expect(200);
  await request(server())
    .post('/v1/orders')
    .auth(buyer.token, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .send(orderInput(productQuote.body.id))
    .expect(409);
  const cleared = await request(server()).get('/v1/products/test-ready-product').expect(200);
  assert.equal(cleared.body.highlightImageUrl, null);
  const portfolio = await request(server())
    .post('/v1/admin/portfolio')
    .auth(admin.token, { type: 'bearer' })
    .send({
      name: 'Test composition',
      slug: 'test-portfolio',
      images: [{ url: '/assets/example.png', alt: 'Test' }],
      published: true,
    })
    .expect(201);
  assert.ok(portfolio.body.id);
  const contentRevision = (await request(server()).get('/v1/content/about')).body.revision;
  const about = await request(server())
    .patch('/v1/admin/content/about')
    .set('If-Match', String(contentRevision))
    .auth(admin.token, { type: 'bearer' })
    .send({ title: 'Updated story', eyebrow: 'Petite Terre', paragraphs: ['A story'] })
    .expect(200);
  assert.equal(about.body.key, 'about');
  const story = await request(server()).get('/v1/content/about').expect(200);
  assert.equal(story.body.data.title, 'Updated story');
  await request(server())
    .post('/v1/admin/materials')
    .auth(admin.token, { type: 'bearer' })
    .send({
      category: 'moss',
      legacyId: 'test-new',
      slug: 'test-new-moss',
      name: 'New moss',
      published: false,
    })
    .expect(201);
});

test('parallel retries create one order and one invoice; private lists are paginated', async () => {
  const admin = await login(true);
  const buyer = await login();
  await configurePricing(admin.token);
  const priced = await quote(buyer.token).expect(201);
  const key = randomUUID();
  const send = () =>
    request(server())
      .post('/v1/orders')
      .auth(buyer.token, { type: 'bearer' })
      .set('Idempotency-Key', key)
      .send(orderInput(priced.body.id));
  const [one, two] = await Promise.all([send(), send()]);
  assert.equal(one.status, 201);
  assert.equal(two.status, 201);
  assert.equal(one.body.id, two.body.id);
  const count = (await sql.query('SELECT count(*)::int AS count FROM invoices')).rows[0]!.count;
  assert.equal(count, 1);
  const list = await request(server())
    .get('/v1/orders?limit=1')
    .auth(buyer.token, { type: 'bearer' })
    .expect(200);
  assert.equal(list.body.items.length, 1);
  await request(server())
    .get('/v1/orders?limit=101')
    .auth(buyer.token, { type: 'bearer' })
    .expect(400);
});

test('malformed JSON/oversized bodies are client errors and seed reruns never reset edited prices', async () => {
  await request(server())
    .post('/v1/configurations/validate')
    .set('Content-Type', 'application/json')
    .send('{bad-json')
    .expect(400);
  await request(server())
    .post('/v1/configurations/validate')
    .send({ large: 'x'.repeat(40000) })
    .expect(413);
  await sql.query(`UPDATE materials SET price_vnd=12345,unit='portion' WHERE id=$1`, [
    ids('moss')[0],
  ]);
  await seedCatalog(sql, 'https://another.example');
  const price = (await sql.query('SELECT price_vnd FROM materials WHERE id=$1', [ids('moss')[0]]))
    .rows[0]!.price_vnd;
  assert.equal(price, 12345);
});

const guestToken = 'a'.repeat(64);
const guestInput = () => ({
  materialIds: [ids('glass')[0], ids('moss')[0]],
  recipientName: 'Khách kiểm thử',
  phone: '0901234567',
  area: 'Thủ Đức',
  note: 'Bố cục rừng',
});
function inquire(key: string, body = guestInput(), token = guestToken) {
  return request(server())
    .post('/v1/design-requests')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', key)
    .send(body);
}
test('guest inquiry works without prices/login, retries are idempotent and contacts are private', async () => {
  const key = randomUUID();
  const created = await inquire(key).expect(201);
  const retry = await inquire(key).expect(201);
  assert.equal(created.body.id, retry.body.id);
  await inquire(key, { ...guestInput(), note: 'changed' }).expect(409);
  const stored = (await sql.query('SELECT guest_hash FROM design_requests')).rows[0];
  assert.notEqual(stored!.guest_hash, guestToken);
  const own = await request(server())
    .get(`/v1/design-requests/${created.body.id}`)
    .auth(guestToken, { type: 'bearer' })
    .expect(200);
  const originalGlass = (
    await sql.query<{ name: string }>('SELECT name FROM materials WHERE id=$1', [ids('glass')[0]])
  ).rows[0]!.name;
  assert.equal(own.body.selection[0].name, originalGlass);
  assert.equal(own.body.contact, undefined);
  await request(server())
    .get(`/v1/design-requests/${created.body.id}`)
    .auth('b'.repeat(64), { type: 'bearer' })
    .expect(404);
  await request(server()).get(`/v1/design-requests/${created.body.id}`).expect(401);
  await sql.query(`UPDATE materials SET availability='unavailable' WHERE id=$1`, [ids('glass')[0]]);
  await inquire(key).expect(201); // A lost response remains recoverable after catalog changes.
  assert.equal(
    (await sql.query('SELECT count(*)::int AS count FROM design_requests')).rows[0]!.count,
    1,
  );
});
test('guest inquiry validates live selection, phone/date and unknown price fields', async () => {
  await inquire(randomUUID(), { ...guestInput(), phone: 'wrong' }).expect(400);
  await inquire(randomUUID(), { ...guestInput(), recipientName: '  ' }).expect(400);
  await inquire(randomUUID(), { ...guestInput(), materialIds: ids('moss').slice(0, 4) }).expect(
    422,
  );
  await inquire(randomUUID(), {
    ...guestInput(),
    materialIds: [ids('glass')[0], ids('glass')[0]],
  }).expect(400);
  await inquire(randomUUID(), { ...guestInput(), totalVnd: 1 } as ReturnType<
    typeof guestInput
  >).expect(400);
  await inquire(randomUUID(), { ...guestInput(), preferredDate: '2026-99-99' } as ReturnType<
    typeof guestInput
  >).expect(400);
});
test('concurrent guest submissions deduplicate; inquiry admin actions require role and revision', async () => {
  const key = randomUUID();
  const results = await Promise.all([inquire(key), inquire(key)]);
  assert.ok(results.every((result) => result.status === 201));
  assert.equal(results[0]!.body.id, results[1]!.body.id);
  const id = results[0]!.body.id;
  const admin = await login(true);
  const customer = await login();
  await request(server()).get('/v1/admin/design-requests').expect(401);
  await request(server())
    .get('/v1/admin/design-requests')
    .auth(customer.token, { type: 'bearer' })
    .expect(403);
  const list = await request(server())
    .get('/v1/admin/design-requests')
    .auth(admin.token, { type: 'bearer' })
    .expect(200);
  assert.equal(list.body.items[0].contact.phone, '0901234567');
  const patch = () =>
    request(server())
      .patch(`/v1/admin/design-requests/${id}`)
      .auth(admin.token, { type: 'bearer' })
      .set('If-Match', '1')
      .send({ status: 'contacted' });
  await patch().expect(200);
  await patch().expect(409);
  const receipt = await request(server())
    .get(`/v1/design-requests/${id}`)
    .auth(guestToken, { type: 'bearer' })
    .expect(200);
  assert.equal(receipt.body.status, 'contacted');
});
test('guest intake is bounded per guest and paginated for admin', async () => {
  for (let i = 0; i < 5; i++) await inquire(randomUUID()).expect(201);
  await inquire(randomUUID()).expect(429);
  const admin = await login(true);
  const first = await request(server())
    .get('/v1/admin/design-requests?limit=2')
    .auth(admin.token, { type: 'bearer' })
    .expect(200);
  const second = await request(server())
    .get(`/v1/admin/design-requests?limit=2&cursor=${first.body.nextCursor}`)
    .auth(admin.token, { type: 'bearer' })
    .expect(200);
  assert.notEqual(first.body.items[0].id, second.body.items[0].id);
});

test('design presets include a complete editable recipe, preserve seed edits, and disable invalid recipes', async () => {
  const response = await request(server()).get('/v1/design-presets?limit=1').expect(200);
  const preset = response.body.items.find((item: { slug: string }) => item.slug === 'attempt-1');
  assert.ok(preset);
  assert.equal(preset.selectable, true);
  assert.equal(preset.isDemo, true);
  assert.equal(preset.materials.length, 8);
  assert.equal(
    preset.materials.find((item: { category: string }) => item.category === 'glass').legacyId,
    'vertical-rectangle',
  );
  assert.ok(preset.imageUrl.endsWith('/assets/products/attempt-1.jpg'));
  await request(server())
    .post('/v1/configurations/validate')
    .send({
      materialIds: preset.materials.map((item: { id: string; category: string }) =>
        item.category === 'glass' ? ids('glass')[0] : item.id,
      ),
    })
    .expect(200);
  const chosen = preset.materials.find((item: { category: string }) => item.category === 'moss');
  try {
    await sql.query(`UPDATE materials SET availability='unavailable' WHERE id=$1`, [chosen.id]);
    const unavailable = await request(server()).get('/v1/design-presets').expect(200);
    assert.equal(unavailable.body.items[0].selectable, false);
    assert.deepEqual(unavailable.body.items[0].materials, []);
    await sql.query(`UPDATE materials SET availability='inquiry',published=false WHERE id=$1`, [
      chosen.id,
    ]);
    const hidden = await request(server()).get('/v1/design-presets').expect(200);
    assert.equal(hidden.body.items[0].selectable, false);
    await sql.query(`UPDATE materials SET published=true WHERE id=$1`, [chosen.id]);
    await sql.query(`UPDATE design_presets SET name='Edited preset' WHERE id=$1`, [preset.id]);
    await seedCatalog(sql, 'https://assets.example');
    const preserved = await request(server()).get('/v1/design-presets').expect(200);
    assert.equal(preserved.body.items.length, 1);
    assert.equal(preserved.body.items[0].name, 'Edited preset');
    assert.equal(preserved.body.items[0].materials.length, 8);
    await sql.query(`UPDATE design_presets SET published=false WHERE id=$1`, [preset.id]);
    const drafts = await request(server()).get('/v1/design-presets').expect(200);
    assert.equal(drafts.body.items.length, 0);
  } finally {
    await sql.query(`UPDATE materials SET availability='inquiry',published=true WHERE id=$1`, [
      chosen.id,
    ]);
    await sql.query(`UPDATE design_presets SET name=$2,published=true WHERE id=$1`, [
      preset.id,
      preset.name,
    ]);
  }
});

test('explicit display sync updates API catalog without duplicate IDs or changing prices, stock, publish flags or recipes', async () => {
  const before = await request(server()).get('/v1/materials?limit=100').expect(200);
  const soil = before.body.items.find(
    (item: { category: string; legacyId: string }) =>
      item.category === 'soil' && item.legacyId === 'potting',
  );
  const countBefore = (await sql.query<{ count: string }>('SELECT count(*) FROM materials'))
    .rows[0]!.count;
  await sql.query(
    `UPDATE materials SET name='old name',image_url=NULL,price_vnd=12345,unit='phần',availability='unavailable',published=false WHERE id=$1`,
    [soil.id],
  );
  await seedCatalog(sql, 'https://assets.example', true);
  const synced = (
    await sql.query<{
      id: string;
      name: string;
      image_url: string;
      price_vnd: number;
      availability: string;
      published: boolean;
      revision: number;
    }>('SELECT * FROM materials WHERE id=$1', [soil.id])
  ).rows[0];
  assert.ok(synced);
  assert.equal(synced.id, soil.id);
  assert.equal(synced.name, 'Đất nền');
  assert.equal(synced.image_url, 'https://assets.example/assets/materials/dat-nen.png');
  assert.equal(synced.price_vnd, 12345);
  assert.equal(synced.availability, 'unavailable');
  assert.equal(synced.published, false);
  await seedCatalog(sql, 'https://assets.example', true);
  assert.equal(
    (await sql.query<{ revision: number }>('SELECT revision FROM materials WHERE id=$1', [soil.id]))
      .rows[0]!.revision,
    synced.revision,
  );
  assert.equal(
    (await sql.query<{ count: string }>('SELECT count(*) FROM materials')).rows[0]!.count,
    countBefore,
  );
  await sql.query(`UPDATE materials SET published=true,availability='inquiry' WHERE id=$1`, [
    soil.id,
  ]);
  const all = await request(server()).get('/v1/materials?limit=100').expect(200);
  const expected = JSON.parse(await readFile('scripts/catalog-seed.json', 'utf8')) as {
    code: string;
    materials: {
      legacyId: string;
      name: string;
      description: string;
      imageUrl: string | null;
      sortOrder: number;
    }[];
  }[];
  for (const group of expected)
    for (const item of group.materials) {
      const row = all.body.items.find(
        (value: { category: string; legacyId: string }) =>
          value.category === group.code && value.legacyId === item.legacyId,
      );
      assert.ok(row);
      assert.equal(row.name, item.name);
      assert.equal(row.description, item.description);
      assert.equal(row.imageUrl, item.imageUrl ? `https://assets.example${item.imageUrl}` : null);
      assert.equal(row.sortOrder, item.sortOrder);
    }
  const preset = await request(server()).get('/v1/design-presets').expect(200);
  assert.equal(
    preset.body.items[0].materials.find((item: { id: string }) => item.id === soil.id).name,
    'Đất nền',
  );
});

test('local admin password login enforces role, revocation, reset and rate limits', async () => {
  const { hashPassword, verifyPassword } = await import('../src/auth/password.js');
  const password = 'Test-only-long-passphrase-2026';
  const hash = await hashPassword(password);
  assert.notEqual(hash, await hashPassword(password));
  assert.equal(await verifyPassword(password, hash), true);
  assert.equal(await verifyPassword('wrong password', hash), false);
  await assert.rejects(hashPassword('short'));
  const person = (
    await sql.query<{ id: string }>(
      "INSERT INTO users(email,username,role) VALUES('local-admin@example.test','Local Admin','admin') RETURNING id",
    )
  ).rows[0]!;
  await sql.query('INSERT INTO admin_credentials(user_id,email,password_hash) VALUES($1,$2,$3)', [
    person.id,
    'local-admin@example.test',
    hash,
  ]);
  const signIn = (email = 'local-admin@example.test', value = password) =>
    request(server()).post('/v1/auth/admin/login').send({ email, password: value });
  const result = await signIn(' LOCAL-ADMIN@EXAMPLE.TEST ').expect(200);
  assert.equal(result.body.user.role, 'admin');
  assert.equal('passwordHash' in result.body.user, false);
  const stored = (
    await sql.query<{ token_hash: string }>('SELECT token_hash FROM sessions WHERE user_id=$1', [
      person.id,
    ])
  ).rows[0]!;
  assert.notEqual(stored.token_hash, result.body.accessToken);
  await request(server())
    .get('/v1/admin/materials')
    .auth(result.body.accessToken, { type: 'bearer' })
    .expect(200);
  await request(server())
    .post('/v1/auth/logout')
    .auth(result.body.accessToken, { type: 'bearer' })
    .expect(200);
  await request(server())
    .get('/v1/auth/me')
    .auth(result.body.accessToken, { type: 'bearer' })
    .expect(401);
  const unknown = await signIn('missing@example.test', 'bad').expect(401);
  const wrong = await signIn(undefined, 'bad').expect(401);
  assert.equal(unknown.body.message, wrong.body.message);
  await sql.query("UPDATE users SET role='customer' WHERE id=$1", [person.id]);
  await signIn().expect(401);
  await sql.query("UPDATE users SET role='admin',active=false WHERE id=$1", [person.id]);
  await signIn().expect(401);
  await sql.query('UPDATE users SET active=true WHERE id=$1', [person.id]);
  await sql.query('DELETE FROM auth_login_limits');
  for (let n = 0; n < 5; n++) await signIn(undefined, 'bad').expect(401);
  await signIn().expect(429);
  await sql.query("UPDATE auth_login_limits SET window_started=now()-interval '16 minutes'");
  const second = await signIn().expect(200);
  const { saveAdminPassword } = await import('../src/auth/provision-admin.js');
  const replacement = 'Replacement-test-passphrase-2026';
  const replacementHash = await hashPassword(replacement);
  await sql.transaction!((client) =>
    saveAdminPassword(client, 'local-admin@example.test', replacementHash),
  );
  await request(server())
    .get('/v1/auth/me')
    .auth(second.body.accessToken, { type: 'bearer' })
    .expect(401);
  await signIn().expect(401);
  await signIn(undefined, replacement).expect(200);

  await sql.transaction!((client) => saveAdminPassword(client, 'new-admin@example.test', hash));
  const local = (
    await sql.query<{ role: string; google_sub: string | null }>(
      "SELECT u.role,u.google_sub FROM users u JOIN admin_credentials c ON c.user_id=u.id WHERE c.email='new-admin@example.test'",
    )
  ).rows[0]!;
  assert.equal(local.role, 'admin');
  assert.equal(local.google_sub, null);
  await sql.query('UPDATE users SET active=false WHERE id=$1', [person.id]);
  await assert.rejects(
    sql.transaction!((client) => saveAdminPassword(client, 'local-admin@example.test', hash)),
    /disabled/,
  );
});

test('admin image upload validates actual bytes, stores metadata, serves bytes and attaches to catalog', async () => {
  const png = await sharp({ create: { width: 8, height: 6, channels: 4, background: '#89a46c80' } })
    .png()
    .toBuffer();
  const admin = await login(true);
  const customer = await login();
  await request(server())
    .post('/v1/admin/media')
    .attach('file', png, { filename: 'plant.png', contentType: 'image/png' })
    .expect(401);
  await request(server())
    .post('/v1/admin/media')
    .auth(customer.token, { type: 'bearer' })
    .attach('file', png, { filename: 'plant.png', contentType: 'image/png' })
    .expect(403);
  const result = await request(server())
    .post('/v1/admin/media')
    .auth(admin.token, { type: 'bearer' })
    .attach('file', png, { filename: '../plant.png', contentType: 'image/png' })
    .expect(201);
  assert.match(result.body.url, /^\/assets\/uploads\/[a-f0-9-]{36}\.webp$/);
  assert.equal(result.body.width, 8);
  assert.equal(result.body.height, 6);
  const asset = await request(server())
    .get(result.body.url)
    .expect(200)
    .expect('Content-Type', /image\/webp/);
  assert.equal(asset.headers['cross-origin-resource-policy'], 'cross-origin');
  const pixels = await sharp(asset.body).metadata();
  assert.equal(pixels.width, 8);
  assert.equal(pixels.hasAlpha, true);
  const record = (
    await sql.query('SELECT url,original_name,mime_type,size_bytes FROM media_assets WHERE id=$1', [
      result.body.id,
    ])
  ).rows[0]!;
  assert.equal(record.url, result.body.url);
  assert.equal(record.original_name, 'plant.png');
  assert.equal(record.size_bytes, result.body.sizeBytes);
  await request(server())
    .patch(`/v1/admin/materials/${ids('moss')[0]!}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '1')
    .send({ imageUrl: result.body.url })
    .expect(200);
  const material = (
    await request(server()).get('/v1/materials?limit=100').expect(200)
  ).body.items.find((row: { id: string }) => row.id === ids('moss')[0]!);
  assert.equal(material.imageUrl, result.body.url);
  await request(server()).get('/assets/missing.png').expect(404);
  await request(server()).get('/assets/.incoming/private').expect(403);
  assert.equal(
    (
      await sql.query(
        "SELECT id FROM admin_audit_log WHERE action='media.uploaded' AND entity_id=$1",
        [result.body.id],
      )
    ).rows.length,
    1,
  );
});

test('upload rejects missing files, SVG, forged MIME, corrupt image, oversize and extra parts', async () => {
  const admin = await login(true);
  const upload = () =>
    request(server()).post('/v1/admin/media').auth(admin.token, { type: 'bearer' });
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } })
    .png()
    .toBuffer();
  await upload().send({}).expect(400);
  await upload()
    .attach('file', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), {
      filename: 'vector.svg',
      contentType: 'image/svg+xml',
    })
    .expect(400);
  await upload()
    .attach('file', png, { filename: 'fake.jpg', contentType: 'image/jpeg' })
    .expect(400);
  await upload()
    .attach('file', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]), {
      filename: 'bad.png',
      contentType: 'image/png',
    })
    .expect(400);
  await upload()
    .attach('file', Buffer.alloc(10 * 1024 * 1024 + 1), {
      filename: 'big.png',
      contentType: 'image/png',
    })
    .expect(413);
  await upload()
    .attach('file', png, { filename: 'ok.png', contentType: 'image/png' })
    .field('extra', 'untrusted')
    .expect(400);
  const large = await sharp({
    create: { width: 12001, height: 1, channels: 3, background: '#ffffff' },
  })
    .png()
    .toBuffer();
  await upload()
    .attach('file', large, { filename: 'wide.png', contentType: 'image/png' })
    .expect(400);
  assert.equal(
    (
      await sql.query('SELECT count(*)::int AS count FROM media_assets WHERE uploaded_by=$1', [
        admin.userId,
      ])
    ).rows[0]?.count ?? 0,
    0,
  );
});

test('portfolio combines manual entries with live published products without copies or draft leaks', async () => {
  const previousCount = Number(
    (await sql.query<{ count: string }>('SELECT count(*) AS count FROM portfolio_entries')).rows[0]!
      .count,
  );
  await sql.query('UPDATE portfolio_entries SET published=false');
  const admin = await login(true);
  const createProduct = await request(server())
    .post('/v1/admin/products')
    .auth(admin.token, { type: 'bearer' })
    .send({
      name: 'Synced product',
      slug: 'shared-slug',
      images: [{ url: '/assets/main.webp', alt: 'Main' }],
      highlightImageUrl: '/assets/highlight.webp',
      published: false,
    })
    .expect(201);
  const productId = createProduct.body.id;
  const manual = await request(server())
    .post('/v1/admin/portfolio')
    .auth(admin.token, { type: 'bearer' })
    .send({
      name: 'Manual composition',
      slug: 'shared-slug',
      images: [{ url: '/assets/manual.webp', alt: 'Manual' }],
      published: true,
    })
    .expect(201);
  const list = async (adminView = false) => {
    const req = request(server()).get(
      adminView ? '/v1/admin/portfolio?limit=100' : '/v1/portfolio?limit=100',
    );
    if (adminView) req.auth(admin.token, { type: 'bearer' });
    return (await req.expect(200)).body.items as {
      id: string;
      sourceProductId: string | null;
      name: string;
      images: { url: string; alt: string }[];
      highlightImageUrl: string | null;
    }[];
  };
  assert.equal(
    (await list(true)).some((p) => p.id === productId),
    false,
  );
  await request(server())
    .patch(`/v1/admin/products/${productId}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '1')
    .send({ published: true })
    .expect(200);
  let synced = (await list()).find((p) => p.sourceProductId === productId)!;
  assert.equal(synced.id, productId);
  assert.equal(synced.highlightImageUrl, '/assets/highlight.webp');
  assert.equal(Object.hasOwn(synced, 'priceVnd'), false);
  assert.equal((await list()).find((p) => p.id === manual.body.id)?.name, 'Manual composition');
  await request(server())
    .patch(`/v1/admin/products/${productId}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '2')
    .send({
      name: 'Updated source',
      description: 'Updated description',
      images: [{ url: '/assets/new.webp', alt: 'Updated' }],
      highlightImageUrl: null,
      sortOrder: 3,
    })
    .expect(200);
  synced = (await list()).find((p) => p.sourceProductId === productId)!;
  assert.equal(synced.name, 'Updated source');
  assert.equal(synced.images[0]!.url, '/assets/new.webp');
  assert.equal(synced.highlightImageUrl, null);
  await request(server())
    .patch(`/v1/admin/portfolio/${productId}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '3')
    .send({ name: 'Wrong edit' })
    .expect(409);
  const first = await request(server()).get('/v1/portfolio?limit=1').expect(200);
  const second = await request(server())
    .get(`/v1/portfolio?limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`)
    .expect(200);
  assert.equal(first.body.items[0].id, manual.body.id);
  assert.equal(second.body.items[0].id, productId);
  assert.equal(second.body.nextCursor, null);
  await request(server())
    .patch(`/v1/admin/products/${productId}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '3')
    .send({ published: false })
    .expect(200);
  assert.equal(
    (await list()).some((p) => p.id === productId),
    false,
  );
  assert.equal(
    (await list(true)).some((p) => p.id === productId),
    false,
  );
  await request(server())
    .patch(`/v1/admin/products/${productId}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '4')
    .send({ published: true })
    .expect(200);
  assert.equal((await list()).filter((p) => p.sourceProductId === productId).length, 1);
  assert.equal(
    Number(
      (await sql.query<{ count: string }>('SELECT count(*) AS count FROM portfolio_entries'))
        .rows[0]!.count,
    ),
    previousCount + 1,
  );
});

test('glass catalog groups nine size materials under three stable shapes and validates a chosen size', async () => {
  const definitions = JSON.parse(await readFile('scripts/glass-sizes-seed.json', 'utf8')) as {
    parent: string;
    code: string;
    label: string;
    priceVnd: number;
  }[];
  const shapes = (await request(server()).get('/v1/materials?category=glass&limit=100').expect(200))
    .body.items;
  assert.equal(shapes.length, 3);
  assert.equal(shapes.flatMap((p: { sizes: unknown[] }) => p.sizes).length, 9);
  for (const definition of definitions) {
    const shape = shapes.find((p: { legacyId: string }) => p.legacyId === definition.parent);
    assert.equal(shape.requiresSize, true);
    const child = shape.sizes.find(
      (p: { legacyId: string }) => p.legacyId === `${definition.parent}-${definition.code}`,
    );
    assert.equal(child.sizeLabel, definition.label);
    assert.equal(child.parentMaterialId, shape.id);
    // beforeEach clears test prices; the explicit seed never overwrites those edits.
    await sql.query('UPDATE materials SET price_vnd=$2,unit=$3 WHERE id=$1', [
      child.id,
      definition.priceVnd,
      'bể',
    ]);
  }
  const refreshed = (
    await request(server()).get('/v1/materials?category=glass&limit=100').expect(200)
  ).body.items;
  assert.deepEqual(
    refreshed
      .find((p: { legacyId: string }) => p.legacyId === 'cubic-square')
      .sizes.map((s: { priceVnd: number }) => s.priceVnd),
    [60000, 80000, 100000, 130000],
  );
  const shape = refreshed.find((p: { legacyId: string }) => p.legacyId === 'vertical-rectangle');
  const size = shape.sizes[0];
  await request(server())
    .post('/v1/configurations/validate')
    .send({ materialIds: [shape.id] })
    .expect(422);
  await request(server())
    .post('/v1/configurations/validate')
    .send({ materialIds: [size.id] })
    .expect(200);
  await request(server())
    .post('/v1/configurations/validate')
    .send({ materialIds: [shape.id, size.id] })
    .expect(422);
  const receipt = await inquire(randomUUID(), { ...guestInput(), materialIds: [size.id] }).expect(
    201,
  );
  const saved = await request(server())
    .get(`/v1/design-requests/${receipt.body.id}`)
    .auth(guestToken, { type: 'bearer' })
    .expect(200);
  assert.equal(saved.body.selection[0].sizeLabel, size.sizeLabel);
  assert.equal(saved.body.selection[0].priceVnd, 150000);
  assert.equal(saved.body.selection[0].id, size.id);
  await sql.query('UPDATE materials SET price_vnd=170000 WHERE id=$1', [size.id]);
  await seedCatalog(sql, 'https://assets.example');
  assert.equal(
    (await sql.query('SELECT price_vnd FROM materials WHERE id=$1', [size.id])).rows[0]!.price_vnd,
    170000,
  );
});

test('custom quote uses size price and snapshot, rejects shape-only and parent-hidden orders', async () => {
  const admin = await login(true);
  await configurePricing(admin.token);
  const shapes = (await request(server()).get('/v1/materials?category=glass&limit=100').expect(200))
    .body.items;
  const shape = shapes.find((p: { legacyId: string }) => p.legacyId === 'vertical-rectangle');
  const size = shape.sizes[0];
  await sql.query("UPDATE materials SET price_vnd=150000,unit='bể' WHERE id=$1", [size.id]);
  const input = { kind: 'custom', items: [{ materialId: size.id, quantity: 1 }] };
  await request(server())
    .post('/v1/quotes')
    .auth(admin.token, { type: 'bearer' })
    .send({ kind: 'custom', items: [{ materialId: shape.id, quantity: 1 }] })
    .expect(422);
  const quote = await request(server())
    .post('/v1/quotes')
    .auth(admin.token, { type: 'bearer' })
    .send(input)
    .expect(201);
  assert.equal(quote.body.subtotalVnd, 150000);
  assert.equal(quote.body.totalVnd, 225000);
  assert.equal(quote.body.items[0].sizeLabel, size.sizeLabel);
  const order = await request(server())
    .post('/v1/orders')
    .auth(admin.token, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .send(orderInput(quote.body.id))
    .expect(201);
  const invoice = await request(server())
    .get(`/v1/orders/${order.body.id}/invoice`)
    .auth(admin.token, { type: 'bearer' })
    .expect(200);
  assert.equal(invoice.body.snapshot.items[0].parentMaterialId, shape.id);
  assert.equal(invoice.body.snapshot.items[0].unitPriceVnd, 150000);
  const fresh = await request(server())
    .post('/v1/quotes')
    .auth(admin.token, { type: 'bearer' })
    .send(input)
    .expect(201);
  await sql.query('UPDATE materials SET published=false WHERE id=$1', [shape.id]);
  await request(server())
    .post('/v1/orders')
    .auth(admin.token, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID())
    .send(orderInput(fresh.body.id))
    .expect(409);
  await request(server())
    .post('/v1/configurations/validate')
    .send({ materialIds: [size.id] })
    .expect(400);
});

test('admin audit is private, filtered, paginated, contextual and append-only', async () => {
  const admin = await login(true),
    customer = await login();
  await request(server()).get('/v1/admin/audit-logs').expect(401);
  await request(server())
    .get('/v1/admin/audit-logs')
    .auth(customer.token, { type: 'bearer' })
    .expect(403);
  const requestId = randomUUID();
  const previousMaterial = (
    await sql.query('SELECT name FROM materials WHERE id=$1', [ids('moss')[0]])
  ).rows[0];
  await request(server())
    .patch(`/v1/admin/materials/${ids('moss')[0]}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '1')
    .set('X-Request-Id', requestId)
    .send({ name: 'Audited moss' })
    .expect(200);
  const page = await request(server())
    .get('/v1/admin/audit-logs?action=materials.updated&limit=1')
    .auth(admin.token, { type: 'bearer' })
    .expect(200);
  assert.equal(page.body.items.length, 1);
  assert.equal(page.body.items[0].changes._context.requestId, requestId);
  assert.equal(page.body.items[0].actor, admin.userId);
  assert.equal(page.body.items[0].changes._before.name, previousMaterial!.name);
  const denied = await request(server())
    .get('/v1/admin/audit-logs?action=security.request_denied&limit=1')
    .auth(admin.token, { type: 'bearer' })
    .expect(200);
  assert.ok(denied.body.nextCursor);
  const second = await request(server())
    .get(
      `/v1/admin/audit-logs?action=security.request_denied&limit=1&cursor=${denied.body.nextCursor}`,
    )
    .auth(admin.token, { type: 'bearer' })
    .expect(200);
  assert.notEqual(second.body.items[0].id, denied.body.items[0].id);
  const serialized = JSON.stringify(page.body) + JSON.stringify(denied.body);
  assert.ok(!serialized.includes(admin.token));
  await assert.rejects(sql.query('DELETE FROM admin_audit_log'));
  await assert.rejects(sql.query("UPDATE admin_audit_log SET action='tampered'"));
  await assert.rejects(sql.query('TRUNCATE admin_audit_log'));
  await request(server())
    .get('/v1/admin/audit-logs?entityId=invalid')
    .auth(admin.token, { type: 'bearer' })
    .expect(400);
});

test('content revisions prevent stale overwrite and audit stores the previous content', async () => {
  const admin = await login(true);
  const current = await request(server())
    .get('/v1/admin/content/about')
    .auth(admin.token, { type: 'bearer' })
    .expect(200);
  const payload = { title: 'Revision safe', eyebrow: 'Test', paragraphs: ['Keep this'] };
  await request(server())
    .patch('/v1/admin/content/about')
    .auth(admin.token, { type: 'bearer' })
    .send(payload)
    .expect(400);
  const changed = await request(server())
    .patch('/v1/admin/content/about')
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', String(current.body.revision))
    .send(payload)
    .expect(200);
  assert.equal(changed.body.revision, current.body.revision + 1);
  await request(server())
    .patch('/v1/admin/content/about')
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', String(current.body.revision))
    .send({ ...payload, title: 'Stale tab' })
    .expect(409);
  const final = await request(server()).get('/v1/content/about').expect(200);
  assert.equal(final.body.data.title, payload.title);
  const log = await request(server())
    .get('/v1/admin/audit-logs?action=content.about.updated')
    .auth(admin.token, { type: 'bearer' })
    .expect(200);
  assert.deepEqual(log.body.items[0].changes._before, current.body.data);
});

test('operations metrics require admin and compressed JSON is rejected safely', async () => {
  const admin = await login(true),
    user = await login();
  await request(server()).get('/v1/admin/operations/metrics').expect(401);
  await request(server())
    .get('/v1/admin/operations/metrics')
    .auth(user.token, { type: 'bearer' })
    .expect(403);
  const result = await request(server())
    .get('/v1/admin/operations/metrics')
    .auth(admin.token, { type: 'bearer' })
    .expect(200);
  assert.ok(result.body.requests > 0);
  assert.ok(result.body.memory.rss > 0);
  assert.ok(Array.isArray(result.body.latencyBuckets));
  const { gzipSync } = await import('node:zlib');
  await request(server())
    .post('/v1/auth/admin/login')
    .set('Content-Type', 'application/json')
    .set('Content-Encoding', 'gzip')
    .send(gzipSync(Buffer.from('{}')))
    .expect(415);
});

test('login/logout security audit excludes tokens and passwords', async () => {
  const admin = await login(true);
  await request(server())
    .post('/v1/auth/admin/login')
    .send({ email: 'unknown@example.test', password: 'NeverLogThisPassword' })
    .expect(401);
  const failures = await request(server())
    .get('/v1/admin/audit-logs?action=auth.login_failed')
    .auth(admin.token, { type: 'bearer' })
    .expect(200);
  assert.equal(failures.body.items.length, 1);
  const safe = JSON.stringify(failures.body);
  assert.ok(!safe.includes('NeverLogThisPassword'));
  assert.ok(!safe.includes('unknown@example.test'));
  await request(server()).post('/v1/auth/logout').auth(admin.token, { type: 'bearer' }).expect(200);
  const log = (
    await sql.query(
      "SELECT changes FROM admin_audit_log WHERE action='auth.logout' AND actor_subject=$1",
      [admin.userId],
    )
  ).rows;
  assert.equal(log.length, 1);
  assert.ok(!JSON.stringify(log).includes(admin.token));
});

test('admin reads unpublished content revisions without exposing it publicly', async () => {
  const admin = await login(true);
  await sql.query("UPDATE site_content SET published=false WHERE key='about'");
  await request(server()).get('/v1/content/about').expect(404);
  const document = await request(server())
    .get('/v1/admin/content/about')
    .auth(admin.token, { type: 'bearer' })
    .expect(200);
  assert.ok(document.body.revision > 0);
  await request(server())
    .patch('/v1/admin/content/about')
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', String(document.body.revision))
    .send(document.body.data)
    .expect(200);
  await request(server()).get('/v1/content/about').expect(200);
});

test('short request codes are stable and public tracking contains no personal information', async () => {
  const key = randomUUID();
  const created = await inquire(key).expect(201);
  assert.match(created.body.number, /^[A-F0-9]{8}$/);
  assert.equal((await inquire(key).expect(201)).body.number, created.body.number);
  const track = (code: string) =>
    request(server())
      .post('/v1/design-requests/track')
      .auth('c'.repeat(64), { type: 'bearer' })
      .send({ code });
  const found = await track(` ${created.body.number.toLowerCase()} `).expect(200);
  assert.equal(found.body.status, 'pending');
  assert.ok(found.body.selection.length > 0);
  assert.deepEqual(
    Object.keys(found.body).sort(),
    ['number', 'status', 'selection', 'createdAt', 'updatedAt', 'events'].sort(),
  );
  assert.equal(found.body.id, undefined);
  for (const field of ['0901234567', 'Khách kiểm thử', 'Thủ Đức', 'Bố cục rừng', guestToken])
    assert.equal(JSON.stringify(found.body).includes(field), false);
  const legacy = `TL-${randomUUID().toUpperCase()}`;
  await sql.query('UPDATE design_requests SET number=$1 WHERE id=$2', [legacy, created.body.id]);
  assert.equal((await track(legacy).expect(200)).body.number, created.body.number);
  await track('FFFFFFFF').expect(404);
  await request(server())
    .post('/v1/design-requests/track')
    .send({ code: created.body.number })
    .expect(401);
  await request(server())
    .post('/v1/design-requests/track')
    .auth('c'.repeat(64), { type: 'bearer' })
    .send({ code: created.body.number, phone: '0901234567' })
    .expect(400);
});

test('tracking history reflects admin updates atomically and stale writes do not append events', async () => {
  const created = await inquire(randomUUID()).expect(201);
  const admin = await login(true);
  await request(server())
    .patch(`/v1/admin/design-requests/${created.body.id}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '1')
    .send({ status: 'contacted' })
    .expect(200);
  await request(server())
    .patch(`/v1/admin/design-requests/${created.body.id}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '1')
    .send({ status: 'closed' })
    .expect(409);
  await request(server())
    .patch(`/v1/admin/design-requests/${created.body.id}`)
    .auth(admin.token, { type: 'bearer' })
    .set('If-Match', '2')
    .send({ status: 'closed' })
    .expect(200);
  const result = await request(server())
    .post('/v1/design-requests/track')
    .auth('d'.repeat(64), { type: 'bearer' })
    .send({ code: created.body.number })
    .expect(200);
  assert.equal(result.body.status, 'closed');
  assert.deepEqual(
    result.body.events.map((event: { status: string }) => event.status),
    ['pending', 'contacted', 'closed'],
  );
  assert.equal(result.body.events[0].id, undefined);
});

test('tracking attempts are bounded across guest identities on the same IP', async () => {
  for (let index = 0; index < 20; index++)
    await request(server())
      .post('/v1/design-requests/track')
      .auth(index.toString(16).padStart(64, '0'), { type: 'bearer' })
      .send({ code: 'FFFFFFFF' })
      .expect(404);
  await request(server())
    .post('/v1/design-requests/track')
    .auth('e'.repeat(64), { type: 'bearer' })
    .send({ code: 'FFFFFFFF' })
    .expect(429);
});

test('feedback validates, deduplicates retries and is readable only by admins', async () => {
  const key = randomUUID();
  const body = { email: '  CUSTOMER@EXAMPLE.COM  ', message: '  Mong trang tải ảnh nhanh hơn.  ' };
  const submit = (payload: object = body, idempotency = key) =>
    request(server())
      .post('/v1/feedback')
      .auth(guestToken, { type: 'bearer' })
      .set('Idempotency-Key', idempotency)
      .send(payload);
  const saved = await submit().expect(201);
  assert.deepEqual(Object.keys(saved.body), ['id']);
  assert.equal((await submit().expect(201)).body.id, saved.body.id);
  await submit({ ...body, message: 'Nội dung đã đổi' }).expect(409);
  await submit({ ...body, email: 'invalid' }, randomUUID()).expect(400);
  await submit({ ...body, message: '  ' }, randomUUID()).expect(400);
  await submit({ ...body, extra: 'not allowed' }, randomUUID()).expect(400);
  await request(server())
    .post('/v1/feedback')
    .set('Idempotency-Key', randomUUID())
    .send(body)
    .expect(401);
  await request(server()).get('/v1/admin/feedback').expect(401);
  const customer = await login();
  await request(server())
    .get('/v1/admin/feedback')
    .auth(customer.token, { type: 'bearer' })
    .expect(403);
  const admin = await login(true);
  const list = await request(server())
    .get('/v1/admin/feedback')
    .auth(admin.token, { type: 'bearer' })
    .expect(200);
  assert.equal(list.body.items.length, 1);
  assert.equal(list.body.items[0].email, 'customer@example.com');
  assert.equal(list.body.items[0].message, 'Mong trang tải ảnh nhanh hơn.');
  assert.equal(list.body.items[0].guest_hash, undefined);
});

test('feedback write limits persist across instances and expired buckets can be reused', async () => {
  const submit = () =>
    request(server())
      .post('/v1/feedback')
      .auth(guestToken, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ email: 'a@example.com', message: 'Góp ý thử nghiệm' });
  for (let index = 0; index < 5; index++) await submit().expect(201);
  await submit().expect(429);
  await sql.query("UPDATE public_request_limits SET expires_at=now()-interval '1 second'");
  await submit().expect(201);
});

test('Portfolio categories enforce admin access, revision checks, foreign keys and synced public filtering', async () => {
  const admin = await login(true);
  const customer = await login();
  const categories = (await request(server()).get('/v1/portfolio-categories').expect(200)).body;
  assert.deepEqual(
    categories.map((c: { name: string }) => c.name),
    ['Bể hình chữ nhật đứng', 'Bể hình chữ nhật ngang', 'Bể vuông cubic', 'Bể mini'],
  );
  const base = '/v1/admin/portfolio-categories';
  const input = { name: 'Category test', slug: 'category-test', sortOrder: 10 };
  await request(server()).post(base).send(input).expect(401);
  await request(server()).get(base).auth(customer.token, { type: 'bearer' }).expect(403);
  await request(server())
    .post(base)
    .auth(customer.token, { type: 'bearer' })
    .send(input)
    .expect(403);
  await request(server())
    .post(base)
    .auth(admin.token, { type: 'bearer' })
    .send({ ...input, name: '   ' })
    .expect(400);
  const category = (
    await request(server()).post(base).auth(admin.token, { type: 'bearer' }).send(input).expect(201)
  ).body;
  const write = (method: 'patch' | 'delete', body?: object, revision = '1') => {
    const path = `${base}/${category.id}`;
    const call =
      method === 'patch' ? request(server()).patch(path) : request(server()).delete(path);
    return call.auth(admin.token, { type: 'bearer' }).set('If-Match', revision).send(body);
  };
  let productId: string | undefined, entryId: string | undefined;
  try {
    await request(server())
      .post(base)
      .auth(admin.token, { type: 'bearer' })
      .send(input)
      .expect(409);
    await write('patch', { name: 'Updated category' }).expect(200);
    await write('patch', { name: 'Stale write' }).expect(409);
    await write('patch', { name: null }, '2').expect(400);
    const productInput = {
      name: 'Category source product',
      slug: 'category-source-product',
      images: [{ url: '/assets/source.webp', alt: '' }],
      published: true,
      categoryId: category.id,
    };
    const create = (path: string, body: object) =>
      request(server()).post(`/v1/admin/${path}`).auth(admin.token, { type: 'bearer' }).send(body);
    await create('products', { ...productInput, categoryId: randomUUID() }).expect(400);
    productId = (await create('products', productInput).expect(201)).body.id;
    entryId = (
      await create('portfolio', {
        ...productInput,
        name: 'Manual category entry',
        slug: 'category-manual-entry',
      }).expect(201)
    ).body.id;
    const first = await request(server())
      .get('/v1/portfolio?category=category-test&limit=1')
      .expect(200);
    assert.equal(first.body.items.length, 1);
    assert.ok(first.body.nextCursor);
    const second = await request(server())
      .get(
        `/v1/portfolio?category=category-test&limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`,
      )
      .expect(200);
    assert.equal(second.body.items.length, 1);
    assert.equal(second.body.nextCursor, null);
    assert.notEqual(first.body.items[0].id, second.body.items[0].id);
    for (const item of [...first.body.items, ...second.body.items]) {
      assert.equal(item.categoryId, category.id);
      assert.equal(item.category.name, 'Updated category');
    }
    const templates = (
      await request(server())
        .get('/v1/portfolio-templates?category=category-test&limit=100')
        .expect(200)
    ).body.items;
    assert.equal(templates.length, 2);
    assert.equal(templates[0].category.id, category.id);
    assert.equal(
      (await request(server()).get('/v1/portfolio?category=no-such-category').expect(200)).body
        .items.length,
      0,
    );
    const blocked = await write('delete', undefined, '2').expect(409);
    assert.equal(blocked.body.code, 'CATEGORY_IN_USE');
    await request(server())
      .patch(`/v1/admin/products/${productId}`)
      .auth(admin.token, { type: 'bearer' })
      .set('If-Match', '1')
      .send({ categoryId: categories[0].id })
      .expect(200);
    const synced = (
      await request(server()).get('/v1/portfolio?limit=100').expect(200)
    ).body.items.find((x: { id: string }) => x.id === productId);
    assert.equal(synced.category.id, categories[0].id);
    assert.equal(
      (await request(server()).get(`/v1/products/${productInput.slug}`).expect(200)).body.category
        .id,
      categories[0].id,
    );
    await request(server())
      .patch(`/v1/admin/portfolio/${entryId}`)
      .auth(admin.token, { type: 'bearer' })
      .set('If-Match', '1')
      .send({ categoryId: null })
      .expect(200);
    await write('delete', undefined, '2').expect(200);
    const log = (
      await sql.query('SELECT action FROM admin_audit_log WHERE entity_id=$1 ORDER BY created_at', [
        category.id,
      ])
    ).rows;
    assert.deepEqual(
      log.map((row) => row.action),
      [
        'portfolio_categories.created',
        'portfolio_categories.updated',
        'portfolio_categories.deleted',
      ],
    );
  } finally {
    if (productId) await sql.query('DELETE FROM products WHERE id=$1', [productId]);
    if (entryId) await sql.query('DELETE FROM portfolio_entries WHERE id=$1', [entryId]);
    await sql.query('DELETE FROM portfolio_categories WHERE id=$1', [category.id]);
  }
});

test('admin password sessions last thirty days, resume without exposing secrets, expire and revoke after reset or role changes', async () => {
  const { hashPassword } = await import('../src/auth/password.js');
  const { saveAdminPassword } = await import('../src/auth/provision-admin.js');
  const password = 'Persistent-admin-test-passphrase-2026';
  const hash = await hashPassword(password);
  await assert.rejects(
    sql.transaction!((client) =>
      saveAdminPassword(client, 'persistent-admin@example.test', password),
    ),
    /scrypt/,
  );
  await sql.transaction!((client) =>
    saveAdminPassword(client, 'persistent-admin@example.test', hash),
  );
  const start = Date.now();
  const passwordLogin = () =>
    request(server())
      .post('/v1/auth/admin/login')
      .send({ email: 'persistent-admin@example.test', password });
  const session = (await passwordLogin().expect(200)).body;
  assert.ok(Date.parse(session.expiresAt) - start >= 2591990000);
  assert.ok(Date.parse(session.expiresAt) - start <= 2592010000);
  const resume = () =>
    request(server()).get('/v1/auth/admin/session').auth(session.accessToken, { type: 'bearer' });
  await request(server()).get('/v1/auth/admin/session').expect(401);
  const customer = await login();
  await request(server())
    .get('/v1/auth/admin/session')
    .auth(customer.token, { type: 'bearer' })
    .expect(403);
  const restored = (await resume().expect(200)).body;
  assert.equal(restored.user.id, session.user.id);
  assert.equal(restored.expiresAt, session.expiresAt);
  assert.equal('accessToken' in restored, false);
  assert.equal('passwordHash' in restored.user, false);
  const stored = (
    await sql.query('SELECT token_hash FROM sessions WHERE user_id=$1', [session.user.id])
  ).rows[0]!;
  assert.notEqual(stored.token_hash, session.accessToken);
  assert.match(stored.token_hash as string, /^[a-f0-9]{64}$/);
  await sql.query('UPDATE users SET role=$2 WHERE id=$1', [session.user.id, 'customer']);
  await resume().expect(403);
  await sql.query('UPDATE users SET role=$2 WHERE id=$1', [session.user.id, 'admin']);
  await sql.query("UPDATE sessions SET expires_at=now()-interval '1 second' WHERE user_id=$1", [
    session.user.id,
  ]);
  await resume().expect(401);
  const second = (await passwordLogin().expect(200)).body;
  await sql.transaction!((client) =>
    saveAdminPassword(client, 'persistent-admin@example.test', hash),
  );
  await request(server())
    .get('/v1/auth/admin/session')
    .auth(second.accessToken, { type: 'bearer' })
    .expect(401);
  const third = (await passwordLogin().expect(200)).body;
  await request(server())
    .post('/v1/auth/logout')
    .auth(third.accessToken, { type: 'bearer' })
    .expect(200);
  await request(server())
    .get('/v1/auth/admin/session')
    .auth(third.accessToken, { type: 'bearer' })
    .expect(401);
});
