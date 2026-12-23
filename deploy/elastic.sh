#!/bin/sh
# Sourced by install.sh. One HPA owns each replica count. Metrics are per Pod.
elastic_resources() {
  name=$1 kind=$2 minimum=$3 maximum=$4 metric=$5 target=$6
  cat <<YAML
---
apiVersion: monitoring.coreos.com/v1
kind: PodMonitor
metadata: {name: $name, namespace: $ns}
spec:
  selector: {matchLabels: {app: $name}}
  podMetricsEndpoints:
    - {port: metrics, path: /metrics, interval: 10s, scrapeTimeout: 4s}
---
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: {name: $name, namespace: $ns}
spec:
  scaleTargetRef: {apiVersion: apps/v1, kind: $kind, name: $name}
  minReplicas: $minimum
  maxReplicas: $maximum
  metrics:
    - type: Pods
      pods:
        metric: {name: $metric}
        target: {type: AverageValue, averageValue: "$target"}
    - type: Resource
      resource:
        name: cpu
        target: {type: AverageValue, averageValue: "2"}
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0
      policies: [{type: Pods, value: 2, periodSeconds: 30}]
    scaleDown:
      stabilizationWindowSeconds: 300
      policies: [{type: Pods, value: 1, periodSeconds: 120}]
YAML
}

elastic_manifest() {
  elastic_resources superpi StatefulSet "$SUPERPI_PODS" "$SUPERPI_MAX_PODS" superpi_active_tenants "$((SUPERPI_CAPACITY * 700))m"
  if [ "$SUPERPI_EXEC_PODS" -gt 0 ]; then
    elastic_resources superpi-exec Deployment "$SUPERPI_EXEC_PODS" "$SUPERPI_EXEC_MAX_PODS" superpi_running_commands 4
  fi
}
