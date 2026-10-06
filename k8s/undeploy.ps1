param(
  [string]$Namespace = "ea-mcp"
)

$ErrorActionPreference = "Stop"

kubectl delete -f k8s/hpa.yaml --ignore-not-found
kubectl delete -f k8s/ingress.yaml --ignore-not-found
kubectl delete -f k8s/service.yaml --ignore-not-found
kubectl delete -f k8s/deployment.yaml --ignore-not-found
kubectl delete -f k8s/configmap.yaml --ignore-not-found
kubectl delete secret ea-mcp-secret -n $Namespace --ignore-not-found
