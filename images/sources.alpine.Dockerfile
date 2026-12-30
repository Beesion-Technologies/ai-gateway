# Copyright The Beesion AI Gateway Authors
# SPDX-License-Identifier: Apache-2.0
#
# The source code of the Alpine packages of an image, which the GPL and the LGPL require to offer with it.
# `npm run images:sources -- <image>` builds it, after the image.
ARG IMAGE
FROM ${IMAGE} AS image

FROM alpine:3.25 AS sources
RUN apk add --no-cache abuild git
COPY --from=image /lib/apk/db/installed /etc/alpine-release /image/
# For each package: its build files, from the commit of Alpine it was built with, and what they download
# (abuild checks it). Origin, commit and version are the o, c and V fields of the database of apk.
RUN set -eu; \
    export DISTFILES_MIRROR="https://distfiles.alpinelinux.org/distfiles/v$(cut -d. -f1,2 /image/alpine-release)"; \
    awk '/^V:/{v=substr($0,3)} /^o:/{o=substr($0,3)} /^c:/{c=substr($0,3)} /^$/{if(o!="")print o,c,v; o=""}' /image/installed | sort -u > /packages; \
    test -s /packages; \
    git init -q /aports; cd /aports; git remote add origin https://github.com/alpinelinux/aports.git; \
    while read -r name commit version; do \
      git fetch -q --depth 1 --filter=blob:none origin "$commit"; \
      git sparse-checkout set "main/$name"; git checkout -q "$commit"; \
      dir="/sources/$name-$version"; mkdir -p "$dir"; cp -r "main/$name/." "$dir"; \
      (cd "$dir" && SRCDEST="$dir" abuild -F fetch verify); \
      rm -rf "$dir/src"; \
    done < /packages

FROM scratch
COPY --from=sources /sources /sources
LABEL org.opencontainers.image.description="Source code of the Alpine packages. It cannot be run: extract /sources."
# "docker create" needs a command to extract the files.
CMD ["/sources"]
