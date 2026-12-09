CREATE TABLE portfolio_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,119}$'),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 10000),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO portfolio_categories(id,slug,name,sort_order) VALUES
 ('a5ac0000-0000-4000-8000-000000000001','vertical-rectangle','Bể hình chữ nhật đứng',0),
 ('a5ac0000-0000-4000-8000-000000000002','horizontal-rectangle','Bể hình chữ nhật ngang',1),
 ('a5ac0000-0000-4000-8000-000000000003','cubic','Bể vuông cubic',2),
 ('a5ac0000-0000-4000-8000-000000000004','mini','Bể mini',3);
ALTER TABLE products ADD COLUMN portfolio_category_id uuid REFERENCES portfolio_categories(id) ON DELETE RESTRICT;
ALTER TABLE portfolio_entries ADD COLUMN portfolio_category_id uuid REFERENCES portfolio_categories(id) ON DELETE RESTRICT;
CREATE INDEX products_portfolio_category_page ON products(portfolio_category_id,sort_order,id) WHERE published;
CREATE INDEX portfolio_category_page ON portfolio_entries(portfolio_category_id,sort_order,id) WHERE published;
-- Explicit assignments approved by the owner; never infer a category from a name or image.
UPDATE products p SET portfolio_category_id=c.id, revision=p.revision+1, updated_at=now()
FROM portfolio_categories c, (VALUES
 ('feba01b6-c2fd-4197-b771-33f16876b5aa'::uuid,'vertical-rectangle'),
 ('aa8d3514-17be-4853-aa08-2996b4066af9'::uuid,'horizontal-rectangle'),
 ('e9c52374-4c2a-4224-8f3e-d45769f8f269'::uuid,'cubic'),
 ('7a53aabd-90c3-4f12-b467-98fe7480db89'::uuid,'mini')
) AS approved(product_id,category_slug)
WHERE p.id=approved.product_id AND c.slug=approved.category_slug AND p.portfolio_category_id IS NULL;
