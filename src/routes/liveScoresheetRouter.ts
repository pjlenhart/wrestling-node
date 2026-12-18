/**
 * The scoresheet API.
 *
 * Reading is public; submitting and deleting go through `requireStaff`.
 *
 * Two kinds of sheet share the table. A dual is fourteen bouts against one
 * school. A tournament sheet is a single bout, and is told apart by carrying
 * the individual team match id from the moment it is stored -- which is also
 * simply true, since that is the team match its bout is recorded under.
 *
 * A submitted sheet is stored before anything is written to the match tables,
 * and it is stored whether or not that write succeeds. Somebody scored a whole
 * dual to produce it -- losing it because a wrestler was missing from the
 * roster would be the worst possible outcome.
 *
 * A stored sheet can be corrected afterwards (PUT /:id): a wrong date, a
 * mis-tapped bout, a tiebreaker. A recorded sheet's rows are rewritten in
 * place, keeping their ids, in the same transaction as the sheet itself.
 */

import { Request, Response } from 'express';
import { PoolConnection } from 'mysql2/promise';
import { RowDataPacket, ResultSetHeader } from 'mysql2';
import { pool, withTransaction } from '../database/pool';
import { LiveSheet, TIEBREAK_WINNERS, deductionProblems, deriveLiveSheet } from '../scoring/liveBout';
import { commitDual, IngestError, ingestErrorFields, updateDual } from '../ingest/ingest';
import {
    INDIVIDUAL_TEAM_MATCH_ID,
    TournamentBout,
    TournamentResult,
    TournamentSheet,
    deriveTournamentBout,
} from '../scoring/tournamentBout';
import { commitTournamentBout, updateTournamentBout } from '../ingest/tournamentIngest';
import requireStaff from '../middleware/requireStaff';
import { dualKindProblems, dualOpponentName } from '../scoring/dualKind';

const express = require('express');

const liveScoresheetRouter = express.Router();

const STATUS_SUBMITTED = 'Submitted';
const STATUS_COMMITTED = 'Committed';

/** Reject a body that cannot be scored, with a message worth reading. */
function validate(body: any): string[] {
    const problems: string[] = [];

    if (!body || typeof body !== 'object') {
        return ['no scoresheet was sent'];
    }
    if (!body.matchDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(body.matchDate))) {
        problems.push('matchDate must be a date like 2026-01-08');
    }
    if (!String(body.opponentSchool || '').trim()) {
        problems.push('opponentSchool is required');
    }
    if (!Array.isArray(body.bouts) || body.bouts.length === 0) {
        problems.push('bouts must be a non-empty list');
    } else {
        for (const bout of body.bouts) {
            if (typeof bout.weight !== 'number') {
                problems.push('every bout needs a numeric weight');
                break;
            }
        }
        for (const bout of body.bouts) problems.push(...deductionProblems(bout));
    }
    problems.push(...dualKindProblems(body));
    if (body.tiebreakWinner != null && !TIEBREAK_WINNERS.includes(body.tiebreakWinner)) {
        problems.push(`tiebreakWinner must be one of ${TIEBREAK_WINNERS.join(', ')}`);
    }

    return problems;
}

/**
 * A dual that ends level needs to say who won the tiebreaker: the winner's
 * extra team point is part of the final score, and without it the dual would
 * be recorded as a tie that never happened. Level means after any team point
 * deductions.
 */
function tiebreakProblems(derived: ReturnType<typeof deriveLiveSheet>): string[] {
    const tied = derived.decidedCount > 0 && derived.netOurScore === derived.netOpponentScore;
    const deducted = derived.deductions.length ? ' after deductions' : '';
    return tied && !derived.tiebreakWinner
        ? [
              `the score is tied ${derived.netOurScore}-${derived.netOpponentScore}${deducted}; ` +
                  'say who won the tiebreaker (tiebreakWinner: ours or theirs)',
          ]
        : [];
}

/** One deduction, for the report: 'Towson -1 at 150 (unsportsmanlike, coach)'. */
function describeDeduction(
    deduction: ReturnType<typeof deriveLiveSheet>['deductions'][number],
    opponent: string,
): string {
    const team = deduction.side === 'ours' ? 'Towson' : opponent;
    const reason = String(deduction.reason || '').trim();
    return `${team} -${deduction.points} at ${deduction.weight}${reason ? ` (${reason})` : ''}`;
}

