-- A pick's over/under can become mathematically guaranteed before the
-- team has played all 17 games (e.g. an over is "clinched" once current
-- wins alone already clear the line, or "eliminated" once not even
-- winning out could get there). Previously resolved/correct/points all
-- waited for games_played >= 17 regardless, so a clinched pick sat at 0
-- points on the standings page even once the outcome was locked in.
--
-- Now a pick resolves as soon as it's clinched or eliminated. A clinched
-- pick is only awarded its guaranteed base point, not the win-margin
-- bonus — the margin can still move before the season actually ends (up
-- for an over, down for an under), so showing it early could later have
-- to go down, which this intentionally avoids. Mirrors the scorePick()
-- change in src/lib/domain/scoring.ts — keep the two in sync.
--
-- Using create or replace (not drop+create) so existing grants on the
-- view are preserved; column list/order/types are unchanged from
-- 0010_draft_pick_scores_ties.sql.
create or replace view draft_pick_scores as
with scored as (
  select
    dp.id as pick_id,
    dp.session_id,
    dp.user_id,
    dp.team_id,
    dp.side,
    dp.round,
    dp.pick_number,
    tr.wins,
    tr.games_played,
    t.win_total_line,
    tr.losses,
    tr.ties,
    (17 - tr.games_played) as remaining,
    case
      when dp.side = 'over' then floor(t.win_total_line) + 1
      else ceil(t.win_total_line) - 1
    end as needed_wins
  from draft_picks dp
  join teams t on t.id = dp.team_id
  join team_records tr on tr.team_id = dp.team_id
),
judged as (
  select
    *,
    case
      when games_played >= 17 then
        case when side = 'over' then wins > win_total_line else wins < win_total_line end
      when side = 'over' and (needed_wins - wins) <= 0 then true
      when side = 'over' and (needed_wins - wins) > remaining then false
      when side = 'under' and (needed_wins - wins) < 0 then false
      when side = 'under' and (needed_wins - wins) >= remaining then true
      else null
    end as correct
  from scored
)
select
  pick_id,
  session_id,
  user_id,
  team_id,
  side,
  round,
  pick_number,
  wins,
  games_played,
  win_total_line,
  (correct is not null) as resolved,
  correct,
  case
    when correct is not true then 0
    when games_played >= 17 then 1 + least(floor(abs(wins - win_total_line)) * 0.5, 3)
    else 1
  end as points,
  losses,
  ties
from judged;
