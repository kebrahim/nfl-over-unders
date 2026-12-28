import Anthropic from "@anthropic-ai/sdk";
import { createServiceRoleClient } from "@/lib/supabase/service-role";
import { REGULAR_SEASON_GAMES_PER_TEAM, neededRemainingRecord } from "@/lib/domain/scoring";
import type { Side } from "@/lib/supabase/types";

type PickStanding =
  | { status: "clinched" | "eliminated" | "final" }
  | { status: "live"; winsNeeded: number; remainingGames: number };

/**
 * How settled a pick already is, independent of whether the team's season
 * has literally finished — "live" means this week's result can still
 * swing it, which is the whole point of surfacing it in a recap/preview.
 */
function pickStanding(wins: number, gamesPlayed: number, line: number | null, side: Side): PickStanding {
  if (gamesPlayed >= REGULAR_SEASON_GAMES_PER_TEAM) return { status: "final" };
  if (line == null) return { status: "live", winsNeeded: 0, remainingGames: 0 };
  const needed = neededRemainingRecord(wins, gamesPlayed, line, side);
  if (needed.status === "clinched") return { status: "clinched" };
  if (needed.status === "eliminated") return { status: "eliminated" };
  return { status: "live", winsNeeded: needed.wins, remainingGames: needed.wins + needed.losses };
}

interface PlayerWeekPick {
  team: string;
  side: Side;
  line: number | null;
  record: string;
  standing: PickStanding;
  thisWeeksResult: string | null;
}

interface PlayerWeekSummary {
  player: string;
  picks: PlayerWeekPick[];
}

async function gatherWeekData(week: number): Promise<PlayerWeekSummary[]> {
  const db = createServiceRoleClient();

  const [{ data: picks }, { data: profiles }, { data: teams }, { data: records }, { data: weekGames }] =
    await Promise.all([
      db.from("draft_picks").select("user_id, team_id, side").order("pick_number"),
      db.from("profiles").select("id, display_name"),
      db.from("teams").select("id, name, win_total_line"),
      db.from("team_records").select("team_id, wins, losses, ties, games_played"),
      db
        .from("games")
        .select("home_team_id, away_team_id, home_score, away_score, status")
        .eq("week", week),
    ]);
  if (!picks) return [];

  const profileById = new Map((profiles ?? []).map((p) => [p.id, p]));
  const teamById = new Map((teams ?? []).map((t) => [t.id, t]));
  const recordByTeam = new Map((records ?? []).map((r) => [r.team_id, r]));

  const resultByTeam = new Map<number, string>();
  for (const g of weekGames ?? []) {
    if (g.status !== "final" || g.home_score == null || g.away_score == null) continue;
    const homeTeam = teamById.get(g.home_team_id);
    const awayTeam = teamById.get(g.away_team_id);
    const homeWon = g.home_score > g.away_score;
    resultByTeam.set(
      g.home_team_id,
      `${homeWon ? "W" : "L"} ${g.home_score}-${g.away_score} vs ${awayTeam?.name ?? "opponent"}`,
    );
    resultByTeam.set(
      g.away_team_id,
      `${!homeWon ? "W" : "L"} ${g.away_score}-${g.home_score} @ ${homeTeam?.name ?? "opponent"}`,
    );
  }

  const picksByPlayer = new Map<string, PlayerWeekPick[]>();
  for (const p of picks) {
    const team = teamById.get(p.team_id);
    const profile = profileById.get(p.user_id);
    const record = recordByTeam.get(p.team_id);
    if (!team || !profile || !record) continue;
    const side = p.side as Side;
    const list = picksByPlayer.get(profile.display_name) ?? [];
    list.push({
      team: team.name,
      side,
      line: team.win_total_line,
      record: `${record.wins}-${record.losses}${record.ties ? `-${record.ties}` : ""}`,
      standing: pickStanding(record.wins, record.games_played, team.win_total_line, side),
      thisWeeksResult: resultByTeam.get(p.team_id) ?? null,
    });
    picksByPlayer.set(profile.display_name, list);
  }

  return Array.from(picksByPlayer.entries()).map(([player, playerPicks]) => ({
    player,
    picks: playerPicks,
  }));
}

