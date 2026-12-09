import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import type { SqlClient } from '../database/database.service.js';
import { decodeCursor, pageResult } from '../common/pagination.js';
import type { PageQuery } from '../common/pagination.js';
import type { PortfolioQuery, MaterialsQuery } from './catalog.dto.js';

export type MaterialRow = {
  id: string;
  legacyId: string;
  slug: string;
  category: string;
  name: string;
  description: string;
  imageUrl: string | null;
  priceVnd: number | null;
  unit: string | null;
  availability: 'available' | 'unavailable' | 'inquiry';
  sortOrder: number;
  revision: number;
  published: boolean;
  parentMaterialId: string | null;
  sizeLabel: string | null;
  sizes: MaterialRow[];
  requiresSize: boolean;
};
export type CategoryRow = {
  code: string;
  name: string;
  description: string;
  selectionMode: 'single' | 'multiple';
  minSelections: number;
  maxSelections: number | null;
  sortOrder: number;
};
export type PresetRow = {
  id: string;
  slug: string;
  name: string;
  description: string;
  imageUrl: string;
  isDemo: boolean;
  sortOrder: number;
  materialIds: string[];
  enabled?: boolean;
};
const portfolioCategoryColumns = `portfolio_category_id AS "categoryId",(SELECT jsonb_build_object('id',pc.id,'slug',pc.slug,'name',pc.name,'sortOrder',pc.sort_order) FROM portfolio_categories pc WHERE pc.id=catalog_item.portfolio_category_id) AS category`;
const materialColumns = `m.id,m.legacy_id AS "legacyId",m.slug,c.code AS category,m.name,m.description,
  m.image_url AS "imageUrl",m.price_vnd AS "priceVnd",m.unit,m.availability,m.published,m.sort_order AS "sortOrder",m.revision,
  m.parent_material_id AS "parentMaterialId",m.size_label AS "sizeLabel",
  EXISTS(SELECT 1 FROM materials s WHERE s.parent_material_id=m.id) AS "requiresSize",
  COALESCE((SELECT jsonb_agg(jsonb_build_object('id',s.id,'legacyId',s.legacy_id,'slug',s.slug,'category',c.code,'name',s.name,'description',s.description,'imageUrl',s.image_url,'priceVnd',s.price_vnd,'unit',s.unit,'availability',s.availability,'published',s.published,'sortOrder',s.sort_order,'revision',s.revision,'parentMaterialId',s.parent_material_id,'sizeLabel',s.size_label) ORDER BY s.sort_order,s.id)
    FROM materials s WHERE s.parent_material_id=m.id AND s.published),'[]'::jsonb) AS sizes`;

