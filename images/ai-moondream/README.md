# Moondream

Serves [`vikhyatk/moondream2`](https://huggingface.co/vikhyatk/moondream2) with the chat completions API of OpenAI, for the
Moondream adapter of the gateway. Images are sent as `data:` URIs, not as remote URLs.

The model (about 4 GB) is downloaded on first startup. Mount a volume at `/root/.cache/huggingface` to keep it. It runs on
CPU and needs about 8 GB of memory. With `MODEL_DTYPE=bfloat16` it needs about half, but it is slow on CPUs without support
for that format.

The model comes with its own code, which this server runs. `MODEL_REVISION` in `main.py` pins its version: review the code
of the new version before changing it.

The model is not in the image, and its license is Apache-2.0. The licenses of what the image does include are in
`/app/THIRD_PARTY_NOTICES.txt`.

## Run

```sh
npm run images:build -- ai-moondream
docker run -p 8080:8080 -v moondream:/root/.cache/huggingface localhost/bee-ai-moondream:0.1.0
```

```sh
curl http://localhost:8080/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "moondream2",
    "messages": [{
      "role": "user",
      "content": [
        {"type": "text", "text": "Describe this image."},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,<...>"}}
      ]
    }]
  }'
```

It has no authentication and ignores the `Authorization` header: do not expose it outside the network of the gateway.
