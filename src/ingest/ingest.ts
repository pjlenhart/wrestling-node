/**
 * Writing a scored dual into the match tables.
 *
 * One dual becomes one `wrestling_teammatch` row, plus a `wrestling_match` and
 * a matching `wrestling_regularseason` row for every bout worth recording. It
 * all happens in a single transaction: a dual that landed a team match and half
 * its bouts would be harder to notice, and harder to undo, than one that failed
 * outright.
 *
 * Nothing here derives anything. The numbers come from the scoring engine, and
 * this module's only job is to put them somewhere.
 */

import { PoolConnection } from 'mysql2/promise';
import { ResultSetHeader, RowDataPacket } from 'mysql2';
import { DerivedBout, totalPoints } from '../scoring/scoring';
import { LiveDualResult, LiveSheet } from '../scoring/liveBout';
import { untag } from '../scoring/dualKind';

export class IngestError extends Error {
    readonly status: number;
    /** A short tag a client can act on, when the message alone is not enough. */
    readonly code: string | null;
    /** Whatever the client needs to act on the code. */
    readonly details: Record<string, unknown> | null;

    constructor(
        message: string,
        status = 422,
        code: string | null = null,
        details: Record<string, unknown> | null = null,
    ) {
        super(message);
        this.status = status;
        this.code = code;
        this.details = details;
    }
}

/** The fields an IngestError adds to an error response, when it has them. */
export function ingestErrorFields(err: unknown): Record<string, unknown> {
    if (!(err instanceof IngestError) || !err.code) return {};
    return { code: err.code, ...(err.details ? { details: err.details } : {}) };
}

export interface CommitResult {
    teamMatchId: number;
    matchIds: number[];
    ourScore: number;
    opponentScore: number;
    recorded: number;
    skipped: number;
}

/** Fall times are not tracked, and the column will not take a null. */
const NO_MATCH_TIME = '00:00:00';

/**
 * Resolve the opponent school, creating it only when it is genuinely new.
 *
 * The id from the picklist is trusted when present. A typed name is matched
 * case-insensitively before anything is inserted, so a school does not end up
 * in the directory twice under different capitalisation.
 */
export async function resolveSchool(
    conn: PoolConnection,
    sheet: Pick<LiveSheet, 'opponentSchool' | 'opponentSchoolId'>,
): Promise<number | null> {
    if (sheet.opponentSchoolId) {
        const [rows] = await conn.query<RowDataPacket[]>(
            'SELECT school_id FROM wrestling_school WHERE school_id = ?',
            [sheet.opponentSchoolId],
        );
        if (rows.length) return rows[0].school_id;
    }

    const name = String(sheet.opponentSchool || '').trim();
    if (!name) return null;

    const [rows] = await conn.query<RowDataPacket[]>(
        'SELECT school_id FROM wrestling_school WHERE LOWER(school_name) = LOWER(?) LIMIT 1',
        [name],
    );
    if (rows.length) return rows[0].school_id;

    const [result] = await conn.query<ResultSetHeader>(
        'INSERT INTO wrestling_school (school_name, city, state) VALUES (?, ?, ?)',
        [name, '', ''],
    );
    return result.insertId;
}

/**
 * Resolve one of our wrestlers to a roster id.
 *
 * The id bound by the picklist is preferred. A bare name is matched against the
 * roster, and a name that matches nothing is refused rather than inserted --
 * inventing a wrestler to make an import succeed is how a roster fills up with
 * misspellings.
 */
