/**
 * The parts of the supabase-js query builder that the Edge Function repository uses, over PGlite,
 * so `supabaseRepo.ts` runs against the real migrations. Each call is one transaction with the
 * caller's role and JWT claims, so concurrent calls cannot see each other's role.
 * A local emulation of request shapes, not PostgREST: staging verification is still required.
 */
import type { PGlite } from '@electric-sql/pglite';
import type { TestUser } from './pg';

type Row = Record<string, unknown>;
interface Result { data: unknown; error: { code: string; message: string } | null; count: number | null }

export function pgSupabase(db: PGlite, who: TestUser | 'service_role') {
    const run = async (sql: string, params: unknown[]): Promise<{ rows: Row[]; error: Result['error'] }> => {
        const role = who === 'service_role' ? 'service_role' : 'authenticated';
        const claims = who === 'service_role' ? { role } : { sub: who.id, email: who.email, role };
        try {
            return await db.transaction(async (tx) => {
                await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
                await tx.exec(`set local role ${role}`);
                return { rows: (await tx.query<Row>(sql, params)).rows, error: null };
            });
        } catch (e) {
            return { rows: [], error: { code: (e as { code?: string }).code ?? 'unknown', message: (e as Error).message } };
        }
    };
    const shape = (r: { rows: Row[]; error: Result['error'] }, one: 'single' | 'maybe' | null): Result => {
        if (r.error || !one) return { data: r.error ? null : r.rows, error: r.error, count: r.rows.length };
        if (r.rows.length > 1 || (one === 'single' && !r.rows.length)) return { data: null, error: { code: 'PGRST116', message: 'not one row' }, count: null };
        return { data: r.rows[0] ?? null, error: null, count: null };
    };

    function from(table: string) {
        const params: unknown[] = [];
        const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
        const where: string[] = [];
        let verb: 'select' | 'insert' | 'update' | 'delete' = 'select';
        let head = '', tail = '', returning = '', cols = '*', count = false;
        let one: 'single' | 'maybe' | null = null;
        const insert = (input: Row | Row[]) => {
            const rows = Array.isArray(input) ? input : [input];
            const keys = Object.keys(rows[0]!);
            verb = 'insert';
            head = `insert into public.${table} (${keys.join(', ')}) values ${rows.map((r) => `(${keys.map((k) => p(r[k])).join(', ')})`).join(', ')}`;
            return keys;
        };
        const b = {
            select(c = '*', o: { count?: string; head?: boolean } = {}) {
                if (verb === 'select') { cols = c; count = !!o.head; } else returning = ` returning ${c}`;
                return b;
            },
            insert(rows: Row | Row[]) { insert(rows); return b; },
            upsert(rows: Row | Row[], o: { onConflict?: string } = {}) {
                const keys = insert(rows);
                const on = o.onConflict ?? keys[0]!;
                tail = ` on conflict (${on}) do update set ${keys.map((k) => `${k} = excluded.${k}`).join(', ')}`;
                return b;
            },
            update(patch: Row) { verb = 'update'; head = `update public.${table} set ${Object.entries(patch).map(([k, v]) => `${k} = ${p(v)}`).join(', ')}`; return b; },
            delete() { verb = 'delete'; head = `delete from public.${table}`; return b; },
            eq(c: string, v: unknown) { where.push(`${c} = ${p(v)}`); return b; },
            neq(c: string, v: unknown) { where.push(`${c} <> ${p(v)}`); return b; },
            gte(c: string, v: unknown) { where.push(`${c} >= ${p(v)}`); return b; },
            lt(c: string, v: unknown) { where.push(`${c} < ${p(v)}`); return b; },
            is(c: string, _v: null) { where.push(`${c} is null`); return b; },
            in(c: string, v: unknown[]) { where.push(`${c}::text = any(${p(v.map(String))}::text[])`); return b; },
            single() { one = 'single'; return b; },
            maybeSingle() { one = 'maybe'; return b; },
            then<T>(ok: (r: Result) => T, fail?: (e: unknown) => T) {
                const w = where.length ? ` where ${where.join(' and ')}` : '';
                const sql = verb === 'select' ? `select ${count ? 'count(*)::int as n' : cols} from public.${table}${w}` : `${head}${verb === 'insert' ? tail : w}${returning}`;
                return run(sql, params).then((r) => (count ? { data: null, error: r.error, count: (r.rows[0]?.n as number) ?? null } : shape(r, one))).then(ok, fail);
            },
        };
        return b;
    }
    return {
        from,
        async rpc(fn: string, args: Row = {}): Promise<Result> {
            const names = Object.keys(args);
            const r = await run(`select * from public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')})`, Object.values(args));
            const scalar = r.rows.length === 1 && fn in r.rows[0]!;
            return { data: scalar ? r.rows[0]![fn] : r.rows, error: r.error, count: null };
        },
    };
}
