-- migrate:up
CREATE FUNCTION staff_record_brand(raw text, ref text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT CASE lower(trim(raw))
        WHEN 'cheapestgo' THEN 'CheapestGo'
        WHEN 'airanggo' THEN 'AirangGo'
        WHEN 'geomeego' THEN 'AirangGo'
        ELSE CASE WHEN nullif(trim(raw),'') IS NULL AND ref ~ '^(CG|GG)-[0-9A-HJKMNP-TV-Z]{6}$'
            THEN CASE left(ref,2) WHEN 'GG' THEN 'AirangGo' ELSE 'CheapestGo' END ELSE 'Unattributed' END END
$$;

CREATE VIEW staff_booking_brands AS
SELECT id, 'bookings'::text AS source, payment_intent_id, user_id, coalesce(booking_reference,booking_id) AS reference,
    staff_record_brand(source_brand,coalesce(booking_reference,booking_id)) AS brand FROM bookings
UNION ALL SELECT id,'flight_bookings',payment_intent_id,user_id,booking_reference,staff_record_brand(source_brand,booking_reference) FROM flight_bookings
UNION ALL SELECT id,'hotel_bookings',payment_intent_id,user_id,booking_reference,staff_record_brand(source_brand,booking_reference) FROM hotel_bookings
UNION ALL SELECT id,'booking_sessions',payment_intent_id,user_id,booking_reference,staff_record_brand(source_brand,booking_reference) FROM booking_sessions
UNION ALL SELECT id,'golf_bookings',payment_intent_id,user_id,reference,staff_record_brand(source_brand,reference) FROM golf_bookings;

-- The audit trail is immutable. Resolve its subjects at read time, omitting ambiguous matches from individual brands.
CREATE VIEW staff_audit_brand AS
WITH subjects AS (
    SELECT id::text AS key,brand FROM staff_booking_brands
    UNION ALL SELECT reference,brand FROM staff_booking_brands WHERE reference IS NOT NULL
    UNION ALL SELECT payment_intent_id,brand FROM staff_booking_brands WHERE payment_intent_id IS NOT NULL
    UNION ALL SELECT id::text,staff_record_brand(source_brand,NULL) FROM support_conversations
    UNION ALL SELECT reference,staff_record_brand(source_brand,NULL) FROM support_conversations
    UNION ALL SELECT r.id::text,b.brand FROM staff_refunds r JOIN staff_booking_brands b ON b.source=r.booking_source AND b.id=r.booking_id
)
SELECT a.id,min(s.brand) AS brand FROM admin_audit_log a
CROSS JOIN LATERAL unnest(ARRAY[a.target_id,a.details->>'bookingId',a.details->>'paymentIntent']) target(key)
JOIN subjects s ON s.key=target.key
WHERE s.brand IN ('CheapestGo','AirangGo')
GROUP BY a.id HAVING count(DISTINCT s.brand)=1;

-- migrate:down
DROP VIEW staff_audit_brand;
DROP VIEW staff_booking_brands;
DROP FUNCTION staff_record_brand(text,text);
