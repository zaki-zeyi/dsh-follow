-- First observed setup within 24 hours. Omit cohorts that have not had a full day.
SELECT cohort, count() AS new_instances, countIf(configured = 1) AS completed,
       round(100.0 * countIf(configured = 1) / count(), 2) AS setup_pct
FROM (
    SELECT distinct_id,
           toDate(toTimeZone(minIf(timestamp, event = 'plugin_loaded'), 'Asia/Shanghai')) AS cohort,
           minIf(timestamp, event = 'plugin_loaded') AS started,
           minIf(timestamp, event = 'setup_ready' AND properties.complete = true) AS finished,
           if(finished >= started AND finished <= started + INTERVAL 24 HOUR, 1, 0) AS configured
    FROM events
    WHERE timestamp >= now() - INTERVAL 8 DAY
      AND event IN ('plugin_loaded', 'setup_ready')
      AND properties.deployment_environment = 'production'
      AND (event = 'setup_ready' OR properties.setup_tracked = true)
    GROUP BY distinct_id
    HAVING countIf(event = 'plugin_loaded') > 0 AND started <= now() - INTERVAL 24 HOUR
)
GROUP BY cohort ORDER BY cohort DESC
