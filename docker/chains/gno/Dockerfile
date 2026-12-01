FROM        golang:1.26.0-alpine
ENV         CGO_ENABLED=0 GOOS=linux
WORKDIR     /app
RUN        apk add --no-cache git make

# The IBC realms: gno-realms master.
ADD        https://api.github.com/repos/allinbits/gno-realms/git/refs/heads/master /dev/null
RUN        git clone --depth 1 --branch master https://github.com/allinbits/gno-realms.git

# gno: the repository and commit gno-realms pins in its go.mod, which is what
# the realms are tested against. gno master does not load them. A pseudo-version
# carries the 12-char commit, which the archive endpoint resolves.
RUN        pin=$(sed -n 's|^\tgithub.com/gnolang/gno => \([^ ]*\) \(v[^ ]*\)$|\1 \2|p' gno-realms/go.mod) && \
           repo=${pin% *} && \
           ref=$(echo "${pin#* }" | sed -E 's/^v0\.0\.0-[0-9]{14}-//') && \
           test -n "$repo" -a -n "$ref" || { echo "no gno pin found in gno-realms/go.mod" >&2; exit 1; } && \
           echo "gno: $repo at $ref" && \
           mkdir gno && \
           wget -qO- "https://$repo/archive/$ref.tar.gz" | tar xz -C gno --strip-components=1 && \
           echo "$ref" > gno/GNO_REF
ENV         GNOROOT=/app/gno

WORKDIR     /app/gno/contribs/gnodev
RUN        go build -o /usr/local/bin/gnodev .
WORKDIR     /app/gno/gnovm/cmd/gno
RUN        go build -o /usr/local/bin/gno .
# Build gnoland only to generate a validator key, and pin it with gnodev's
# -validator-key-file (gnolang/gno#6259) so the chain signs with a key the
# misbehaviour e2e can read back and forge conflicting headers with. The key
# is ed25519: AtomOne's 10-gno light client accepts no other validator key.
WORKDIR     /app/gno/gno.land/cmd/gnoland
RUN        go build -o /usr/local/bin/gnoland .
RUN        gnoland secrets init -data-dir /app/gnosecrets -validator-key-type ed25519

WORKDIR    /app
RUN        git clone https://github.com/gnolang/tx-indexer.git
WORKDIR    /app/tx-indexer
RUN        	go build -o build/tx-indexer ./cmd

# The realms are served from a workspace (gnowork.toml), as in gno-realms'
# e2e/gno/Dockerfile, and their dependencies are downloaded from a gnodev of
# the pinned gno. gnodev answers RPC before every package it serves is
# queryable, so the download is retried.
RUN        mkdir /aibgno && \
           cp /app/gno-realms/gnowork.toml /aibgno/gnowork.toml && \
           cp -R /app/gno-realms/gno.land /aibgno/gno.land
RUN        download_deps() { \
               for attempt in 1 2 3 4 5 6 7 8 9 10; do \
                   gno mod download -remote-overrides gno.land=http://127.0.0.1:26657 && return 0; \
                   echo "gno mod download failed (attempt $attempt), retrying"; sleep 3; \
               done; \
               echo "gnodev log:"; cat /tmp/gnodev.log; return 1; \
           }; \
           cd /aibgno && \
           gnodev -empty-blocks \
               -paths "gno.land/p/nt/uassert/v0,gno.land/p/nt/urequire/v0,gno.land/p/nt/testutils/v0,gno.land/r/aib/ibc/core,gno.land/r/aib/ibc/apps/transfer,gno.land/r/aib/ibc/ibcgov" > /tmp/gnodev.log 2>&1 & \
           gnodev_pid=$!; \
           while ! wget -q -O- 'http://127.0.0.1:26657/abci_query?path=%22.app/version%22' 2>/dev/null | grep -q '"response"'; do \
               kill -0 "$gnodev_pid" 2>/dev/null || { echo "gnodev exited before becoming ready:"; cat /tmp/gnodev.log; exit 1; }; \
               sleep 1; \
           done && \
           gno clean -modcache=true && \
           cd /aibgno/gno.land/r/aib/ibc/apps/transfer && \
           download_deps && \
           cd /aibgno/gno.land/r/aib/ibc/ibcgov && \
           download_deps

# The packages gnodev loads at genesis: the list gno-realms' own e2e chain
# uses, read from its entrypoint so that a realm added or moved there is
# picked up here. Every package a transaction imports must be in it: gnodev
# reloads the node, resetting the chain, when a transaction references one it
# has not loaded.
RUN        sed -n 's/^ *-paths "\(.*\)"$/\1/p' /app/gno-realms/e2e/gno/entrypoint.sh > /app/gnodev-paths && \
           test -s /app/gnodev-paths || { echo "no -paths found in gno-realms/e2e/gno/entrypoint.sh" >&2; exit 1; } && \
           cat /app/gnodev-paths

RUN        echo '#!/bin/sh' > /app/entrypoint.sh && \
           echo 'set -e' >> /app/entrypoint.sh && \
           echo 'if [ -z "$GNO_RELAYER_ADDRESS" ]; then echo "ERROR: GNO_RELAYER_ADDRESS environment variable is not set" >&2; exit 1; fi' >> /app/entrypoint.sh && \
           echo 'cd /aibgno' >> /app/entrypoint.sh && \
           echo '/usr/local/bin/gnodev local -validator-key-file /app/gnosecrets/priv_validator_key.json -paths "$(cat /app/gnodev-paths)" -empty-blocks -no-watch -v -add-account $GNO_RELAYER_ADDRESS=1000000000000ugnot -node-rpc-listener 0.0.0.0:26657 -web-listener 0.0.0.0:8888 &' >> /app/entrypoint.sh && \
           echo "/app/tx-indexer/build/tx-indexer start --remote http://127.0.0.1:26657 --listen-address 0.0.0.0:8546 --db-path /app/tx-indexer/indexer-db" >> /app/entrypoint.sh && \
           chmod +x /app/entrypoint.sh
EXPOSE 8888
EXPOSE 8546
EXPOSE 26657
ENTRYPOINT  ["/app/entrypoint.sh"]