export async function resolveWrestler(
    conn: PoolConnection,
    bout: Pick<DerivedBout, 'weight' | 'wrestler' | 'wrestlerId'>,
): Promise<number> {
    if (bout.wrestlerId) {
        const [rows] = await conn.query<RowDataPacket[]>(
            'SELECT wrestler_id FROM wrestling_wrestler WHERE wrestler_id = ?',
            [bout.wrestlerId],
        );
        if (rows.length) return rows[0].wrestler_id;
    }

    const name = String(bout.wrestler || '').trim();
    if (!name) {
        throw new IngestError(`${bout.weight}: no wrestler to record this bout against`);
    }

    const [rows] = await conn.query<RowDataPacket[]>(
        'SELECT wrestler_id FROM wrestling_wrestler WHERE LOWER(wrestler_name) = LOWER(?) LIMIT 1',
        [name],
    );
    if (rows.length) return rows[0].wrestler_id;

    throw new IngestError(
        `${bout.weight}: '${name}' is not on the roster. Add them first, or pick an existing wrestler.`,
    );
}

/**
 * Refuse a dual that is already recorded.
 *
 * Team matches are keyed in practice by who and when, so a second submission of
 * the same dual would silently double every wrestler's record. Better to stop
 * and let a human decide than to write it twice.
 *
 * 'Who' is the name with its tag: a girls' or JV dual is recorded as
 * 'Carver (Girls)' or 'Carver (JV)', so it is not the boys' varsity dual
 * against 'Carver' the same day. See dualKind.ts.
 */
async function assertNotAlreadyRecorded(
    conn: PoolConnection,
    sheet: LiveSheet,
    exceptTeamMatchId: number | null = null,
): Promise<void> {
    const [rows] = await conn.query<RowDataPacket[]>(
        `SELECT team_match_id FROM wrestling_teammatch
         WHERE LOWER(opponent_school) = LOWER(?) AND match_date = ? AND team_match_id <> ?`,
        [sheet.opponentSchool, sheet.matchDate, exceptTeamMatchId ?? 0],
    );
    if (rows.length) {
        throw new IngestError(
            `a dual against ${sheet.opponentSchool} on ${sheet.matchDate} is already recorded ` +
                `(team match ${rows[0].team_match_id}). Delete it first if you meant to replace it.`,
            409,
        );
    }
}

/** The team match's own columns and their values. */
function teamMatchColumns(sheet: LiveSheet, derived: LiveDualResult): [string, unknown][] {
    return [
        ['opponent_school', sheet.opponentSchool],
        ['match_date', sheet.matchDate],
        ['team_score', derived.ourScore],
        ['opponent_score', derived.opponentScore],
        ['team_result', derived.ourScore >= derived.opponentScore ? 'Win' : 'Loss'],
    ];
}

async function insertTeamMatch(
    conn: PoolConnection,
    sheet: LiveSheet,
    derived: LiveDualResult,
): Promise<number> {
    const columns = teamMatchColumns(sheet, derived);
    const [result] = await conn.query<ResultSetHeader>(
        `INSERT INTO wrestling_teammatch (${columns.map(([c]) => c).join(', ')})
         VALUES (${columns.map(() => '?').join(', ')})`,
        columns.map(([, v]) => v),
    );
    return result.insertId;
}

/** One bout's `wrestling_match` columns, apart from its ids. */
function matchColumns(
    bout: DerivedBout,
    sheet: LiveSheet,
    schoolId: number | null,
    wrestlerId: number,
): [string, unknown][] {
    return [
        ['opponent_name', bout.opponent || ''],
        ['match_date', sheet.matchDate],
        ['match_result', bout.result],
        ['school_id', schoolId],
        ['wrestler_id', wrestlerId],
        ['weight_class', bout.weight],
    ];
}

