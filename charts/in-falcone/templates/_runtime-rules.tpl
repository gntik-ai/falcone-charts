{{- define "in-falcone.runtimeRules" -}}
{{- $alerts := get (.Values.observability | default dict) "alerts" | default dict -}}
{{- $r := get $alerts "runtime" | default dict -}}
{{- $failedRunsRatio := dig "failedRunsRatio" 0.2 $r -}}
{{- $failedRunsMinimum := dig "failedRunsMinimum" 5 $r -}}
{{- $failedRunsWindow := dig "failedRunsWindow" "15m" $r -}}
{{- $platformErrorsThreshold := dig "platformErrorsThreshold" 0 $r -}}
{{- $platformErrorsWindow := dig "platformErrorsWindow" "10m" $r -}}
{{- $platformErrorsFor := dig "platformErrorsFor" "5m" $r -}}
{{- $rejectedStartsMinimum := dig "rejectedStartsMinimum" 5 $r -}}
{{- $rejectedStartsWindow := dig "rejectedStartsWindow" "10m" $r -}}
{{- $poolFullMinimum := dig "poolFullMinimum" 5 $r -}}
{{- $poolFullWindow := dig "poolFullWindow" "10m" $r -}}
{{- $oldestRunSeconds := dig "oldestRunSeconds" 86400 $r -}}
{{- $scheduleDelaySeconds := dig "scheduleDelaySeconds" 120 $r -}}
{{- $scheduleDelayFor := dig "scheduleDelayFor" "5m" $r -}}
{{- $dependencyFor := dig "dependencyFor" "5m" $r -}}
- name: falcone-runtime
  rules:
    - alert: FalconeFlowRunsFailing
      expr: 'sum(((increase(falcone_flow_runs_ended_total{result=~"failed|timed_out"}[{{ $failedRunsWindow }}]) and last_over_time(falcone_flow_runs_ended_total{result=~"failed|timed_out"}[{{ $failedRunsWindow }}] offset {{ $failedRunsWindow }})) or (max_over_time(falcone_flow_runs_ended_total{result=~"failed|timed_out"}[{{ $failedRunsWindow }}]) unless last_over_time(falcone_flow_runs_ended_total{result=~"failed|timed_out"}[{{ $failedRunsWindow }}] offset {{ $failedRunsWindow }})))) / sum(((increase(falcone_flow_runs_ended_total[{{ $failedRunsWindow }}]) and last_over_time(falcone_flow_runs_ended_total[{{ $failedRunsWindow }}] offset {{ $failedRunsWindow }})) or (max_over_time(falcone_flow_runs_ended_total[{{ $failedRunsWindow }}]) unless last_over_time(falcone_flow_runs_ended_total[{{ $failedRunsWindow }}] offset {{ $failedRunsWindow }})))) > {{ $failedRunsRatio }} and sum(((increase(falcone_flow_runs_ended_total{result=~"failed|timed_out"}[{{ $failedRunsWindow }}]) and last_over_time(falcone_flow_runs_ended_total{result=~"failed|timed_out"}[{{ $failedRunsWindow }}] offset {{ $failedRunsWindow }})) or (max_over_time(falcone_flow_runs_ended_total{result=~"failed|timed_out"}[{{ $failedRunsWindow }}]) unless last_over_time(falcone_flow_runs_ended_total{result=~"failed|timed_out"}[{{ $failedRunsWindow }}] offset {{ $failedRunsWindow }})))) >= {{ $failedRunsMinimum }}'
      for: 0m
      labels: {severity: warning}
      annotations:
        summary: Too many flow runs failed or timed out
        {{- if (include "in-falcone.observabilityAlertEmail" . | fromYaml).enabled }}
        first_check: Check the runtime failed-run ratio and workflow engine health.
        {{- end }}
    # Lazy counters may first appear at 1. Include that initial value until a
    # sample from before the window exists; increase alone cannot see it.
    - alert: FalconeFunctionPlatformErrors
      expr: 'sum((increase(falcone_function_calls_ended_total{result="platform_error"}[{{ $platformErrorsWindow }}]) and last_over_time(falcone_function_calls_ended_total{result="platform_error"}[{{ $platformErrorsWindow }}] offset {{ $platformErrorsWindow }})) or (max_over_time(falcone_function_calls_ended_total{result="platform_error"}[{{ $platformErrorsWindow }}]) unless last_over_time(falcone_function_calls_ended_total{result="platform_error"}[{{ $platformErrorsWindow }}] offset {{ $platformErrorsWindow }}))) > {{ $platformErrorsThreshold }}'
      for: {{ $platformErrorsFor }}
      labels: {severity: warning}
      annotations:
        summary: Function calls failed because of the platform
        {{- if (include "in-falcone.observabilityAlertEmail" . | fromYaml).enabled }}
        first_check: Check Functions worker health and platform-error counters.
        {{- end }}
    - alert: FalconeFlowStartsRejected
      expr: 'sum(((increase(falcone_flow_starts_rejected_total{reason=~"unavailable|quota"}[{{ $rejectedStartsWindow }}]) and last_over_time(falcone_flow_starts_rejected_total{reason=~"unavailable|quota"}[{{ $rejectedStartsWindow }}] offset {{ $rejectedStartsWindow }})) or (max_over_time(falcone_flow_starts_rejected_total{reason=~"unavailable|quota"}[{{ $rejectedStartsWindow }}]) unless last_over_time(falcone_flow_starts_rejected_total{reason=~"unavailable|quota"}[{{ $rejectedStartsWindow }}] offset {{ $rejectedStartsWindow }})))) >= {{ $rejectedStartsMinimum }}'
      for: 0m
      labels: {severity: warning}
      annotations:
        summary: Flow starts were refused because of availability or quota
        {{- if (include "in-falcone.observabilityAlertEmail" . | fromYaml).enabled }}
        first_check: Check engine availability and workflow quota counters.
        {{- end }}
    - alert: FalconeFunctionPoolFull
      expr: 'sum(increase(falcone_function_pool_full_total[{{ $poolFullWindow }}])) >= {{ $poolFullMinimum }}'
      for: 0m
      labels: {severity: warning}
      annotations:
        summary: Functions pools refused calls because they were full
        {{- if (include "in-falcone.observabilityAlertEmail" . | fromYaml).enabled }}
        first_check: Check Functions pool worker capacity and refused-call counters.
        {{- end }}
    - alert: FalconeFlowRunOld
      expr: 'max(falcone_flow_oldest_active_run_age_seconds) > {{ $oldestRunSeconds }}'
      for: 0m
      labels: {severity: warning}
      annotations:
        summary: An unfinished flow run is old; runs waiting for approval may be old
        {{- if (include "in-falcone.observabilityAlertEmail" . | fromYaml).enabled }}
        first_check: Check active-run age; confirm whether runs are waiting for approval.
        {{- end }}
    - alert: FalconeFlowScheduleDelayed
      expr: 'max(falcone_flow_scheduled_start_delay_seconds) > {{ $scheduleDelaySeconds }}'
      for: {{ $scheduleDelayFor }}
      labels: {severity: warning}
      annotations:
        summary: Scheduled flow starts are late
        {{- if (include "in-falcone.observabilityAlertEmail" . | fromYaml).enabled }}
        first_check: Check workflow scheduler and engine health, then the scheduled-start delay.
        {{- end }}
    - alert: FalconeRuntimeDependencyUnreachable
      expr: 'falcone_flow_engine_last_request_success == 0 or falcone_function_pool_last_request_success == 0'
      for: {{ $dependencyFor }}
      labels: {severity: critical}
      annotations:
        summary: The engine or a Functions pool did not answer the last request; this value may be old
        {{- if (include "in-falcone.observabilityAlertEmail" . | fromYaml).enabled }}
        first_check: Check engine and Functions pool reachability; the last-request gauge may be stale.
        {{- end }}
{{- end -}}

