{{- define "in-falcone.workflowMetricsWorkloads" -}}
{{- $items := list -}}
{{- if eq (include "openbao.alpha.enabled" .) "true" -}}
{{- $items = append $items (dict "job" "falcone-workflow-engine" "port" 9464 "selector" (dict "workflow.falcone.io/alpha" "true" "workflow.falcone.io/role" "engine")) -}}
{{- end -}}
{{- if eq (include "in-falcone.nativeWorkflowWorker.enabled" .) "true" -}}
{{- $items = append $items (dict "job" "falcone-flow-worker" "port" 9465 "selector" (dict "app.kubernetes.io/name" "native-workflow-worker" "app.kubernetes.io/instance" .Release.Name)) -}}
{{- end -}}
{{- $items | toJson -}}
{{- end -}}
{{- define "in-falcone.workflowMetricsServiceName" -}}
{{- printf "%s-%s-metrics" (.root.Release.Name | trunc 39 | trimSuffix "-") (trimPrefix "falcone-" .job) -}}
{{- end -}}
{{- define "in-falcone.workflowMetricsIngress" -}}
- from:
    - podSelector:
        matchLabels:
          {{- include "in-falcone.componentSelectorLabels" (dict "root" .root "component" "observability") | nindent 10 }}
    {{- if .root.Values.observability.serviceMonitors.enabled }}
    {{- with .root.Values.observability.serviceMonitors.gatewayMetricsAllowedFrom }}
    {{- toYaml . | nindent 4 }}
    {{- end }}
    {{- end }}
  ports: [{protocol: TCP, port: {{ .port }}}]
{{- end -}}
