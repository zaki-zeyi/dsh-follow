-- Count events and distinct installations by category. Multiple events can describe the same incident.
SELECT event,
  multiIf(event = 'wechat_guide', properties.result,
          event = 'service_result' AND properties.metric = 'push', properties.wechat_ack,
          event = 'service_result', properties.exit_class,
          event = 'task_completed', properties.receipt_url_issue,
          event = 'feishu_cli_setup', properties.download_phase,
          properties.model_code) AS category,
  multiIf(event = 'model_recovery', if(properties.switched = true, 'switched', 'same_model'),
          event = 'task_completed', if(properties.document_verified = true, 'verified', 'unverified'),
          event = 'feishu_cli_setup', concat(properties.result, '/', properties.download_timeout),
          properties.result) AS outcome,
  count() AS events_seen, uniqExact(distinct_id) AS instances
FROM events
WHERE timestamp >= now() - INTERVAL 7 DAY AND properties.deployment_environment = 'production'
  AND (event IN ('wechat_guide','model_recovery')
       OR (event = 'model_first_call' AND properties.selection_id IS NOT NULL)
       OR (event = 'feishu_cli_setup' AND properties.download_phase IS NOT NULL)
       OR (event = 'service_result' AND (properties.exit_class IS NOT NULL OR properties.wechat_ack IS NOT NULL))
       OR (event = 'task_completed' AND properties.receipt_url_issue IS NOT NULL))
GROUP BY event, category, outcome
ORDER BY event, events_seen DESC
