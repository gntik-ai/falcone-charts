{{- define "in-falcone.alphaFunctions.enabled" -}}
{{- if and (eq (include "openbao.alpha.enabled" .) "true") (dig "enabled" false (.Values.global.alphaFunctions | default dict)) -}}true{{- end -}}
{{- end -}}
{{- define "in-falcone.alphaFunctions.issuer" -}}
{{- printf "%s/realms/in-falcone-platform" (trimSuffix "/" .Values.global.keycloakIssuerBaseUrl) -}}
{{- end -}}
{{- define "in-falcone.alphaFunctions.workerImage" -}}
docker.io/gntik/falcone-serverless-worker@sha256:6e2d3522518ba3509945b3e4bcadb8db2e1ab3d1a1acdaba4093bef60b62e9aa
{{- end -}}
{{- define "in-falcone.alphaFunctions.pythonImage" -}}
docker.io/library/python@sha256:1475c4f5b6bcb7d35e57661d6f5d7429ec4041275633c15f2b49350ac898276d
{{- end -}}
