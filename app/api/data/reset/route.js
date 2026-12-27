// Full operational data reset — "Clear All Data" in Settings.
//
// GET  /api/data/reset -> row counts per operational table (admin only),
//                         used by the confirmation dialog.
// POST /api/data/reset -> permanently deletes ALL operational data and
//                         leaves accounts, permissions, business profile,
//                         branding and settings untouched.
//
// Safety model:
//   * admin only (role checked again inside the transaction),
//   * the exact confirmation phrase AND the administrator's own password
//     are required,
//   * an advisory lock stops a second reset from running at the same
//     time (double submit, second tab, second server instance),
//   * everything happens in one transaction: on any error nothing is
//     changed, and every operational table is verified empty before COMMIT.
//
// The scoped test-data cleanup (a single table, before a date) remains in
// /api/data/clear and is unrelated to this endpoint.
import { query, withTransaction } from '@/lib/db';
import { requireAdmin } from '@/lib/auth';
import { verifyPassword } from '@/lib/password';
import { readJson, str, fail, ok, HttpError } from '@/lib/validate';
import {
  CLEAR_ALL_CONFIRMATION,
  getOperationalCounts,
  clearAllOperationalData,
} from '@/lib/data-reset';

// Row counts must never be served from a cache.
export const dynamic = 'force-dynamic';

// Fixed key for pg_try_advisory_xact_lock(): one full reset at a time
// per database, released automatically when the transaction ends.
const RESET_LOCK_KEY = 7284911;

export async function GET() {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;

  try {
    const summary = await getOperationalCounts((sql, params) => query(sql, params));
    return ok(summary);
  } catch (err) {
    console.error('[data] reset summary failed:', err);
    return fail('Could not read the current data counts. Please try again.', 500);
  }
}

export async function POST(req) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;

  const body = await readJson(req);
  if (!body) return fail('Invalid request.');

  const confirmation = str(body.confirm, { max: 40 });
  if (confirmation !== CLEAR_ALL_CONFIRMATION) {
    return fail(`Type ${CLEAR_ALL_CONFIRMATION} in the confirmation field to proceed.`);
  }

  const password = typeof body.password === 'string' ? body.password : '';
  if (!password) return fail('Enter your administrator password to confirm.');

  try {
    const result = await withTransaction(async (client) => {
      const q = async (sql, params) => (await client.query(sql, params)).rows;

      // One reset at a time — held until this transaction ends.
      const lock = await client.query('SELECT pg_try_advisory_xact_lock($1) AS locked', [
        RESET_LOCK_KEY,
      ]);
      if (!lock.rows[0]?.locked) {
        throw new HttpError('A data reset is already in progress. Please wait for it to finish.', 409);
      }

      // Re-check the caller and their password inside the transaction, so a
      // demoted or deactivated account cannot run the reset.
      const me = (
        await client.query('SELECT password_hash, role, active FROM users WHERE id = $1', [
          auth.user.id,
        ])
      ).rows[0];
      if (!me || !me.active || me.role !== 'admin') {
        throw new HttpError('You do not have permission to do this.', 403);
      }
      if (!verifyPassword(password, me.password_hash)) {
        throw new HttpError('Your administrator password is incorrect.', 403);
      }

      return clearAllOperationalData(q);
    });

    // Destructive, admin-only action: one line in the server log.
    console.info(
      `[data] clear-all reset by ${auth.user.username}: ${result.deleted} record(s) deleted`
    );
    return ok(result);
  } catch (err) {
    if (err instanceof HttpError) return fail(err.message, err.status);
    console.error('[data] full reset failed:', err);
    return fail('The reset failed and no data was changed.', 500);
  }
}
