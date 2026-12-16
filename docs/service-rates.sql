SELECT metric, segment, count() AS samples,
    countIf(outcome = 'success') AS successes,
    countIf(outcome = 'no_updates') AS no_updates,
    countIf(outcome = 'partial') AS partial_reports,
    countIf(outcome = 'failed') AS failures,
    countIf(outcome = 'interrupted') AS interruptions,
    countIf(outcome = 'unclean') AS unclean_exits,
    round(100.0 * countIf(outcome = 'success') / count(), 2) AS success_pct,
    round(100.0 * countIf(outcome IN ('success','no_updates')) / count(), 2) AS normal_pct,
    round(100.0 * countIf(outcome = 'failed') / count(), 2) AS failure_pct,
    round(100.0 * countIf(outcome = 'interrupted') / count(), 2) AS interrupted_pct,
    round(100.0 * countIf(outcome = 'unclean') / count(), 2) AS unclean_pct,
    countIf(attempts > 1) AS retried,
    round(100.0 * countIf(attempts > 1 AND outcome IN ('success','no_updates'))
        / nullIf(countIf(attempts > 1), 0), 2) AS retry_success_pct
FROM (
    SELECT properties.metric AS metric,
        multiIf(properties.metric IN ('push','binding'), properties.channel,
            properties.metric = 'generation', properties.report_kind, 'runtime') AS segment,
        properties.metric_id AS item_id,
        argMax(properties.result, tuple(timestamp, toInt(properties.retry_count))) AS outcome,
        count() AS attempts
    FROM events
    WHERE event = 'service_result' AND timestamp >= now() - INTERVAL 7 DAY
      AND properties.metric_id IS NOT NULL
    GROUP BY metric, segment, item_id
)
GROUP BY metric, segment
ORDER BY metric, segment