export type RecapTone = "nice" | "playful" | "snarky" | "brutal" | "random";

// The tones generation actually knows how to write — "random" isn't one
// of them, it's resolved to one of these (picked fresh per message)
// before any prompt gets built.
export type ConcreteRecapTone = Exclude<RecapTone, "random">;

export const RECAP_TONE_KEY = "weekly_recap_tone";
export const DEFAULT_RECAP_TONE: RecapTone = "brutal";

export const RECAP_TONES: { id: RecapTone; label: string; description: string }[] = [
  { id: "nice", label: "Nice", description: "Warm and encouraging, cheers everyone on." },
  { id: "playful", label: "Playful", description: "Light teasing, good-natured banter." },
  { id: "snarky", label: "Snarky", description: "Sarcastic ribbing, still friendly underneath." },
  { id: "brutal", label: "Brutal", description: "Merciless roast, nobody gets off easy." },
  { id: "random", label: "Random", description: "Picks a different one of the above each week." },
];

const CONCRETE_RECAP_TONES: ConcreteRecapTone[] = ["nice", "playful", "snarky", "brutal"];

function pickRandomTone(): ConcreteRecapTone {
  return CONCRETE_RECAP_TONES[Math.floor(Math.random() * CONCRETE_RECAP_TONES.length)];
}

export function toneLabel(tone: ConcreteRecapTone): string {
  return RECAP_TONES.find((t) => t.id === tone)?.label ?? tone;
}

/** Resolves the admin-configured tone to one generation can actually write with, picking fresh when it's "random". */
export function resolveTone(configuredTone: RecapTone): ConcreteRecapTone {
  return configuredTone === "random" ? pickRandomTone() : configuredTone;
}

const RECAP_TONE_INSTRUCTIONS: Record<ConcreteRecapTone, string> = {
  nice: `Write 2-4 warm, encouraging sentences celebrating the week. Call people out by name for good picks and hype them up; if someone had a rough week, be gentle and supportive about it — find a silver lining or just note it kindly without piling on. This is a wholesome group of friends cheering each other on.`,
  playful: `Write 2-4 lighthearted, joking sentences. Call people out by name and have fun with it — a little ribbing for bad picks, a little bragging-rights tease for good ones — but keep it good-natured, like friends who like each other. Nothing mean-spirited; the vibe is banter, not a roast.`,
  snarky: `Write 2-4 sentences with a snarky, sarcastic edge. Call people out by name — tease bad picks pretty hard and undercut good ones with a joke — but stay playful about it overall; this is ribbing between friends, not a genuine attack.`,
  brutal: `Write 2-4 sentences absolutely torching whoever deserves it. Call people out by name and go hard — question their judgment, their football knowledge, their life choices for making the pick. Bad losses and blown-out unders should get mocked without restraint, not gently teased. Even a "good" result should get undercut somehow — a backhanded insult, a reason it doesn't actually matter, whatever. Nobody gets a genuine compliment and nobody gets off easy. Full send: sarcastic, savage, a little cruel — these are close friends who can take it, this isn't customer-facing copy, so do not soften it, hedge it, or add a caring/wholesome coda at the end.`,
};

