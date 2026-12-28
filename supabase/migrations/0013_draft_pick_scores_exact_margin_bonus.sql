-- Simplify the bonus formula: it used to floor the win margin down to a
-- whole win before applying a 0.5-per-win rate (so a 2.5-win margin was
-- confusingly worth only 1 bonus point). Since every line is a half-
-- integer (X.5), the raw margin is already a clean half-number — just
-- award that directly as bonus points, capped at 3. Mirrors the
-- scorePick() change in src/lib/domain/scoring.ts — keep the two in sync.
--
-- Using create or replace (not drop+create) so existing grants on the
-- view are preserved; column list/order/types are unchanged from
-- 0012_draft_pick_scores_live_bonus.sql.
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
    else 1 + least(abs(wins - win_total_line), 3)
  end as points,
  losses,
  ties
from judged;
