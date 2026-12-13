/**
 * Boys/girls and varsity/JV duals, against a stand-in connection.
 *
 * The same approach as tournamentIngest.test.ts: every statement is recorded
 * and answered from a script, which pins down the name a dual is checked and
 * recorded under, and the school it is filed against, without a database.
 */

import assert from 'assert';
import { asyncTest, describe, finish, test } from '../scoring/harness';
import { applyTiebreak, BOUT_FINAL, deriveLiveSheet, LiveSheet, SIDE_OURS, SIDE_THEIRS } from '../scoring/liveBout';
import { dualKindProblems, dualOpponentName, untag } from '../scoring/dualKind';
import { commitDual, IngestError } from './ingest';

function fakeConnection(answers: { match: RegExp; rows: unknown }[]) {
    const statements: { sql: string; params: unknown[] }[] = [];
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
const RECORDED = { match: /FROM wrestling_teammatch/, rows: [{ team_match_id: 154 }] };

function sheet(opponentSchool: string, weight: number): LiveSheet {
    return {
        matchDate: '2026-12-08',
        opponentSchool,
        opponentSchoolId: null,
        venue: 'Away',
        bouts: [{ weight, wrestlerId: 7, wrestler: 'J. Smith', forfeit: SIDE_THEIRS, status: BOUT_FINAL }],
    };
}

const boys = [{ weight: 106 }];
const girls = [{ weight: 100 }, { weight: 120 }];

async function main(): Promise<void> {
    describe('naming a dual');

    test('boys varsity is the bare name', () => {
        assert.strictEqual(dualOpponentName('Carver', boys, 'boys', 'varsity'), 'Carver');
        assert.strictEqual(dualOpponentName('Carver', boys), 'Carver');
    });

    test('girls and JV are tagged', () => {
        assert.strictEqual(dualOpponentName('Carver', girls, 'girls'), 'Carver (Girls)');
        assert.strictEqual(dualOpponentName('Carver', boys, 'boys', 'jv'), 'Carver (JV)');
    });

    test('there is no girls JV', () => {
        assert.strictEqual(dualOpponentName('Carver', girls, 'girls', 'jv'), 'Carver (Girls)');
    });

    test('a stored sheet with no division is tagged by its weights', () => {
        assert.strictEqual(dualOpponentName('Carver', girls), 'Carver (Girls)');
        assert.strictEqual(dualOpponentName('Carver', [{ weight: 120 }, { weight: 190 }]), 'Carver');
    });

    test('a name that already has its tag keeps it, once', () => {
        assert.strictEqual(dualOpponentName('Carver (Girls)', girls), 'Carver (Girls)');
        assert.strictEqual(dualOpponentName('Carver (JV)', boys), 'Carver (JV)');
        assert.deepStrictEqual(untag('Carver (JV)'), { school: 'Carver', division: null, level: 'jv' });
    });

    test('unknown values are refused', () => {
        assert.deepStrictEqual(dualKindProblems({ division: 'Girls', level: 'JV' }), []);
        assert.deepStrictEqual(dualKindProblems({}), []);
        assert.strictEqual(dualKindProblems({ division: 'coed', level: 'freshman' }).length, 2);
    });

    describe('committing a tagged dual');

    await asyncTest('the girls dual is checked and recorded as Carver (Girls), filed under Carver', async () => {
        const s = sheet('Carver (Girls)', 100);
        const conn = fakeConnection([ROSTER, { match: /FROM wrestling_school/, rows: [{ school_id: 31 }] }]);
        await commitDual(conn as any, s, deriveLiveSheet(s));

        const check = conn.statements.find((st) => /SELECT team_match_id FROM wrestling_teammatch/.test(st.sql))!;
        assert.strictEqual(check.params[0], 'Carver (Girls)');
        const school = conn.statements.find((st) => /FROM wrestling_school/.test(st.sql))!;
        assert.deepStrictEqual(school.params, ['Carver']);
        const insert = conn.statements.find((st) => /INSERT INTO wrestling_teammatch/.test(st.sql))!;
        assert.strictEqual(insert.params[0], 'Carver (Girls)');
    });

    await asyncTest('a school the directory lacks is added without the tag', async () => {
        const s = sheet('Newschool (JV)', 106);
        const conn = fakeConnection([ROSTER]);
        await commitDual(conn as any, s, deriveLiveSheet(s));

        const added = conn.statements.find((st) => /INSERT INTO wrestling_school/.test(st.sql))!;
        assert.strictEqual(added.params[0], 'Newschool');
    });

    await asyncTest('the same dual twice is still refused', async () => {
        const s = sheet('Carver (Girls)', 100);
        await assert.rejects(
            () => commitDual(fakeConnection([ROSTER, RECORDED]) as any, s, deriveLiveSheet(s)),
            (err: unknown) => err instanceof IngestError && err.status === 409,
        );
    });

    describe('a dual tied on bouts');

    // One forfeit each way: 6-6 on bouts.
    const tied = (tiebreakWinner?: string): LiveSheet => ({
        ...sheet('Dundalk (Girls)', 100),
        bouts: [
            { weight: 100, wrestlerId: 7, wrestler: 'J. Smith', forfeit: SIDE_THEIRS, status: BOUT_FINAL },
            { weight: 105, wrestlerId: 7, wrestler: 'J. Smith', forfeit: SIDE_OURS, status: BOUT_FINAL },
        ],
        tiebreakWinner,
    });

    test('the tiebreaker winner gets one team point', () => {
        const lost = deriveLiveSheet(tied('theirs'));
        assert.deepStrictEqual([lost.boutsOurScore, lost.boutsOpponentScore], [6, 6]);
        assert.deepStrictEqual([lost.ourScore, lost.opponentScore, lost.tiebreakWinner], [6, 7, 'theirs']);
        const won = deriveLiveSheet(tied('ours'));
        assert.deepStrictEqual([won.ourScore, won.opponentScore], [7, 6]);
    });

    test('no tiebreaker named leaves the tie for the router to refuse', () => {
        const open = deriveLiveSheet(tied());
        assert.deepStrictEqual([open.ourScore, open.opponentScore, open.tiebreakWinner], [6, 6, null]);
    });

    test('a dual that is not tied gets no tiebreaker point', () => {
        assert.deepStrictEqual(applyTiebreak(36, 30, 'theirs'), { ourScore: 36, opponentScore: 30, tiebreakWinner: null });
        assert.deepStrictEqual(applyTiebreak(30, 30, 'nobody'), { ourScore: 30, opponentScore: 30, tiebreakWinner: null });
    });

    await asyncTest('a dual lost on the tiebreaker is recorded as a one-point loss', async () => {
        const s = tied('theirs');
        const conn = fakeConnection([ROSTER]);
        await commitDual(conn as any, s, deriveLiveSheet(s));
        const insert = conn.statements.find((st) => /INSERT INTO wrestling_teammatch/.test(st.sql))!;
        assert.deepStrictEqual(insert.params.slice(2), [6, 7, 'Loss']);
    });

    finish();
}

main();
