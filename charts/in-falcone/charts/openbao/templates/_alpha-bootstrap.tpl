{{- define "openbao.alpha.enabled" -}}
{{- if and (dig "enabled" false (.Values.global.alphaBootstrap | default dict)) (not (has .Values.global.environment (list "prod" "production"))) -}}true{{- end -}}
{{- end -}}

{{- define "openbao.alpha.seed" -}}
{{- if eq (include "openbao.alpha.enabled" .) "true" }}
# Alpha bootstrap: create-only KV v2 records, including under concurrent syncs.
alpha_dir=/function-invocation/alpha
mkdir -p "$alpha_dir"
# emptyDir survives container restarts; never consume a previous handshake.
[ ! -f "$alpha_dir/failed" ] || { echo "secret/alpha/workflow/worker generation failed" >&2; exit 1; }
for record in worker facade invoke-route pg-migration pg-runtime dispatcher flow-trigger-key{{ if eq (include "in-falcone.alphaFunctions.enabled" .) "true" }} functions-fetch functions-component-signer functions-execution-key functions-dispatcher{{ include "in-falcone.functionsPools.records" . }}{{ end }}{{ include "in-falcone.nativeWorkflowWorker.records" . }}; do
  rm -f "$alpha_dir/$record.generate" "$alpha_dir/$record.ready" "$alpha_dir/$record.stored"
done
alpha_complete() {
  for property in $alpha_properties; do
    bao kv get -field="$property" "$alpha_path" >/dev/null 2>&1 || return 1
  done
}
for record in worker facade invoke-route pg-migration pg-runtime dispatcher flow-trigger-key{{ if eq (include "in-falcone.alphaFunctions.enabled" .) "true" }} functions-fetch functions-component-signer functions-execution-key functions-dispatcher{{ include "in-falcone.functionsPools.records" . }}{{ end }}{{ include "in-falcone.nativeWorkflowWorker.records" . }}; do
  alpha_path="secret/alpha/workflow/$record"
  {{ if eq (include "in-falcone.alphaFunctions.enabled" .) "true" }}case "$record" in functions-*) alpha_path="secret/alpha/functions/${record#functions-}" ;; esac{{ end }}
  alpha_properties=value
  [ "$record" != worker ] && [ "$record" != facade ]{{ if eq (include "in-falcone.alphaFunctions.enabled" .) "true" }} && [ "$record" != functions-component-signer ] && [ "$record" != functions-execution-key ]{{ end }}{{ if eq (include "in-falcone.nativeWorkflowWorker.enabled" .) "true" }} && [ "$record" != native-worker ]{{ end }} || alpha_properties="private-key public-key"
  if bao kv get "$alpha_path" >/dev/null 2>&1; then
    alpha_complete || { echo "$alpha_path incomplete" >&2; exit 1; }
    touch "$alpha_dir/$record.skip"
  else
    touch "$alpha_dir/$record.generate"
    i=0
    until [ -f "$alpha_dir/$record.ready" ]; do
      [ ! -f "$alpha_dir/failed" ] || { echo "$alpha_path generation failed" >&2; exit 1; }
      i=$((i+1)); [ "$i" -le 120 ] || { echo "$alpha_path generation timeout" >&2; exit 1; }
      sleep 1
    done
    set --
    for property in $alpha_properties; do
      set -- "$@" "$property=@$alpha_dir/$record.$property"
    done
    if ! bao kv put -cas=0 "$alpha_path" "$@" >/dev/null 2>&1; then
      alpha_complete || { echo "$alpha_path provisioning failed" >&2; exit 1; }
    fi
    touch "$alpha_dir/$record.stored"
  fi
  echo "$alpha_path"
done
{{- end }}
{{- end -}}

{{- define "openbao.alpha.generator" -}}
{{- if eq (include "openbao.alpha.enabled" .) "true" }}
- name: alpha-key-generator
  image: {{ include "openbao.image" (dict "root" . "image" .Values.openbao.tls.bootstrap.generatorImage) | quote }}
  imagePullPolicy: {{ .Values.openbao.tls.bootstrap.generatorImage.pullPolicy }}
  securityContext:
    allowPrivilegeEscalation: false
    readOnlyRootFilesystem: true
    capabilities:
      drop: ["ALL"]
  command: ["/bin/sh", "-ec"]
  args:
    - |
      set +x
      umask 077
      D=/function-invocation/alpha
      mkdir -p "$D"
      trap 'rm -f "$D"/*.value "$D"/*.private-key "$D"/*.public-key; touch "$D/failed"' EXIT
      for record in worker facade invoke-route pg-migration pg-runtime dispatcher flow-trigger-key{{ if eq (include "in-falcone.alphaFunctions.enabled" .) "true" }} functions-fetch functions-component-signer functions-execution-key functions-dispatcher{{ include "in-falcone.functionsPools.records" . }}{{ end }}{{ include "in-falcone.nativeWorkflowWorker.records" . }}; do
        i=0
        until [ -f "$D/$record.generate" ]; do
          [ ! -f "$D/$record.skip" ] || break
          i=$((i+1)); [ "$i" -le 1500 ] || exit 1
          sleep 1
        done
        [ ! -f "$D/$record.skip" ] || continue
        if [ "$record" = worker ] || [ "$record" = facade ]{{ if eq (include "in-falcone.alphaFunctions.enabled" .) "true" }} || [ "$record" = functions-component-signer ] || [ "$record" = functions-execution-key ]{{ end }}{{ if eq (include "in-falcone.nativeWorkflowWorker.enabled" .) "true" }} || [ "$record" = native-worker ]{{ end }}; then
          openssl genpkey -algorithm ED25519 -out "$D/$record.private-key" 2>/dev/null
          openssl pkey -in "$D/$record.private-key" -pubout -out "$D/$record.public-key" 2>/dev/null
        else
          value=$(openssl rand -hex 32 2>/dev/null)
          printf '%s' "$value" > "$D/$record.value"
          unset value
        fi
        touch "$D/$record.ready"
        i=0
        until [ -f "$D/$record.stored" ]; do
          i=$((i+1)); [ "$i" -le 120 ] || exit 1
          sleep 1
        done
        rm -f "$D/$record.value" "$D/$record.private-key" "$D/$record.public-key"
      done
      trap - EXIT
  volumeMounts:
    - name: function-invocation
      mountPath: /function-invocation
{{- end }}
{{- end -}}