/** A human-readable account of what the engine made of the sheet. */
function buildReport(derived: ReturnType<typeof deriveLiveSheet>, sheet: LiveSheet): string {
    const lines: string[] = [
        `Bouts scored: ${derived.decidedCount} (${derived.skipped} not counted)`,
        `Derived score: ${derived.ourScore}-${derived.opponentScore}`,
    ];
    if (derived.deductions.length) {
        lines.push(`Bouts add up to: ${derived.boutsOurScore}-${derived.boutsOpponentScore}`);
        lines.push(
            `Team point deductions: ${derived.deductions
                .map((d) => describeDeduction(d, sheet.opponentSchool))
                .join('; ')}`,
        );
    }
    if (derived.tiebreakWinner) {
        const winner = derived.tiebreakWinner === 'ours' ? 'us' : sheet.opponentSchool;
        const deducted = derived.deductions.length ? ' after deductions' : '';
        lines.push(
            `Tiebreaker: tied ${derived.netOurScore}-${derived.netOpponentScore}${deducted}; ` +
                `won by ${winner}, +1 team point`,
        );
    }

    if (sheet.officialOurScore !== null && sheet.officialOurScore !== undefined) {
        const official = `${sheet.officialOurScore}-${sheet.officialOpponentScore}`;
        lines.push(`Official book: ${official}`);
        if (
            sheet.officialOurScore !== derived.ourScore ||
            sheet.officialOpponentScore !== derived.opponentScore
        ) {
            lines.push('WARNING: the official score does not match what the bouts add up to.');
        }
    }

    for (const error of derived.errors) lines.push(`ERROR: ${error}`);
    for (const warning of derived.warnings) lines.push(`WARNING: ${warning}`);

    return lines.join('\n');
}