function buildRecapSystemPrompt(tone: ConcreteRecapTone): string {
  return `You write a short group-text recap for 5 close friends in a season-long NFL prediction pool. Each of them drafted specific NFL teams paired with an over/under on that team's season win total — a pick resolves from that one team's total wins vs. its own line, and is locked in ("clinched" if guaranteed correct, "eliminated" if guaranteed wrong) as soon as that's mathematically certain, not just once the season's literally over.

You'll be given a JSON list of players, each with their drafted picks. Each pick has: team, side, line, current record, a "standing" (status "live" means still undecided — with winsNeeded/remainingGames showing exactly how close it is to being decided; "clinched"/"eliminated" means already locked in; "final" means the season's fully played out), and thisWeeksResult (that team's result this week, or null if it was on bye).

Write ONE line per player — not grouped by matchup — naming the single game from this week that mattered most to THAT PLAYER's own leaderboard standing. A "live" pick is the most newsworthy, especially one with a small winsNeeded relative to remainingGames (i.e. right on the edge); a pick that just flipped to clinched or eliminated this week is also worth calling out, since this week's game is literally what decided it. If a player's only picks this week were already clinched/eliminated before this week, or on bye, don't invent drama — say plainly that nothing was really on the line for them.

${RECAP_TONE_INSTRUCTIONS[tone]}

Format: one bullet point per player (every player gets one, skip only if a player genuinely has nothing playable this week), each starting with "• " on its own line — real line breaks between bullets, not run together in one paragraph. Lead each bullet with the player's name. Keep each bullet to one short sentence. Don't include a title or header line — that's added separately. No hashtags, no markdown besides the bullet character, no emoji beyond an occasional 🏈.`;
}

export async function getRecapTone(): Promise<RecapTone> {
  const db = createServiceRoleClient();
  const { data } = await db
    .from("app_settings")
    .select("value")
    .eq("key", RECAP_TONE_KEY)
    .maybeSingle();
  const value = data?.value;
  return RECAP_TONES.some((t) => t.id === value) ? (value as RecapTone) : DEFAULT_RECAP_TONE;
}

export async function setRecapTone(tone: RecapTone): Promise<void> {
  const db = createServiceRoleClient();
  await db.from("app_settings").upsert({ key: RECAP_TONE_KEY, value: tone }, { onConflict: "key" });
}

/**
 * The latest week with any final game — used by the admin test button,
 * which (unlike the real automated recap) doesn't need the whole week to
 * be complete, just something real to summarize.
 */
export async function findLatestRecapWeek(): Promise<number | null> {
  const db = createServiceRoleClient();
  const { data: games } = await db.from("games").select("week, status");
  if (!games || games.length === 0) return null;

  const weeksWithFinal = games.filter((g) => g.status === "final").map((g) => g.week);
  return weeksWithFinal.length > 0 ? Math.max(...weeksWithFinal) : null;
}

/**
 * Asks Claude to write the weekly recap text from that week's drafted-team
 * results. Returns null (never throws) if data or the API call fails, so
 * the caller can fall back to a simpler templated message.
 */
export async function generateWeeklyRecapMessage(week: number): Promise<string | null> {
  if (!process.env.ANTHROPIC_API_KEY) return null;

  try {
    const summaries = await gatherWeekData(week);
    if (summaries.length === 0) return null;

    const configuredTone = await getRecapTone();
    const tone = resolveTone(configuredTone);
    const client = new Anthropic();
    const response = await client.messages.create({
      model: "claude-opus-5",
      max_tokens: 1024,
      output_config: { effort: "low" },
      system: buildRecapSystemPrompt(tone),
      messages: [
        { role: "user", content: `Week ${week} players and picks:\n${JSON.stringify(summaries, null, 2)}` },
      ],
    });

    if (response.stop_reason === "max_tokens") {
      console.error("generateWeeklyRecapMessage: response truncated at max_tokens");
      return null;
    }

    const textBlock = response.content.find((b): b is Anthropic.TextBlock => b.type === "text");
    const body = textBlock?.text.trim();
    if (!body) return null;
    const header =
      configuredTone === "random" ? `Week ${week} Recap (random tone: ${toneLabel(tone)})` : `Week ${week} Recap`;
    return `${header}\n${body}`;
  } catch (err) {
    console.error("generateWeeklyRecapMessage error:", err);
    return null;
  }
}

interface PlayerUpcomingPick {
  team: string;
  side: Side;
  line: number | null;
  record: string;
  standing: PickStanding;
  thisWeeksMatchup: string | null;
}

interface PlayerUpcomingSummary {
  player: string;
  picks: PlayerUpcomingPick[];
}

/**
 * The earliest week with any not-yet-final game — i.e. the week that's
 * about to be (or currently being) played. Returns null if every synced
 * game is already final (nothing upcoming to preview) or none exist yet.
 */
