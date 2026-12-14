BEGIN;

-- Трафик дополнительных процессов машины (WEB, входы через релей): product = 'extra:<юнит>'.
-- У каждого процесса свой счётчик, поэтому и своя строка.
ALTER TABLE runtime_traffic_counters DROP CONSTRAINT IF EXISTS runtime_traffic_counters_product_check;
ALTER TABLE runtime_traffic_counters ADD CONSTRAINT runtime_traffic_counters_product_check
    CHECK (product IN ('telemt', 'mtg', 'mtg_secondary') OR starts_with(product, 'extra:'));

ALTER TABLE runtime_traffic_deltas DROP CONSTRAINT IF EXISTS runtime_traffic_deltas_product_check;
ALTER TABLE runtime_traffic_deltas ADD CONSTRAINT runtime_traffic_deltas_product_check
    CHECK (product IN ('telemt', 'mtg', 'mtg_secondary') OR starts_with(product, 'extra:'));

COMMIT;