async function storeSheet(
    conn: PoolConnection,
    sheet: LiveSheet,
    derived: ReturnType<typeof deriveLiveSheet>,
    report: string,
    submittedBy: string,
): Promise<number> {
    const [result] = await conn.query<ResultSetHeader>(
        `INSERT INTO wrestling_livescoresheet (
            match_date, opponent_school, school_id, venue, starting_weight, bouts,
            our_score, opponent_score, official_our_score, official_opponent_score,
            status, report, notes, submitted_by, submitted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
        [
            sheet.matchDate,
            sheet.opponentSchool,
            sheet.opponentSchoolId || null,
            sheet.venue === 'Away' ? 'Away' : 'Home',
            sheet.startingWeight || null,
            JSON.stringify(sheet.bouts || []),
            derived.ourScore,
            derived.opponentScore,
            sheet.officialOurScore ?? null,
            sheet.officialOpponentScore ?? null,
            STATUS_SUBMITTED,
            report,
            '',
            submittedBy,
        ],
    );
    return result.insertId;
}

/** Write a corrected dual over its stored sheet. Status and team match are left alone. */
async function storeEditedSheet(
    conn: PoolConnection,
    scoresheetId: number,
    sheet: LiveSheet,
    derived: ReturnType<typeof deriveLiveSheet>,
    report: string,
): Promise<void> {
    await conn.query(
        `UPDATE wrestling_livescoresheet
         SET match_date = ?, opponent_school = ?, school_id = ?, venue = ?, starting_weight = ?, bouts = ?,
             our_score = ?, opponent_score = ?, official_our_score = ?, official_opponent_score = ?, report = ?
         WHERE scoresheet_id = ?`,
        [
            sheet.matchDate,
            sheet.opponentSchool,
            sheet.opponentSchoolId || null,
            sheet.venue === 'Away' ? 'Away' : 'Home',
            sheet.startingWeight || null,
            JSON.stringify(sheet.bouts || []),
            derived.ourScore,
            derived.opponentScore,
            sheet.officialOurScore ?? null,
            sheet.officialOpponentScore ?? null,
            report,
            scoresheetId,
        ],
    );
}

/** The last line of an edited sheet's report says who changed it, and when. */
function withEditNote(report: string, editedBy: string): string {
    const when = new Date().toISOString().slice(0, 16).replace('T', ' ');
    return `${report}\nEdited ${when} UTC${editedBy ? ` by ${editedBy}` : ''}`;
}

/**
 * A submitted dual as the router stores it: the opponent under the dual's
 * tagged name, e.g. 'Carver (Girls)', so the sheet and its team match read
 * the same.
 */
function dualSheetFromBody(body: any): LiveSheet {
    return {
        ...body,
        opponentSchool: dualOpponentName(String(body.opponentSchool).trim(), body.bouts, body.division, body.level),
    };
}

/**
 * Record a stored dual and mark its sheet recorded. Its own transaction, so a
 * refusal leaves the stored sheet as it was.
 */
async function commitStoredDual(
    scoresheetId: number,
    sheet: LiveSheet,
    derived: ReturnType<typeof deriveLiveSheet>,
) {
    return withTransaction(async (conn) => {
        const committed = await commitDual(conn, sheet, derived);
        await conn.query(
            `UPDATE wrestling_livescoresheet
             SET status = ?, team_match_id = ?, committed_at = NOW()
             WHERE scoresheet_id = ?`,
            [STATUS_COMMITTED, committed.teamMatchId, scoresheetId],
        );
        return committed;
    });
}

/**
 * A stored dual, read back for a retried commit.
 *
 * Sheets stored before duals were tagged have the bare school name, so the tag
 * is worked out again: a girls' sheet shows by its weights. A stored JV sheet
 * already carries its tag, which is the only place that is kept.
 */
function rowToSheet(row: RowDataPacket): LiveSheet {
    const bouts = typeof row.bouts === 'string' ? JSON.parse(row.bouts) : row.bouts;
    const sheet: LiveSheet = {
        matchDate:
            row.match_date instanceof Date
                ? row.match_date.toISOString().slice(0, 10)
                : String(row.match_date),
        opponentSchool: dualOpponentName(row.opponent_school, bouts || []),
        opponentSchoolId: row.school_id,
        venue: row.venue,
        startingWeight: row.starting_weight,
        bouts,
        officialOurScore: row.official_our_score,
        officialOpponentScore: row.official_opponent_score,
    };
    // The tiebreaker has no column of its own: it shows as a stored score one
    // point off the tie the bouts add up to. Deductions ride in the bouts, so
    // the score derived here already has them taken off.
    const bare = deriveLiveSheet(sheet);
    if (bare.ourScore === bare.opponentScore && row.our_score !== row.opponent_score) {
        sheet.tiebreakWinner = row.our_score > row.opponent_score ? 'ours' : 'theirs';
    }
    return sheet;
}

/** The same checks as a dual, for a sheet that is one bout. */
function validateTournament(body: any): string[] {
    const problems: string[] = [];

    if (!body || typeof body !== 'object') {
        return ['no scoresheet was sent'];
    }
    if (!body.matchDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(body.matchDate))) {
        problems.push('matchDate must be a date like 2026-01-08');
    }
    if (!String(body.tournament || '').trim()) {
        problems.push('tournament is required');
    }
    if (!body.bout || typeof body.bout !== 'object') {
        problems.push('bout is required');
    } else if (typeof body.bout.weight !== 'number') {
        problems.push('the bout needs a numeric weight');
    }

    return problems;
}

function tournamentReport(derived: TournamentResult): string {
    const lines: string[] = [];

    if (!derived.record) {
        lines.push('We forfeited: nothing is recorded for our wrestler.');
    } else if (derived.result) {
        const score =
            derived.pointsFor !== null && derived.pointsAgainst !== null
                ? ` ${derived.pointsFor}-${derived.pointsAgainst}`
                : '';
        lines.push(`Result: ${derived.result} by ${derived.method}${score} (${derived.period})`);
        lines.push(derived.breakdown ? 'Full scoring breakdown recorded.' : 'Result only, no breakdown.');
    }

    for (const error of derived.errors) lines.push(`ERROR: ${error}`);
    for (const warning of derived.warnings) lines.push(`WARNING: ${warning}`);

    return lines.join('\n');
}

/**
 * The tournament's name rides along inside the bout.
 *
 * The table has no column for it, and the bout is the thing that belongs to
 * the tournament, so that is where it is kept.
 */
function storedTournamentBouts(sheet: TournamentSheet): string {
    return JSON.stringify([{ ...sheet.bout, tournament: sheet.tournament }]);
}

async function storeTournamentSheet(
    conn: PoolConnection,
    sheet: TournamentSheet,
    derived: TournamentResult,
    report: string,
    submittedBy: string,
): Promise<number> {
    const [result] = await conn.query<ResultSetHeader>(
        `INSERT INTO wrestling_livescoresheet (
            match_date, opponent_school, school_id, venue, starting_weight, bouts,
            our_score, opponent_score, official_our_score, official_opponent_score,
            status, report, notes, submitted_by, submitted_at, team_match_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?)`,
        [
            sheet.matchDate,
            sheet.opponentSchool || '',
            sheet.opponentSchoolId || null,
            // Home and away mean nothing for one bout at a tournament, but the
            // column is NOT NULL: an empty string, never NULL, or MySQL refuses
            // the whole sheet.
            '',
            null,
            storedTournamentBouts(sheet),
            // Team score. A single bout has none.
            null,
            null,
            null,
            null,
            STATUS_SUBMITTED,
            report,
            '',
            submittedBy,
            INDIVIDUAL_TEAM_MATCH_ID,
        ],
    );
    return result.insertId;
}

function rowToTournamentSheet(row: RowDataPacket): TournamentSheet {
    const bouts = typeof row.bouts === 'string' ? JSON.parse(row.bouts) : row.bouts;
    const { tournament, ...bout } = (bouts && bouts[0]) || {};
    return {
        tournament: tournament || '',
        matchDate:
            row.match_date instanceof Date
                ? row.match_date.toISOString().slice(0, 10)
                : String(row.match_date),
        opponentSchool: row.opponent_school,
        opponentSchoolId: row.school_id,
        bout: bout as TournamentBout,
    };
}

const isTournamentRow = (row: RowDataPacket) => Number(row.team_match_id) === INDIVIDUAL_TEAM_MATCH_ID;

/**
 * Write a stored tournament sheet's bout and mark the sheet recorded.
 *
 * The match id goes back into the stored bout, since the sheet's own
 * `team_match_id` is the shared placeholder and says nothing about which match
 * this sheet produced.
 */
async function commitStoredTournament(
    conn: PoolConnection,
    scoresheetId: number,
    sheet: TournamentSheet,
    derived: TournamentResult,
) {
    const committed = await commitTournamentBout(conn, sheet, derived);
    const recorded: TournamentSheet = { ...sheet, bout: { ...sheet.bout, matchId: committed.matchId } };

    await conn.query(
        `UPDATE wrestling_livescoresheet
         SET status = ?, committed_at = NOW(), bouts = ?, report = ?
         WHERE scoresheet_id = ?`,
        [STATUS_COMMITTED, storedTournamentBouts(recorded), tournamentReport(derived), scoresheetId],
    );
    return committed;
}

/** List every submitted sheet, newest first. Public. */
liveScoresheetRouter.get('/', async (_req: Request, res: Response) => {
    try {
        const [rows] = await pool.query<RowDataPacket[]>(
            `SELECT scoresheet_id, match_date, opponent_school, venue, our_score, opponent_score,
                    official_our_score, official_opponent_score, status, submitted_by, submitted_at,
                    committed_at, team_match_id, bouts
             FROM wrestling_livescoresheet
             ORDER BY match_date DESC, scoresheet_id DESC`,
        );

        // The bouts are only read to describe a tournament sheet's one bout;
        // a dual's fourteen stay out of the list.
        res.json(
            rows.map(({ bouts, ...row }) => {
                if (!isTournamentRow(row as RowDataPacket)) return { ...row, kind: 'dual' };

                const sheet = rowToTournamentSheet({ ...row, bouts } as RowDataPacket);
                const derived = deriveTournamentBout(sheet);
                return {
                    ...row,
                    kind: 'tournament',
                    tournament: sheet.tournament,
                    weight: sheet.bout.weight,
                    wrestler: sheet.bout.wrestler,
                    opponent: sheet.bout.opponent,
                    match_id: sheet.bout.matchId ?? null,
                    recorded: derived.record,
                    result: derived.result,
                    method: derived.method,
                    period: derived.period,
                    points_for: derived.pointsFor,
                    points_against: derived.pointsAgainst,
                };
            }),
        );
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

/** One sheet, with its bouts, so it can be shown back. Public. */
liveScoresheetRouter.get('/:id', async (req: Request, res: Response) => {
    try {
        const [rows] = await pool.query<RowDataPacket[]>(
            'SELECT * FROM wrestling_livescoresheet WHERE scoresheet_id = ?',
            [req.params.id],
        );
        if (!rows.length) {
            res.status(404).json({ error: 'no such scoresheet' });
            return;
        }

        const row = rows[0];
        res.json({
            ...row,
            kind: isTournamentRow(row) ? 'tournament' : 'dual',
            bouts: typeof row.bouts === 'string' ? JSON.parse(row.bouts) : row.bouts,
        });
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

/**
 * Submit a scored dual.
 *
 * Stores the sheet, then writes the match tables. The two are separate
 * transactions on purpose: if the write is refused, the sheet still exists and
 * can be corrected and committed, rather than the scorer being told to do the
 * whole dual again.
 */
liveScoresheetRouter.post('/', requireStaff, async (req: Request, res: Response) => {
    const problems = validate(req.body);
    if (problems.length) {
        res.status(400).json({ error: 'this scoresheet is not usable', problems });
        return;
    }

    const sheet = dualSheetFromBody(req.body);
    const submittedBy = String((req as any).user?.username || req.body.submittedBy || '');

    let derived;
    try {
        derived = deriveLiveSheet(sheet);
    } catch (err) {
        res.status(422).json({ error: (err as Error).message });
        return;
    }

    const tiebreak = tiebreakProblems(derived);
    if (tiebreak.length) {
        res.status(400).json({ error: 'this scoresheet is not usable', problems: tiebreak });
        return;
    }

    const report = buildReport(derived, sheet);

    let scoresheetId: number;
    try {
        scoresheetId = await withTransaction((conn) =>
            storeSheet(conn, sheet, derived, report, submittedBy),
        );
    } catch (err) {
        res.status(500).json({ error: `the scoresheet could not be saved: ${(err as Error).message}` });
        return;
    }

    try {
        const result = await commitStoredDual(scoresheetId, sheet, derived);
        res.status(201).json({ scoresheetId, status: STATUS_COMMITTED, report, ...result });
    } catch (err) {
        const status = err instanceof IngestError ? err.status : 500;
        res.status(status).json({
            error: (err as Error).message,
            ...ingestErrorFields(err),
            // The sheet is safe even though nothing was recorded.
            scoresheetId,
            status: STATUS_SUBMITTED,
            report,
        });
    }
});

/**
 * Submit a scored tournament bout.
 *
 * The same two steps as a dual, for the same reason: the sheet is stored
 * first, so a bout that cannot be recorded -- a wrestler missing from the
 * roster, say -- is still kept and can be committed once that is fixed.
 */
liveScoresheetRouter.post('/tournament', requireStaff, async (req: Request, res: Response) => {
    const problems = validateTournament(req.body);
    if (problems.length) {
        res.status(400).json({ error: 'this scoresheet is not usable', problems });
        return;
    }

    const sheet: TournamentSheet = {
        tournament: String(req.body.tournament).trim(),
        matchDate: req.body.matchDate,
        opponentSchool: String(req.body.opponentSchool || '').trim(),
        opponentSchoolId: req.body.opponentSchoolId ?? null,
        bout: req.body.bout,
    };
    const submittedBy = String((req as any).user?.username || req.body.submittedBy || '');

    const derived = deriveTournamentBout(sheet);
    const report = tournamentReport(derived);

    let scoresheetId: number;
    try {
        scoresheetId = await withTransaction((conn) =>
            storeTournamentSheet(conn, sheet, derived, report, submittedBy),
        );
    } catch (err) {
        res.status(500).json({ error: `the scoresheet could not be saved: ${(err as Error).message}` });
        return;
    }

    try {
        const result = await withTransaction((conn) =>
            commitStoredTournament(conn, scoresheetId, sheet, derived),
        );
        res.status(201).json({ scoresheetId, status: STATUS_COMMITTED, report, ...result });
    } catch (err) {
        const status = err instanceof IngestError ? err.status : 500;
        res.status(status).json({
            error: (err as Error).message,
            ...ingestErrorFields(err),
            // The sheet is safe even though nothing was recorded.
            scoresheetId,
            status: STATUS_SUBMITTED,
            report,
        });
    }
});

/**
 * Retry the match-table write for a sheet that was stored but not committed.
 *
 * `{ rematch: true }` lets a tournament bout through when its wrestler already
 * has a bout against the same opponent that day: the scorer has said it is a
 * second bout -- for 3rd or 5th place -- and not the same one twice.
 */
liveScoresheetRouter.post('/:id/commit', requireStaff, async (req: Request, res: Response) => {
    try {
        const [rows] = await pool.query<RowDataPacket[]>(
            'SELECT * FROM wrestling_livescoresheet WHERE scoresheet_id = ?',
            [req.params.id],
        );
        if (!rows.length) {
            res.status(404).json({ error: 'no such scoresheet' });
            return;
        }
        if (rows[0].status === STATUS_COMMITTED) {
            res.status(409).json({ error: 'this scoresheet is already recorded' });
            return;
        }

        // A tournament sheet must never reach the dual path: it would be
        // written as a team match of its own.
        if (isTournamentRow(rows[0])) {
            const stored = rowToTournamentSheet(rows[0]);
            // Confirming a rematch is a retry of this commit. The flag is kept
            // on the stored bout, so the sheet says why it was let through.
            const sheet: TournamentSheet =
                req.body?.rematch === true ? { ...stored, bout: { ...stored.bout, rematch: true } } : stored;
            const derived = deriveTournamentBout(sheet);
            const result = await withTransaction((conn) =>
                commitStoredTournament(conn, Number(req.params.id), sheet, derived),
            );
            res.json({ scoresheetId: Number(req.params.id), status: STATUS_COMMITTED, ...result });
            return;
        }

        const sheet = rowToSheet(rows[0]);
        const derived = deriveLiveSheet(sheet);

        const result = await withTransaction(async (conn) => {
            const committed = await commitDual(conn, sheet, derived);
            await conn.query(
                `UPDATE wrestling_livescoresheet
                 SET status = ?, team_match_id = ?, committed_at = NOW(), report = ?, opponent_school = ?
                 WHERE scoresheet_id = ?`,
                [
                    STATUS_COMMITTED,
                    committed.teamMatchId,
                    buildReport(derived, sheet),
                    sheet.opponentSchool,
                    req.params.id,
                ],
            );
            return committed;
        });

        res.json({ scoresheetId: Number(req.params.id), status: STATUS_COMMITTED, ...result });
    } catch (err) {
        const status = err instanceof IngestError ? err.status : 500;
        res.status(status).json({ error: (err as Error).message, ...ingestErrorFields(err) });
    }
});

/**
 * Correct a stored dual.
 *
 * A recorded dual's team match and bouts are rewritten in place, together with
 * the sheet, in one transaction: if the record cannot take the change (a name
 * not on the roster, a clash with another dual), nothing changes at all. A
 * sheet that was never recorded is saved first and then recorded, exactly as a
 * new submission would be.
 */
async function editDual(req: Request, res: Response, row: RowDataPacket, editedBy: string) {
    const scoresheetId = Number(row.scoresheet_id);
    const problems = validate(req.body);
    if (problems.length) {
        res.status(400).json({ error: 'this scoresheet is not usable', problems });
        return;
    }

    const sheet = dualSheetFromBody(req.body);
    let derived;
    try {
        derived = deriveLiveSheet(sheet);
    } catch (err) {
        res.status(422).json({ error: (err as Error).message });
        return;
    }

    const tiebreak = tiebreakProblems(derived);
    if (tiebreak.length) {
        res.status(400).json({ error: 'this scoresheet is not usable', problems: tiebreak });
        return;
    }

    const report = withEditNote(buildReport(derived, sheet), editedBy);

    if (row.status === STATUS_COMMITTED && row.team_match_id) {
        try {
            const result = await withTransaction(async (conn) => {
                const updated = await updateDual(conn, Number(row.team_match_id), sheet, derived);
                await storeEditedSheet(conn, scoresheetId, sheet, derived, report);
                return updated;
            });
            res.json({ scoresheetId, status: STATUS_COMMITTED, saved: true, report, ...result });
        } catch (err) {
            const status = err instanceof IngestError ? err.status : 500;
            res.status(status).json({
                error: (err as Error).message,
                ...ingestErrorFields(err),
                // Nothing changed: not the sheet, not the record.
                scoresheetId,
                status: STATUS_COMMITTED,
                saved: false,
            });
        }
        return;
    }

    try {
        await withTransaction((conn) => storeEditedSheet(conn, scoresheetId, sheet, derived, report));
    } catch (err) {
        res.status(500).json({ error: `the changes could not be saved: ${(err as Error).message}`, saved: false });
        return;
    }

    try {
        const result = await commitStoredDual(scoresheetId, sheet, derived);
        res.json({ scoresheetId, status: STATUS_COMMITTED, saved: true, report, ...result });
    } catch (err) {
        const status = err instanceof IngestError ? err.status : 500;
        res.status(status).json({
            error: (err as Error).message,
            ...ingestErrorFields(err),
            // The corrected sheet is saved; it is only the record that refused it.
            scoresheetId,
            status: STATUS_SUBMITTED,
            saved: true,
            report,
        });
    }
}

/**
 * Correct a stored tournament bout. The same rules as a dual: a recorded bout
 * is rewritten in place, keeping its match id; an unrecorded one is saved and
 * then recorded. The match id always comes from the stored sheet, never from
 * the request.
 */
async function editTournament(req: Request, res: Response, row: RowDataPacket, editedBy: string) {
    const scoresheetId = Number(row.scoresheet_id);
    const problems = validateTournament(req.body);
    if (problems.length) {
        res.status(400).json({ error: 'this scoresheet is not usable', problems });
        return;
    }

    const storedMatchId = rowToTournamentSheet(row).bout?.matchId ?? null;
    const sheet: TournamentSheet = {
        tournament: String(req.body.tournament).trim(),
        matchDate: req.body.matchDate,
        opponentSchool: String(req.body.opponentSchool || '').trim(),
        opponentSchoolId: req.body.opponentSchoolId ?? null,
        bout: { ...req.body.bout, matchId: storedMatchId },
    };
    const derived = deriveTournamentBout(sheet);
    const report = withEditNote(tournamentReport(derived), editedBy);

    const storeEdited = (conn: PoolConnection, stored: TournamentSheet) =>
        conn.query(
            `UPDATE wrestling_livescoresheet
             SET match_date = ?, opponent_school = ?, school_id = ?, bouts = ?, report = ?
             WHERE scoresheet_id = ?`,
            [
                stored.matchDate,
                stored.opponentSchool || '',
                stored.opponentSchoolId || null,
                storedTournamentBouts(stored),
                report,
                scoresheetId,
            ],
        );

    if (row.status === STATUS_COMMITTED) {
        try {
            const result = await withTransaction(async (conn) => {
                const updated = await updateTournamentBout(conn, storedMatchId, sheet, derived);
                await storeEdited(conn, { ...sheet, bout: { ...sheet.bout, matchId: updated.matchId } });
                return updated;
            });
            res.json({ scoresheetId, status: STATUS_COMMITTED, saved: true, report, ...result });
        } catch (err) {
            const status = err instanceof IngestError ? err.status : 500;
            res.status(status).json({
                error: (err as Error).message,
                ...ingestErrorFields(err),
                scoresheetId,
                status: STATUS_COMMITTED,
                saved: false,
            });
        }
        return;
    }

    try {
        await withTransaction((conn) => storeEdited(conn, sheet));
    } catch (err) {
        res.status(500).json({ error: `the changes could not be saved: ${(err as Error).message}`, saved: false });
        return;
    }

    try {
        const result = await withTransaction((conn) => commitStoredTournament(conn, scoresheetId, sheet, derived));
        res.json({ scoresheetId, status: STATUS_COMMITTED, saved: true, report, ...result });
    } catch (err) {
        const status = err instanceof IngestError ? err.status : 500;
        res.status(status).json({
            error: (err as Error).message,
            ...ingestErrorFields(err),
            scoresheetId,
            status: STATUS_SUBMITTED,
            saved: true,
            report,
        });
    }
}

/** Correct a stored sheet, dual or tournament bout. */
liveScoresheetRouter.put('/:id', requireStaff, async (req: Request, res: Response) => {
    let row: RowDataPacket;
    try {
        const [rows] = await pool.query<RowDataPacket[]>(
            'SELECT * FROM wrestling_livescoresheet WHERE scoresheet_id = ?',
            [req.params.id],
        );
        if (!rows.length) {
            res.status(404).json({ error: 'no such scoresheet' });
            return;
        }
        row = rows[0];
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
        return;
    }

    const editedBy = String((req as any).user?.username || '');
    if (isTournamentRow(row)) await editTournament(req, res, row, editedBy);
    else await editDual(req, res, row, editedBy);
});

/** Remove a sheet. Does not touch anything it already wrote. */
liveScoresheetRouter.delete('/:id', requireStaff, async (req: Request, res: Response) => {
    try {
        const [result] = await pool.query<ResultSetHeader>(
            'DELETE FROM wrestling_livescoresheet WHERE scoresheet_id = ?',
            [req.params.id],
        );
        if (!result.affectedRows) {
            res.status(404).json({ error: 'no such scoresheet' });
            return;
        }
        res.status(204).end();
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

export default liveScoresheetRouter;
