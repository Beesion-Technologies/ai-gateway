#!/bin/sh
# Copyright The Beesion AI Gateway Authors
# SPDX-License-Identifier: Apache-2.0
#
# Downloads the spaCy model on first startup, into /models, and starts the server.
set -eu
. /app/conf/model.env

# Written at the end, so an interrupted download is repeated.
done_file="/models/.$MODEL_NAME-$MODEL_VERSION"
if [ ! -f "$done_file" ]; then
  echo "Downloading the spaCy model $MODEL_NAME $MODEL_VERSION (license: $MODEL_LICENSE)..."
  file="$MODEL_NAME-$MODEL_VERSION"
  pip install --quiet --no-cache-dir --no-deps --disable-pip-version-check --upgrade --target /models \
    "https://github.com/explosion/spacy-models/releases/download/$file/$file-py3-none-any.whl#sha256=$MODEL_SHA256"
  touch "$done_file"
fi

exec gunicorn -w "$WORKERS" -b "0.0.0.0:$PORT" 'blz_app:create_app()'