/** One bout's `wrestling_regularseason` columns, apart from its ids. */
function breakdownColumns(bout: DerivedBout): [string, unknown][] {
    const { ours, theirs } = bout;
    return [
        ['takedowns_for', ours.takedowns],
        ['takedowns_against', theirs.takedowns],
        ['reversals_for', ours.reversals],
        ['reversals_against', theirs.reversals],
        ['escapes_for', ours.escapes],
        ['escapes_against', theirs.escapes],
        ['nearfall_for', ours.nearfall],
        ['nearfall_against', theirs.nearfall],
        ['takedown_points_for', ours.takedownPoints],
        ['takedown_points_against', theirs.takedownPoints],
        ['reversal_points_for', ours.reversalPoints],
        ['reversal_points_against', theirs.reversalPoints],
        ['escape_points_for', ours.escapePoints],
        ['escape_points_against', theirs.escapePoints],
        ['nearfall_points_for', ours.nearfallPoints],
        ['nearfall_points_against', theirs.nearfallPoints],
        ['penalties_for', ours.penalties],
        ['penalty_points_for', ours.penaltyPoints],
        ['penalties_against', theirs.penalties],
        ['penalty_points_against', theirs.penaltyPoints],
        ['total_points_for', totalPoints(ours)],
        ['total_points_against', totalPoints(theirs)],
        ['point_margin', bout.pointMargin],
        ['method_of_result', bout.method],
        ['period', bout.period],
        ['match_time', NO_MATCH_TIME],
        ['team_points_earned', bout.teamPointsFor],
    ];
}

async function insertInto(conn: PoolConnection, table: string, columns: [string, unknown][]) {
    const [result] = await conn.query<ResultSetHeader>(
        `INSERT INTO ${table} (${columns.map(([c]) => c).join(', ')})
         VALUES (${columns.map(() => '?').join(', ')})`,
        columns.map(([, v]) => v),
    );
    return result;
}

/** UPDATE one table's row by its key; returns how many rows it touched. */
async function updateWhere(
    conn: PoolConnection,
    table: string,
    columns: [string, unknown][],
    key: string,
    id: number,
): Promise<number> {
    const [result] = await conn.query<ResultSetHeader>(
        `UPDATE ${table} SET ${columns.map(([c]) => `${c} = ?`).join(', ')} WHERE ${key} = ?`,
        [...columns.map(([, v]) => v), id],
    );
    return result.affectedRows;
}

async function insertBout(
    conn: PoolConnection,
    bout: DerivedBout,
    sheet: LiveSheet,
    teamMatchId: number,
    schoolId: number | null,
): Promise<number> {
    const wrestlerId = await resolveWrestler(conn, bout);

    // team_match_id goes in where it always has, after the result.
    const columns = matchColumns(bout, sheet, schoolId, wrestlerId);
    columns.splice(3, 0, ['team_match_id', teamMatchId]);
    const matchResult = await insertInto(conn, 'wrestling_match', columns);
    const matchId = matchResult.insertId;

    await insertInto(conn, 'wrestling_regularseason', [
        ['match_id', matchId],
        ['team_match_id', teamMatchId],
        ...breakdownColumns(bout),
    ]);

    return matchId;
}

/**
 * Rewrite one bout already on record, keeping its match id.
 *
 * The id is what the site's video links and the scoresheet links hang off, so
 * an edit changes the row rather than replacing it.
 */
async function updateBout(
    conn: PoolConnection,
    matchId: number,
    bout: DerivedBout,
    sheet: LiveSheet,
    teamMatchId: number,
    schoolId: number | null,
): Promise<void> {
    const wrestlerId = await resolveWrestler(conn, bout);

    await updateWhere(conn, 'wrestling_match', matchColumns(bout, sheet, schoolId, wrestlerId), 'match_id', matchId);

    const touched = await updateWhere(conn, 'wrestling_regularseason', breakdownColumns(bout), 'match_id', matchId);
    if (!touched) {
        await insertInto(conn, 'wrestling_regularseason', [
            ['match_id', matchId],
            ['team_match_id', teamMatchId],
            ...breakdownColumns(bout),
        ]);
    }
}

/** Take a bout off the record: its breakdown first, then the match. */
export async function deleteMatch(conn: PoolConnection, matchId: number, breakdownTable: string): Promise<void> {
    await conn.query(`DELETE FROM ${breakdownTable} WHERE match_id = ?`, [matchId]);
    await conn.query('DELETE FROM wrestling_match WHERE match_id = ?', [matchId]);
}

/**
 * Write a derived dual into the match tables.
 *
 * Must be called inside a transaction. The caller decides what happens on
 * failure; this only throws.
 */
