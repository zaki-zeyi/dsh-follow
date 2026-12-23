-- Today's observed due slots without evidence of creation or a verified existing report.
SELECT kind, last_state, count() AS missing, uniqExact(installation) AS instances,
       countIf(lag_ms >= 1800000) AS first_observed_late
FROM (
  SELECT distinct_id AS installation, properties.report_id AS rid,
         anyIf(properties.report_kind, event = 'report_due') AS kind,
         coalesce(nullIf(argMaxIf(properties.dispatch_state, timestamp, event = 'report_dispatch'), ''), 'unobserved') AS last_state,
         maxIf(toInt(properties.observed_lag_ms), event = 'report_due') AS lag_ms
  FROM events
  WHERE timestamp >= toStartOfDay(now(), 'Asia/Shanghai') AND properties.deployment_environment = 'production'
    AND event IN ('report_due','report_dispatch','report_progress') AND properties.report_id IS NOT NULL
  GROUP BY installation, rid
  HAVING countIf(event = 'report_due') > 0 AND countIf(event = 'report_progress' AND properties.result IN ('created','reused')) = 0
)
GROUP BY kind, last_state
ORDER BY missing DESC
