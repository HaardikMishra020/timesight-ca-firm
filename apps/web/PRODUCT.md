# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Owners and admins of a chartered accountancy firm reviewing emailed employee timesheets and firm work allocation.

## Product Purpose

Turn emailed timesheets into auditable entries, resolve uncertain lines, and show reliable hours by client, employee, category, and period.

## Operating Context

Employees email timesheets. Owners and admins sign in, review exceptions, and inspect reports. A missing work date uses the email sent date in the firm timezone and remains visibly inferred.

## Capabilities and Constraints

NestJS API, PostgreSQL, Next.js frontend. v1 is one firm. Numeric reports come from SQL. Synthetic data is used until real samples arrive. Google OAuth requires real credentials. Demo mode is local only.

## Evidence on Hand

The PRD is `../../docs/prd-timesight.pdf`. The backend has synthetic fixture data. No real timesheet samples or firm branding assets have been provided.

## Product Principles

- Make confirmed hours and pending coverage distinct.
- Preserve source trace and audit history for corrections.
- Let admins clear review work quickly without hiding uncertainty.
