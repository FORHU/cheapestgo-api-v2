-- migrate:up
-- Historical groups and alerts can cover either storefront. Keep those rows visible under All brands.
ALTER TABLE monitoring_error_groups ADD COLUMN IF NOT EXISTS source_brand text;
ALTER TABLE monitoring_incidents ADD COLUMN IF NOT EXISTS source_brand text;

-- migrate:down
ALTER TABLE monitoring_incidents DROP COLUMN source_brand;
ALTER TABLE monitoring_error_groups DROP COLUMN source_brand;
