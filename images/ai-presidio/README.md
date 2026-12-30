# Presidio

[Microsoft Presidio Analyzer](https://microsoft.github.io/presidio/) with one language per image (`es`, `pt`, `en`), for the
`presidio` filter of Secure Data in the gateway.

- It only detects. The gateway does the masking, the tokens, the replacement data and the vault.
- Each image has the configuration of its language. The spaCy model is downloaded on first startup (see [Model](#model)).
- Only the recognizer of names is enabled (`PERSON`, `LOCATION`, `NRP`). The `regex` filter of the gateway covers the rest.

## Run

```sh
npm run images:build -- ai-presidio
docker run --rm -d -p 5002:3000 -v presidio-es:/models --name presidio-es localhost/bee-ai-presidio:2.2.358-es
curl -s localhost:5002/analyze -H 'Content-Type: application/json' \
  -d '{"text":"Llamá a María José Fernández mañana","language":"es"}'
```

Presidio has no authentication: do not expose it outside the network of the gateway. Each container needs about 0.5 CPU
and 1 GB of memory.

In the gateway:

```yaml
filters:
  - { name: presidio-es, type: presidio, languages: [es], analyzerUrl: "http://presidio-es:3000/analyze", entities: [PERSON, LOCATION, NRP] }
```

## Model

The model (about 40 MB) is not in the image. It is downloaded from the
[releases of spaCy](https://github.com/explosion/spacy-models/releases) on first startup, and its checksum is verified. Mount a
volume at `/models` to keep it: without one, every new container downloads it again. The container runs as a user without
privileges, which needs permission to write in that volume.

Without access to GitHub, start the container once where there is access, and copy the content of the volume.

Each model has its own license, which applies to whoever uses it:

| Language | Model | License |
|---|---|---|
| `es` | `es_core_news_md` | GPL-3.0 |
| `pt` | `pt_core_news_md` | CC BY-SA 4.0 |
| `en` | `en_core_web_md` | MIT |

Do not add the models to the image: this project does not distribute software under the GPL. The licenses of what the image
does include are in `/app/THIRD_PARTY_NOTICES.txt`.

## Allowed words

The model takes some common words for names when they start a sentence ("Hola", "Olá", "Passport"). They are listed in
`conf/allow-list-<language>.txt`, and `blz_app.py` adds them to every analysis.

- They are compared with the whole detection, ignoring case: "Ela" does not discard "Rafaela".
- They are added to the `allowList` of the filter in the gateway.
- Add common words only: a word in the list is never protected, even when it is a real name.

## Version

`VERSION` is the version of Presidio. When you change it:

- update the checksums of `app.py` and `logging.ini` in the `Dockerfile`;
- check that `app.py` still reads `NLP_CONF_FILE`, `RECOGNIZER_REGISTRY_CONF_FILE` and `ANALYZER_CONF_FILE`.

The models are in `conf/model-<language>.env`. Their version has to match that of spaCy in `requirements.txt`.
