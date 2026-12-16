-- Each rune's position in its row (left to right, as in the League client): Data Dragon's slot
-- order, which the views used to lose by sorting a row by id. New patches store it at ingest
-- (normaliseRunes); the patches already stored get the order of Data Dragon 16.24.1 below (rune ids
-- are stable across patches). A rune missing from the list keeps 0 and is placed by id among them.
ALTER TABLE runes ADD COLUMN col smallint NOT NULL DEFAULT 0;

UPDATE runes SET col = v.col
FROM (VALUES
  (8112, 0), (8128, 1), (9923, 2), (8126, 0), (8139, 1), (8143, 2), (8137, 0), (8140, 1),
  (8141, 2), (8135, 0), (8105, 1), (8106, 2), (8351, 0), (8360, 1), (8369, 2), (8306, 0),
  (8304, 1), (8321, 2), (8313, 0), (8352, 1), (8345, 2), (8347, 0), (8410, 1), (8316, 2),
  (8005, 0), (8008, 1), (8021, 2), (8010, 3), (9101, 0), (9111, 1), (8009, 2), (9104, 0),
  (9105, 1), (9103, 2), (8014, 0), (8017, 1), (8299, 2), (8437, 0), (8439, 1), (8465, 2),
  (8446, 0), (8463, 1), (8401, 2), (8429, 0), (8444, 1), (8473, 2), (8451, 0), (8453, 1),
  (8242, 2), (8214, 0), (8229, 1), (8230, 2), (8992, 3), (8224, 0), (8226, 1), (8275, 2),
  (8210, 0), (8234, 1), (8233, 2), (8237, 0), (8232, 1), (8236, 2)
) AS v (id, col)
WHERE runes.id = v.id;

ALTER TABLE runes ALTER COLUMN col DROP DEFAULT;
