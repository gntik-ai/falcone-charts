{{/* Functions also consume engineImage as a Node script runtime. Keep that pin
unchanged; only the workflow engine and migration opt into betaEngineImage.
The worker's init keeps workerHelperImage so an engine upgrade does not restart it. */}}
{{- define "in-falcone.alphaWorkflow.engineImage" -}}
ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:9e951e3fdb6f90ca2890f7ccdbd6297910639ee4c4969101964924f4e2a36a68
{{- end -}}
{{- define "in-falcone.alphaWorkflow.betaEngineImage" -}}
ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:ad2b45eebf696f6ade8f0767540282a4f0522ec28c20c7f75c25ddedc562dfa1
{{- end -}}
{{- define "in-falcone.alphaWorkflow.workerHelperImage" -}}
ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:1fefafd141b6d029f1fa0b5a3880f702877590b7ab2728bbe24bd0ccde78f039
{{- end -}}
{{- define "in-falcone.alphaWorkflow.workerImage" -}}
ghcr.io/gntik-ai/falcone-workflow-alpha-worker@sha256:35ed6275b9549c374e15f89d9631e580de7e8aa52e9d4f068eb7ae96cb06bed7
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
