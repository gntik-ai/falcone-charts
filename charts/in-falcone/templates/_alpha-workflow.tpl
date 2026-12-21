{{- define "in-falcone.alphaWorkflow.engineImage" -}}
ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:9e951e3fdb6f90ca2890f7ccdbd6297910639ee4c4969101964924f4e2a36a68
{{- end -}}
{{- define "in-falcone.alphaWorkflow.workerImage" -}}
ghcr.io/gntik-ai/falcone-workflow-alpha-worker@sha256:f035214c05eae8ec2d235f56374b46616a11d5996c0eab4ca773c2e070f664df
{{- end -}}
{{- define "in-falcone.alphaWorkflow.security" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
runAsNonRoot: true
capabilities: {drop: [ALL]}
{{- end -}}
{{- define "in-falcone.alphaWorkflow.identity" -}}
{{- $issuer := printf "https://%s-alpha-workflow-engine.%s.svc:8443" .Release.Name .Release.Namespace -}}
{{- dict "issuer" $issuer "audience" "falcone-workflow-alpha" "caller" "control-plane-executor" "keyId" "alpha-workflow-facade-v1" | toJson -}}
{{- end -}}
{{- define "in-falcone.alphaWorkflow.jwtEnv" -}}
{{- range $name := list "KEYCLOAK_ISSUER" "KEYCLOAK_JWKS_URL" "KEYCLOAK_AUDIENCE" }}
- name: {{ $name }}
  valueFrom:
    configMapKeyRef:
      name: {{ $.Release.Name }}-executor-jwt-config
      key: {{ $name }}
{{- end }}
{{- end -}}
