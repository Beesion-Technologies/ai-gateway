# Copyright The Beesion AI Gateway Authors
# SPDX-License-Identifier: Apache-2.0
FROM python:3.10-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
# CPU-only torch wheel — the default index pulls the CUDA build, which is
# ~2GB heavier and unused since the model runs on CPU.
RUN pip install --no-cache-dir -r requirements.txt \
    --extra-index-url https://download.pytorch.org/whl/cpu

# The model weights (~4GB) are not in the image: they are downloaded on first startup into the
# Hugging Face cache (see main.py). Mount a volume there to keep them.
COPY main.py .

EXPOSE 8080

# Single worker: the model is loaded once per worker process, so more
# workers means more copies of a multi-GB model in memory, not more
# concurrency — CPU inference is compute-bound and asyncio.to_thread in
# main.py already keeps the event loop free between requests.
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8080", "--workers", "1"]
