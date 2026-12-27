// Full operational data reset ("Clear All Data" in Settings).
//
// The two catalogues below are the single source of truth for what a
// reset removes and what it keeps:
//
//   OPERATIONAL_TABLES — every table that holds user-entered business
//     data (catalogue, stock, people, money, history). Shop records that
//     depend on each other are truncated together in one statement, so
//     no foreign key can block the reset and no orphan row can survive.
//
//   PRESERVED_TABLES — accounts, sessions, permissions and the single
//     business-settings row (profile, branding, timezone, sales goals,
//     licence state). They are configuration, not operational data, so
//     the administrator keeps working exactly as before.
//
// The reset itself is executed inside one database transaction by the
// caller (see app/api/data/reset/route.js), so it either happens
// completely or not at all.

/** Phrase the administrator must type to confirm a full reset. */
export const CLEAR_ALL_CONFIRMATION = 'CLEAR ALL DATA';

/**
 * Ordered list of operational tables with a human label.
 * Order is only used for display; TRUNCATE handles the dependencies.
 */
export const OPERATIONAL_TABLES = Object.freeze([
  { table: 'sale_items', label: 'Sale line items' },
  { table: 'sales', label: 'Sales & receipts' },
  { table: 'purchase_items', label: 'Purchase line items' },
  { table: 'purchase_payments', label: 'Vendor payments' },
  { table: 'purchases', label: 'Purchases' },
  { table: 'customer_transactions', label: 'Customer credit ledger' },
  { table: 'customers', label: 'Customers' },
  { table: 'vendor_claims', label: 'Vendor claims & returns' },
  { table: 'expenses', label: 'Expenses' },
  { table: 'stock_movements', label: 'Stock movements' },
  { table: 'shifts', label: 'Cashier shifts' },
  { table: 'product_variants', label: 'Product sizes & variants' },
  { table: 'products', label: 'Products & stock' },
  { table: 'categories', label: 'Categories' },
  { table: 'vendors', label: 'Vendors & suppliers' },
]);

/** Tables that must survive a reset untouched. */
export const PRESERVED_TABLES = Object.freeze([
  { table: 'users', label: 'User accounts' },
  { table: 'sessions', label: 'Logins (sessions)' },
  { table: 'user_permissions', label: 'Cashier permissions' },
  { table: 'cashier_price_limits', label: 'Per-cashier price limits' },
  { table: 'business_settings', label: 'Business profile, logo & settings' },
]);

const OPERATIONAL_NAMES = OPERATIONAL_TABLES.map((t) => t.table);
const PRESERVED_NAMES = PRESERVED_TABLES.map((t) => t.table);

/** Quote a whitelisted identifier so it is safe to interpolate. */
function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/**
 * Which of `names` actually exist in the database, in declaration order.
 * Keeps the reset working on an installation whose later additive
 * migrations have not been applied yet (a missing table is simply
 * skipped instead of failing the whole reset).
 */
async function existingTables(q, names) {
  const rows = await q(
    `SELECT u.table_name
       FROM unnest($1::text[]) AS u(table_name)
      WHERE to_regclass('public.' || u.table_name) IS NOT NULL`,
    [names]
  );
  const found = new Set(rows.map((r) => r.table_name));
  return names.filter((n) => found.has(n));
}

/** Exact row count per table: { sales: 12, products: 8, ... }. */
async function countTables(q, tables) {
  if (tables.length === 0) return {};
  const sql = tables
    .map((t) => `SELECT '${t}' AS table_name, COUNT(*)::int AS n FROM ${quoteIdent(t)}`)
    .join(' UNION ALL ');
  const rows = await q(sql);
  const counts = {};
  for (const r of rows) counts[r.table_name] = Number(r.n);
  return counts;
}

/**
 * What a full reset would remove right now, for the confirmation dialog.
 * Returns { rows: [{ table, label, count }], total }.
 */
export async function getOperationalCounts(q) {
  const tables = await existingTables(q, OPERATIONAL_NAMES);
  const counts = await countTables(q, tables);
  const rows = OPERATIONAL_TABLES.filter((t) => tables.includes(t.table)).map((t) => ({
    table: t.table,
    label: t.label,
    count: counts[t.table] ?? 0,
  }));
  return { rows, total: rows.reduce((sum, r) => sum + r.count, 0) };
}

/**
 * Delete every operational record and restart the id sequences so the
 * app starts from a genuinely fresh (id = 1) state. Must be called
 * inside a transaction; the caller commits.
 *
 * Returns a summary:
 *   { deleted, tables: [{ table, label, deleted }], preserved: {...}, clearedAt }
 */
export async function clearAllOperationalData(q) {
  const tables = await existingTables(q, OPERATIONAL_NAMES);
  const before = await countTables(q, tables);

  if (tables.length > 0) {
    // One statement for the whole set: PostgreSQL resolves the foreign
    // keys between them itself, so no deletion order can be wrong.
    await q(`TRUNCATE TABLE ${tables.map(quoteIdent).join(', ')} RESTART IDENTITY`);
  }

  // Verify before the caller commits: a non-empty operational table is
  // treated as a failed reset and rolls the whole transaction back.
  const after = await countTables(q, tables);
  const remaining = tables.filter((t) => (after[t] ?? 0) > 0);
  if (remaining.length > 0) {
    throw new Error(`Reset verification failed; still non-empty: ${remaining.join(', ')}`);
  }

  const labels = new Map(OPERATIONAL_TABLES.map((t) => [t.table, t.label]));
  const deletedTables = tables.map((t) => ({
    table: t,
    label: labels.get(t),
    deleted: before[t] ?? 0,
  }));

  const preservedTables = await existingTables(q, PRESERVED_NAMES);
  const preservedCounts = await countTables(q, preservedTables);
  const preserved = {};
  for (const t of preservedTables) preserved[t] = preservedCounts[t] ?? 0;

  return {
    deleted: deletedTables.reduce((sum, t) => sum + t.deleted, 0),
    tables: deletedTables,
    preserved,
    clearedAt: new Date().toISOString(),
  };
}