@Injectable()
export class CatalogRepository {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}
  async categories(client: SqlClient = this.db.client) {
    return (
      await client.query<CategoryRow>(
        `SELECT code,name,description,selection_mode AS "selectionMode", min_selections AS "minSelections",max_selections AS "maxSelections",sort_order AS "sortOrder" FROM material_categories WHERE active ORDER BY sort_order,code`,
      )
    ).rows;
  }
  async materials(query: MaterialsQuery, includeDraft = false) {
    const cursor = decodeCursor(query.cursor);
    const rows = (
      await this.db.query<MaterialRow>(
        `SELECT ${materialColumns}${includeDraft ? ',m.purchase_price_vnd AS "purchasePriceVnd",m.purchase_unit AS "purchaseUnit"' : ''} FROM materials m JOIN material_categories c ON c.id=m.category_id
      WHERE (m.published OR $5) AND (c.active OR $5) AND (m.parent_material_id IS NULL OR $5) AND ($1::text IS NULL OR c.code=$1)
      AND ($2::int IS NULL OR (m.sort_order,m.id)>($2::int,$3::uuid))
      ORDER BY m.sort_order,m.id LIMIT $4`,
        [
          query.category ?? null,
          cursor?.sortOrder ?? null,
          cursor?.id ?? null,
          query.limit + 1,
          includeDraft,
        ],
      )
    ).rows;
    return pageResult(rows, query.limit);
  }
  async selectedMaterials(ids: string[], client: SqlClient = this.db.client) {
    return (
      await client.query<MaterialRow>(
        `SELECT ${materialColumns} FROM materials m JOIN material_categories c ON c.id=m.category_id WHERE m.id=ANY($1::uuid[]) AND m.published AND c.active
        AND (m.parent_material_id IS NULL OR EXISTS(SELECT 1 FROM materials p WHERE p.id=m.parent_material_id AND p.published AND p.availability<>'unavailable')) ORDER BY c.sort_order,m.sort_order,m.id`,
        [ids],
      )
    ).rows;
  }
  async products(
    query: PortfolioQuery,
    kind: 'products' | 'portfolio_entries',
    includeDraft = false,
  ) {
    const cursor = decodeCursor(query.cursor);
    // Published products appear directly in portfolio: no copied rows can drift or duplicate.
    // Only this closed internal union selects SQL; never interpolate request input.
    const source =
      kind === 'products'
        ? 'products'
        : `(
      SELECT id,slug,name,description,images,sort_order,published,revision,portfolio_category_id,
        NULL::text AS highlight_image_url,NULL::uuid AS source_product_id
      FROM portfolio_entries
      UNION ALL
      SELECT id,slug,name,description,images,sort_order,published,revision,portfolio_category_id,
        highlight_image_url,id AS source_product_id
      FROM products WHERE published AND show_in_portfolio
     )`;
    const price =
      kind === 'products'
        ? ',price_vnd AS "priceVnd",availability,highlight_image_url AS "highlightImageUrl",show_in_portfolio AS "showInPortfolio"'
        : ',highlight_image_url AS "highlightImageUrl",source_product_id AS "sourceProductId"';
    const rows = (
      await this.db.query<{ id: string; sortOrder: number }>(
        `SELECT id,slug,name,description,images,sort_order AS "sortOrder",published,revision,${portfolioCategoryColumns}${price} FROM ${source} catalog_item WHERE (published OR $4)
      AND ($5::text IS NULL OR portfolio_category_id=(SELECT id FROM portfolio_categories WHERE slug=$5))
      AND ($1::int IS NULL OR (sort_order,id)>($1::int,$2::uuid)) ORDER BY sort_order,id LIMIT $3`,
        [
          cursor?.sortOrder ?? null,
          cursor?.id ?? null,
          query.limit + 1,
          includeDraft,
          query.category ?? null,
        ],
      )
    ).rows;
    return pageResult(rows, query.limit);
  }
  async designPresets(query: PageQuery) {
    const cursor = decodeCursor(query.cursor);
    const rows = (
      await this.db.query<{
        id: string;
        slug: string;
        name: string;
        description: string;
        imageUrl: string;
        isDemo: boolean;
        sortOrder: number;
        materialIds: string[];
      }>(
        `SELECT p.id,p.slug,p.name,p.description,p.image_url AS "imageUrl",p.is_demo AS "isDemo",p.sort_order AS "sortOrder",
      ARRAY(SELECT material_id FROM design_preset_materials WHERE preset_id=p.id ORDER BY material_id) AS "materialIds"
      FROM design_presets p WHERE p.published AND p.source_product_id IS NULL AND p.source_portfolio_id IS NULL
      AND ($1::int IS NULL OR (p.sort_order,p.id)>($1::int,$2::uuid))
      ORDER BY p.sort_order,p.id LIMIT $3`,
        [cursor?.sortOrder ?? null, cursor?.id ?? null, query.limit + 1],
      )
    ).rows;
    return pageResult(rows, query.limit);
  }
  async portfolioTemplates(query: PortfolioQuery) {
    const cursor = decodeCursor(query.cursor);
    const rows = (
      await this.db.query<PresetRow>(
        `WITH sources AS (
      SELECT id,slug,name,description,images,sort_order,portfolio_category_id,'portfolio' AS kind FROM portfolio_entries WHERE published
      UNION ALL
      SELECT id,slug,name,description,images,sort_order,portfolio_category_id,'product' AS kind FROM products WHERE published AND show_in_portfolio
    ) SELECT s.id,s.slug,s.name,s.description,COALESCE(s.images->0->>'url','') AS "imageUrl",
      s.portfolio_category_id AS "categoryId",(SELECT jsonb_build_object('id',c.id,'slug',c.slug,'name',c.name,'sortOrder',c.sort_order) FROM portfolio_categories c WHERE c.id=s.portfolio_category_id) AS category,
      false AS "isDemo",s.sort_order AS "sortOrder",COALESCE(p.published,false) AS enabled,
      ARRAY(SELECT material_id FROM design_preset_materials WHERE preset_id=p.id ORDER BY material_id) AS "materialIds"
      FROM sources s LEFT JOIN design_presets p ON
        (s.kind='product' AND p.source_product_id=s.id) OR (s.kind='portfolio' AND p.source_portfolio_id=s.id)
      WHERE ($1::int IS NULL OR (s.sort_order,s.id)>($1::int,$2::uuid))
      AND ($4::text IS NULL OR s.portfolio_category_id=(SELECT id FROM portfolio_categories WHERE slug=$4))
      ORDER BY s.sort_order,s.id LIMIT $3`,
        [cursor?.sortOrder ?? null, cursor?.id ?? null, query.limit + 1, query.category ?? null],
      )
    ).rows;
    return pageResult(rows, query.limit);
  }
  async product(slug: string) {
    const result = await this.db.query(
      `SELECT id,slug,name,description,images,price_vnd AS "priceVnd",availability,highlight_image_url AS "highlightImageUrl",${portfolioCategoryColumns} FROM products catalog_item WHERE slug=$1 AND published`,
      [slug],
    );
    if (!result.rows[0]) throw new NotFoundException('Product not found');
    return result.rows[0];
  }
  async content(key: 'about' | 'storefront', includeDraft = false) {
    const result = await this.db.query(
      `SELECT data,revision,updated_at AS "updatedAt" FROM site_content WHERE key=$1 AND (published OR $2::boolean)`,
      [key, includeDraft],
    );
    if (!result.rows[0]) throw new NotFoundException('Content not published');
    return result.rows[0];
  }
}
