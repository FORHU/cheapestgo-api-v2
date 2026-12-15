-- migrate:up transaction:false
-- Country-wide availability selects eligible codes in review order before calling Hotel-X.
-- Building concurrently keeps catalog updates and searches available during rollout.
CREATE INDEX CONCURRENTLY "hotel_content_country_inventory_idx"
    ON "hotel_content" (lower(country), coalesce(review_count, -1) DESC, hotel_id)
    WHERE delisted_at IS NULL AND name <> '' AND hotel_id ~ '^([0-9]+|[A-Z]{2}[0-9]+)$';

-- migrate:down transaction:false
DROP INDEX CONCURRENTLY IF EXISTS "hotel_content_country_inventory_idx";
