{{- define "in-falcone.alphaProof.enabled" -}}
{{- if and (eq (include "in-falcone.alphaFunctions.enabled" .) "true") (dig "enabled" false (.Values.global.alphaProof | default dict)) -}}true{{- end -}}
{{- end -}}

{{- define "in-falcone.alphaProof.bootstrap" -}}
{{- if eq (include "in-falcone.alphaProof.enabled" .) "true" }}
cat > "$invocation_dir/proof-policy.hcl" <<'FALCONE_PROOF_POLICY'
{{ range $workspace := list "functions" "flows" "dry-run" }}
{{ range $kind := list "operator" "test" }}
path "secret/data/{{ $.Values.global.alphaProof.baoPath }}/{{ $workspace }}/{{ $kind }}" {
  capabilities = ["read", "create", "update"]
}
{{ end }}
{{ end }}
FALCONE_PROOF_POLICY
bao policy write alpha-proof-seed "$invocation_dir/proof-policy.hcl" >/dev/null 2>&1 || {
  echo "Alpha proof policy provisioning failed" >&2; exit 1;
}
rm -f "$invocation_dir/proof-policy.hcl"
bao write auth/kubernetes/role/alpha-proof-seed \
  bound_service_account_names=in-falcone-alpha-proof-seed \
  bound_service_account_namespaces={{ .Release.Namespace | quote }} \
  token_policies=alpha-proof-seed token_ttl=20m token_max_ttl=20m \
  token_no_default_policy=true >/dev/null 2>&1 || {
    echo "Alpha proof identity provisioning failed" >&2; exit 1;
  }
{{- end }}
{{- end -}}