async function findUpcomingWeek(db: ReturnType<typeof createServiceRoleClient>): Promise<number | null> {
  const { data: games } = await db.from("games").select("week, status");
  if (!games || games.length === 0) return null;

  const upcomingWeeks = games.filter((g) => g.status !== "final").map((g) => g.week);
  return upcomingWeeks.length > 0 ? Math.min(...upcomingWeeks) : null;
}

/**
 * The upcoming week's number and its earliest kickoff time — used to
 * fire the preview text on that week's first game day. Returns null if
 * there's no upcoming week, or its games haven't synced any kickoff
 * times yet.
 */
export async function getUpcomingWeekFirstKickoff(): Promise<{ week: number; firstKickoff: Date } | null> {
  const db = createServiceRoleClient();
  const week = await findUpcomingWeek(db);
  if (week == null) return null;

  const { data: games } = await db.from("games").select("kickoff_utc").eq("week", week);
  if (!games || games.length === 0) return null;

  const kickoffs = games.map((g) => new Date(g.kickoff_utc).getTime());
  return { week, firstKickoff: new Date(Math.min(...kickoffs)) };
}

async function gatherUpcomingWeekData(week: number): Promise<PlayerUpcomingSummary[]> {
  const db = createServiceRoleClient();

  const [{ data: picks }, { data: profiles }, { data: teams }, { data: records }, { data: weekGames }] =
    await Promise.all([
      db.from("draft_picks").select("user_id, team_id, side").order("pick_number"),
      db.from("profiles").select("id, display_name"),
      db.from("teams").select("id, name, win_total_line"),
      db.from("team_records").select("team_id, wins, losses, ties, games_played"),
      db
        .from("games")
        .select("home_team_id, away_team_id")
        .eq("week", week)
        .neq("status", "final"),
    ]);
  if (!picks) return [];

  const profileById = new Map((profiles ?? []).map((p) => [p.id, p]));
  const teamById = new Map((teams ?? []).map((t) => [t.id, t]));
  const recordByTeam = new Map((records ?? []).map((r) => [r.team_id, r]));

  const opponentByTeam = new Map<number, string>();
  for (const g of weekGames ?? []) {
    const homeTeam = teamById.get(g.home_team_id);
    const awayTeam = teamById.get(g.away_team_id);
    opponentByTeam.set(g.home_team_id, `vs ${awayTeam?.name ?? "opponent"}`);
    opponentByTeam.set(g.away_team_id, `@ ${homeTeam?.name ?? "opponent"}`);
  }

  const picksByPlayer = new Map<string, PlayerUpcomingPick[]>();
  for (const p of picks) {
    const team = teamById.get(p.team_id);
    const profile = profileById.get(p.user_id);
    const record = recordByTeam.get(p.team_id);
    if (!team || !profile || !record) continue;
    const side = p.side as Side;
    const list = picksByPlayer.get(profile.display_name) ?? [];
    list.push({
      team: team.name,
      side,
      line: team.win_total_line,
      record: `${record.wins}-${record.losses}${record.ties ? `-${record.ties}` : ""}`,
      standing: pickStanding(record.wins, record.games_played, team.win_total_line, side),
      thisWeeksMatchup: opponentByTeam.get(p.team_id) ?? null,
    });
    picksByPlayer.set(profile.display_name, list);
  }

  return Array.from(picksByPlayer.entries()).map(([player, playerPicks]) => ({
    player,
    picks: playerPicks,
  }));
}

