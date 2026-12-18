/**
 * Writing a tournament bout into the match tables.
 *
 * One bout becomes one `wrestling_match` row under the individual team match,
 * plus the `wrestling_postseason` row beside it. Both land in one transaction,
 * for the same reason a dual does: a match with no postseason row would count
 * on a wrestler's record while showing no method, period or tournament.
 *
 * As with duals, nothing here derives anything. The numbers come from
 * `deriveTournamentBout`, and this module only puts them somewhere.
 */

import { PoolConnection } from 'mysql2/promise';
import { ResultSetHeader, RowDataPacket } from 'mysql2';
import {
    INDIVIDUAL_TEAM_MATCH_ID,
    TournamentResult,
    TournamentSheet,
} from '../scoring/tournamentBout';
import { IngestError, deleteMatch, resolveSchool, resolveWrestler } from './ingest';

export interface TournamentCommitResult {
    /** Null when nothing was written, which is what a bout we forfeited writes. */
    matchId: number | null;
    recorded: boolean;
    result: string | null;
    method: string | null;
}

/** The code a client sees when a bout looks like one already on record. */
export const ALREADY_RECORDED = 'already_recorded';

/**
 * Refuse a bout that is already on the wrestler's record.
 *
 * Tournament bouts have no team match of their own to key on, so who, when and
 * against whom is the closest thing to an identity they have. That catches a
 * bout entered once here and once through the admin.
 *
 * It is not a true identity, though: two wrestlers who both lose can meet
 * again the same day for 3rd or 5th place. Only the scorer knows which it is,
 * so the refusal names the bouts already there, and a bout the scorer has
 * confirmed as a rematch goes through.
 */
async function assertBoutNotRecorded(
    conn: PoolConnection,
    wrestlerId: number,
    sheet: TournamentSheet,
    exceptMatchId: number | null = null,
): Promise<void> {
    if (sheet.bout.rematch) return;

    const [rows] = await conn.query<RowDataPacket[]>(
        `SELECT match_id FROM wrestling_match
         WHERE team_match_id = ? AND wrestler_id = ? AND match_date = ?
           AND LOWER(opponent_name) = LOWER(?) AND match_id <> ?`,
        [INDIVIDUAL_TEAM_MATCH_ID, wrestlerId, sheet.matchDate, sheet.bout.opponent, exceptMatchId ?? 0],
    );
    if (rows.length) {
        const matchIds = rows.map((row) => Number(row.match_id));
        throw new IngestError(
            `${sheet.bout.wrestler} against ${sheet.bout.opponent} on ${sheet.matchDate} is already ` +
                `recorded (match ${matchIds.join(', ')}). If they wrestled again for a place, ` +
                `record it as a rematch; if not, delete one of them.`,
            409,
            ALREADY_RECORDED,
            { matchIds },
        );
    }
}

/**
 * The breakdown columns and their values, in one list.
 *
 * The table's CHECK constraint makes the breakdown all or nothing, so a bout
 * without one writes a NULL into every column rather than a zero into any.
 */
function breakdownColumns(derived: TournamentResult): [string, number | null][] {
    const b = derived.breakdown;
    const pick = (value: (side: NonNullable<typeof b>['ours']) => number, side: 'ours' | 'theirs') =>
        b ? value(b[side]) : null;

    return [
        ['takedowns_for', pick((s) => s.takedowns, 'ours')],
        ['takedowns_against', pick((s) => s.takedowns, 'theirs')],
        ['reversals_for', pick((s) => s.reversals, 'ours')],
        ['reversals_against', pick((s) => s.reversals, 'theirs')],
        ['escapes_for', pick((s) => s.escapes, 'ours')],
        ['escapes_against', pick((s) => s.escapes, 'theirs')],
        ['nearfall_for', pick((s) => s.nearfall, 'ours')],
        ['nearfall_against', pick((s) => s.nearfall, 'theirs')],
        ['takedown_points_for', pick((s) => s.takedownPoints, 'ours')],
        ['takedown_points_against', pick((s) => s.takedownPoints, 'theirs')],
        ['reversal_points_for', pick((s) => s.reversalPoints, 'ours')],
        ['reversal_points_against', pick((s) => s.reversalPoints, 'theirs')],
        ['escape_points_for', pick((s) => s.escapePoints, 'ours')],
        ['escape_points_against', pick((s) => s.escapePoints, 'theirs')],
        ['nearfall_points_for', pick((s) => s.nearfallPoints, 'ours')],
        ['nearfall_points_against', pick((s) => s.nearfallPoints, 'theirs')],
        ['penalties_for', pick((s) => s.penalties, 'ours')],
        ['penalties_against', pick((s) => s.penalties, 'theirs')],
        ['penalty_points_for', pick((s) => s.penaltyPoints, 'ours')],
        ['penalty_points_against', pick((s) => s.penaltyPoints, 'theirs')],
    ];
}

/** The bout's `wrestling_match` columns, apart from its ids. */
function matchColumns(
    sheet: TournamentSheet,
    derived: TournamentResult,
    schoolId: number | null,
    wrestlerId: number,
): [string, unknown][] {
    return [
        ['opponent_name', sheet.bout.opponent || ''],
        ['match_date', sheet.matchDate],
        ['match_result', derived.result],
        ['school_id', schoolId],
        ['wrestler_id', wrestlerId],
        ['weight_class', sheet.bout.weight],
    ];
}

