-- First observed context-free attempt and follow-up for each notification in the window.
SELECT count() AS attempted, countIf(initial = 'sent') AS accepted,
       round(100.0 * countIf(initial = 'sent') / nullIf(count(), 0), 2) AS accepted_pct,
       countIf(initial = 'unknown') AS unconfirmed,
       countIf(needs_reply = 1) AS reply_required,
       countIf(needs_reply = 1 AND recovered = 1) AS accepted_after_reply,
       round(100.0 * countIf(needs_reply = 1 AND recovered = 1)
             / nullIf(countIf(needs_reply = 1), 0), 2) AS reply_recovery_pct
FROM (
  SELECT distinct_id, properties.delivery_trace_id AS notice,
         argMinIf(properties.send_outcome, tuple(timestamp, toInt(properties.retry_count)),
                  properties.has_chat_context = false) AS initial,
         max(if(properties.has_chat_context = false
                AND coalesce(nullIf(toInt(properties.wechat_errcode), 0), toInt(properties.wechat_ret)) = -2, 1, 0)) AS needs_reply,
         max(if(properties.after_reply = true AND properties.result = 'success', 1, 0)) AS recovered
  FROM events
  WHERE timestamp >= now() - INTERVAL 7 DAY AND event = 'service_result'
    AND properties.deployment_environment = 'production' AND properties.metric = 'push'
    AND properties.channel = 'wechat' AND properties.delivery_trace_id IS NOT NULL
  GROUP BY distinct_id, notice
  HAVING countIf(properties.has_chat_context = false) > 0
)
