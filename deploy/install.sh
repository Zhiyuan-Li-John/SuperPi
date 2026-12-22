#!/bin/sh
# Puts super-pi on a server's K3s, as .env says (see .env.example): builds the images of the service's pods and of the
# execution pods, brings them and the proxy's there, makes the data, backup and work directories, and applies the
# deployment. The same command installs, upgrades, and changes settings.
#
#   deploy/install.sh [path to the .env file]
#
# Run it on a machine that has Docker and reaches the server by ssh.
set -eu
cd "$(dirname "$0")/.."
config=${1:-.env}
[ -f "$config" ] || { echo "no $config: copy .env.example to .env and fill it in" >&2; exit 2; }
set -a; . "./$config"; set +a

need() { eval "value=\${$1:-}"; [ -n "$value" ] || { echo "$1 is not set in $config" >&2; exit 2; }; }
for name in SUPERPI_SERVER SUPERPI_SERVER_USER SUPERPI_SERVER_PASSWORD SUPERPI_PODS SUPERPI_CAPACITY SUPERPI_WORKERS SUPERPI_SUBAGENTS SUPERPI_IDLE_SECONDS \
  SUPERPI_CPU_REQUEST SUPERPI_CPU_LIMIT SUPERPI_MEMORY_REQUEST SUPERPI_MEMORY_LIMIT SUPERPI_DATA_DIR SUPERPI_BACKUP_DIR SUPERPI_BACKUP_SCHEDULE \
  SUPERPI_TIMEZONE SUPERPI_BACKUP_KEEP SUPERPI_PORT SUPERPI_NAMESPACE \
  SUPERPI_EXEC_PODS SUPERPI_EXEC_CPU_REQUEST SUPERPI_EXEC_CPU_LIMIT SUPERPI_EXEC_MEMORY_REQUEST SUPERPI_EXEC_MEMORY_LIMIT SUPERPI_WORK_DIR \
  SUPERPI_ADMIN_PHONES SUPERPI_SMS_URL SUPERPI_SMS_SECRET SUPERPI_SMS_DAILY; do need "$name"; done
