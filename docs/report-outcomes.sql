-- Seven days of observed due slots and new tracking tasks. 30 minutes is an adjustable SLA.
-- One row per report, never one per retry. No-update and reused reports require no new notification.
SELECT kind, count() AS observed,
       countIf(due = 1) AS daily_due,
       countIf(due = 1 AND created = 0 AND reused = 0) AS not_started,
       countIf(due = 1 AND mature = 1) AS daily_measured,
       round(100.0 * countIf(due = 1 AND mature = 1 AND on_time = 1)
             / nullIf(countIf(due = 1 AND mature = 1), 0), 2) AS on_time_pct,
       countIf(needs_delivery = 1) AS expected_deliveries,
       countIf(needs_delivery = 1 AND delivered = 1) AS delivered_reports,
       round(100.0 * countIf(needs_delivery = 1 AND delivered = 1)
             / nullIf(countIf(needs_delivery = 1), 0), 2) AS end_to_end_pct
FROM (
  -- PostHog can infer a timestamp and return seconds, or expose the original millisecond integer.
  SELECT *, if(due_at > 0 AND if(due_at < 100000000000, due_at * 1000.0, due_at) + 1800000
               <= toUnixTimestamp(now()) * 1000.0, 1, 0) AS mature,
         if(reused = 0 AND no_updates = 0 AND (generated = 0 OR need_f + need_w > 0), 1, 0) AS needs_delivery,
         if(generated = 1 AND sent_f >= need_f AND sent_w >= need_w, 1, 0) AS delivered
  FROM (
    SELECT distinct_id, properties.report_id AS rid,
      anyIf(properties.report_kind, event IN ('report_due','report_progress')) AS kind,
      max(if(event = 'report_due', 1, 0)) AS due,
      maxIf(toInt(properties.due_at_ms), event = 'report_due') AS due_at,
      max(if(event = 'report_progress' AND properties.result = 'created', 1, 0)) AS created,
      max(if(event = 'report_progress' AND properties.result = 'reused', 1, 0)) AS reused,
      max(if(event = 'report_progress' AND properties.result = 'no_updates', 1, 0)) AS no_updates,
      max(if(event = 'report_progress' AND properties.result = 'success', 1, 0)) AS generated,
      max(if(event = 'report_progress' AND properties.result IN ('success','no_updates','reused')
             AND toInt(properties.elapsed_ms) <= 1800000, 1, 0)) AS on_time,
      maxIf(toInt(properties.expected_feishu), event = 'report_progress' AND properties.result = 'success') AS need_f,
      maxIf(toInt(properties.expected_wechat), event = 'report_progress' AND properties.result = 'success') AS need_w,
      uniqExactIf(properties.delivery_trace_id, event = 'retry_status' AND properties.channel = 'feishu'
                  AND properties.retry_state = 'success') AS sent_f,
      uniqExactIf(properties.delivery_trace_id, event = 'retry_status' AND properties.channel = 'wechat'
                  AND properties.retry_state = 'success') AS sent_w
    FROM events
    WHERE timestamp >= now() - INTERVAL 7 DAY AND properties.deployment_environment = 'production'
          AND event IN ('report_due','report_progress','retry_status') AND properties.report_id IS NOT NULL
    GROUP BY distinct_id, rid
    HAVING due = 1 OR created = 1
  )
)
GROUP BY kind ORDER BY kind
