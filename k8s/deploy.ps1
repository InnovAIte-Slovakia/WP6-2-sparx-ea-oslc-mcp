param(
  [string]$Namespace = "ea-mcp",
  [string]$Image = "ea-mcp:latest",
  [string]$SecretFile = "k8s/secret.yaml"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $SecretFile)) {
  Write-Error "Missing $SecretFile. Copy k8s/secret.example.yaml to k8s/secret.yaml and fill credentials."
}

kubectl apply -f k8s/namespace.yaml
kubectl apply -f $SecretFile
kubectl apply -f k8s/configmap.yaml
kubectl apply -f k8s/deployment.yaml
kubectl apply -f k8s/service.yaml
kubectl apply -f k8s/ingress.yaml
kubectl apply -f k8s/hpa.yaml

kubectl -n $Namespace set image deployment/ea-mcp ea-mcp=$Image
kubectl -n $Namespace rollout status deployment/ea-mcp --timeout=120s
