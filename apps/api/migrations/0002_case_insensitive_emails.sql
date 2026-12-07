-- Email comparisons in the allow-list and OAuth binding are case-insensitive.
CREATE UNIQUE INDEX app_users_email_lower_uq ON app_users (lower(email));
CREATE UNIQUE INDEX employees_email_lower_uq ON employees (lower(email));
CREATE UNIQUE INDEX gmail_connections_account_lower_uq ON gmail_connections (lower(google_account));

