-- Bid motor/bulk notes can exceed VARCHAR(255) when listing many panas.
ALTER TABLE wallet_ledger
  MODIFY COLUMN note TEXT NULL;
