import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
test('category migration backfills only the four approved product UUIDs and preserves existing content', async () => {
  const db = new PGlite();
  try {
    for (const file of (await readdir('migrations')).filter((name) => name < '022_').sort())
      await db.exec(await readFile('migrations/' + file, 'utf8'));
    const approved = [
      ['feba01b6-c2fd-4197-b771-33f16876b5aa', 'vertical-rectangle'],
      ['aa8d3514-17be-4853-aa08-2996b4066af9', 'horizontal-rectangle'],
      ['e9c52374-4c2a-4224-8f3e-d45769f8f269', 'cubic'],
      ['7a53aabd-90c3-4f12-b467-98fe7480db89', 'mini'],
    ];
    for (const [id, slug] of approved)
      await db.query(
        'INSERT INTO products(id,slug,name,price_vnd,revision,published) VALUES($1,$2,$3,12345,8,true)',
        [id, slug, 'Original content'],
      );
    await db.exec("INSERT INTO products(slug,name) VALUES('another-vertical','Khu vườn đứng')");
    await db.exec(await readFile('migrations/022_portfolio_categories.sql', 'utf8'));
    for (const [id, slug] of approved) {
      const row = (
        await db.query<{ name: string; price_vnd: number; revision: number; slug: string }>(
          'SELECT p.name,p.price_vnd,p.revision,c.slug FROM products p JOIN portfolio_categories c ON c.id=p.portfolio_category_id WHERE p.id=$1',
          [id],
        )
      ).rows[0]!;
      assert.equal(row.name, 'Original content');
      assert.equal(row.price_vnd, 12345);
      assert.equal(row.revision, 9);
      assert.equal(row.slug, slug);
    }
    assert.equal(
      (
        await db.query<{ portfolio_category_id: string | null }>(
          'SELECT portfolio_category_id FROM products WHERE slug=$1',
          ['another-vertical'],
        )
      ).rows[0]!.portfolio_category_id,
      null,
    );
  } finally {
    await db.close();
  }
});
