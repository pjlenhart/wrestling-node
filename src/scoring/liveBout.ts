/**
 * The live bout shape, as the scoring screen records it.
 *
 * A submitted sheet carries the marks, not the arithmetic: every bout is an
 * append-only list of events, one per tap. The server folds those into period
 * cells itself and derives from there, so nothing a client computed is ever
 * trusted -- it only has to be honest about what was pressed.
 *
 * This mirrors the frontend module of the same name. The two are kept in step
 * by the shared conformance fixtures.
 */

import { BoutInput, PERIOD_ORDER, deriveDual, DualResult, DerivedBout } from './scoring';

export const SIDE_OURS = 'ours';
export const SIDE_THEIRS = 'theirs';
/** Neither team fielded a wrestler: a double forfeit, worth nothing to anyone. */
export const SIDE_BOTH = 'both';

export const BOUT_FINAL = 'Final';

export interface LiveEvent {
    id?: string;
    side: string;
    period: string;
    token: string;
    at?: string;
}

/**
 * Team points taken off a team for misconduct (unsportsmanlike conduct by a
 * coach, say). It is kept on the bout it happened during or after, the way the
 * official book marks it, and comes off that team's score, not the bout's.
 */
export interface TeamDeduction {
    id?: string;
    side: string;
    points: number;
    reason?: string;
}

export interface LiveBout {
    weight: number;
    wrestlerId?: number | null;
    wrestler?: string;
    opponent?: string;
    events?: LiveEvent[];
    status?: string;
    forfeit?: string | null;
    winner?: string | null;
    method?: string | null;
    deductions?: TeamDeduction[];
}

export interface LiveSheet {
    matchDate: string;
    opponentSchool: string;
    opponentSchoolId?: number | null;
    venue?: string;
    startingWeight?: number | null;
    bouts: LiveBout[];
    officialOurScore?: number | null;
    officialOpponentScore?: number | null;
    /**
     * Who won the tiebreaker, when the bouts add up to a tie: 'ours' or
     * 'theirs'. The winner gets one team point. See applyTiebreak.
     */
    tiebreakWinner?: string | null;
    /** 'boys' or 'girls', and 'varsity' or 'jv'. See dualKind.ts. */
    division?: string;
    level?: string;
}

/** Fold the event list into the period cells the engine reads. */
export function eventsToCells(events: LiveEvent[] | undefined): {
    ours: Record<string, string>;
    theirs: Record<string, string>;
} {
    const cells: { ours: Record<string, string>; theirs: Record<string, string> } = {
        ours: {},
        theirs: {},
    };

    for (const event of events || []) {
        const line = event.side === SIDE_OURS ? cells.ours : event.side === SIDE_THEIRS ? cells.theirs : null;
        if (!line) continue;
        if (!PERIOD_ORDER.includes(event.period)) {
            throw new Error(`unknown period column '${event.period}'`);
        }
        line[event.period] = line[event.period] ? `${line[event.period]} ${event.token}` : event.token;
    }

    return cells;
}

/** A bout counts toward the team score once it is final or conceded. */
export function isDecided(bout: LiveBout): boolean {
    return bout.status === BOUT_FINAL || Boolean(bout.forfeit);
}

/**
 * Whether a decided bout can safely be scored.
 *
 * A blank name is not a forfeit. The engine reads an empty line as one, so a
 * bout submitted before the wrestlers were filled in would quietly award six
 * points to the other team -- a wrong answer that looks like a real result.
 * Forfeits are declared or they do not happen.
 */
export function boutReadiness(bout: LiveBout): { ready: boolean; reason: string | null } {
    if (bout.forfeit) return { ready: true, reason: null };
    if (!String(bout.wrestler || '').trim()) {
        return { ready: false, reason: 'our wrestler was never chosen, and no forfeit was marked' };
    }
    if (!String(bout.opponent || '').trim()) {
        return { ready: false, reason: 'the opponent was never named, and no forfeit was marked' };
    }
    return { ready: true, reason: null };
}

/**
 * Translate one live bout into the engine's input shape.
 *
 * The forfeit is passed as a declaration rather than encoded into the names.
 * Writing 'FF' onto the blank line used to mean a bout we conceded, where
 * nobody had recorded an opponent, arrived at the engine as two blank lines and
 * scored nothing for either team.
 */
export function boutToEngineInput(bout: LiveBout): BoutInput {
    const cells = eventsToCells(bout.events);
    return {
        weight: bout.weight,
        forfeitedBy: (bout.forfeit as BoutInput['forfeitedBy']) || null,
        wrestler: bout.wrestler,
        opponent: bout.opponent,
        wrestlerId: bout.wrestlerId ?? null,
        ours: cells.ours,
        theirs: cells.theirs,
        method: bout.method || null,
        winner: bout.winner || null,
    };
}

export interface LiveDualResult extends DualResult {
    byWeight: Record<number, DerivedBout>;
    decidedCount: number;
    skipped: number;
    /** Set when the score tied and the tiebreaker point was given. */
    tiebreakWinner: string | null;
    /** What the bouts alone add up to, before deductions and any tiebreaker point. */
    boutsOurScore: number;
    boutsOpponentScore: number;
    /** Every team point deduction on the sheet, with the weight it was marked at. */
    deductions: (TeamDeduction & { weight: number })[];
    ourDeducted: number;
    opponentDeducted: number;
    /** The bouts less the deductions: the score a tiebreaker is decided on. */
    netOurScore: number;
    netOpponentScore: number;
}

