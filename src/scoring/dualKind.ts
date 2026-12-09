/**
 * Which dual a sheet is: boys or girls, varsity or JV.
 *
 * Two duals against the same school on the same day are normal -- a boys' and
 * a girls' dual, or varsity and JV. The team match keeps no column for this;
 * the opponent's name carries it instead, so the two duals are recorded under
 * two names and nothing else has to know:
 *
 *   boys varsity  Carver
 *   boys JV       Carver (JV)
 *   girls         Carver (Girls)
 *
 * There is no girls' JV: a girls' dual is 'Girls' whatever level is sent.
 *
 * The school itself is still plain 'Carver': the tag belongs to the dual, and
 * is taken off before the school directory is searched.
 */

export const DIVISION_BOYS = 'boys';
export const DIVISION_GIRLS = 'girls';
export type Division = typeof DIVISION_BOYS | typeof DIVISION_GIRLS;

export const LEVEL_VARSITY = 'varsity';
export const LEVEL_JV = 'jv';
export type Level = typeof LEVEL_VARSITY | typeof LEVEL_JV;

/** The girls' ladder. 120 and 190 are on the boys' ladder too. */
const GIRLS_WEIGHTS = [100, 105, 110, 115, 120, 125, 130, 135, 140, 145, 155, 170, 190, 235];
const BOYS_WEIGHTS = [106, 113, 120, 126, 132, 138, 144, 150, 157, 165, 175, 190, 215, 285];
const GIRLS_ONLY_WEIGHTS = GIRLS_WEIGHTS.filter((weight) => !BOYS_WEIGHTS.includes(weight));

const TAG = /^(.*?)\s*\((girls|jv)\)\s*$/i;

/** A name split into the school and whatever its tag says. */
export function untag(name: string): { school: string; division: Division | null; level: Level | null } {
    const match = TAG.exec(String(name || ''));
    if (!match) return { school: String(name || '').trim(), division: null, level: null };
    const tag = match[2].toLowerCase();
    return {
        school: match[1].trim(),
        division: tag === 'girls' ? DIVISION_GIRLS : null,
        level: tag === 'jv' ? LEVEL_JV : null,
    };
}

/** The school's name with the dual's tag, or the bare name for boys varsity. */
export function tagged(school: string, division: Division, level: Level): string {
    if (division === DIVISION_GIRLS) return `${school} (Girls)`;
    return level === LEVEL_JV ? `${school} (JV)` : school;
}

/**
 * The division a client sent, or, when it sent none, the one the weights show.
 *
 * Sheets stored before the division was sent have none, and a girls' sheet
 * among them is still plain from its weights: any girls-only weight means
 * girls.
 */
export function divisionOf(value: unknown, bouts: { weight: number }[] = []): Division {
    const given = String(value ?? '').trim().toLowerCase();
    if (given === DIVISION_GIRLS) return DIVISION_GIRLS;
    if (given === DIVISION_BOYS) return DIVISION_BOYS;
    return bouts.some((bout) => GIRLS_ONLY_WEIGHTS.includes(Number(bout.weight))) ? DIVISION_GIRLS : DIVISION_BOYS;
}

/** JV only when the client says so. Anything else is varsity. */
export function levelOf(value: unknown): Level {
    return String(value ?? '').trim().toLowerCase() === LEVEL_JV ? LEVEL_JV : LEVEL_VARSITY;
}

/**
 * The opponent's name as the dual is recorded under it.
 *
 * What the client says wins; a tag already on the name counts as saying it;
 * failing both, the weights decide boys or girls and the dual is varsity. A
 * name that already carries its tag comes back unchanged, so this is safe to
 * apply to a stored sheet more than once.
 */
export function dualOpponentName(
    opponentSchool: string,
    bouts: { weight: number }[],
    division?: unknown,
    level?: unknown,
): string {
    const { school, division: taggedDivision, level: taggedLevel } = untag(opponentSchool);
    return tagged(school, divisionOf(division || taggedDivision, bouts), levelOf(level || taggedLevel));
}

/** Anything that is not a known value, so a bad request is refused, not guessed at. */
export function dualKindProblems(body: { division?: unknown; level?: unknown }): string[] {
    const problems: string[] = [];
    const division = String(body.division ?? '').trim().toLowerCase();
    if (division && division !== DIVISION_BOYS && division !== DIVISION_GIRLS) {
        problems.push("division must be 'boys' or 'girls'");
    }
    const level = String(body.level ?? '').trim().toLowerCase();
    if (level && level !== LEVEL_VARSITY && level !== LEVEL_JV) {
        problems.push("level must be 'varsity' or 'jv'");
    }
    return problems;
}
