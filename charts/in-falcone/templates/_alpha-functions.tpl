{{- define "in-falcone.alphaFunctions.enabled" -}}
{{- if and (eq (include "openbao.alpha.enabled" .) "true") (dig "enabled" false (.Values.global.alphaFunctions | default dict)) -}}true{{- end -}}
{{- end -}}
{{- define "in-falcone.alphaFunctions.issuer" -}}
{{- printf "%s/realms/in-falcone-platform" (trimSuffix "/" .Values.global.keycloakIssuerBaseUrl) -}}
{{- end -}}
{{- define "in-falcone.alphaFunctions.workerImage" -}}
docker.io/gntik/falcone-serverless-worker@sha256:7abf37d46a5b6bb6280769f91b9ef7275fba3802f037427d7ad8fe812780754d
{{- end -}}
{{- define "in-falcone.alphaFunctions.pythonImage" -}}
docker.io/library/python@sha256:1475c4f5b6bcb7d35e57661d6f5d7429ec4041275633c15f2b49350ac898276d
{{- end -}}
{{/*
Named-workspace Functions pools (beta, non-production). Renders a JSON list, "[]" when none.
Refuses production scope, more than four entries, duplicate names or workspaces, and bad ids.
Each pool is scoped to exactly its own tenant and workspace; nothing here is shared per pool
except the public component signer, the relay certificate and the identity CA.
*/}}
{{- define "in-falcone.functionsPools" -}}
{{- $pools := .Values.global.functionsPools | default list -}}
{{- $out := list -}}
{{- if $pools -}}
{{- if has .Values.global.environment (list "prod" "production") -}}{{- fail "functionsPools is refused in production scope" -}}{{- end -}}
{{- if ne (include "in-falcone.alphaFunctions.enabled" .) "true" -}}{{- fail "functionsPools requires alphaFunctions on a non-production installation" -}}{{- end -}}
{{- if gt (len $pools) 4 -}}{{- fail "functionsPools allows at most 4 entries" -}}{{- end -}}
{{- $names := list -}}{{- $workspaces := list -}}
{{- range $pool := $pools -}}
{{- $name := toString (default "" $pool.name) -}}
{{- $tenant := toString (default "" $pool.tenantId) -}}
{{- $workspace := toString (default "" $pool.workspaceId) -}}
{{- if not (regexMatch "^[a-z]([a-z0-9-]{0,18}[a-z0-9])?$" $name) -}}{{- fail (printf "functionsPools name %q is invalid" $name) -}}{{- end -}}
{{- if not (regexMatch "^[A-Za-z0-9_-]{1,128}$" $tenant) -}}{{- fail (printf "functionsPools %s tenantId is invalid" $name) -}}{{- end -}}
{{- if not (regexMatch "^[A-Za-z0-9_-]{1,128}$" $workspace) -}}{{- fail (printf "functionsPools %s workspaceId is invalid" $name) -}}{{- end -}}
{{- if has $name $names -}}{{- fail (printf "functionsPools name %s is listed twice" $name) -}}{{- end -}}
{{- if has $workspace $workspaces -}}{{- fail "functionsPools allows one pool per workspace" -}}{{- end -}}
{{- $names = append $names $name -}}{{- $workspaces = append $workspaces $workspace -}}
{{- $base := printf "%s-alpha-functions-pool-%s" $.Release.Name $name -}}
{{- if gt (len $base) 63 -}}{{- fail (printf "functionsPools %s resource name is too long" $name) -}}{{- end -}}
{{- /* Credential names follow the tenant and workspace, never the pool name, so reassigning a name
       cannot hand one workspace's secret to another. Ids cannot contain "/". */}}
{{- $key := printf "%s/%s" $tenant $workspace | sha256sum | trunc 20 -}}
{{- $out = append $out (dict "name" $name "tenantId" $tenant "workspaceId" $workspace "base" $base
      "idsMap" (printf "in-falcone-alpha-functions-pool-%s-ids" $name)
      "fetchSecret" (printf "in-falcone-alpha-functions-pool-%s-fetch" $key)
      "record" (printf "pool-%s-fetch" $key)
      "workerUrl" (printf "http://%s.%s.svc:8080/v1/execute" $base $.Release.Namespace)
      "audience" $.Values.global.alphaFunctions.audiences.worker
      "poolProfile" (printf "falcone-staging-python-pool-%s" $name)) -}}
{{- end -}}
{{- end -}}
{{- toJson $out -}}
{{- end -}}
{{/*
One-sync opt-in that disables the fetch clients of removed pools when the list is empty, which by
itself renders nothing. "true" or empty.
*/}}
{{- define "in-falcone.functionsPools.retire" -}}
{{- if .Values.global.functionsPoolsRetire -}}
{{- if has .Values.global.environment (list "prod" "production") -}}{{- fail "functionsPoolsRetire is refused in production scope" -}}{{- end -}}
{{- if ne (include "in-falcone.alphaFunctions.enabled" .) "true" -}}{{- fail "functionsPoolsRetire requires alphaFunctions on a non-production installation" -}}{{- end -}}
true
{{- end -}}
{{- end -}}
{{/* OpenBao seed record names of the pools, each with a leading space; empty without pools. */}}
{{- define "in-falcone.functionsPools.records" -}}
{{- range $pool := include "in-falcone.functionsPools" . | fromJsonArray }} functions-{{ $pool.record }}{{ end -}}
{{- end -}}

{{/* Preserve unique DNS labels even when a valid pool base leaves no room for -metrics. */}}
{{- define "in-falcone.functionsPoolMetricsServiceName" -}}
{{- if le (len .) 55 -}}
{{- printf "%s-metrics" . -}}
{{- else -}}
{{- printf "%s-%s" (. | trunc 54 | trimSuffix "-") (. | sha256sum | trunc 8) -}}
{{- end -}}
{{- end -}}
