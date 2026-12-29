-- Keep only admin/seed markets in play. Auto-scraped extras stay in history but go off.
UPDATE markets
SET is_active = 0
WHERE source = 'scrape'
  AND id NOT LIKE 'starline-%'
  AND id NOT LIKE 'jackpot-%';
