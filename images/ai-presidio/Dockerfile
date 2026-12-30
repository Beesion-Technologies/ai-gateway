# Copyright The Beesion AI Gateway Authors
# SPDX-License-Identifier: Apache-2.0
#
# Presidio Analyzer for ONE language: one image per language (es / pt / en), each run as its own
# service. Built from the REPO ROOT: `npm run images:build -- ai-presidio` builds the three.
#
# Only the Analyzer is used (detection). Masking, tokens, surrogates and the reversible vault are
# done by the gateway itself.
#
# The spaCy model is NOT in the image, because some of them have licenses that this project does not
# distribute (es: GPL-3.0, pt: CC BY-SA 4.0): start.sh downloads it on first startup. Do not add it here.
FROM python:3.13-slim

ARG PRESIDIO_VERSION
ARG LANG_CODE=es

WORKDIR /app

COPY images/ai-presidio/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt "presidio-analyzer[server]==${PRESIDIO_VERSION}"

# The REST server of Presidio is not in its Python package. Update the checksums with VERSION.
ADD --chmod=644 --checksum=sha256:da121d7f752cf4ee80c3057f082902e1e143d5204e9aadd8d243739f1d4f37f2 \
    https://raw.githubusercontent.com/microsoft/presidio/${PRESIDIO_VERSION}/presidio-analyzer/app.py ./
ADD --chmod=644 --checksum=sha256:00788ea22b0bbe6052c2e28fe63cc9178a2752d2b8664f58f8681db09018f2df \
    https://raw.githubusercontent.com/microsoft/presidio/${PRESIDIO_VERSION}/presidio-analyzer/logging.ini ./

COPY images/python-notices.py images/ai-presidio/NOTICE.model /tmp/notices/
COPY LICENSE NOTICE ./
RUN python /tmp/notices/python-notices.py /tmp/notices/NOTICE.model > THIRD_PARTY_NOTICES.txt

COPY images/ai-presidio/conf/nlp-${LANG_CODE}.yaml         ./conf/nlp.yaml
COPY images/ai-presidio/conf/recognizers-${LANG_CODE}.yaml ./conf/recognizers.yaml
COPY images/ai-presidio/conf/analyzer-${LANG_CODE}.yaml    ./conf/analyzer.yaml
COPY images/ai-presidio/conf/model-${LANG_CODE}.env        ./conf/model.env
# Built-in allow list of this language (words the NER model always mistakes for
# names/places), added to every analysis by blz_app.py — see README.
COPY images/ai-presidio/conf/allow-list-${LANG_CODE}.txt   ./conf/allow-list.txt
COPY images/ai-presidio/blz_app.py images/ai-presidio/start.sh ./

RUN useradd --system --create-home appuser && mkdir /models && chown appuser /models
USER appuser
VOLUME /models

# Read by presidio's app.py (AnalyzerEngineProvider) — verify these
# env var names against the version in VERSION when changing it.
ENV NLP_CONF_FILE=/app/conf/nlp.yaml \
    RECOGNIZER_REGISTRY_CONF_FILE=/app/conf/recognizers.yaml \
    ANALYZER_CONF_FILE=/app/conf/analyzer.yaml \
    ALLOW_LIST_FILE=/app/conf/allow-list.txt \
    PYTHONPATH=/models \
    WORKERS=1 \
    PORT=3000
LABEL org.opencontainers.image.title="bee-ai-presidio" \
      org.opencontainers.image.source="https://github.com/Beesion-Technologies/ai-gateway" \
      org.opencontainers.image.licenses="Apache-2.0"
EXPOSE 3000

CMD ["./start.sh"]
