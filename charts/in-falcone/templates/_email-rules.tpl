{{- define "in-falcone.emailRules" -}}
- name: falcone-email
  rules:
    {{- if and (eq .Values.global.environment "staging") (include "in-falcone.functionsPools" . | fromJsonArray) }}
    - alert: FalconeFunctionsWorkersUnavailable
      expr: '{{ range $index, $pool := (include "in-falcone.functionsPools" . | fromJsonArray) }}{{ if $index }} or {{ end }}absent(up{job="falcone-functions-pool",pool={{ $pool.name | quote }}} == 1){{ end }}'
      for: 5m
      labels: {severity: critical}
      annotations:
        summary: No Functions worker metrics target is answering, or all targets vanished
        first_check: Check Functions pool pods, endpoints and scrape discovery.
    {{- end }}
    {{- if (include "in-falcone.observabilityAlertEmail" . | fromYaml).testAlert }}
    - alert: FalconeEmailTest
      expr: vector(1)
      for: 0m
      labels: {severity: info}
      annotations:
        summary: Harmless email delivery test
        first_check: Switch global.observabilityAlertEmail.testAlert off and sync to test resolution.
    {{- end }}
{{- end -}}
