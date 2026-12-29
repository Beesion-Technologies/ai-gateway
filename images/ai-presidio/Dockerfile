# Copyright The Beesion AI Gateway Authors
# SPDX-License-Identifier: Apache-2.0
#
# Presidio Analyzer for ONE language: one image per language (es / pt / en), each run as its own
# service. `npm run images:build -- ai-presidio` builds the three.
#
# Only the Analyzer is used (detection). Masking, tokens, surrogates and the reversible vault are
# done by the gateway itself.
ARG PRESIDIO_VERSION=2.2.358
FROM mcr.microsoft.com/presidio-analyzer:${PRESIDIO_VERSION}

ARG LANG_CODE=es
ARG SPACY_MODEL=es_core_news_md

# `md` models (~40MB) instead of `lg` (~500MB): about half the RAM.
# The base image runs Presidio inside a poetry virtualenv (WORKDIR
# /usr/bin/presidio-analyzer): plain `python` doesn't have spaCy.
RUN poetry run python -m spacy download ${SPACY_MODEL}

COPY conf/nlp-${LANG_CODE}.yaml         /app/conf/nlp.yaml
COPY conf/recognizers-${LANG_CODE}.yaml /app/conf/recognizers.yaml
COPY conf/analyzer-${LANG_CODE}.yaml    /app/conf/analyzer.yaml
# Built-in allow list of this language (words the NER model always mistakes for
# names/places), added to every analysis by blz_app.py — see README.
COPY conf/allow-list-${LANG_CODE}.txt  /app/conf/allow-list.txt
COPY blz_app.py                         ./blz_app.py

# Read by presidio-analyzer's app.py (AnalyzerEngineProvider) — verify these
# env var names against the PRESIDIO_VERSION pinned above when bumping it.
ENV NLP_CONF_FILE=/app/conf/nlp.yaml \
    RECOGNIZER_REGISTRY_CONF_FILE=/app/conf/recognizers.yaml \
    ANALYZER_CONF_FILE=/app/conf/analyzer.yaml \
    ALLOW_LIST_FILE=/app/conf/allow-list.txt \
    PORT=3000

# Same as the base image's command, but through blz_app (built-in allow list).
CMD ["/bin/sh", "-c", "poetry run gunicorn -w $WORKERS -b 0.0.0.0:$PORT 'blz_app:create_app()'"]
