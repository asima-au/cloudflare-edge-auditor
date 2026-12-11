-- Meal entertainment: the employer's FBT election for the FBT year (1 April to 31 March).
--   actual      : each transaction says whether FBT applies (full GST credit) or not (none).
--   fifty_fifty : the 50/50 split method; half of all meal entertainment is treated as
--                 subject to FBT, so half the GST credit is claimable whatever the occasion.
ALTER TABLE tenants ADD COLUMN meal_entertainment_method TEXT NOT NULL DEFAULT 'actual'
  CHECK (meal_entertainment_method IN ('actual', 'fifty_fifty'));