number() { eval "value=\$$1"; case "$value" in ''|*[!0-9]*) echo "$1 must be a whole number" >&2; exit 2;; esac; }
for name in SUPERPI_PODS SUPERPI_CAPACITY SUPERPI_WORKERS SUPERPI_SUBAGENTS SUPERPI_IDLE_SECONDS SUPERPI_BACKUP_KEEP SUPERPI_PORT SUPERPI_EXEC_PODS SUPERPI_SMS_DAILY; do number "$name"; done
printf '%s' "$SUPERPI_ADMIN_PHONES" | grep -Eq '^1[3-9][0-9]{9}(,1[3-9][0-9]{9})*$' || { echo "SUPERPI_ADMIN_PHONES is phone numbers of 11 digits, with commas between them" >&2; exit 2; }
for name in SUPERPI_PODS SUPERPI_CAPACITY SUPERPI_WORKERS SUPERPI_SUBAGENTS; do eval "value=\$$name"; [ "$value" -ge 1 ] || { echo "$name must be at least 1" >&2; exit 2; }; done
# What one person's use of the models may cost in a day, in dollars; nobody is limited without it.
case "${SUPERPI_DAILY_USD:-}" in *[!0-9.]*|*.*.*|.) echo "SUPERPI_DAILY_USD is a number of dollars above 0, or empty for no limit" >&2; exit 2;; esac
case "${SUPERPI_DAILY_USD:-}" in ''|*[1-9]*) ;; *) echo "SUPERPI_DAILY_USD is a number of dollars above 0, or empty for no limit" >&2; exit 2;; esac
[ "$SUPERPI_PORT" -ge 30000 ] && [ "$SUPERPI_PORT" -le 32767 ] || { echo "SUPERPI_PORT must be from 30000 to 32767" >&2; exit 2; }
device_url=${SUPERPI_DEVICE_URL:-ws://$SUPERPI_SERVER:$SUPERPI_PORT/device/connect}
case "$device_url" in none|ws://?*/device/connect|wss://?*/device/connect) ;; *) echo "SUPERPI_DEVICE_URL is none, or a ws:// or wss:// URL that ends in /device/connect" >&2; exit 2;; esac
case "$SUPERPI_DATA_DIR" in /*) ;; *) echo "SUPERPI_DATA_DIR is an absolute path" >&2; exit 2;; esac
case "$SUPERPI_BACKUP_DIR" in /*) ;; *) echo "SUPERPI_BACKUP_DIR is an absolute path" >&2; exit 2;; esac
[ "$SUPERPI_DATA_DIR" != "$SUPERPI_BACKUP_DIR" ] || { echo "the backup directory must not be the data directory" >&2; exit 2; }
case "$SUPERPI_WORK_DIR" in /*) ;; *) echo "SUPERPI_WORK_DIR is an absolute path" >&2; exit 2;; esac
case "$SUPERPI_WORK_DIR" in "$SUPERPI_DATA_DIR"|"$SUPERPI_DATA_DIR"/*|"$SUPERPI_BACKUP_DIR"|"$SUPERPI_BACKUP_DIR"/*) echo "the work directory must be outside the data and backup directories" >&2; exit 2;; esac

# ssh asks this program for the password when the server has no key of ours; sudo reads it from its input.
ask=$(mktemp); keys=$(mktemp -d); trap 'rm -rf "$ask" "$keys"' EXIT
printf '#!/bin/sh\nprintf "%%s\\n" "$SUPERPI_SERVER_PASSWORD"\n' > "$ask"; chmod 700 "$ask"
export SUPERPI_SERVER_PASSWORD
on() { SSH_ASKPASS="$ask" SSH_ASKPASS_REQUIRE=prefer ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 "$SUPERPI_SERVER_USER@$SUPERPI_SERVER" "$@"; }
root() { printf '%s\n' "$SUPERPI_SERVER_PASSWORD" | on "sudo -S -p '' sh -c '$1'"; }

echo "checking $SUPERPI_SERVER"
on 'kubectl get nodes >/dev/null' || { echo "kubectl does not work for $SUPERPI_SERVER_USER on $SUPERPI_SERVER" >&2; exit 1; }
ns=$SUPERPI_NAMESPACE
ports=$(on "kubectl get svc -A -o jsonpath='{range .items[*]}{.metadata.namespace}/{.metadata.name}:{.spec.ports[*].nodePort}{\"\\n\"}{end}'")
taken=$(echo "$ports" | grep -E ":(.* )?$SUPERPI_PORT( |\$)" | grep -v "^$ns/superpi-web:" || true)
[ -z "$taken" ] || { echo "port $SUPERPI_PORT is taken by $taken" >&2; exit 1; }

tag=super-pi:$(git rev-parse --short HEAD)$(git diff --quiet HEAD -- . ':!deploy' ':!.env.example' || echo -dirty-$(date +%H%M%S))
echo "building $tag and bringing it to the server"
# The device's program is named by what it is built from, so that it is built again only when that changed.
docker build -q --build-arg DEVICE_VERSION="$(cat device/*.go device/go.mod device/go.sum device/build.sh | cksum | cut -d' ' -f1)" -t "$tag" . >/dev/null
# Which model thinks where is in the LLM_ variables, with the keys of the providers they name: the service reads them
# as it starts, and here first, so that what is written wrong stops the installation and not the pods.
llm_names=$(sed -n 's/^\(LLM_[A-Z_]*\)=.*/\1/p' "$config" | sort -u)
docker run --rm -e DEEPSEEK_API_KEY -e OPENAI_API_KEY $(for name in $llm_names; do printf ' -e %s' "$name"; done) "$tag" node --no-warnings -e \
  "import('/app/src/llm.ts').then(({ llm, minded }) => console.log('models: ' + minded(llm(process.env).minds))).catch((error) => { console.error(error.message); process.exit(2) })"
llm_env=$(for name in $llm_names; do [ "$name" = LLM_LOCAL_KEY ] || { eval "value=\$$name"; printf '\n  %s: "%s"' "$name" "$value"; }; done)
docker save "$tag" | gzip | on 'cat > /tmp/super-pi-image.tar.gz'
root "gunzip -c /tmp/super-pi-image.tar.gz | k3s ctr images import - >/dev/null; rm -f /tmp/super-pi-image.tar.gz"
# The pods run as user 10001, and only that user reads people's data and its copies.
root "mkdir -p $SUPERPI_DATA_DIR $SUPERPI_BACKUP_DIR && chown 10001:10001 $SUPERPI_DATA_DIR $SUPERPI_BACKUP_DIR && chmod 700 $SUPERPI_DATA_DIR $SUPERPI_BACKUP_DIR"
block() { sed 's/^/    /' "$1"; }

# The proxy in front of the pods is nginx as it is published, brought over only when the server does not have it.
proxy_image=nginx:1.30-alpine
if ! root "k3s ctr images ls -q | grep -qx docker.io/library/$proxy_image"; then
  echo "bringing $proxy_image to the server"
  docker image inspect "$proxy_image" >/dev/null 2>&1 || docker pull -q "$proxy_image" >/dev/null
  docker save "$proxy_image" | gzip | on 'cat > /tmp/super-pi-proxy-image.tar.gz'
  root "gunzip -c /tmp/super-pi-proxy-image.tar.gz | k3s ctr images import - >/dev/null; rm -f /tmp/super-pi-proxy-image.tar.gz"
fi


# The execution pods: the machine people's work runs on when it names no machine of theirs. Their image changes rarely,
# so it is named by what it is built from, and brought over only when the server does not have it.
exec_objects= exec_env= exec_mounts= exec_volumes= key_objects=
if [ "$SUPERPI_EXEC_PODS" -ge 1 ]; then
  exec_tag=super-pi-exec:$(cat deploy/exec/* | cksum | cut -d' ' -f1)
  if ! root "k3s ctr images ls -q | grep -qx docker.io/library/$exec_tag"; then
    echo "building $exec_tag and bringing it to the server"
    docker build -q -t "$exec_tag" deploy/exec >/dev/null
    docker save "$exec_tag" | gzip | on 'cat > /tmp/super-pi-exec-image.tar.gz'
    root "gunzip -c /tmp/super-pi-exec-image.tar.gz | k3s ctr images import - >/dev/null; rm -f /tmp/super-pi-exec-image.tar.gz"
  fi
  # People's files there, each person's in a directory of their own, which only the execution pods' user reads.
  root "mkdir -p $SUPERPI_WORK_DIR && chown 10002:10002 $SUPERPI_WORK_DIR && chmod 700 $SUPERPI_WORK_DIR"
  # Two key pairs, made once: the service's pods hold the private key the execution pods let in, and know them by their
  # host key; the execution pods hold their host key and the service's public key. Neither side holds the other's secret.
  if ! on "kubectl -n $ns get secret superpi-exec-host superpi-exec-client >/dev/null 2>&1"; then
    ssh-keygen -q -t ed25519 -N '' -C superpi-exec -f "$keys/host_key"
    ssh-keygen -q -t ed25519 -N '' -C superpi-service -f "$keys/client_key"
    key_objects=$(cat <<KEYS
---
apiVersion: v1
kind: Secret
metadata: {name: superpi-exec-host, namespace: $ns}
stringData:
  host_key: |
$(block "$keys/host_key")
  authorized_keys: |
$(block "$keys/client_key.pub")
---
apiVersion: v1
kind: Secret
metadata: {name: superpi-exec-client, namespace: $ns}
stringData:
  client_key: |
$(block "$keys/client_key")
  host_key.pub: "$(cut -d' ' -f1,2 "$keys/host_key.pub")"
KEYS
)
  fi
  exec_env='
            - {name: CLOUD_HOST, value: "superpi-exec:2222"}
            - {name: CLOUD_KEY, value: /run/secrets/superpi-exec/client_key}
            - {name: CLOUD_HOST_KEY, valueFrom: {secretKeyRef: {name: superpi-exec-client, key: host_key.pub}}}'
  exec_mounts=', {name: exec-key, mountPath: /run/secrets/superpi-exec, readOnly: true}'
  exec_volumes='
        # The service'"'"'s key for the execution pods: a file of root that the pod'"'"'s group reads, which ssh accepts.
        - {name: exec-key, secret: {secretName: superpi-exec-client, defaultMode: 0440, items: [{key: client_key, path: client_key}]}}'
  exec_objects=$(cat <<EXEC
---
# By which the service's pods reach the execution pods: any of them, since each sees every person's directory.
apiVersion: v1
kind: Service
metadata: {name: superpi-exec, namespace: $ns}
spec:
  selector: {app: superpi-exec}
  ports: [{port: 2222}]
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: superpi-exec, namespace: $ns}
spec:
  replicas: $SUPERPI_EXEC_PODS
  selector: {matchLabels: {app: superpi-exec}}
  template:
    metadata:
      labels: {app: superpi-exec}
    spec:
      # What bwrap needs to make a sandbox as a plain user, as tried on this cluster: a user namespace of the pod's own,
      # /proc not masked, and no seccomp or AppArmor profile, with every capability dropped and no way to gain one. The
      # node's AppArmor lets the program at /usr/bin/bwrap make user namespaces (/etc/apparmor.d/bwrap).
      hostUsers: false
      automountServiceAccountToken: false
      enableServiceLinks: false
      terminationGracePeriodSeconds: 10
      securityContext: {runAsNonRoot: true, runAsUser: 10002, runAsGroup: 10002, seccompProfile: {type: Unconfined}, appArmorProfile: {type: Unconfined}}
      initContainers:
        # Takes IPv6 off the pod, which the network policy below does not cover: root only of the pod's own user
        # namespace, with the one right to change the pod's network.
        - name: ipv4-only
          image: $exec_tag
          imagePullPolicy: Never
          command: [/usr/local/bin/ipv4-only]
          securityContext: {runAsNonRoot: false, runAsUser: 0, runAsGroup: 0, allowPrivilegeEscalation: false, capabilities: {drop: [ALL], add: [NET_ADMIN]}}
      containers:
        - name: exec
          image: $exec_tag
          imagePullPolicy: Never
          ports: [{containerPort: 2222}]
          readinessProbe: {tcpSocket: {port: 2222}, periodSeconds: 20}
          resources: {requests: {cpu: "$SUPERPI_EXEC_CPU_REQUEST", memory: "$SUPERPI_EXEC_MEMORY_REQUEST"}, limits: {cpu: "$SUPERPI_EXEC_CPU_LIMIT", memory: "$SUPERPI_EXEC_MEMORY_LIMIT"}}
          securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}, procMount: Unmasked}
          volumeMounts: [{name: keys, mountPath: /run/secrets/superpi-exec, readOnly: true}, {name: work, mountPath: /workspaces}]
      volumes:
        - {name: keys, secret: {secretName: superpi-exec-host}}
        # Nothing of the service's data: only people's work directories.
        - {name: work, hostPath: {path: $SUPERPI_WORK_DIR, type: Directory}}
---
# Only the service's pods come in, by ssh. What runs there reaches the internet and the name service: nothing of the
# cluster, of the server, or of the networks around it. This is of IPv4; the pods have no IPv6 (see deploy/exec/ipv4-only).
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: superpi-exec, namespace: $ns}
spec:
  podSelector: {matchLabels: {app: superpi-exec}}
  policyTypes: [Ingress, Egress]
  ingress:
    - from: [{podSelector: {matchLabels: {app: superpi}}}]
      ports: [{protocol: TCP, port: 2222}]
  egress:
    - to: [{namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: kube-system}}, podSelector: {matchLabels: {k8s-app: kube-dns}}}]
      ports: [{protocol: UDP, port: 53}, {protocol: TCP, port: 53}]
    - to: [{ipBlock: {cidr: 0.0.0.0/0, except: [10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16]}}] # gitleaks:allow
EXEC
)
fi

peers=$(i=0; while [ $i -lt "$SUPERPI_PODS" ]; do printf 'superpi-%s,' $i; i=$((i + 1)); done | sed 's/,$//')
# People's devices connect to the service on the page's port, as WebSockets: any pod takes them, and the others find a
# device at the pod it reached. The URL is the one from where the devices are, which is wss:// where TLS ends before
# the server's port.
device_env=
[ "$device_url" = none ] || device_env="
  DEVICE_URL: \"$device_url\""
settings=$(grep -v -E '^(SUPERPI_SERVER_PASSWORD|DEEPSEEK_API_KEY|OPENAI_API_KEY|LLM_LOCAL_KEY|TDAI_CORE_KEY|TDAI_KNOWLEDGE_KEY)=' "$config" | cksum | cut -d' ' -f1)

on 'kubectl apply -f -' <<MANIFEST
apiVersion: v1
kind: Namespace
metadata:
  name: $ns
---
apiVersion: v1
kind: Secret
metadata: {name: superpi, namespace: $ns}
stringData:
  DEEPSEEK_API_KEY: "${DEEPSEEK_API_KEY:-}"
  OPENAI_API_KEY: "${OPENAI_API_KEY:-}"
  LLM_LOCAL_KEY: "${LLM_LOCAL_KEY:-}"
  TDAI_CORE_KEY: "${TDAI_CORE_KEY:-}"
  TDAI_KNOWLEDGE_KEY: "${TDAI_KNOWLEDGE_KEY:-}"
  SMS_SECRET: "$SUPERPI_SMS_SECRET"
---
# The settings as they are in force, from the .env file.
apiVersion: v1
kind: ConfigMap
metadata: {name: superpi, namespace: $ns}
data:
  PEERS: "$peers"
  PEER_URL: "http://{pod}.superpi:8080"
  CAPACITY: "$SUPERPI_CAPACITY"
  WORKERS: "$SUPERPI_WORKERS"
  SUBAGENTS: "$SUPERPI_SUBAGENTS"
  DAILY_USD: "${SUPERPI_DAILY_USD:-}"
  HIBERNATE_MS: "$((SUPERPI_IDLE_SECONDS * 1000))"
  DATA_DIR: /var/lib/superpi
  SUPERPI_ROUTER_DIRECT: "${SUPERPI_ROUTER_DIRECT:-0}"
  SUPERPI_LOCAL_RECALL: "${SUPERPI_LOCAL_RECALL:-0}"
  TDAI_CONFIG: "${TDAI_CONFIG:-}"
  ADMIN_PHONES: "$SUPERPI_ADMIN_PHONES"
  SMS_URL: "$SUPERPI_SMS_URL"
  SMS_DAILY: "$SUPERPI_SMS_DAILY"
  # Requests come through the proxy, which says where each came from.
  PROXIED: "1"$device_env$llm_env
---
# By which the pods reach each other by name, as superpi-2.superpi: also one that is not ready yet, or is going down.
apiVersion: v1
kind: Service
metadata: {name: superpi, namespace: $ns}
spec:
  clusterIP: None
  publishNotReadyAddresses: true
  selector: {app: superpi}
  ports: [{name: web, port: 8080}]
---
# By which the proxy reaches the pods: any of them that is ready, and a pod passes on what another one holds.
apiVersion: v1
kind: Service
metadata: {name: superpi-pods, namespace: $ns}
spec:
  selector: {app: superpi}
  ports: [{port: 8080}]
---
# By which people and their devices reach the service: the proxy, on the server's port. Local leaves a request the
# address it came from, which the proxy tells the pods; the proxy is on the node people come to.
apiVersion: v1
kind: Service
metadata: {name: superpi-web, namespace: $ns}
spec:
  type: NodePort
  externalTrafficPolicy: Local
  selector: {app: superpi-proxy}
  ports: [{port: 8080, nodePort: $SUPERPI_PORT}]
---
apiVersion: v1
kind: ConfigMap
metadata: {name: superpi-proxy, namespace: $ns}
data:
  nginx.conf: |
$(block deploy/proxy/nginx.conf)
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: superpi-proxy, namespace: $ns}
spec:
  selector: {matchLabels: {app: superpi-proxy}}
  template:
    metadata:
      labels: {app: superpi-proxy}
      # A change of its configuration starts it again: the new one is ready before the old one goes.
      annotations: {superpi/settings: "$(cksum < deploy/proxy/nginx.conf | cut -d' ' -f1)"}
    spec:
      automountServiceAccountToken: false
      enableServiceLinks: false
      # Pages and devices hold their connections open, and come again by themselves.
      terminationGracePeriodSeconds: 10
      securityContext: {runAsNonRoot: true, runAsUser: 101, runAsGroup: 101, seccompProfile: {type: RuntimeDefault}}
      containers:
        - name: proxy
          image: $proxy_image
          imagePullPolicy: Never
          command: [nginx, -g, "daemon off;"]
          ports: [{containerPort: 8080}]
          readinessProbe: {tcpSocket: {port: 8080}, periodSeconds: 5}
          resources: {requests: {cpu: 50m, memory: 32Mi}, limits: {cpu: "1", memory: 256Mi}}
          securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: [ALL]}}
          volumeMounts: [{name: config, mountPath: /etc/nginx/nginx.conf, subPath: nginx.conf, readOnly: true}, {name: tmp, mountPath: /tmp}]
      volumes:
        - {name: config, configMap: {name: superpi-proxy}}
        - {name: tmp, emptyDir: {}}
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: superpi, namespace: $ns}
spec:
  serviceName: superpi
  replicas: $SUPERPI_PODS
  podManagementPolicy: Parallel
  selector: {matchLabels: {app: superpi}}
  template:
    metadata:
      labels: {app: superpi}
      # A change of the settings starts the pods again, one after the other.
      annotations: {superpi/settings: "$settings"}
    spec:
      # A pod that goes down closes its tenants first, and leaves those with work under way to the others.
      terminationGracePeriodSeconds: 60
      automountServiceAccountToken: false
      securityContext: {runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, seccompProfile: {type: RuntimeDefault}}
      containers:
        - name: superpi
          image: $tag
          imagePullPolicy: Never
          envFrom: [{configMapRef: {name: superpi}}, {secretRef: {name: superpi}}]
          env:
            - {name: POD_NAME, valueFrom: {fieldRef: {fieldPath: metadata.name}}}$exec_env
          ports: [{containerPort: 8080}]
          readinessProbe: {httpGet: {path: /api/health, port: 8080}, periodSeconds: 5}
          livenessProbe: {httpGet: {path: /api/health, port: 8080}, periodSeconds: 20, failureThreshold: 6, initialDelaySeconds: 30}
          resources: {requests: {cpu: "$SUPERPI_CPU_REQUEST", memory: "$SUPERPI_MEMORY_REQUEST"}, limits: {cpu: "$SUPERPI_CPU_LIMIT", memory: "$SUPERPI_MEMORY_LIMIT"}}
          # Nothing a model asks for runs here, so the container needs nothing beyond a plain user's rights.
          securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
          volumeMounts: [{name: data, mountPath: /var/lib/superpi}$exec_mounts]
      volumes:
        # Everything that lasts, in a directory of the server itself: removing this deployment leaves it there.
        - name: data
          hostPath: {path: $SUPERPI_DATA_DIR, type: Directory}$exec_volumes
---
# Copies the data directory to the backup directory, and removes the oldest copies beyond those to keep.
apiVersion: batch/v1
kind: CronJob
metadata: {name: superpi-backup, namespace: $ns}
spec:
  schedule: "$SUPERPI_BACKUP_SCHEDULE"
  timeZone: "$SUPERPI_TIMEZONE"
  concurrencyPolicy: Forbid
  successfulJobsHistoryLimit: 2
  failedJobsHistoryLimit: 3
  jobTemplate:
    spec:
      backoffLimit: 1
      template:
        metadata: {labels: {app: superpi-backup}}
        spec:
          restartPolicy: Never
          securityContext: {runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, seccompProfile: {type: RuntimeDefault}}
          containers:
            - name: backup
              image: $tag
              imagePullPolicy: Never
              command: [node, --no-warnings, src/backup.ts, /data, /backups, "$SUPERPI_BACKUP_KEEP"]
              securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
              volumeMounts: [{name: data, mountPath: /data}, {name: backups, mountPath: /backups}]
          volumes:
            - {name: data, hostPath: {path: $SUPERPI_DATA_DIR, type: Directory}}
            - {name: backups, hostPath: {path: $SUPERPI_BACKUP_DIR, type: Directory}}
---
# Only the proxy and the pods themselves come in to the pods, which believe what the proxy says of where a request came
# from. The pods reach each other and the execution pods, and the model's provider: nothing else of the cluster, and
# nothing of the networks around it. People's devices connect to the pods; the pods never connect to a machine of a person's.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: superpi, namespace: $ns}
spec:
  podSelector: {matchLabels: {app: superpi}}
  policyTypes: [Ingress, Egress]
  ingress:
    - from: [{podSelector: {matchLabels: {app: superpi}}}, {podSelector: {matchLabels: {app: superpi-proxy}}}]
      ports: [{protocol: TCP, port: 8080}]
  egress:
    - to: [{podSelector: {}}]
    - to: [{namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: kube-system}}}]
      ports: [{protocol: UDP, port: 53}, {protocol: TCP, port: 53}]
    - to: [{ipBlock: {cidr: 0.0.0.0/0, except: [10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16]}}] # gitleaks:allow
---
# Anyone comes in to the proxy; it reaches the pods and the name service, and nothing else.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: superpi-proxy, namespace: $ns}
spec:
  podSelector: {matchLabels: {app: superpi-proxy}}
  policyTypes: [Ingress, Egress]
  ingress:
    - ports: [{protocol: TCP, port: 8080}]
  egress:
    - to: [{podSelector: {matchLabels: {app: superpi}}}]
      ports: [{protocol: TCP, port: 8080}]
    - to: [{namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: kube-system}}, podSelector: {matchLabels: {k8s-app: kube-dns}}}]
      ports: [{protocol: UDP, port: 53}, {protocol: TCP, port: 53}]
---
# The backup reaches nothing.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: superpi-backup, namespace: $ns}
spec:
  podSelector: {matchLabels: {app: superpi-backup}}
  policyTypes: [Egress]
$key_objects
$exec_objects
MANIFEST
# Devices had a port of their own before they came to the page's: its service goes, and the node port with it.
on "kubectl -n $ns delete service/superpi-devices --ignore-not-found >/dev/null"
# Without execution pods, none stay from an earlier setting; people's files stay in the work directory.
if [ "$SUPERPI_EXEC_PODS" -ge 1 ]; then on "kubectl -n $ns rollout status deployment/superpi-exec --timeout=300s"
else on "kubectl -n $ns delete deployment/superpi-exec service/superpi-exec networkpolicy/superpi-exec --ignore-not-found >/dev/null"; fi
on "kubectl -n $ns rollout status statefulset/superpi --timeout=300s"
on "kubectl -n $ns rollout status deployment/superpi-proxy --timeout=120s"
echo "people sign in with a code sent to their phone; the administrators are $SUPERPI_ADMIN_PHONES"
[ "$device_url" = none ] || echo "people's devices connect to $device_url"
echo "super-pi answers at http://$SUPERPI_SERVER:$SUPERPI_PORT: $SUPERPI_PODS pods, $((SUPERPI_PODS * SUPERPI_CAPACITY)) people at work at a time; data in $SUPERPI_DATA_DIR, copies in $SUPERPI_BACKUP_DIR; $SUPERPI_EXEC_PODS execution pods, people's work in $SUPERPI_WORK_DIR"