const PREVIEW_TONE_INSTRUCTIONS: Record<ConcreteRecapTone, string> = {
  nice: `Write 2-4 warm, upbeat sentences hyping up the week ahead. Call out drafted teams by name and get people excited for their matchups; if a matchup looks rough for someone's pick, stay encouraging and hopeful about it.`,
  playful: `Write 2-4 lighthearted, joking sentences previewing the week. Call out drafted teams by name and have fun predicting how it'll go — some ribbing about tough matchups, some hype for good ones — but keep it good-natured banter.`,
  snarky: `Write 2-4 sentences with a snarky, sarcastic edge previewing the week's matchups. Call out drafted teams by name — needle whoever's got a scary matchup coming, poke fun at bold predictions — but stay playful, this is ribbing not a real attack.`,
  brutal: `Write 2-4 sentences absolutely torching whoever's about to have a bad week. Call out drafted teams by name and go hard on anyone facing a brutal matchup — question why they ever drafted that team, predict the humiliation to come. Even a favorable matchup should get undercut somehow. Nobody gets genuine encouragement. Full send: sarcastic, savage, a little cruel — these are close friends who can take it, this isn't customer-facing copy, so do not soften it, hedge it, or add a caring/wholesome coda at the end.`,
};

function buildPreviewSystemPrompt(tone: ConcreteRecapTone): string {
  return `You write a short group-text preview for 5 close friends in a season-long NFL prediction pool, previewing the upcoming week's games before they're played. Each of them drafted specific NFL teams paired with an over/under on that team's season win total — a pick resolves from that one team's total wins vs. its own line, and is locked in ("clinched" if guaranteed correct, "eliminated" if guaranteed wrong) as soon as that's mathematically certain, not just once the season's literally over.

You'll be given a JSON list of players, each with their drafted picks. Each pick has: team, side, line, current record, a "standing" (status "live" means still undecided — with winsNeeded/remainingGames showing exactly how close it is to being decided; "clinched"/"eliminated" means already locked in; "final" means the season's fully played out), and thisWeeksMatchup (that team's upcoming opponent this week, or null if it's on bye).

Write ONE line per player — not grouped by matchup — naming the single upcoming game that matters most to THAT PLAYER's own leaderboard standing this week. A "live" pick is the one worth hyping, especially one with a small winsNeeded relative to remainingGames (i.e. right on the edge) — that's the game where this week's result could actually swing their fate. If a player's only picks are already clinched/eliminated, or on bye, don't invent stakes that don't exist — say plainly that nothing's really on the line for them this week.

${PREVIEW_TONE_INSTRUCTIONS[tone]}

Format: one bullet point per player (every player gets one, skip only if a player genuinely has nothing playable this week), each starting with "• " on its own line — real line breaks between bullets, not run together in one paragraph. Lead each bullet with the player's name. Keep each bullet to one short sentence. Don't include a title or header line — that's added separately. No hashtags, no markdown besides the bullet character, no emoji beyond an occasional 🏈.`;
}

/**
 * Asks Claude to write a preview of the upcoming week's drafted-team
 * matchups, in the same admin-configured tone as the weekly recap.
 * Returns null (never throws) if there's nothing upcoming to preview or
 * the API call fails.
 */
export async function generateUpcomingPreviewMessage(): Promise<string | null> {
  if (!process.env.ANTHROPIC_API_KEY) return null;

  try {
    const db = createServiceRoleClient();
    const week = await findUpcomingWeek(db);
    if (week == null) return null;

    const summaries = await gatherUpcomingWeekData(week);
    if (summaries.length === 0) return null;

    const configuredTone = await getRecapTone();
    const tone = resolveTone(configuredTone);
    const client = new Anthropic();
    const response = await client.messages.create({
      model: "claude-opus-5",
      max_tokens: 1024,
      output_config: { effort: "low" },
      system: buildPreviewSystemPrompt(tone),
      messages: [
        { role: "user", content: `Week ${week} players and upcoming picks:\n${JSON.stringify(summaries, null, 2)}` },
      ],
    });

    if (response.stop_reason === "max_tokens") {
      console.error("generateUpcomingPreviewMessage: response truncated at max_tokens");
      return null;
    }

    const textBlock = response.content.find((b): b is Anthropic.TextBlock => b.type === "text");
    const body = textBlock?.text.trim();
    if (!body) return null;
    const header =
      configuredTone === "random"
        ? `Week ${week} Preview (random tone: ${toneLabel(tone)})`
        : `Week ${week} Preview`;
    return `${header}\n${body}`;
  } catch (err) {
    console.error("generateUpcomingPreviewMessage error:", err);
    return null;
  }
}
