-- One row per initial report before aggregation. Use the latest automatic decision, excluding manual settings.
SELECT decision, reason, count() AS reports, uniqExact(installation) AS instances,
       countIf(waiting = 1) AS waited_for_root, countIf(called = 1) AS host_called
FROM (
  SELECT distinct_id AS installation, properties.report_id AS rid,
         argMax(properties.plan_result, tuple(timestamp, if(properties.plan_phase = 'after_root', 1, 0))) AS decision,
         argMax(coalesce(properties.plan_reason, 'unknown'), tuple(timestamp, if(properties.plan_phase = 'after_root', 1, 0))) AS reason,
         max(if(properties.plan_result = 'waiting_root', 1, 0)) AS waiting,
         max(if(properties.host_called = true, 1, 0)) AS called
  FROM events
  WHERE timestamp >= now() - INTERVAL 7 DAY AND properties.deployment_environment = 'production'
    AND event = 'setup_action' AND properties.action = 'topic_plan'
    AND properties.plan_phase IN ('initial','after_root') AND properties.plan_result IS NOT NULL
    AND properties.report_id IS NOT NULL
  GROUP BY installation, rid
)
GROUP BY decision, reason
ORDER BY reports DESC
