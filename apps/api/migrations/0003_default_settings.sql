INSERT INTO firm_settings(id, financial_year_start_month, timezone, confidence_threshold)
VALUES (true, 4, 'Asia/Kolkata', 0.850)
ON CONFLICT (id) DO NOTHING;

