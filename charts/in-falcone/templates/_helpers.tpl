{{- define "in-falcone.name" -}}
{{- default .Chart.Name .Values.global.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "in-falcone.fullname" -}}
{{- printf "%s-%s" .Release.Name (include "in-falcone.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "in-falcone.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | quote }}
app.kubernetes.io/name: {{ include "in-falcone.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: in-falcone
{{- end -}}

{{- define "in-falcone.componentServiceName" -}}
{{- $binding := .binding -}}
{{- $root := .root -}}
{{- if $binding.serviceName -}}
{{- $binding.serviceName -}}
{{- else -}}
{{- printf "%s-%s" $root.Release.Name ((index $root.Values $binding.component).wrapper.componentId | default $binding.component) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "in-falcone.componentSelectorLabels" -}}
{{- $component := index .root.Values .component -}}
app.kubernetes.io/name: {{ $component.wrapper.componentId | default .component }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
{{- end -}}

{{- define "in-falcone.componentServiceNameByAlias" -}}
{{- $root := .root -}}
{{- $component := .component -}}
{{- $serviceName := .serviceName | default "" -}}
{{- if $serviceName -}}
{{- $serviceName -}}
{{- else -}}
{{- printf "%s-%s" $root.Release.Name ((index $root.Values $component).wrapper.componentId | default $component) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "in-falcone.componentMetricsServiceName" -}}
{{- $name := include "in-falcone.componentServiceNameByAlias" . -}}
{{- if gt (len $name) 55 -}}
{{- printf "%s-%s-metrics" ($name | trunc 46 | trimSuffix "-") (printf "%s/%s" $name .component | sha256sum | trunc 8) -}}
{{- else -}}
{{- printf "%s-metrics" $name -}}
{{- end -}}
{{- end -}}

{{- define "in-falcone.bootstrapServiceAccountName" -}}
{{- if .Values.bootstrap.serviceAccount.create -}}
{{- default (printf "%s-bootstrap" (include "in-falcone.fullname" .)) .Values.bootstrap.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.bootstrap.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "in-falcone.componentServiceAccountName" -}}
{{- $root := .root -}}
{{- $componentName := .component -}}
{{- $component := index $root.Values $componentName -}}
{{- $serviceAccount := $component.serviceAccount | default dict -}}
{{- $create := true -}}
{{- if hasKey $serviceAccount "create" -}}
{{- $create = $serviceAccount.create -}}
{{- end -}}
{{- $componentId := $component.wrapper.componentId | default $componentName -}}
{{- $defaultName := printf "%s-%s" $root.Release.Name $componentId | trunc 63 | trimSuffix "-" -}}
{{- if $create -}}
{{- default $defaultName $serviceAccount.name -}}
{{- else -}}
{{- default "default" $serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "in-falcone.openbaoAuthIdentitiesConfigMapName" -}}
{{- .Values.openbao.openbao.authIdentitiesConfigMapName | default "openbao-auth-identities" -}}
{{- end -}}

{{- define "in-falcone.bootstrapPayloadConfigMapName" -}}
{{- printf "%s-bootstrap-payload" (include "in-falcone.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "in-falcone.bootstrapScriptConfigMapName" -}}
{{- printf "%s-bootstrap-script" (include "in-falcone.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "in-falcone.bootstrapGovernanceCatalogName" -}}
{{- printf "%s-bootstrap-governance" (include "in-falcone.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "in-falcone.bootstrapInternalNamespacesName" -}}
{{- printf "%s-bootstrap-namespaces" (include "in-falcone.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "in-falcone.apisixAdminServiceName" -}}
{{- printf "%s-apisix-admin" (include "in-falcone.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "in-falcone.openbaoNamespace" -}}
{{- .Values.openbao.openbao.namespace | default "secret-store" -}}
{{- end -}}

{{- define "in-falcone.openbaoAddress" -}}
{{- $port := 8200 -}}
{{- with .Values.openbao.openbao.service -}}
{{- $port = .port | default 8200 -}}
{{- end -}}
{{- printf "https://openbao.%s.svc.cluster.local:%v" (include "in-falcone.openbaoNamespace" .) $port -}}
{{- end -}}

{{- define "in-falcone.runtimeEnvConfigMapName" -}}
{{- .Values.config.configMapNames.runtimeEnv | default "in-falcone-runtime-env" -}}
{{- end -}}

{{/* Helm --reuse-values retains old chart defaults. Only when BOTH new blocks
     are absent, supply an enforced audience and use the stored OIDC issuer.
     Explicit or partially migrated configuration still fails closed. */}}
{{- define "in-falcone.issuerJwksSettings" -}}
{{- $verifier := .Values.gatewayPolicy.issuerJwksAuth | default dict -}}
{{- $mongo := dict -}}
{{- if and (not (hasKey .Values "gateway")) (not (hasKey .Values.gatewayPolicy "issuerJwksAuth")) -}}
{{- $oidc := .Values.gatewayPolicy.oidc -}}
{{- $issuer := trimSuffix "/" $oidc.issuerUrl -}}
{{- $realmSuffix := printf "/realms/%s" $oidc.realm -}}
{{- if not (hasSuffix $realmSuffix $issuer) }}{{- fail "stored gatewayPolicy.oidc.issuerUrl must end in /realms/<realm>; configure gatewayPolicy.issuerJwksAuth explicitly" -}}{{- end -}}
{{- $verifier = dict "issuerBaseUrl" (trimSuffix $realmSuffix $issuer) "jwksBaseUrl" (printf "http://%s-keycloak:8080" .Release.Name) "platformRealm" $oidc.realm "audience" "in-falcone" "cache_ttl" 300 "cache_max_entries" 128 "timeout" 3 -}}
{{- $mongo = dict "tenantAudience" "falcone-data-api" "enforceTenantAudience" true -}}
{{- else -}}
{{- if not (hasKey .Values "gateway") }}{{- fail "gateway.mongoBearer is required with gatewayPolicy.issuerJwksAuth" -}}{{- end -}}
{{- $mongo = .Values.gateway.mongoBearer -}}
{{- end -}}
{{- if not (kindIs "bool" $mongo.enforceTenantAudience) }}{{- fail "gateway.mongoBearer.enforceTenantAudience must be boolean" -}}{{- end -}}
{{- if or (not (kindIs "string" $mongo.tenantAudience)) (not (trim $mongo.tenantAudience)) }}{{- fail "gateway.mongoBearer.tenantAudience must be non-empty" -}}{{- end -}}
{{- range $key := list "issuerBaseUrl" "jwksBaseUrl" "platformRealm" "audience" "cache_ttl" "cache_max_entries" "timeout" -}}
{{- if not (index $verifier $key) }}{{- fail (printf "gatewayPolicy.issuerJwksAuth.%s is required" $key) -}}{{- end -}}
{{- end -}}
{{- dict "verifier" $verifier "mongo" $mongo | toJson -}}
{{- end -}}

{{/* One verifier configuration for bootstrap payloads and standalone routes. */}}
{{- define "in-falcone.issuerJwksAuth" -}}
{{- $settings := include "in-falcone.issuerJwksSettings" . | fromJson -}}
{{- $verifier := $settings.verifier -}}
{{- $mongo := $settings.mongo -}}
{{- $issuerBase := trimSuffix "/" (tpl (tpl $verifier.issuerBaseUrl .) .) -}}
{{- $jwksBase := trimSuffix "/" (tpl (tpl $verifier.jwksBaseUrl .) .) -}}
{{- if not $issuerBase }}{{- fail "gatewayPolicy.issuerJwksAuth.issuerBaseUrl is required" -}}{{- end -}}
{{- if not $jwksBase }}{{- fail "gatewayPolicy.issuerJwksAuth.jwksBaseUrl is required" -}}{{- end -}}
{{- dict "issuer_base_url" $issuerBase "jwks_base_url" $jwksBase "platform_realm" $verifier.platformRealm "audience" $verifier.audience "tenant_audience" $mongo.tenantAudience "enforce_tenant_audience" $mongo.enforceTenantAudience "cache_ttl" $verifier.cache_ttl "cache_max_entries" $verifier.cache_max_entries "timeout" $verifier.timeout | toJson -}}
{{- end -}}

{{- define "in-falcone.bootstrapOneShotHash" -}}
{{- toJson (dict "keycloak" .Values.bootstrap.oneShot.keycloak "governanceCatalog" .Values.bootstrap.oneShot.governanceCatalog "internalNamespaces" .Values.bootstrap.oneShot.internalNamespaces) | sha256sum -}}
{{- end -}}

{{- define "in-falcone.consoleAudienceMapper" -}}
{{- $verifier := include "in-falcone.issuerJwksAuth" . | fromJson -}}
{{- dict "name" "in-falcone-audience" "protocol" "openid-connect" "protocolMapper" "oidc-audience-mapper" "consentRequired" false "config" (dict "included.custom.audience" $verifier.audience "access.token.claim" "true" "id.token.claim" "false") | toJson -}}
{{- end -}}

{{/* Inject the mapper for stored releases whose create-only clients predate #1505. */}}
{{- define "in-falcone.keycloakClient" -}}
{{- $client := deepCopy .client -}}
{{- if eq $client.clientId "in-falcone-console" -}}
{{- $mappers := list -}}
{{- range ($client.protocolMappers | default list) -}}
{{- if ne .name "in-falcone-audience" -}}{{- $mappers = append $mappers . -}}{{- end -}}
{{- end -}}
{{- $_ := set $client "protocolMappers" (append $mappers (include "in-falcone.consoleAudienceMapper" .root | fromJson)) -}}
{{- end -}}
{{- $client | toPrettyJson -}}
{{- end -}}

{{- /* ------------------------------------------------------------------ */ -}}
{{- /* Temporal (flows engine) helpers.                                    */ -}}
{{- /* Temporal is rendered by first-class umbrella templates (not via the */ -}}
{{- /* component-wrapper sub-chart, which renders only one Deployment per   */ -}}
{{- /* alias). Naming mirrors `<release>-temporal-<role>`.                  */ -}}
{{- /* ------------------------------------------------------------------ */ -}}

{{- define "in-falcone.temporal.fullname" -}}
{{- printf "%s-temporal" .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "in-falcone.temporal.roleName" -}}
{{- printf "%s-temporal-%s" .root.Release.Name .role | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "in-falcone.temporal.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version | quote }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/part-of: temporal
in-falcone.io/component: temporal
{{- end -}}

{{- define "in-falcone.temporal.roleLabels" -}}
{{- include "in-falcone.temporal.labels" . }}
app.kubernetes.io/name: temporal-{{ .role }}
app.kubernetes.io/component: temporal-{{ .role }}
temporal.io/role: {{ .role }}
{{- end -}}

{{- define "in-falcone.temporal.roleSelectorLabels" -}}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/name: temporal-{{ .role }}
temporal.io/role: {{ .role }}
{{- end -}}

{{/* Helm --reuse-values keeps historical defaults without the new UI keys.
     Default only absent keys, preserving explicit false and rejecting invalid types. */}}
{{- define "in-falcone.temporal.uiSettings" -}}
{{- $ui := .Values.temporal.ui -}}
{{- if not (kindIs "map" $ui) -}}
  {{- fail "temporal.ui must be an object with boolean enabled and disableWriteActions settings" -}}
{{- end -}}
{{- $ui = deepCopy $ui -}}
{{- range $key := list "enabled" "disableWriteActions" -}}
  {{- if hasKey $ui $key -}}
    {{- if not (kindIs "bool" (index $ui $key)) -}}
      {{- fail (printf "temporal.ui.%s must be a boolean (true or false)" $key) -}}
    {{- end -}}
  {{- else -}}
    {{- $_ := set $ui $key true -}}
  {{- end -}}
{{- end -}}
{{- if not (hasKey $ui "networkPolicy") -}}
  {{- $_ := set $ui "networkPolicy" (dict "allowedFrom" (list)) -}}
{{- else if not (kindIs "map" $ui.networkPolicy) -}}
  {{- fail "temporal.ui.networkPolicy must be an object with an allowedFrom peer list" -}}
{{- end -}}
{{- $ui | toJson -}}
{{- end -}}

{{- define "in-falcone.normalizeRepository" -}}
{{- $repository := .repository -}}
{{- $globalRegistry := trimSuffix "/" (default "" .Values.global.imageRegistry) -}}
{{- if or (eq $globalRegistry "") (eq $repository $globalRegistry) (hasPrefix (printf "%s/" $globalRegistry) $repository) -}}
{{- $repository -}}
{{- else -}}
{{- $segments := splitList "/" $repository -}}
{{- $first := first $segments -}}
{{- $hasRegistry := or (contains "." $first) (contains ":" $first) (eq $first "localhost") -}}
{{- if and $hasRegistry (gt (len $segments) 1) -}}
{{- printf "%s/%s" $globalRegistry (join "/" (rest $segments)) -}}
{{- else -}}
{{- printf "%s/%s" $globalRegistry $repository -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "in-falcone.imageNameWithTag" -}}
{{- $repo := include "in-falcone.normalizeRepository" (dict "Values" .root.Values "repository" .image.repository) -}}
{{- if .image.tag -}}
{{- printf "%s:%s" $repo .image.tag -}}
{{- else -}}
{{- $repo -}}
{{- end -}}
{{- end -}}

{{- define "in-falcone.imagePullSecrets" -}}
{{- $secrets := list -}}
{{- range (default (list) .Values.global.imagePullSecrets) -}}
  {{- if kindIs "map" . -}}
    {{- $secrets = append $secrets .name -}}
  {{- else -}}
    {{- $secrets = append $secrets . -}}
  {{- end -}}
{{- end -}}
{{- range (default (list) .Values.global.privateRegistry.pullSecretNames) -}}
  {{- $secrets = append $secrets . -}}
{{- end -}}
{{- $secrets = $secrets | uniq -}}
{{- if gt (len $secrets) 0 }}
imagePullSecrets:
{{- range $secrets }}
  - name: {{ . }}
{{- end }}
{{- end -}}
{{- end -}}

{{- /* JSON form consumed by control-plane-created Jobs. Keep normalization
       identical to in-falcone.imagePullSecrets so runtime Jobs can pull from
       the same Harbor/private registries as chart-rendered workloads. */ -}}
{{- define "in-falcone.imagePullSecretNamesJson" -}}
{{- $secrets := list -}}
{{- range (default (list) .Values.global.imagePullSecrets) -}}
  {{- if kindIs "map" . -}}
    {{- $secrets = append $secrets .name -}}
  {{- else -}}
    {{- $secrets = append $secrets . -}}
  {{- end -}}
{{- end -}}
{{- range (default (list) .Values.global.privateRegistry.pullSecretNames) -}}
  {{- $secrets = append $secrets . -}}
{{- end -}}
{{- $secrets | uniq | toJson -}}
{{- end -}}

{{- /* SeaweedFS image contract shared by the vendored subchart and dynamic
       control-plane IAM Jobs. Mirrors seaweedfs.image, including namespace
       override, global registry rewrite, and digest precedence. */ -}}
{{- define "in-falcone.seaweedfsImage" -}}
{{- $image := .Values.global.seaweedfs.image -}}
{{- $name := $image.name | toString -}}
{{- $repositoryName := $image.repository | default "" | toString -}}
{{- if $repositoryName -}}
  {{- $name = printf "%s/%s" (trimSuffix "/" $repositoryName) (base $name) -}}
{{- end -}}
{{- $repository := include "in-falcone.normalizeRepository" (dict "Values" .Values "repository" $name) -}}
{{- if $image.digest -}}
  {{- printf "%s@%s" $repository $image.digest -}}
{{- else -}}
  {{- printf "%s:%s" $repository ($image.tag | default "4.33") -}}
{{- end -}}
{{- end -}}

{{- /* Registry rewrite — mirrors component-wrapper.normalizeRepository so
       global.imageRegistry (Harbor) + airgap installs work for Temporal too, WITHOUT
       depending on the component-wrapper sub-chart's _helpers.tpl being loaded (those
       defines are absent when every wrapper alias is disabled — e.g. a temporal-only
       install). Keep behaviour identical to the wrapper helper. */ -}}
{{- define "in-falcone.temporal.normalizeRepository" -}}
{{- $repository := .repository -}}
{{- $globalRegistry := trimSuffix "/" (default "" .Values.global.imageRegistry) -}}
{{- if or (eq $globalRegistry "") (eq $repository $globalRegistry) (hasPrefix (printf "%s/" $globalRegistry) $repository) -}}
{{- $repository -}}
{{- else -}}
{{- $segments := splitList "/" $repository -}}
{{- $first := first $segments -}}
{{- $hasRegistry := or (contains "." $first) (contains ":" $first) (eq $first "localhost") -}}
{{- if and $hasRegistry (gt (len $segments) 1) -}}
{{- printf "%s/%s" $globalRegistry (join "/" (rest $segments)) -}}
{{- else -}}
{{- printf "%s/%s" $globalRegistry $repository -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- /* Render an image reference through the registry-rewrite helper so
       global.imageRegistry (Harbor) + airgap installs work for Temporal too. */ -}}
{{- define "in-falcone.temporal.image" -}}
{{- $repo := include "in-falcone.temporal.normalizeRepository" (dict "Values" .root.Values "repository" .image.repository) -}}
{{- if .image.digest -}}
{{- printf "%s@%s" $repo .image.digest -}}
{{- else -}}
{{- printf "%s:%s" $repo .image.tag -}}
{{- end -}}
{{- end -}}

{{- /* imagePullSecrets normalized exactly like the workload/bootstrap templates. */ -}}
{{- define "in-falcone.temporal.imagePullSecrets" -}}
{{- $secrets := list -}}
{{- range (default (list) .Values.global.imagePullSecrets) -}}
  {{- if kindIs "map" . -}}
    {{- $secrets = append $secrets .name -}}
  {{- else -}}
    {{- $secrets = append $secrets . -}}
  {{- end -}}
{{- end -}}
{{- range (default (list) .Values.global.privateRegistry.pullSecretNames) -}}
  {{- $secrets = append $secrets . -}}
{{- end -}}
{{- $secrets = $secrets | uniq -}}
{{- if gt (len $secrets) 0 }}
imagePullSecrets:
{{- range $secrets }}
  - name: {{ . }}
{{- end }}
{{- end -}}
{{- end -}}

{{- /* Shared persistence / visibility env for every Temporal server role + the
       schema Job. SQL visibility on PostgreSQL — NO Elasticsearch (ENABLE_ES=false). */ -}}
{{- define "in-falcone.temporal.persistenceEnv" -}}
{{- $p := .Values.temporal.persistence -}}
- name: DB
  value: {{ $p.driver | quote }}
- name: DB_PORT
  value: {{ $p.port | quote }}
- name: POSTGRES_SEEDS
  value: {{ tpl $p.host . | quote }}
- name: POSTGRES_USER
  value: {{ $p.user | quote }}
- name: POSTGRES_PWD
  {{- if $p.existingSecret }}
  valueFrom:
    secretKeyRef:
      name: {{ $p.existingSecret | quote }}
      key: {{ $p.passwordSecretKey | quote }}
  {{- else }}
  value: {{ $p.password | quote }}
  {{- end }}
- name: DBNAME
  value: {{ $p.database | quote }}
- name: VISIBILITY_DBNAME
  value: {{ $p.visibilityDatabase | quote }}
- name: ENABLE_ES
  value: "false"
- name: SQL_TLS_ENABLED
  value: {{ $p.tls.enabled | quote }}
{{- end -}}

{{/*
Upgrade semantics for GitOps renders (falcone-charts#47). Argo CD renders charts in
install mode and cannot pass --is-upgrade; global.gitops.upgradeSemantics=true makes the
chart treat such a render of an existing release as a Helm upgrade (upgrade-only gates,
pre-upgrade hooks, which Argo CD runs as PreSync). Returns "true" or "".
*/}}
{{- define "in-falcone.isUpgrade" -}}
{{- if or .Release.IsUpgrade (dig "gitops" "upgradeSemantics" false (.Values.global | default dict)) -}}true{{- end -}}
{{- end -}}

{{/* Reused release values may predate the optional alert-email block. */}}
{{- define "in-falcone.observabilityAlertEmail" -}}
{{- $defaults := dict "enabled" false "testAlert" false "smtp" (dict "host" "smtp.resend.com" "port" 587 "security" "starttls" "username" "resend" "from" "falcone@gntik.ai" "egressCIDRs" (list "0.0.0.0/0")) -}}
{{- mergeOverwrite $defaults (dig "observabilityAlertEmail" (dict) (.Values.global | default dict) | default dict) | toYaml -}}
{{- end -}}
