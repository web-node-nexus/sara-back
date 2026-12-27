-- Same bank/UPI saved more than once (Save always inserted). Keep the latest row.
DELETE t1 FROM user_payment_methods t1
INNER JOIN user_payment_methods t2
  ON t1.user_id = t2.user_id
 AND t1.type = t2.type
 AND t1.id < t2.id
 AND (
   (
     t1.type = 'bank'
     AND REPLACE(IFNULL(t1.account_number, ''), ' ', '') <> ''
     AND REPLACE(IFNULL(t1.account_number, ''), ' ', '') = REPLACE(IFNULL(t2.account_number, ''), ' ', '')
     AND UPPER(IFNULL(t1.ifsc, '')) = UPPER(IFNULL(t2.ifsc, ''))
   )
   OR (
     t1.type = 'upi'
     AND TRIM(IFNULL(t1.upi_id, '')) <> ''
     AND LOWER(TRIM(IFNULL(t1.upi_id, ''))) = LOWER(TRIM(IFNULL(t2.upi_id, '')))
   )
 );
