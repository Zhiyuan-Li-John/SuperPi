# The image of the execution pods: the machine a person's cloud work runs on when they name no machine of their own.
# It holds no code of super-pi and no secret of the service: an sshd for the service's pods to come in by, bwrap to
# keep each person to their own directory, and the tools work commonly needs.
FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssh-server bubblewrap tini iproute2 ca-certificates curl wget git jq ripgrep \
    unzip zip xz-utils bzip2 procps less file tree rsync sqlite3 python3 python3-pip python3-venv build-essential \
  && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_*

# Everything here runs as this user: sshd, and inside their sandboxes the people's commands.
RUN useradd --uid 10002 --create-home --shell /bin/bash user && usermod -p '*' user && mkdir -p /workspaces && chown user /workspaces
COPY sshd_config /etc/superpi/sshd_config
COPY enter start ipv4-only sessions.cjs /usr/local/bin/
RUN chmod 755 /usr/local/bin/enter /usr/local/bin/start /usr/local/bin/ipv4-only

USER user
EXPOSE 2222
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/start"]