/** The bout's `wrestling_postseason` columns, apart from its match id. */
function postseasonColumns(sheet: TournamentSheet, derived: TournamentResult): [string, unknown][] {
    // The columns will not take a NULL, so a bout with no score -- a forfeit,
    // or a pin entered from the bracket without one -- is stored as 0-0.
    return [
        ['tournament', sheet.tournament],
        ['match_time', derived.matchTime],
        ['points_for', derived.pointsFor ?? 0],
        ['points_against', derived.pointsAgainst ?? 0],
        ['method_of_result', derived.method],
        ['period', derived.period],
        ...breakdownColumns(derived),
    ];
}

async function insertPostseason(conn: PoolConnection, matchId: number, columns: [string, unknown][]) {
    const all: [string, unknown][] = [['match_id', matchId], ...columns];
    await conn.query(
        `INSERT INTO wrestling_postseason (${all.map(([c]) => c).join(', ')})
         VALUES (${all.map(() => '?').join(', ')})`,
        all.map(([, v]) => v),
    );
}

/** The checks both recording and re-recording make: the wrestler, duplicates, the school. */
async function resolveForRecord(
    conn: PoolConnection,
    sheet: TournamentSheet,
    exceptMatchId: number | null,
): Promise<{ wrestlerId: number; schoolId: number | null }> {
    const bout = sheet.bout;
    const wrestlerId = await resolveWrestler(conn, {
        weight: bout.weight,
        wrestler: bout.wrestler ?? null,
        wrestlerId: bout.wrestlerId ?? null,
    });

    await assertBoutNotRecorded(conn, wrestlerId, sheet, exceptMatchId);

    const schoolId = await resolveSchool(conn, sheet);
    return { wrestlerId, schoolId };
}

async function insertBout(
    conn: PoolConnection,
    sheet: TournamentSheet,
    derived: TournamentResult,
    wrestlerId: number,
    schoolId: number | null,
): Promise<number> {
    // team_match_id goes in where it always has, after the result.
    const columns = matchColumns(sheet, derived, schoolId, wrestlerId);
    columns.splice(3, 0, ['team_match_id', INDIVIDUAL_TEAM_MATCH_ID]);
    const [matchResult] = await conn.query<ResultSetHeader>(
        `INSERT INTO wrestling_match (${columns.map(([c]) => c).join(', ')})
         VALUES (${columns.map(() => '?').join(', ')})`,
        columns.map(([, v]) => v),
    );
    const matchId = matchResult.insertId;
    await insertPostseason(conn, matchId, postseasonColumns(sheet, derived));
    return matchId;
}

/**
 * Write a derived tournament bout into the match tables.
 *
 * Must be called inside a transaction. The caller decides what happens on
 * failure; this only throws.
 */
export async function commitTournamentBout(
    conn: PoolConnection,
    sheet: TournamentSheet,
    derived: TournamentResult,
): Promise<TournamentCommitResult> {
    if (derived.errors.length) {
        throw new IngestError(`this bout cannot be recorded: ${derived.errors.join('; ')}`);
    }

    // A bout we forfeited is kept on the sheet, but nothing about it belongs
    // on our wrestler's record -- the same rule duals follow.
    if (!derived.record) {
        return { matchId: null, recorded: false, result: null, method: derived.method };
    }

    const { wrestlerId, schoolId } = await resolveForRecord(conn, sheet, null);
    const matchId = await insertBout(conn, sheet, derived, wrestlerId, schoolId);

    return { matchId, recorded: true, result: derived.result, method: derived.method };
}

/**
 * Rewrite a tournament bout that is already recorded, from its corrected sheet.
 *
 * The bout keeps its match id, which the video and scoresheet links hang off.
 * A bout that is now our forfeit comes off the record; one that was our
 * forfeit and now is not goes on. Must be called inside a transaction.
 */
export async function updateTournamentBout(
    conn: PoolConnection,
    matchId: number | null,
    sheet: TournamentSheet,
    derived: TournamentResult,
): Promise<TournamentCommitResult & { removedMatchId: number | null }> {
    if (derived.errors.length) {
        throw new IngestError(`this bout cannot be recorded: ${derived.errors.join('; ')}`);
    }

    let existing: number | null = null;
    if (matchId) {
        const [rows] = await conn.query<RowDataPacket[]>(
            'SELECT match_id FROM wrestling_match WHERE match_id = ? AND team_match_id = ? FOR UPDATE',
            [matchId, INDIVIDUAL_TEAM_MATCH_ID],
        );
        if (rows.length) existing = Number(rows[0].match_id);
    }

    if (!derived.record) {
        if (existing) await deleteMatch(conn, existing, 'wrestling_postseason');
        return { matchId: null, recorded: false, result: null, method: derived.method, removedMatchId: existing };
    }

    const { wrestlerId, schoolId } = await resolveForRecord(conn, sheet, existing);

    if (!existing) {
        const inserted = await insertBout(conn, sheet, derived, wrestlerId, schoolId);
        return { matchId: inserted, recorded: true, result: derived.result, method: derived.method, removedMatchId: null };
    }

    const match = matchColumns(sheet, derived, schoolId, wrestlerId);
    await conn.query(`UPDATE wrestling_match SET ${match.map(([c]) => `${c} = ?`).join(', ')} WHERE match_id = ?`, [
        ...match.map(([, v]) => v),
        existing,
    ]);

    const post = postseasonColumns(sheet, derived);
    const [updated] = await conn.query<ResultSetHeader>(
        `UPDATE wrestling_postseason SET ${post.map(([c]) => `${c} = ?`).join(', ')} WHERE match_id = ?`,
        [...post.map(([, v]) => v), existing],
    );
    if (!updated.affectedRows) await insertPostseason(conn, existing, post);

    return { matchId: existing, recorded: true, result: derived.result, method: derived.method, removedMatchId: null };
}
