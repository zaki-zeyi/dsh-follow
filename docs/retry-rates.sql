SELECT channel, count() AS samples,
    countIf(outcome IN ('waiting','network','authorization','restart','reply')) AS pending,
    countIf(retried) AS retried_items,
    countIf(offline) AS offline_items,
    round(100.0 * countIf(first_result = 'success' OR (outcome = 'partial' AND NOT retried))
        / nullIf(countIf(first_result IN ('success','failed','unknown')), 0), 2) AS first_success_pct,
    round(100.0 * countIf(auto_recovered OR (outcome = 'partial' AND retried AND NOT exhausted AND NOT manual)) / nullIf(countIf(retried), 0), 2) AS auto_recovery_pct,
    round(100.0 * countIf(outcome IN ('success','no_updates','partial')) / count(), 2) AS final_success_pct,
    round(avgIf(recovery_ms, outcome IN ('success','no_updates','partial') AND recovery_ms IS NOT NULL)
        / 1000.0, 1) AS avg_recovery_seconds,
    round(100.0 * countIf(exhausted) / nullIf(countIf(retried), 0), 2) AS exhausted_pct,
    round(100.0 * countIf(offline AND outcome IN ('success','no_updates','partial'))
        / nullIf(countIf(offline), 0), 2) AS offline_recovery_pct,
    if(channel = 'report', NULL, round(100.0 * countIf(uncertain) / count(), 2)) AS unknown_pct
FROM (
    SELECT properties.channel AS channel, properties.metric_id AS item_id,
        argMax(properties.retry_state, toInt(properties.sequence)) AS outcome,
        argMax(properties.first_result, toInt(properties.sequence)) AS first_result,
        argMax(properties.was_retried, toInt(properties.sequence)) AS retried,
        argMax(properties.was_offline, toInt(properties.sequence)) AS offline,
        argMax(properties.was_exhausted, toInt(properties.sequence)) AS exhausted,
        argMax(properties.was_unknown, toInt(properties.sequence)) AS uncertain,
        argMax(properties.manual, toInt(properties.sequence)) AS manual,
        argMax(properties.auto_recovered, toInt(properties.sequence)) AS auto_recovered,
        argMax(toIntOrNull(toString(properties.recovery_ms)), toInt(properties.sequence)) AS recovery_ms
    FROM events
    WHERE event = 'retry_status' AND timestamp >= now() - INTERVAL 7 DAY
      AND properties.metric_id IS NOT NULL
    GROUP BY channel, item_id
)
GROUP BY channel
ORDER BY channel
