/**
 * Boys/girls and varsity/JV duals, against a stand-in connection.
 *
 * The same approach as tournamentIngest.test.ts: every statement is recorded
 * and answered from a script, which pins down the name a dual is checked and
 * recorded under, and the school it is filed against, without a database.
 */

import assert from 'assert';
import { asyncTest, describe, finish, test } from '../scoring/harness';
import {
    applyTiebreak,
    BOUT_FINAL,
    deductionProblems,
    deriveLiveSheet,
    LiveSheet,
    SIDE_OURS,
    SIDE_THEIRS,
} from '../scoring/liveBout';
import { dualKindProblems, dualOpponentName, untag } from '../scoring/dualKind';
import { commitDual, IngestError, updateDual } from './ingest';

function fakeConnection(answers: { match: RegExp; rows: unknown }[]) {
    const statements: { sql: string; params: unknown[] }[] = [];
    return {
        statements,
        async query(sql: string, params: unknown[] = []) {
            statements.push({ sql, params });
            if (/^\s*INSERT/i.test(sql)) return [{ insertId: 900 + statements.length }];
            if (/^\s*(UPDATE|DELETE)/i.test(sql)) return [{ affectedRows: 1 }];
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

    describe('team point deductions');

    // We win both bouts by forfeit, 12-0, before anything is taken off.
    const deducted = (deductions: { side: string; points: number; reason?: string }[], tiebreakWinner?: string): LiveSheet => ({
        ...sheet('Overlea', 106),
        bouts: [
            { weight: 106, wrestlerId: 7, wrestler: 'J. Smith', forfeit: SIDE_THEIRS, status: BOUT_FINAL },
            {
                weight: 113,
                wrestlerId: 7,
                wrestler: 'J. Smith',
                forfeit: SIDE_THEIRS,
                status: BOUT_FINAL,
                deductions,
            },
        ],
        tiebreakWinner,
    });

    test('a deduction comes off that team, not the bout', () => {
        const d = deriveLiveSheet(deducted([{ side: SIDE_OURS, points: 1, reason: 'unsportsmanlike, coach' }]));
        assert.deepStrictEqual([d.boutsOurScore, d.boutsOpponentScore], [12, 0]);
        assert.deepStrictEqual([d.ourScore, d.opponentScore], [11, 0]);
        assert.deepStrictEqual([d.ourDeducted, d.opponentDeducted], [1, 0]);
        assert.strictEqual(d.byWeight[113].teamPointsFor, 6);
        assert.deepStrictEqual(d.deductions.map((x) => [x.weight, x.side, x.points]), [[113, 'ours', 1]]);
    });

    test('deductions add up on each side, and a score can go below zero', () => {
        const d = deriveLiveSheet(
            deducted([
                { side: SIDE_THEIRS, points: 1 },
                { side: SIDE_THEIRS, points: 2 },
                { side: SIDE_OURS, points: 1 },
            ]),
        );
        assert.deepStrictEqual([d.ourScore, d.opponentScore], [11, -3]);
    });

    test('a deduction on a bout that is not decided still counts', () => {
        const s = deducted([]);
        s.bouts.push({ weight: 120, status: 'In Progress', deductions: [{ side: SIDE_OURS, points: 1 }] });
        const d = deriveLiveSheet(s);
        assert.deepStrictEqual([d.ourScore, d.opponentScore], [11, 0]);
    });

    test('a deduction that levels the score brings in the tiebreaker', () => {
        // 12-0 on bouts, less 12 of ours: level at 0-0.
        const open = deriveLiveSheet(deducted([{ side: SIDE_OURS, points: 10 }, { side: SIDE_OURS, points: 2 }]));
        assert.deepStrictEqual([open.netOurScore, open.netOpponentScore, open.tiebreakWinner], [0, 0, null]);

        const won = deriveLiveSheet(deducted([{ side: SIDE_OURS, points: 10 }, { side: SIDE_OURS, points: 2 }], 'ours'));
        assert.deepStrictEqual([won.ourScore, won.opponentScore, won.tiebreakWinner], [1, 0, 'ours']);
    });

    test('a bout tie that a deduction breaks gets no tiebreaker point', () => {
        const s: LiveSheet = { ...tied('theirs') };
        s.bouts = [{ ...s.bouts[0], deductions: [{ side: SIDE_OURS, points: 1 }] }, s.bouts[1]];
        const d = deriveLiveSheet(s);
        assert.deepStrictEqual([d.ourScore, d.opponentScore, d.tiebreakWinner], [5, 6, null]);
    });

    test('bad deductions are refused', () => {
        assert.deepStrictEqual(deductionProblems({ weight: 106 }), []);
        assert.deepStrictEqual(deductionProblems({ weight: 106, deductions: [{ side: 'ours', points: 1 }] }), []);
        assert.strictEqual(deductionProblems({ weight: 106, deductions: [{ side: 'both', points: 1 }] }).length, 1);
        assert.strictEqual(deductionProblems({ weight: 106, deductions: [{ side: 'ours', points: 0 }] }).length, 1);
        assert.strictEqual(deductionProblems({ weight: 106, deductions: [{ side: 'ours', points: 1.5 }] }).length, 1);
        assert.strictEqual(deductionProblems({ weight: 106, deductions: [{ side: 'ours', points: 11 }] }).length, 1);
        assert.strictEqual(deductionProblems({ weight: 106, deductions: 'one' as any }).length, 1);
    });

    await asyncTest('the team match is recorded with the deduction taken off', async () => {
        const s = deducted([{ side: SIDE_OURS, points: 1 }]);
        const conn = fakeConnection([ROSTER]);
        await commitDual(conn as any, s, deriveLiveSheet(s));
        const insert = conn.statements.find((st) => /INSERT INTO wrestling_teammatch/.test(st.sql))!;
        assert.deepStrictEqual(insert.params.slice(2), [11, 0, 'Win']);
        // Each bout keeps its own six team points.
        const bouts = conn.statements.filter((st) => /INSERT INTO wrestling_regularseason/.test(st.sql));
        assert.deepStrictEqual(bouts.map((st) => st.params[28]), [6, 6]);
    });

    describe('correcting a recorded dual');

    const LOCKED = { match: /FOR UPDATE/, rows: [{ team_match_id: 168 }] };
    const ON_RECORD = {
        match: /SELECT match_id, weight_class FROM wrestling_match/,
        rows: [
            { match_id: 501, weight_class: 100 },
            { match_id: 502, weight_class: 105 },
        ],
    };
    // The Dundalk girls dual: 6-6 on bouts, lost on the tiebreaker.
    const dundalk = (): LiveSheet => ({ ...tied('theirs'), matchDate: '2026-12-12' });

    await asyncTest('the team match and its bouts keep their ids', async () => {
        const s = dundalk();
        const conn = fakeConnection([LOCKED, ON_RECORD, ROSTER]);
        const result = await updateDual(conn as any, 168, s, deriveLiveSheet(s));

        const team = conn.statements.find((st) => /UPDATE wrestling_teammatch/.test(st.sql))!;
        assert.deepStrictEqual(team.params, ['Dundalk (Girls)', '2026-12-12', 6, 7, 'Loss', 168]);
        const match = conn.statements.find((st) => /UPDATE wrestling_match/.test(st.sql))!;
        assert.strictEqual(match.params[match.params.length - 1], 501);
        assert.ok(!conn.statements.some((st) => /INSERT INTO wrestling_(match|teammatch)\b/.test(st.sql)));
        // 105 was our forfeit: nothing of ours to keep, so its old row goes.
        assert.deepStrictEqual([result.matchIds, result.removedMatchIds], [[501], [502]]);
    });

    await asyncTest('the duplicate check leaves the dual itself out', async () => {
        const s = dundalk();
        const conn = fakeConnection([LOCKED, ON_RECORD, ROSTER]);
        await updateDual(conn as any, 168, s, deriveLiveSheet(s));
        const check = conn.statements.find((st) => /LOWER\(opponent_school\)/.test(st.sql))!;
        assert.deepStrictEqual(check.params, ['Dundalk (Girls)', '2026-12-12', 168]);
    });

    await asyncTest('a weight newly worth recording is added under the same team match', async () => {
        const s = dundalk();
        s.bouts = [...s.bouts, { weight: 110, wrestlerId: 7, wrestler: 'J. Smith', forfeit: SIDE_THEIRS, status: BOUT_FINAL }];
        const conn = fakeConnection([LOCKED, ON_RECORD, ROSTER]);
        await updateDual(conn as any, 168, s, deriveLiveSheet(s));
        const added = conn.statements.find((st) => /INSERT INTO wrestling_match/.test(st.sql))!;
        assert.strictEqual(added.params[3], 168);
        assert.strictEqual(added.params[6], 110);
    });

    await asyncTest('a dual that is no longer on record is refused', async () => {
        const s = dundalk();
        await assert.rejects(
            () => updateDual(fakeConnection([ROSTER]) as any, 168, s, deriveLiveSheet(s)),
            (err: unknown) => err instanceof IngestError && err.status === 404,
        );
    });

    finish();
}

main();
