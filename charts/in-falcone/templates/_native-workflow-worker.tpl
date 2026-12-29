{{/*
Falcone's native workflow worker (beta, non-production). "true" when it is on. Refused in production
scope and without the native Workflow engine, so a wrong value never renders half an installation.
*/}}
{{- define "in-falcone.nativeWorkflowWorker.enabled" -}}
{{- if dig "enabled" false (.Values.global.nativeWorkflowWorker | default dict) -}}
{{- if has .Values.global.environment (list "prod" "production") -}}{{- fail "nativeWorkflowWorker is refused in production scope" -}}{{- end -}}
{{- if ne (include "openbao.alpha.enabled" .) "true" -}}{{- fail "nativeWorkflowWorker requires the native Workflow engine (global.alphaBootstrap.enabled=true)" -}}{{- end -}}
true
{{- end -}}
{{- end -}}

{{/* "true" when the worker is on and has mail settings (email.send). */}}
{{- define "in-falcone.nativeWorkflowWorker.email.enabled" -}}
{{- if and (eq (include "in-falcone.nativeWorkflowWorker.enabled" .) "true") (dig "email" "enabled" false (.Values.global.nativeWorkflowWorker | default dict)) -}}true{{- end -}}
{{- end -}}

{{/* Credential bootstrap records under secret/alpha/workflow/, as words of a shell `for` list. */}}
{{- define "in-falcone.nativeWorkflowWorker.records" -}}
{{- if eq (include "in-falcone.nativeWorkflowWorker.enabled" .) "true" }} native-worker native-worker-db{{ end -}}
{{- end -}}

{{/* Public trust settings shared by the engine, the control plane and the worker. No key material. */}}
{{- define "in-falcone.nativeWorkflowWorker.identity" -}}
{{- $engine := include "in-falcone.alphaWorkflow.identity" . | fromJson -}}
{{- dict "issuer" $engine.issuer "audience" $engine.audience "invokeAudience" "falcone-flow-functions" "caller" "native-workflow-worker" "keyId" "native-workflow-worker-v1" "actorSubject" "native-workflow-worker" | toJson -}}
{{- end -}}


{{/* Spec of the Job that creates the worker's database role and grants. */}}
{{- define "in-falcone.nativeWorkflowWorker.roleJobSpec" -}}
{{- $database := .Values.global.webhookDatabase -}}
{{- $transport := .Values.global.transportSecurity | default dict -}}
{{- $tls := $transport.enabled | default false -}}
{{- $ca := and $tls (ne ($transport.caSecretName | default "") "") -}}
{{- $openshift := .Values.global.podSecurity.openshiftRestricted -}}
spec:
  # No deadline: the pod first waits for its Secret, then for the tables.
  backoffLimit: 10
  template:
    metadata:
      labels: {app.kubernetes.io/name: native-workflow-worker-role, app.kubernetes.io/instance: {{ .Release.Name }}}
    spec:
      restartPolicy: OnFailure
      automountServiceAccountToken: false
      enableServiceLinks: false
      {{- include "in-falcone.imagePullSecrets" . | nindent 6 }}
      securityContext:
        seccompProfile: {type: RuntimeDefault}
      containers:
        - name: role
          image: {{ include "component-wrapper.renderImage" (dict "Values" .Values "image" $database.bootstrapImage "name" "native workflow worker role") | quote }}
          imagePullPolicy: {{ $database.bootstrapImage.pullPolicy }}
          command: ["/bin/sh", "-ec"]
          args:
            - |
              # The control plane and executor create these tables when they start.
              attempts=0
              until [ "$(psql -v ON_ERROR_STOP=1 -tAc "SELECT bool_and(to_regclass('public.' || t) IS NOT NULL) FROM unnest(ARRAY['flow_native_runs','flow_execution_credentials','workspace_databases','workspace_llm_providers','workspace_llm_connections','workspace_llm_connection_models','workspace_llm_usage','workspace_llm_ledger_settings','workspace_llm_budgets','workspace_llm_price_lists','workspace_llm_prices']) AS t" | tr -d '[:space:]')" = t ]; do
                attempts=$((attempts + 1))
                [ "$attempts" -lt 150 ] || { echo 'native worker tables not ready' >&2; exit 1; }
                sleep 2
              done
              psql -q -v ON_ERROR_STOP=1 -f /scripts/role.sql
          env:
            - {name: PGHOST, value: {{ tpl $database.connection.host . | quote }}}
            - {name: PGPORT, value: {{ $database.connection.port | quote }}}
            - {name: PGDATABASE, value: {{ $database.connection.database | quote }}}
            - {name: PGUSER, value: {{ $database.administrator.role | quote }}}
            - name: PGPASSWORD
              valueFrom:
                secretKeyRef:
                  name: {{ .Values.config.secretRefs.postgresCredentials.existingSecret | quote }}
                  key: POSTGRESQL_POSTGRES_PASSWORD
            - name: NATIVE_WORKER_DB_PASSWORD
              valueFrom:
                secretKeyRef: {name: in-falcone-native-workflow-worker-db, key: value}
            {{- if $tls }}
            {{- range ($transport.env | default list) }}
            {{- if has (.name | default "") (list "PGSSLMODE" "PGSSLROOTCERT") }}
            - {name: {{ .name }}, value: {{ .value | quote }}}
            {{- end }}
            {{- end }}
            {{- end }}
          volumeMounts:
            - {name: scripts, mountPath: /scripts, readOnly: true}
            {{- if $ca }}
            - {name: falcone-transport-ca, mountPath: {{ $transport.caMountPath | default "/etc/falcone/tls" }}, readOnly: true}
            {{- end }}
          securityContext:
            {{- $jobSecurity := deepCopy ($database.securityContext | default dict) -}}
            {{- if $openshift }}{{- $_ := unset $jobSecurity "runAsUser" -}}{{- $_ := unset $jobSecurity "runAsGroup" -}}{{- end }}
            {{- toYaml $jobSecurity | nindent 12 }}
          resources:
            {{- toYaml $database.resources | nindent 12 }}
      volumes:
        - name: scripts
          configMap: {name: in-falcone-native-workflow-worker}
        {{- if $ca }}
        - name: falcone-transport-ca
          secret: {secretName: {{ $transport.caSecretName }}}
        {{- end }}
{{- end -}}
