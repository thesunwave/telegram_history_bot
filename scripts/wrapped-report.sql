-- A viewer is unique within one chat/year. The all row deduplicates across sources.
WITH funnel AS (
  SELECT chat_id, year, viewer_key, source, event, active_author, hits FROM wrapped_engagement
  UNION ALL
  SELECT chat_id, year, viewer_key, 'all', event, active_author, hits FROM wrapped_engagement
), totals AS (
  SELECT chat_id, year, source,
    sum(CASE WHEN event='open' THEN hits ELSE 0 END) AS opens,
    count(DISTINCT CASE WHEN event='open' THEN viewer_key END) AS unique_opens,
    count(DISTINCT CASE WHEN event NOT IN ('open','next','back','close','share_click','again','complete') THEN viewer_key END) AS viewers,
    count(DISTINCT CASE WHEN active_author=1 AND event NOT IN ('open','next','back','close','share_click','again','complete') THEN viewer_key END) AS authors_viewed,
    count(DISTINCT CASE WHEN event IN ('next','back') THEN viewer_key END) AS manual_navigation,
    count(DISTINCT CASE WHEN event='summary' THEN viewer_key END) AS reached_final,
    count(DISTINCT CASE WHEN event='complete' THEN viewer_key END) AS watched_all,
    count(DISTINCT CASE WHEN event='again' THEN viewer_key END) AS replay_clicks_unique,
    count(DISTINCT CASE WHEN event='share_click' THEN viewer_key END) AS share_clicks_unique
  FROM funnel GROUP BY chat_id,year,source
)
SELECT s.chat_id,s.year,s.announcement_state,s.telegram_landings,s.login_landings,
  json_extract(s.data_json,'$.totals.members') AS authors,
  coalesce(t.source,'all') AS source, coalesce(t.opens,0) AS opens,
  coalesce(t.unique_opens,0) AS unique_opens,coalesce(t.viewers,0) AS viewers,
  coalesce(t.authors_viewed,0) AS authors_viewed,
  round(100.0*coalesce(t.authors_viewed,0)/nullif(json_extract(s.data_json,'$.totals.members'),0),1) AS author_reach_pct,
  coalesce(t.manual_navigation,0) AS manual_navigation,coalesce(t.reached_final,0) AS reached_final,
  coalesce(t.watched_all,0) AS watched_all,coalesce(t.replay_clicks_unique,0) AS replay_clicks_unique,
  coalesce(t.share_clicks_unique,0) AS share_clicks_unique
FROM wrapped_snapshots s LEFT JOIN totals t USING(chat_id,year)
ORDER BY s.year DESC,s.chat_id,t.source;
