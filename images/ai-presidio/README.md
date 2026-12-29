# Presidio

[Microsoft Presidio Analyzer](https://microsoft.github.io/presidio/) with one language per image (`es`, `pt`, `en`), for the
`presidio` filter of Secure Data in the gateway.

- It only detects. The gateway does the masking, the tokens, the replacement data and the vault.
- The official image only has the English model. These add the spaCy model of the language and its configuration.
- Only the recognizer of names is enabled (`PERSON`, `LOCATION`, `NRP`). The `regex` filter of the gateway covers the rest.

## Run

```sh
npm run images:build -- ai-presidio
docker run --rm -d -p 5002:3000 --name presidio-es localhost/bee-ai-presidio:2.2.358-es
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

## Allowed words

The model takes some common words for names when they start a sentence ("Hola", "Olá", "Passport"). They are listed in
`conf/allow-list-<language>.txt`, and `blz_app.py` adds them to every analysis.

- They are compared with the whole detection, ignoring case: "Ela" does not discard "Rafaela".
- They are added to the `allowList` of the filter in the gateway.
- Add common words only: a word in the list is never protected, even when it is a real name.

## Version

`VERSION` is the version of Presidio. When you change it, check that its `app.py` still reads `NLP_CONF_FILE`,
`RECOGNIZER_REGISTRY_CONF_FILE`, `ANALYZER_CONF_FILE` and `PORT`.