{{- define "in-falcone.workflowMetricsRules" -}}
{{- if (dig "enabled" false (.Values.observability.workflowMetrics | default dict)) -}}
{{- $w := .Values.observability.workflowMetrics | default dict -}}
- name: falcone-workflows
  rules:
    - alert: FalconeWorkflowStepsWaiting
      expr: 'max(falcone_workflow_ready_task_queue_age_seconds) > {{ dig "queueAgeSeconds" 120 $w }}'
      for: {{ dig "queueFor" "10m" $w }}
      labels: {severity: warning}
      annotations:
        summary: Steps have waited too long for a worker
        first_check: Check engine queue age, worker capacity and claims.
    - alert: FalconeWorkflowTimersLate
      expr: 'max(falcone_workflow_timer_lag_seconds) > {{ dig "timerLagSeconds" 60 $w }}'
      for: {{ dig "timerFor" "10m" $w }}
      labels: {severity: warning}
      annotations:
        summary: Workflow timers are late
        first_check: Check engine scheduler and database health.
    - alert: FalconeFlowWorkerNotClaiming
      expr: '(min(falcone_flow_worker_last_claim_age_seconds and on(job, instance) (falcone_flow_worker_in_use < falcone_flow_worker_capacity)) > {{ dig "claimAgeSeconds" 300 $w }})'
      for: {{ dig "workerFor" "0m" $w }}
      labels: {severity: warning}
      annotations:
        summary: No available flow worker has asked for work
        first_check: Check worker pods and capacity; workspace limits also age claims. Inspect claims_total error and refused results.
    - alert: FalconeFlowWorkerNotClaiming
      expr: 'absent(up{job="falcone-flow-worker"} == 1)'
      for: {{ dig "workerMissingFor" "5m" $w }}
      labels: {severity: warning}
      annotations:
        summary: No available flow worker has asked for work
        first_check: Check worker pods and capacity; workspace limits also age claims. Inspect claims_total error and refused results.
    - alert: FalconeWorkflowDatabaseUnavailable
      expr: 'falcone_workflow_database_unavailable{process_role="engine"} == 1'
      for: {{ dig "databaseFor" "3m" $w }}
      labels: {severity: warning}
      annotations:
        summary: An engine pod cannot reach its database
        first_check: Check the affected engine pod database connection and PostgreSQL health.
    - alert: FalconeWorkflowLeaseExpiries
      expr: 'sum(increase(falcone_workflow_lease_expiries_total[{{ dig "leaseWindow" "15m" $w }}])) > {{ dig "leaseExpiries" 10 $w }}'
      for: 0m
      labels: {severity: warning}
      annotations:
        summary: Workflow leases are expiring repeatedly
        first_check: Check worker restarts, step execution and lease renewal.
    - alert: FalconeWorkflowMetricsStale
      expr: 'falcone_workflow_metrics_age_seconds > {{ dig "metricsAgeSeconds" 300 $w }}'
      for: {{ dig "metricsFor" "0m" $w }}
      labels: {severity: warning}
      annotations:
        summary: An engine pod reports old metrics
        first_check: Check the affected engine pod snapshot reader and database; missing endpoints belong to the scrape alert.
{{- end -}}
{{- end -}}