export const DEDUCTION_SIDES = [SIDE_OURS, SIDE_THEIRS];
/** No deduction is anywhere near this; a bigger number is a typo. */
export const MAX_DEDUCTION = 10;

/** Problems with the deductions on one bout, for the router to refuse. */
export function deductionProblems(bout: LiveBout): string[] {
    if (bout.deductions === undefined || bout.deductions === null) return [];
    if (!Array.isArray(bout.deductions)) return [`${bout.weight}: deductions must be a list`];

    const problems: string[] = [];
    for (const deduction of bout.deductions) {
        if (!deduction || !DEDUCTION_SIDES.includes(deduction.side)) {
            problems.push(`${bout.weight}: a team point deduction must be against ours or theirs`);
        } else if (
            !Number.isInteger(deduction.points) ||
            deduction.points < 1 ||
            deduction.points > MAX_DEDUCTION
        ) {
            problems.push(`${bout.weight}: a team point deduction must be 1 to ${MAX_DEDUCTION} points`);
        }
    }
    return problems;
}

/**
 * Every deduction on the sheet, in bout order.
 *
 * A deduction counts whatever became of its bout: a coach penalised during a
 * bout that was then forfeited still cost the team the point.
 */
export function teamDeductions(bouts: LiveBout[]): (TeamDeduction & { weight: number })[] {
    const all: (TeamDeduction & { weight: number })[] = [];
    for (const bout of bouts || []) {
        if (!Array.isArray(bout.deductions)) continue;
        for (const deduction of bout.deductions) {
            if (!deduction || !DEDUCTION_SIDES.includes(deduction.side)) continue;
            const points = Number(deduction.points);
            if (!Number.isInteger(points) || points < 1) continue;
            all.push({ ...deduction, points, weight: bout.weight });
        }
    }
    return all;
}

export const TIEBREAK_WINNERS = [SIDE_OURS, SIDE_THEIRS];

/**
 * The tiebreaker point.
 *
 * A dual that ends level on bouts is settled by tiebreaking criteria, and the
 * team that wins them is awarded one team point: a 30-30 dual lost on criteria
 * is a 30-31 loss. That point comes from no bout, so the bouts can never show
 * it. It is given only when the score really does tie, after any deductions.
 */
export function applyTiebreak(
    ourScore: number,
    opponentScore: number,
    winner: string | null | undefined,
): { ourScore: number; opponentScore: number; tiebreakWinner: string | null } {
    if (ourScore !== opponentScore || !winner || !TIEBREAK_WINNERS.includes(winner)) {
        return { ourScore, opponentScore, tiebreakWinner: null };
    }
    return {
        ourScore: ourScore + (winner === SIDE_OURS ? 1 : 0),
        opponentScore: opponentScore + (winner === SIDE_THEIRS ? 1 : 0),
        tiebreakWinner: winner,
    };
}

/**
 * Derive a submitted sheet.
 *
 * Only decided bouts are handed to the engine -- a bout nobody wrestled has two
 * blank lines, which the engine rightly refuses. A decided bout missing a name
 * is held back and reported rather than scored.
 *
 * The team score is the bouts, less each team's deductions, plus the
 * tiebreaker point when that leaves it level. A team score can go below zero.
 */
export function deriveLiveSheet(sheet: LiveSheet): LiveDualResult {
    const bouts = sheet.bouts || [];
    const decided = bouts.filter(isDecided);

    const scorable: LiveBout[] = [];
    const incomplete: LiveBout[] = [];
    for (const bout of decided) {
        if (boutReadiness(bout).ready) scorable.push(bout);
        else incomplete.push(bout);
    }

    const result = deriveDual(scorable.map(boutToEngineInput), new Date(sheet.matchDate));

    const byWeight: Record<number, DerivedBout> = {};
    for (const bout of result.bouts) byWeight[bout.weight] = bout;

    const deductions = teamDeductions(bouts);
    const deducted = (side: string) =>
        deductions.filter((d) => d.side === side).reduce((sum, d) => sum + d.points, 0);
    const ourDeducted = deducted(SIDE_OURS);
    const opponentDeducted = deducted(SIDE_THEIRS);
    const netOurScore = result.ourScore - ourDeducted;
    const netOpponentScore = result.opponentScore - opponentDeducted;

    return {
        ...result,
        ...applyTiebreak(netOurScore, netOpponentScore, sheet.tiebreakWinner),
        boutsOurScore: result.ourScore,
        boutsOpponentScore: result.opponentScore,
        deductions,
        ourDeducted,
        opponentDeducted,
        netOurScore,
        netOpponentScore,
        errors: [
            ...result.errors,
            ...incomplete.map((bout) => `${bout.weight}: ${boutReadiness(bout).reason}`),
        ],
        byWeight,
        decidedCount: scorable.length,
        skipped: bouts.length - scorable.length,
    };
}
