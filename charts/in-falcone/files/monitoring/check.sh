#!/bin/sh
# Prometheus' image supplies BusyBox sh/date/timeout and promtool.
# Never print stderr: transport errors can include response bodies or URLs.
date -u '+%Y-%m-%dT%H:%M:%SZ'
while IFS='|' read -r name expression; do
  printf 'CHECK %s\n' "$name"
  if answer=$(timeout -s KILL 3 promtool query instant "$1" "$expression" 2>/dev/null) 2>/dev/null; then
    if [ -n "$answer" ]; then
      printf '%s\n' "$answer"
    else
      printf '(none)\n'
    fi
  else
    printf 'UNREACHABLE\n'
    exit 0
  fi
done <<'QUERIES'
up|up
ALERTS|ALERTS
falcone_flow_runs_ended_total|falcone_flow_runs_ended_total
falcone_flow_runs_active|falcone_flow_runs_active
falcone_flow_oldest_active_run_age_seconds|falcone_flow_oldest_active_run_age_seconds
falcone_flow_starts_rejected_total|falcone_flow_starts_rejected_total
falcone_flow_scheduled_start_delay_seconds|falcone_flow_scheduled_start_delay_seconds
falcone_flow_engine_last_request_success|falcone_flow_engine_last_request_success
falcone_function_calls_ended_total|falcone_function_calls_ended_total
falcone_function_pool_full_total|falcone_function_pool_full_total
falcone_function_pool_last_request_success|falcone_function_pool_last_request_success
falcone_function_builds_ended_total|falcone_function_builds_ended_total
code_cache_size_bytes|code_cache_size_bytes
code_cache_removals_total|code_cache_removals_total
function_call_duration_p50|histogram_quantile(0.5, sum by (le) (rate(falcone_function_call_duration_seconds_bucket[5m])))
function_call_duration_p95|histogram_quantile(0.95, sum by (le) (rate(falcone_function_call_duration_seconds_bucket[5m])))
QUERIES
exit 0
