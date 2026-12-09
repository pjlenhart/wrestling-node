/**
 * The dual write path's division and level, against a stand-in connection.
 *
 * The same approach as tournamentIngest.test.ts: every statement is recorded
 * and answered from a script, which pins down what the duplicate check asks
 * and what lands on the team match, without a database.
 */

import assert from 'assert';
import { asyncTest, describe, finish, test } from '../scoring/harness';
import { BOUT_FINAL, deriveLiveSheet, LiveSheet, SIDE_THEIRS } from '../scoring/liveBout';
import { divisionOf, dualKindProblems, dualName, levelOf } from '../scoring/dualKind';
import { commitDual, IngestError } from './ingest';

interface Statement {
    sql: string;
    params: unknown[];
}

function fakeConnection(answers: { match: RegExp; rows: unknown }[]) {
    const statements: Statement[] = [];
    return {
        statements,
        async query(sql: string, params: unknown[] = []) {
            statements.push({ sql, params });
            if (/^\s*INSERT/i.test(sql)) return [{ insertId: 900 + statements.length }];
            const answer = answers.find((a) => a.match.test(sql));
            return [answer ? answer.rows : []];
        },
    };
}

const ROSTER = { match: /FROM wrestling_wrestler/, rows: [{ wrestler_id: 7 }] };
const SCHOOL = { match: /FROM wrestling_school/, rows: [{ school_id: 31 }] };
const RECORDED = { match: /FROM wrestling_teammatch/, rows: [{ team_match_id: 154 }] };

function sheet(weight: number, extra: Partial<LiveSheet> = {}): LiveSheet {
    return {
        matchDate: '2026-12-08',
        opponentSchool: 'Carver',
        opponentSchoolId: 31,
        venue: 'Away',
        bouts: [{ weight, wrestlerId: 7, wrestler: 'J. Smith', forfeit: SIDE_THEIRS, status: BOUT_FINAL }],
        ...extra,
    };
}

const placeholders = (sql: string) => (sql.match(/\?/g) || []).length;

async function main(): Promise<void> {
    describe('division and level');

    test('a given division wins, in any case', () => {
        assert.strictEqual(divisionOf('girls', [{ weight: 106 }]), 'Girls');
        assert.strictEqual(divisionOf('BOYS', [{ weight: 100 }]), 'Boys');
    });

    test('with none given, a girls-only weight makes it a girls dual', () => {
        assert.strictEqual(divisionOf(null, [{ weight: 120 }, { weight: 100 }]), 'Girls');
        assert.strictEqual(divisionOf(undefined, [{ weight: 120 }, { weight: 190 }]), 'Boys');
        assert.strictEqual(divisionOf('', []), 'Boys');
    });

    test('only JV is JV', () => {
        assert.strictEqual(levelOf('jv'), 'JV');
        assert.strictEqual(levelOf(null), 'Varsity');
        assert.strictEqual(levelOf('Varsity'), 'Varsity');
    });

    test('a dual is named with its division, and JV only when it is', () => {
        assert.strictEqual(dualName('Carver', 'Girls', 'Varsity'), 'Carver (Girls)');
        assert.strictEqual(dualName('Carver', 'Boys', 'JV'), 'Carver (Boys JV)');
    });

    test('unknown values are refused', () => {
        assert.deepStrictEqual(dualKindProblems({ division: 'Girls', level: 'JV' }), []);
        assert.deepStrictEqual(dualKindProblems({}), []);
        assert.strictEqual(dualKindProblems({ division: 'coed', level: 'freshman' }).length, 2);
    });

    describe('committing a dual');

    await asyncTest('the duplicate check asks for the same division and level', async () => {
        const s = sheet(100, { division: 'Girls' });
        const conn = fakeConnection([ROSTER, SCHOOL]);
        await commitDual(conn as any, s, deriveLiveSheet(s));

        const check = conn.statements.find((st) => /FROM wrestling_teammatch/.test(st.sql))!;
        assert.match(check.sql, /division = \? AND level = \?/);
        assert.deepStrictEqual(check.params, ['Carver', '2026-12-08', 'Girls', 'Varsity']);
    });

    await asyncTest('the team match is written with its division and level', async () => {
        const s = sheet(106, { division: 'Boys', level: 'JV' });
        const conn = fakeConnection([ROSTER, SCHOOL]);
        await commitDual(conn as any, s, deriveLiveSheet(s));

        const insert = conn.statements.find((st) => /INSERT INTO wrestling_teammatch/.test(st.sql))!;
        assert.strictEqual(placeholders(insert.sql), insert.params.length);
        assert.deepStrictEqual(insert.params.slice(-2), ['Boys', 'JV']);
    });

    await asyncTest('a sheet with no division takes it from its weights', async () => {
        const s = sheet(105);
        const conn = fakeConnection([ROSTER, SCHOOL]);
        await commitDual(conn as any, s, deriveLiveSheet(s));

        const insert = conn.statements.find((st) => /INSERT INTO wrestling_teammatch/.test(st.sql))!;
        assert.deepStrictEqual(insert.params.slice(-2), ['Girls', 'Varsity']);
    });

    await asyncTest('the same dual twice is still refused, and named', async () => {
        const s = sheet(100, { division: 'Girls' });
        await assert.rejects(
            () => commitDual(fakeConnection([ROSTER, SCHOOL, RECORDED]) as any, s, deriveLiveSheet(s)),
            (err: unknown) =>
                err instanceof IngestError &&
                err.status === 409 &&
                /Carver \(Girls\) on 2026-12-08 is already recorded/.test(err.message),
        );
    });

    finish();
}

main();
