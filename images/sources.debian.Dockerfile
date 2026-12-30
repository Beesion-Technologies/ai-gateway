# Copyright The Beesion AI Gateway Authors
# SPDX-License-Identifier: Apache-2.0
#
# The source code of the Debian packages of an image, which the GPL and the LGPL require to offer with it.
# `npm run images:sources -- <image>` builds it, after the image.
ARG IMAGE
FROM ${IMAGE} AS sources
USER root
RUN set -eu; \
    dpkg-query -W -f '${source:Package}=${source:Version}\n' | sort -u > /packages; \
    sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/debian.sources; \
    apt-get update -qq; mkdir /sources; cd /sources; \
    apt-get source -qq --download-only --only-source $(cat /packages); \
    test "$(ls *.dsc | wc -l)" -eq "$(wc -l < /packages)"

FROM scratch
COPY --from=sources /sources /sources
LABEL org.opencontainers.image.description="Source code of the Debian packages. It cannot be run: extract /sources."
# "docker create" needs a command to extract the files.
CMD ["/sources"]
