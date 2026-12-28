import type { Side } from "@/lib/supabase/types";

export const REGULAR_SEASON_GAMES_PER_TEAM = 17;
export const TOTAL_REGULAR_SEASON_GAMES = 272;
export const MAX_BONUS_POINTS = 3;
export const POINTS_PER_DIVISION_PICK = 1;

export interface PickScore {
  resolved: boolean;
  correct: boolean | null;
  marginWins: number;
  bonusPoints: number;
  points: number;
}

/**
 * Scores a single draft pick. Mirrors the draft_pick_scores SQL view —
 * keep the two in sync if this formula changes.
 *
 * A pick resolves as soon as its outcome is mathematically locked in, not
 * just once the season is fully played out: "clinched" (per
 * neededRemainingRecord) means it's already guaranteed correct no matter
 * how the remaining games go, and "eliminated" means the reverse.
 *
 * Once correct, the bonus is one whole point per win beyond what was
 * required — e.g. an over on a 10.5 line needs 11 wins just to hit, and
 * each win past that (12, 13, ...) is worth another bonus point, capped
 * at MAX_BONUS_POINTS. (Lines are always a half-integer, so flooring the
 * raw margin down to a whole win is exactly "wins past the threshold.")
 *
 * This is computed from the current win total even if the season isn't
 * over yet — it's a live "so far" figure, not a final one. For a clinched
 * over it can only grow from here (wins never decrease), but for a
 * clinched under it can still shrink if the team wins more games while
 * staying under the line, so this number is allowed to move in either
 * direction until gamesPlayed hits 17.
 */
export function scorePick(
  wins: number,
  gamesPlayed: number,
  winTotalLine: number,
  side: Side,
): PickScore {
  const fullySeasonOver = gamesPlayed >= REGULAR_SEASON_GAMES_PER_TEAM;

  const correct = fullySeasonOver
    ? side === "over"
      ? wins > winTotalLine
      : wins < winTotalLine
    : (() => {
        const needed = neededRemainingRecord(wins, gamesPlayed, winTotalLine, side);
        if (needed.status === "clinched") return true;
        if (needed.status === "eliminated") return false;
        return null;
      })();

  if (correct === null) {
    return { resolved: false, correct: null, marginWins: 0, bonusPoints: 0, points: 0 };
  }
  if (!correct) {
    return { resolved: true, correct: false, marginWins: 0, bonusPoints: 0, points: 0 };
  }

  const marginWins = Math.floor(Math.abs(wins - winTotalLine));
  const bonusPoints = Math.min(marginWins, MAX_BONUS_POINTS);
  return { resolved: true, correct: true, marginWins, bonusPoints, points: 1 + bonusPoints };
}

/**
 * Projects a team's final win total from its current pace, for display
 * only (e.g. the standings page's "on pace" indicator) — never used for
 * actual scoring, which always waits for the real final record.
 */
export function projectedWins(wins: number, gamesPlayed: number): number | null {
  if (gamesPlayed <= 0) return null;
  return (wins / gamesPlayed) * REGULAR_SEASON_GAMES_PER_TEAM;
}

/**
 * The win count a pick needs to hit for its side to be correct — the
 * minimum win total for an over, the maximum for an under. Mirrors the
 * strict inequality in scorePick/draft_pick_scores (a team landing
 * exactly on the line is a loss either way, so there's no "or push").
 */
export function neededWinsToHit(winTotalLine: number, side: Side): number {
  return side === "over" ? Math.floor(winTotalLine) + 1 : Math.ceil(winTotalLine) - 1;
}

export type NeededRecord =
  | { status: "clinched" }
  | { status: "eliminated" }
  | { status: "live"; wins: number; losses: number };

/**
 * The record a pick's team needs over its remaining games for the pick
 * to end up correct — e.g. "needs 5-4 or better over its last 9" for an
 * over. "clinched" means the pick is already guaranteed correct no
 * matter how the rest of the season goes; "eliminated" means it can no
 * longer be correct no matter how the rest of the season goes.
 */
export function neededRemainingRecord(
  wins: number,
  gamesPlayed: number,
  winTotalLine: number,
  side: Side,
): NeededRecord {
  const remaining = REGULAR_SEASON_GAMES_PER_TEAM - gamesPlayed;
  const target = neededWinsToHit(winTotalLine, side);

  if (side === "over") {
    const winsNeeded = target - wins;
    if (winsNeeded <= 0) return { status: "clinched" };
    if (winsNeeded > remaining) return { status: "eliminated" };
    return { status: "live", wins: winsNeeded, losses: remaining - winsNeeded };
  }

  const winsAllowed = target - wins;
  if (winsAllowed < 0) return { status: "eliminated" };
  if (winsAllowed >= remaining) return { status: "clinched" };
  return { status: "live", wins: winsAllowed, losses: remaining - winsAllowed };
}

/**
 * Projects the league-wide total-points pace across all 272 regular-
 * season games, for display only (the leaderboard's "on pace" figure) —
 * relevant to the tiebreaker, which guesses this same final total.
 */
export function projectedLeaguePoints(totalPoints: number, gamesFinal: number): number | null {
  if (gamesFinal <= 0) return null;
  return (totalPoints / gamesFinal) * TOTAL_REGULAR_SEASON_GAMES;
}
