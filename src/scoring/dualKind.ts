/**
 * Which dual a sheet is: boys or girls, varsity or JV.
 *
 * Two duals against the same school on the same day are normal -- a boys' and
 * a girls' dual, or varsity and JV -- so these are part of what tells one
 * recorded dual from another, and they are stored on the team match.
 *
 * The stored values are the words the site shows: 'Boys', 'Girls', 'Varsity',
 * 'JV'. Clients may send them in any case.
 */

export const DIVISION_BOYS = 'Boys';
export const DIVISION_GIRLS = 'Girls';
export type Division = typeof DIVISION_BOYS | typeof DIVISION_GIRLS;

export const LEVEL_VARSITY = 'Varsity';
export const LEVEL_JV = 'JV';
export type Level = typeof LEVEL_VARSITY | typeof LEVEL_JV;

/** The girls' ladder. 120 and 190 are on the boys' ladder too. */
const GIRLS_WEIGHTS = [100, 105, 110, 115, 120, 125, 130, 135, 140, 145, 155, 170, 190, 235];
const BOYS_WEIGHTS = [106, 113, 120, 126, 132, 138, 144, 150, 157, 165, 175, 190, 215, 285];
const GIRLS_ONLY_WEIGHTS = GIRLS_WEIGHTS.filter((weight) => !BOYS_WEIGHTS.includes(weight));

/**
 * The division a client sent, or, when it sent none, the one the weights show.
 *
 * Sheets stored before the division was sent have none, and a girls' sheet
 * among them is still plain from its weights. A sheet with no girls-only weight
 * is a boys' sheet, which is what every dual before 2026-2027 was.
 */
export function divisionOf(value: unknown, bouts: { weight: number }[] = []): Division {
    const given = String(value ?? '').trim().toLowerCase();
    if (given === 'girls') return DIVISION_GIRLS;
    if (given === 'boys') return DIVISION_BOYS;
    return bouts.some((bout) => GIRLS_ONLY_WEIGHTS.includes(Number(bout.weight))) ? DIVISION_GIRLS : DIVISION_BOYS;
}

/** JV only when the client says so. Anything else is varsity. */
export function levelOf(value: unknown): Level {
    return String(value ?? '').trim().toLowerCase() === 'jv' ? LEVEL_JV : LEVEL_VARSITY;
}

/** 'Carver (Girls)', 'Carver (Boys JV)': how a dual is named in a message. */
export function dualName(opponent: string, division: Division, level: Level): string {
    return `${opponent} (${division}${level === LEVEL_JV ? ' JV' : ''})`;
}

/** Anything that is not a known value, so a bad request is refused, not guessed at. */
export function dualKindProblems(body: { division?: unknown; level?: unknown }): string[] {
    const problems: string[] = [];
    const division = String(body.division ?? '').trim().toLowerCase();
    if (division && division !== 'boys' && division !== 'girls') {
        problems.push("division must be 'Boys' or 'Girls'");
    }
    const level = String(body.level ?? '').trim().toLowerCase();
    if (level && level !== 'varsity' && level !== 'jv') {
        problems.push("level must be 'Varsity' or 'JV'");
    }
    return problems;
}