export async function commitDual(
    conn: PoolConnection,
    sheet: LiveSheet,
    derived: LiveDualResult,
): Promise<CommitResult> {
    if (derived.errors.length) {
        throw new IngestError(`this sheet does not add up: ${derived.errors.join('; ')}`);
    }
    if (!derived.insertable.length) {
        throw new IngestError('there is nothing to record: no bout on this sheet was scored');
    }

    await assertNotAlreadyRecorded(conn, sheet);

    // The school is plain 'Carver'; the tag belongs to the dual.
    const schoolId = await resolveSchool(conn, { ...sheet, opponentSchool: untag(sheet.opponentSchool).school });
    const teamMatchId = await insertTeamMatch(conn, sheet, derived);

    const matchIds: number[] = [];
    for (const bout of derived.insertable) {
        matchIds.push(await insertBout(conn, bout, sheet, teamMatchId, schoolId));
    }

    return {
        teamMatchId,
        matchIds,
        ourScore: derived.ourScore,
        opponentScore: derived.opponentScore,
        recorded: matchIds.length,
        skipped: derived.bouts.length - matchIds.length,
    };
}

export interface UpdateResult extends CommitResult {
    /** Bouts taken off the record: a weight that is now our forfeit, say. */
    removedMatchIds: number[];
}

/**
 * Rewrite a dual that is already recorded, from its corrected sheet.
 *
 * The team match and every bout keep their ids: rows are updated in place,
 * matched by weight, since a dual has one bout per weight. A weight that is
 * newly worth recording is added, and one that no longer is (we forfeited it
 * after all) is removed. Must be called inside a transaction, so a failure
 * anywhere leaves the record exactly as it was.
 */
export async function updateDual(
    conn: PoolConnection,
    teamMatchId: number,
    sheet: LiveSheet,
    derived: LiveDualResult,
): Promise<UpdateResult> {
    if (derived.errors.length) {
        throw new IngestError(`this sheet does not add up: ${derived.errors.join('; ')}`);
    }
    if (!derived.insertable.length) {
        throw new IngestError('there is nothing to record: no bout on this sheet was scored');
    }

    const [found] = await conn.query<RowDataPacket[]>(
        'SELECT team_match_id FROM wrestling_teammatch WHERE team_match_id = ? FOR UPDATE',
        [teamMatchId],
    );
    if (!found.length) {
        throw new IngestError(`team match ${teamMatchId} is no longer on record, so there is nothing to update`, 404);
    }

    await assertNotAlreadyRecorded(conn, sheet, teamMatchId);

    const schoolId = await resolveSchool(conn, { ...sheet, opponentSchool: untag(sheet.opponentSchool).school });
    await updateWhere(conn, 'wrestling_teammatch', teamMatchColumns(sheet, derived), 'team_match_id', teamMatchId);

    const [rows] = await conn.query<RowDataPacket[]>(
        'SELECT match_id, weight_class FROM wrestling_match WHERE team_match_id = ? ORDER BY match_id',
        [teamMatchId],
    );
    const onRecord = new Map<number, number[]>();
    for (const row of rows) {
        const weight = Number(row.weight_class);
        onRecord.set(weight, [...(onRecord.get(weight) || []), Number(row.match_id)]);
    }

    const matchIds: number[] = [];
    for (const bout of derived.insertable) {
        const existing = onRecord.get(bout.weight)?.shift();
        if (existing) {
            await updateBout(conn, existing, bout, sheet, teamMatchId, schoolId);
            matchIds.push(existing);
        } else {
            matchIds.push(await insertBout(conn, bout, sheet, teamMatchId, schoolId));
        }
    }

    const removedMatchIds = Array.from(onRecord.values()).flat();
    for (const matchId of removedMatchIds) await deleteMatch(conn, matchId, 'wrestling_regularseason');

    return {
        teamMatchId,
        matchIds,
        removedMatchIds,
        ourScore: derived.ourScore,
        opponentScore: derived.opponentScore,
        recorded: matchIds.length,
        skipped: derived.bouts.length - matchIds.length,
    };
}
